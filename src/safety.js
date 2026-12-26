import { parseExpressionAt, tokenizer } from "acorn";
import { compile as compileTemplate } from "squirrelly";

import { describeTag, maskStringsAndComments, splitExpressionAndFilters } from "./parser.js";
import { findFilterDepthOperators, skipRegexLiteral } from "./tag-scanner.js";

const BUILT_IN_HELPERS = [
    "each",
    "foreach",
    "include",
    "extends",
    "useScope",
    "if",
    "try",
    "block",
    "includeFile",
    "extendsFile",
];
const BUILT_IN_FILTERS = new Set(["e"]);

/**
 * Attach one-based UTF-16 coordinates to sorted findings in one forward pass.
 * Equal offsets share coordinates. CRLF counts as one line break.
 *
 * @param {string} source - Original template
 * @param {Array<{index:number, line: (number|undefined), column: (number|undefined)}>} findings - Sorted diagnostics to update
 * @returns {void}
 */
export function assignLocations(source, findings) {
    let cursor = 0;
    let line = 1;
    let lineStart = 0;
    let previousCR = false;
    for (const finding of findings) {
        const end = Math.min(finding.index, source.length);
        while (cursor < end) {
            const character = source[cursor++];
            if (character === "\r" || character === "\n") {
                if (character !== "\n" || !previousCR) {
                    ++line;
                }
                lineStart = cursor;
            }
            previousCR = character === "\r";
        }
        finding.line = line;
        finding.column = cursor - lineStart + 1;
    }
}

/**
 * @param {number} start - Original UTF-16 offset
 * @param {number} length - Token length
 * @returns {{start:number,end:number}} Half-open range
 */
function span(start, length) {
    return { start, end: start + length };
}

/**
 * Build a diagnostic before sorting and assigning locations.
 *
 * @param {number|object} position - Single character offset or explicit range
 * @param {string} ruleId - Stable rule identifier
 * @param {string} message - Human-readable explanation
 * @param {boolean} [fixable=false] - Whether the returned content contains an automatic fix
 * @returns {{ruleId: string, severity: "error", message: string, index: number, range: object, fixable: boolean}}
 */
function diagnostic(position, ruleId, message, fixable = false) {
    const range = typeof position === "number" ? span(position, 1) : position;
    return {
        ruleId,
        severity: "error",
        message,
        index: range.start,
        range,
        fixable,
    };
}

/**
 * Wrap a JavaScript expression while retaining its surrounding whitespace.
 *
 * @param {string} expression - Expression text
 * @returns {string} Parenthesised expression
 */
function wrapExpression(expression) {
    const leading = /^\s*/u.exec(expression)?.[0] ?? "";
    const trailing = /\s*$/u.exec(expression)?.[0] ?? "";
    const core = expression.slice(leading.length, expression.length - trailing.length);
    return `${leading}(${core})${trailing}`;
}

/**
 * Parse one JavaScript expression while retaining parentheses and operator
 * token locations needed for source-level fixes.
 *
 * @param {string} expression - Expression text
 * @param {boolean} asyncMode - Whether top-level await is allowed
 * @returns {{ast: object, tokens: object[]} | undefined} Parsed syntax or undefined when invalid
 */
function parseJavaScriptExpression(expression, asyncMode) {
    const tokens = [];

    try {
        const ast = parseExpressionAt(expression, 0, {
            ecmaVersion: "latest",
            allowAwaitOutsideFunction: asyncMode,
            preserveParens: true,
            onToken: tokens,
        });
        const remainder = tokenizer(expression.slice(ast.end), {
            ecmaVersion: "latest",
        }).getToken();
        if (remainder.type.label !== "eof") {
            return undefined;
        }
        return { ast, tokens };
    } catch {
        return undefined;
    }
}

/**
 * @callback SyntaxNodeVisitor
 * @param {object} node - Acorn syntax node
 * @returns {void}
 */

/**
 * Visit Acorn syntax nodes without depending on a second tree-walker package.
 *
 * @param {unknown} value - Possible syntax node
 * @param {SyntaxNodeVisitor} visitor - Node visitor
 * @returns {void}
 */
function visitSyntaxNodes(value, visitor) {
    if (!value || typeof value !== "object" || typeof value.type !== "string") {
        return;
    }

    visitor(value);
    for (const child of Object.values(value)) {
        if (Array.isArray(child)) {
            for (const item of child) {
                visitSyntaxNodes(item, visitor);
            }
        } else {
            visitSyntaxNodes(child, visitor);
        }
    }
}

/**
 * Apply non-overlapping source edits from right to left.
 *
 * @param {string} source - Original source
 * @param {Array<{start: number, end: number, text: string}>} edits - Replacement and insertion edits
 * @returns {string} Edited source
 */
function applySourceEdits(source, edits) {
    let result = source;
    const ordered = [...edits].sort(
        (left, right) => right.start - left.start || right.end - left.end,
    );

    for (const edit of ordered) {
        result = result.slice(0, edit.start) + edit.text + result.slice(edit.end);
    }
    return result;
}

/**
 * Rewrite the exposed logical-OR operators in an output expression to nullish
 * coalescing. Acorn distinguishes real operators from regex/comment text and
 * identifies `&&` operands that require parentheses when mixed with `??`.
 *
 * @param {string} expression - Output expression visible to Squirrelly's filter parser
 * @param {Array<{index: number, operator: string}>} exposedOperators - Filter-depth OR operators
 * @param {boolean} asyncMode - Whether top-level await is allowed
 * @returns {string | undefined} Rewritten expression, or undefined when a safe rewrite is ambiguous
 */
function rewriteLogicalOrAsNullish(expression, exposedOperators, asyncMode) {
    if (
        exposedOperators.length === 0 ||
        exposedOperators.some(({ operator }) => operator !== "||")
    ) {
        return undefined;
    }

    const parsed = parseJavaScriptExpression(expression, asyncMode);
    if (!parsed) {
        return undefined;
    }

    const exposedIndexes = new Set(exposedOperators.map(({ index }) => index));
    const logicalOrTokens = new Map(
        parsed.tokens
            .filter((token) => token.type.label === "||" && exposedIndexes.has(token.start))
            .map((token) => [token.start, token]),
    );
    const nodesByOperator = new Map();

    visitSyntaxNodes(parsed.ast, (node) => {
        if (node.type !== "LogicalExpression" || node.operator !== "||") {
            return;
        }

        const token = parsed.tokens.find(
            (candidate) =>
                candidate.type.label === "||" &&
                candidate.start >= node.left.end &&
                candidate.end <= node.right.start &&
                exposedIndexes.has(candidate.start),
        );
        if (token) {
            nodesByOperator.set(token.start, node);
        }
    });

    if (
        logicalOrTokens.size !== exposedOperators.length ||
        nodesByOperator.size !== exposedOperators.length ||
        exposedOperators.some(
            ({ index }) => !logicalOrTokens.has(index) || !nodesByOperator.has(index),
        )
    ) {
        return undefined;
    }

    const edits = exposedOperators.map(({ index }) => ({
        start: index,
        end: index + 2,
        text: "??",
    }));
    const parenthesizedRanges = new Set();

    for (const node of nodesByOperator.values()) {
        for (const operand of [node.left, node.right]) {
            if (operand.type !== "LogicalExpression" || operand.operator !== "&&") {
                continue;
            }

            const rangeKey = `${operand.start}:${operand.end}`;
            if (parenthesizedRanges.has(rangeKey)) {
                continue;
            }
            parenthesizedRanges.add(rangeKey);
            edits.push({ start: operand.start, end: operand.start, text: "(" });
            edits.push({ start: operand.end, end: operand.end, text: ")" });
        }
    }

    const rewritten = applySourceEdits(expression, edits);
    return parseJavaScriptExpression(rewritten, asyncMode) ? rewritten : undefined;
}

/**
 * Apply the small set of semantics-preserving source fixes to one tag.
 *
 * @param {object} tagFix - Tag fix inputs.
 * @param {object} tagFix.tag - Parsed original tag
 * @param {object} tagFix.options - Normalized lint options
 * @param {object} [tagFix.context] - Surrounding template context
 * @param {string} [tagFix.context.parentHelper] - Innermost open helper name
 * @param {boolean} [tagFix.context.repairBranches] - Allow changes to branch selection
 * @param {boolean} [tagFix.context.seenElse] - Whether the helper already has an else branch
 * @returns {{inner: string, diagnostics: object[]}}
 */
export function fixTagSafety({ tag, options, context = {} }) {
    const { inner, innerStart, isTriple } = tag;
    const diagnostics = [];
    let result = inner;
    let description = tag;
    const controlStart = result[0] === "-" || result[0] === "_" ? 1 : 0;
    const leadingWhitespace =
        /^\s*/u.exec(result.slice(controlStart, description.bodyEnd))?.[0] ?? "";

    if (leadingWhitespace && result[controlStart + leadingWhitespace.length] === "!") {
        diagnostics.push(
            diagnostic(
                innerStart + controlStart + leadingWhitespace.length,
                "no-ambiguous-leading-prefix",
                "Whitespace before `!` still creates a Squirrelly execution tag. Use `{{! ... }}` for execution or parenthesize `(!expression)` for boolean output.",
            ),
        );
    }

    if (description.prefix === "#") {
        const rawBody = result.slice(description.bodyStart, description.bodyEnd);
        const asyncPrefix = options.async ? (/^async +/u.exec(rawBody)?.[0] ?? "") : "";
        const body = rawBody.slice(asyncPrefix.length);
        const invalidBranch = /^(else\s+if|elseif|elf)(?=\s*(?:\(|$))/u.exec(body);
        if (
            options.severity["valid-elif"] !== "off" &&
            invalidBranch &&
            (context.parentHelper === "if" || context.parentHelper === undefined)
        ) {
            const normalizedSpelling = invalidBranch[1].replace(/\s+/gu, " ");
            const condition = /^[ \t]*\(([^]*)\)\s*$/u.exec(
                body.slice(invalidBranch[0].length),
            )?.[1];
            const fixable =
                context.repairBranches &&
                !context.seenElse &&
                condition !== undefined &&
                Boolean(parseJavaScriptExpression(condition, options.async)) &&
                context.parentHelper === "if" &&
                /^(?:else[ \t]+if|elseif|elf)$/u.test(invalidBranch[1]);
            diagnostics.push(
                diagnostic(
                    span(
                        innerStart + description.bodyStart + asyncPrefix.length,
                        invalidBranch[1].length,
                    ),
                    "valid-elif",
                    `Squirrelly only recognizes \`elif(...)\`; \`${normalizedSpelling}\` silently skips the branch.`,
                    fixable,
                ),
            );
            if (fixable) {
                result =
                    result.slice(0, description.bodyStart) +
                    asyncPrefix +
                    body.replace(/^(?:else[ \t]+if|elseif|elf)(?=[ \t]*\()/u, "elif") +
                    result.slice(description.bodyEnd);
                description = describeTag(result, isTriple);
            }
        }
    }

    if (description.isOutput) {
        let body = tag.body;
        let { expressionEnd } = tag.split;
        let expression = body.slice(0, expressionEnd);
        const expressionWhitespace = /^\s*/u.exec(expression)?.[0].length ?? 0;
        const regexStart = expressionWhitespace;
        const regexEnd =
            expression[regexStart] === "/" ? skipRegexLiteral(expression, regexStart) : regexStart;

        if (
            options.severity["no-ambiguous-leading-prefix"] !== "off" &&
            !isTriple &&
            description.prefix === "" &&
            regexEnd > regexStart + 1
        ) {
            const regexContainsCloseDelimiter = expression
                .slice(regexStart, regexEnd)
                .includes("}}");
            diagnostics.push(
                diagnostic(
                    span(innerStart + description.bodyStart + regexStart, regexEnd - regexStart),
                    "no-ambiguous-leading-prefix",
                    regexContainsCloseDelimiter
                        ? "A regex literal containing `}}` closes the Squirrelly tag before JavaScript can parse it. Escape the braces or use a `RegExp` constructor."
                        : "A leading regex literal is parsed as a Squirrelly block close. Parenthesize the expression.",
                    !regexContainsCloseDelimiter,
                ),
            );
            if (!regexContainsCloseDelimiter) {
                result =
                    result.slice(0, description.bodyStart) +
                    wrapExpression(expression) +
                    body.slice(expressionEnd) +
                    result.slice(description.bodyEnd);
                description = describeTag(result, isTriple);
                body = result.slice(description.bodyStart, description.bodyEnd);
                ({ expressionEnd } = splitExpressionAndFilters(body));
                expression = body.slice(0, expressionEnd);
            }
        }

        const logicalOrOperators = findFilterDepthOperators(expression, ["||=", "||"]);
        const logicalOr = logicalOrOperators[0];

        if (logicalOr && options.severity["no-unparenthesized-logical-or"] !== "off") {
            const nullishExpression =
                options.logicalOrFix === "nullish"
                    ? rewriteLogicalOrAsNullish(expression, logicalOrOperators, options.async)
                    : undefined;
            const usesNullishFix = nullishExpression !== undefined;
            diagnostics.push(
                diagnostic(
                    span(
                        innerStart + description.bodyStart + logicalOr.index,
                        logicalOr.operator.length,
                    ),
                    "no-unparenthesized-logical-or",
                    usesNullishFix
                        ? "A top-level `||` is parsed as a Squirrelly filter separator. The configured fix rewrites it to `??`, so only nullish values use the fallback."
                        : options.logicalOrFix === "nullish"
                          ? "A top-level `||`-like token is parsed as a Squirrelly filter separator. It could not be safely rewritten to `??`, so the expression was parenthesized."
                          : "A top-level `||` is parsed as a Squirrelly filter separator. Parenthesize the expression or use `??` when nullish fallback semantics are intended.",
                    true,
                ),
            );
            result =
                result.slice(0, description.bodyStart) +
                (nullishExpression ?? wrapExpression(expression)) +
                body.slice(expressionEnd) +
                result.slice(description.bodyEnd);
            description = describeTag(result, isTriple);
        }

        if (options.noImplicitNullOutput) {
            const updatedBody = result.slice(description.bodyStart, description.bodyEnd);
            const split = splitExpressionAndFilters(updatedBody);
            const expressionText = split.expression.trim();
            const maskedExpressionText = maskStringsAndComments(expressionText, true);
            const optionalMember =
                /^[A-Za-z_$][\w$]*(?:(?:\.|\?\.)[A-Za-z_$][\w$]*|\?\.\[[^\]\r\n]+\]|\[[^\]\r\n]+\])+$/u;
            const filtersDoNotSupplyFallback = split.filters.every(
                (filter) => filter.name === "e" || (filter.name === "safe" && !filter.async),
            );
            if (
                split.invalidFilters.length === 0 &&
                filtersDoNotSupplyFallback &&
                maskedExpressionText.includes("?.") &&
                optionalMember.test(expressionText)
            ) {
                const expressionOffset = updatedBody.indexOf(expressionText);
                diagnostics.push(
                    diagnostic(
                        span(
                            innerStart + description.bodyStart + expressionOffset,
                            expressionText.length,
                        ),
                        "no-implicit-null-output",
                        "Optional-chain output can render `undefined`; add an explicit fallback.",
                        true,
                    ),
                );
                // The replacer must be a function: passing the expression as a
                // replacement string interprets `$&`, `$'`, and backtick-adjacent
                // patterns inside it and silently corrupts the template.
                const replacement = split.expression.replace(
                    expressionText,
                    () => `${expressionText} ?? ""`,
                );
                result =
                    result.slice(0, description.bodyStart) +
                    replacement +
                    updatedBody.slice(split.expressionEnd) +
                    result.slice(description.bodyEnd);
            }
        }
    }

    return { inner: result, diagnostics };
}

/**
 * Follow expressions that contribute directly to output. Calls own their
 * arguments and function bodies may run later, so neither is traversed.
 *
 * @param {string} expression - Output expression without filters
 * @param {boolean} asyncMode - Whether top-level await is permitted
 * @returns {object|undefined} First evaluated mutation in source order
 */
function findOutputMutation(expression, asyncMode) {
    if (!/=|\+\+|--/u.test(expression)) {
        return undefined;
    }
    const parsed = parseJavaScriptExpression(expression, asyncMode);
    if (!parsed) {
        return undefined;
    }
    const pending = [parsed.ast];
    while (pending.length) {
        const node = pending.pop();
        switch (node.type) {
            case "AssignmentExpression":
            case "UpdateExpression":
                return node;
            case "ParenthesizedExpression":
            case "ChainExpression":
                pending.push(node.expression);
                break;
            case "UnaryExpression":
            case "AwaitExpression":
                pending.push(node.argument);
                break;
            case "BinaryExpression":
            case "LogicalExpression":
                pending.push(node.right, node.left);
                break;
            case "ConditionalExpression":
                pending.push(node.alternate, node.consequent, node.test);
                break;
            case "ArrayExpression":
                for (const element of node.elements.toReversed()) {
                    if (element) {
                        pending.push(element);
                    }
                }
                break;
            case "ObjectExpression":
                for (const property of node.properties.toReversed()) {
                    pending.push(property);
                }
                break;
            case "Property":
                pending.push(node.value);
                if (node.computed) {
                    pending.push(node.key);
                }
                break;
            case "SpreadElement":
                pending.push(node.argument);
                break;
            case "MemberExpression":
                if (node.computed) {
                    pending.push(node.property);
                }
                pending.push(node.object);
                break;
            case "CallExpression":
            case "NewExpression":
                // Evaluate the receiver, retaining the exclusion for call arguments.
                pending.push(node.callee);
                break;
            case "SequenceExpression":
            case "TemplateLiteral":
                for (const part of node.expressions.toReversed()) {
                    pending.push(part);
                }
                break;
        }
    }
    return undefined;
}

/**
 * Compute a small Levenshtein distance for name suggestions.
 *
 * @param {string} left - Misspelled value
 * @param {string} right - Candidate value
 * @returns {number} Edit distance
 */
function editDistance(left, right) {
    let previous = Array.from({ length: right.length + 1 }, (_, index) => index);

    for (let leftIndex = 1; leftIndex <= left.length; ++leftIndex) {
        const current = [leftIndex];
        for (let rightIndex = 1; rightIndex <= right.length; ++rightIndex) {
            current[rightIndex] = Math.min(
                current[rightIndex - 1] + 1,
                previous[rightIndex] + 1,
                previous[rightIndex - 1] + (left[leftIndex - 1] === right[rightIndex - 1] ? 0 : 1),
            );
        }
        previous = current;
    }

    return previous[right.length];
}

/**
 * Suggest a configured filter only when the candidate is reasonably close.
 *
 * @param {string} unknown - Unknown name
 * @param {string[]} candidates - Known filter names
 * @returns {string | undefined} Suggested name
 */
function suggestName(unknown, candidates) {
    const normalizedUnknown = unknown.toLowerCase();
    const prefixCandidates = candidates.filter((candidate) => {
        const normalizedCandidate = candidate.toLowerCase();
        return (
            normalizedCandidate.startsWith(normalizedUnknown) ||
            normalizedUnknown.startsWith(normalizedCandidate)
        );
    });
    const candidatesToRank = prefixCandidates.length > 0 ? prefixCandidates : candidates;
    let best;
    let bestDistance = Number.POSITIVE_INFINITY;
    for (const candidate of candidatesToRank) {
        const distance = editDistance(normalizedUnknown, candidate.toLowerCase());
        if (distance < bestDistance) {
            best = candidate;
            bestDistance = distance;
        }
    }

    if (!best) {
        return undefined;
    }
    return bestDistance <= Math.max(2, Math.floor(unknown.length * 0.4)) ||
        prefixCandidates.length > 0
        ? best
        : undefined;
}

/**
 * Reduce an engine error to one actionable line without embedding generated JS.
 *
 * @param {unknown} error - Squirrelly compile error
 * @returns {string} Concise error text
 */
function compileErrorMessage(error) {
    const raw = error instanceof Error ? error.message : String(error);
    const lines = raw
        .split(/\r?\n/u)
        .map((line) => line.trim())
        .filter(
            (line) =>
                line && !/^=+$/u.test(line) && !/^\^$/u.test(line) && !line.startsWith("var tR="),
        );
    return lines.length > 1 && lines[0] === "Bad template syntax"
        ? `${lines[0]}: ${lines[1]}`
        : lines[0] || raw;
}

/**
 * Convert Squirrelly's LF-only parser coordinates to an absolute index.
 * assignLocations then handles all supported line endings for display.
 *
 * @param {string} source - Complete template source
 * @param {number} line - One-based line
 * @param {number} column - One-based column
 * @returns {number} Zero-based source index
 */
function indexFromLocation(source, line, column) {
    let index = 0;
    for (let currentLine = 1; currentLine < line; ++currentLine) {
        const newline = source.indexOf("\n", index);
        if (newline === -1) {
            return 0;
        }
        index = newline + 1;
    }
    return Math.min(source.length, index + Math.max(0, column - 1));
}

/**
 * Analyze the original template for non-fixable safety problems.
 *
 * Locations in the returned diagnostics always refer to this input source.
 * Engine compilation is handled separately after safe fixes are known.
 *
 * @param {object} analysis - Safety analysis inputs
 * @param {object} analysis.options - Normalized lint options
 * @param {object} analysis.scanResult - Previously scanned template tags
 * @returns {object[]} Diagnostics
 */
export function analyzeTemplateSafety({ options, scanResult }) {
    const diagnostics = [];
    const { tags, unclosedIndex, ambiguousIndex } = scanResult;
    const knownHelpers = options.knownHelpers
        ? new Set([...BUILT_IN_HELPERS, ...options.knownHelpers])
        : undefined;
    const knownFilters = options.knownFilters
        ? new Set([...BUILT_IN_FILTERS, ...options.knownFilters])
        : undefined;
    const unsafeFilters = new Set(options.unsafeRawFilters);

    if (unclosedIndex !== undefined) {
        diagnostics.push(
            diagnostic(
                span(unclosedIndex, 2),
                "valid-squirrelly-syntax",
                "Unclosed Squirrelly tag; the rest of the file cannot be analyzed reliably.",
            ),
        );
    }

    // With engine compilation enabled, Squirrelly itself reports the
    // irreducibly ambiguous tag. Without it, this diagnostic keeps the
    // documented guarantee that ambiguous tags are reported, not silently
    // passed through unchanged.
    if (ambiguousIndex !== undefined && !options.compile) {
        diagnostics.push(
            diagnostic(
                span(ambiguousIndex, 2),
                "valid-squirrelly-syntax",
                "Tag is ambiguous between a block close and a leading regex expression; it was left unchanged. Parenthesize the expression to disambiguate.",
            ),
        );
    }

    for (const tag of tags) {
        const { body, split } = tag;

        if (!tag.isOutput) {
            const logicalOr = findFilterDepthOperators(body, ["||"])[0];
            const isCommentText =
                tag.isExecution &&
                logicalOr &&
                !maskStringsAndComments(body).startsWith("||", logicalOr.index);
            if (logicalOr && !isCommentText) {
                diagnostics.push(
                    diagnostic(
                        span(
                            tag.innerStart + tag.bodyStart + logicalOr.index,
                            logicalOr.operator.length,
                        ),
                        "no-unparenthesized-logical-or",
                        "A top-level `||` is parsed as a Squirrelly filter separator. Parenthesize the containing JavaScript expression.",
                    ),
                );
            }
        }

        const mutation =
            options.severity["no-output-assignment"] !== "off" &&
            tag.isOutput &&
            findOutputMutation(split.expression, options.async);
        if (mutation) {
            diagnostics.push(
                diagnostic(
                    span(
                        tag.innerStart + tag.bodyStart + mutation.start,
                        mutation.end - mutation.start,
                    ),
                    "no-output-assignment",
                    "Assignments and updates in output tags render their resulting value. Use an execution tag (`{{! ... }}`) for side effects.",
                ),
            );
        }

        for (const invalidFilter of split.invalidFilters) {
            const normalizedText = invalidFilter.text.replace(/\s+/gu, " ");
            const preview =
                normalizedText.length > 60 ? `${normalizedText.slice(0, 57)}...` : normalizedText;
            diagnostics.push(
                diagnostic(
                    span(
                        tag.innerStart + tag.bodyStart + invalidFilter.index,
                        invalidFilter.length,
                    ),
                    "valid-filter",
                    `A filter separator must be followed by a valid filter call; found \`${preview || "empty filter"}\`.`,
                ),
            );
        }

        for (const filter of split.filters) {
            if (filter.async && !options.async) {
                diagnostics.push(
                    diagnostic(
                        span(tag.innerStart + tag.bodyStart + filter.index, filter.name.length),
                        "valid-async-syntax",
                        `Async filter \`${filter.name}\` requires the \`async\` lint option.`,
                    ),
                );
            }
        }

        if (options.forbidExecute && tag.isExecution) {
            diagnostics.push(
                diagnostic(
                    tag.innerStart + tag.prefixIndex,
                    "no-execute-tag",
                    "Execution tags are forbidden by this project configuration.",
                ),
            );
        }

        const safeFilterIndex = split.filters.findIndex(
            ({ name, async }) => name === "safe" && !async,
        );
        if (options.forbidSafe && safeFilterIndex !== -1) {
            const filter = split.filters[safeFilterIndex];
            diagnostics.push(
                diagnostic(
                    span(tag.innerStart + tag.bodyStart + filter.index, filter.name.length),
                    "no-safe-filter",
                    "The `safe` filter is forbidden by this project configuration.",
                ),
            );
        }

        if (knownFilters) {
            for (const filter of split.filters) {
                const isRawSafeMarker = filter.name === "safe" && !filter.async;
                if (!isRawSafeMarker && !knownFilters.has(filter.name)) {
                    const suggestion = suggestName(filter.name, options.knownFilters);
                    diagnostics.push(
                        diagnostic(
                            span(tag.innerStart + tag.bodyStart + filter.index, filter.name.length),
                            "known-filter",
                            `Unknown Squirrelly filter \`${filter.name}\`.${suggestion ? ` Did you mean \`${suggestion}\`?` : ""}`,
                        ),
                    );
                }
            }
        }

        const isRawOutput = tag.isTriple || tag.prefix === "*" || safeFilterIndex !== -1;
        if (tag.isOutput && isRawOutput) {
            const unsafeFilter = split.filters.find(
                ({ name, async }) =>
                    name !== "safe" && unsafeFilters.has(name) && (!async || options.async),
            );
            const maskedExpression = maskStringsAndComments(split.expression, true);
            const rawJson = /\bJSON\s*\.\s*stringify\s*\(/u.exec(maskedExpression);
            if (rawJson || unsafeFilter) {
                const unsafeName = rawJson
                    ? "JSON.stringify(...)"
                    : `the \`${unsafeFilter.name}\` filter`;
                diagnostics.push(
                    diagnostic(
                        span(
                            tag.innerStart + tag.bodyStart + (rawJson?.index ?? unsafeFilter.index),
                            rawJson ? rawJson[0].length - 1 : unsafeFilter.name.length,
                        ),
                        "no-unsafe-raw-json",
                        `Rendering ${unsafeName} as raw output can permit a \`</script>\` breakout. Use a project-approved script-safe serializer.`,
                    ),
                );
            }
        }

        if (tag.prefix === "@") {
            const trimmedBody = body.trimStart();
            const hasAsyncModifier = /^async +/u.test(trimmedBody);
            if (hasAsyncModifier && !options.async) {
                diagnostics.push(
                    diagnostic(
                        span(tag.innerStart + tag.bodyStart, 5),
                        "valid-async-syntax",
                        "Async helpers require the `async` lint option.",
                    ),
                );
            } else if (knownHelpers && tag.name && !knownHelpers.has(tag.name)) {
                const suggestion = suggestName(tag.name, [...knownHelpers]);
                diagnostics.push(
                    diagnostic(
                        span(tag.nameStart, tag.name.length),
                        "known-helper",
                        "Unknown Squirrelly helper " +
                            JSON.stringify(tag.name) +
                            "." +
                            (suggestion ? " Did you mean " + JSON.stringify(suggestion) + "?" : ""),
                    ),
                );
            }
        } else if (tag.prefix === "#") {
            const trimmedBody = body.trim();
            const hasAsyncModifier = /^async +/u.test(trimmedBody);
            if (hasAsyncModifier && !options.async) {
                diagnostics.push(
                    diagnostic(
                        span(tag.innerStart + tag.bodyStart, 5),
                        "valid-async-syntax",
                        "Async blocks require the `async` lint option.",
                    ),
                );
                continue;
            }
            const branchBody = options.async ? trimmedBody.replace(/^async +/u, "") : trimmedBody;
            const branchMatch = /^([^()]+?)(?:\s*\(([^]*)\))?$/u.exec(branchBody);
            if (branchMatch) {
                const branchName = branchMatch[1].trim();
                const currentHelper = tag.parentHelper;
                const branchRange = span(
                    tag.innerStart + tag.bodyStart + trimmedBody.length - branchBody.length,
                    branchName.length,
                );
                const invalidElifSpelling = /^(?:else\s+if|elseif|elf)$/u.test(branchName);

                if (!currentHelper) {
                    const message =
                        branchName === "else" || branchName === "elif"
                            ? `\`${branchName}\` must belong to an open \`if\` helper.`
                            : `Block \`${branchName}\` must belong to an open helper.`;
                    diagnostics.push(diagnostic(branchRange, "valid-native-branch", message));
                } else if (currentHelper !== "if") {
                    continue;
                } else if (invalidElifSpelling) {
                    // `valid-elif` owns this finding and, when safe, its fix.
                    continue;
                } else if (branchName !== "else" && branchName !== "elif") {
                    diagnostics.push(
                        diagnostic(
                            branchRange,
                            "valid-native-branch",
                            `Unknown \`${branchName}\` block inside \`if\`; expected \`elif(...)\` or \`else\`.`,
                        ),
                    );
                } else if (branchName === "elif" && tag.seenElse) {
                    diagnostics.push(
                        diagnostic(
                            branchRange,
                            "valid-native-branch",
                            "`elif` cannot appear after `else`.",
                        ),
                    );
                } else if (branchName === "else" && tag.seenElse) {
                    diagnostics.push(
                        diagnostic(
                            branchRange,
                            "valid-native-branch",
                            "An `if` helper can contain only one `else` branch.",
                        ),
                    );
                }

                if (branchName === "elif" && !branchMatch[2]?.trim()) {
                    diagnostics.push(
                        diagnostic(
                            branchRange,
                            "valid-native-branch",
                            "`elif` requires a condition.",
                        ),
                    );
                }
                if (branchName === "else" && branchMatch[2] !== undefined) {
                    diagnostics.push(
                        diagnostic(
                            branchRange,
                            "valid-native-branch",
                            "`else` does not accept a condition.",
                        ),
                    );
                }
            }
        }
    }

    return diagnostics;
}

/**
 * Compile a template and return its engine error without throwing.
 *
 * @param {string} source - Template source
 * @param {boolean} asyncMode - Whether Squirrelly should compile an async template
 * @returns {unknown | undefined} Compile error
 */
function getCompileError(source, asyncMode) {
    try {
        compileTemplate(source, asyncMode ? { async: true } : undefined);
        return undefined;
    } catch (error) {
        return error;
    }
}

/**
 * Find an original tag for engine failures without template coordinates.
 * Generated JavaScript locations cannot be used as template offsets.
 *
 * @param {object[]} tags - Tags scanned before formatting
 * @param {string} message - Concise engine error
 * @param {boolean} asyncMode - Whether await is enabled
 * @returns {number} Original tag start, or zero if no tag can be identified
 */
function inferErrorIndex(tags, message, asyncMode) {
    const unclosed = /^unclosed helper "([^"]+)"/u.exec(message);
    if (unclosed) {
        return (
            tags.findLast(
                (tag) =>
                    tag.kind === "helper" &&
                    tag.name === unclosed[1] &&
                    !tag.selfClosing &&
                    tag.matchingIndex === undefined,
            )?.start ?? 0
        );
    }
    if (message.startsWith("Bad template syntax")) {
        for (const tag of tags) {
            if (tag.isOutput && !tag.isTriple) {
                const { expression } = tag.split;
                if (!parseJavaScriptExpression(expression, asyncMode)) {
                    return tag.start;
                }
            }
        }
    }
    return tags.length === 1 ? tags[0].start : 0;
}

/**
 * Validate the finalized template while keeping diagnostics anchored to the
 * original input. An error repaired by a safe fix is suppressed. If a fix
 * exposes a different engine error, it is reported at the start of the
 * original source rather than mixing coordinate spaces.
 *
 * @param {object} compilation - Compilation inputs.
 * @param {string} compilation.originalSource - Original template source
 * @param {string} compilation.finalizedSource - Formatted and safely fixed source
 * @param {boolean} compilation.enabled - Whether engine compilation is enabled
 * @param {boolean} compilation.asyncMode - Whether Squirrelly should compile an async template
 * @param {object[]} compilation.tags - Original scanned tags
 * @param {number} [compilation.unclosedIndex] - Start of an unclosed tag found by the shared scan
 * @returns {{reject: boolean, diagnostics: object[]}} Whether to retain the input and any compile findings
 */
export function analyzeTemplateCompilation({
    originalSource,
    finalizedSource,
    enabled,
    asyncMode,
    tags,
    unclosedIndex,
}) {
    if (!enabled) {
        return { reject: false, diagnostics: [] };
    }

    const originalError = getCompileError(originalSource, asyncMode);
    const finalizedError =
        finalizedSource === originalSource
            ? originalError
            : getCompileError(finalizedSource, asyncMode);
    if (!finalizedError) {
        return { reject: false, diagnostics: [] };
    }

    const finalizedMessage =
        finalizedError instanceof Error ? finalizedError.message : String(finalizedError);
    if (originalError && unclosedIndex !== undefined && /unclosed/iu.test(finalizedMessage)) {
        return { reject: false, diagnostics: [] };
    }

    const originalMessage = originalError ? compileErrorMessage(originalError) : "";
    const proposedMessage = compileErrorMessage(finalizedError);
    const location = / at line (\d+) col (\d+):$/u;
    // Formatting can move a closing tag without changing the underlying error.
    const sameFailure =
        originalError &&
        originalMessage.replace(location, "") === proposedMessage.replace(location, "");
    const message = sameFailure ? originalMessage : proposedMessage;
    const match = sameFailure && location.exec(originalMessage);
    const index = match
        ? indexFromLocation(originalSource, Number(match[1]), Number(match[2]))
        : inferErrorIndex(tags, message, asyncMode);

    return {
        reject: !originalError,
        diagnostics: [
            diagnostic(
                span(index, 0),
                "valid-squirrelly-syntax",
                !originalError
                    ? "Automatic changes withheld because the proposed template fails Squirrelly compilation."
                    : `Squirrelly compile failed: ${message}`,
            ),
        ],
    };
}
