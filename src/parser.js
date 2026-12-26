import { isPlainObject } from "./config.js";
import {
    AMBIGUOUS_CLOSE_DELIMITER,
    BLOCK_CLOSE_PATTERN,
    canStartRegex,
    findCloseDelimiter,
    findFilterDepthOperators,
    skipRegexLiteral,
} from "./tag-scanner.js";

const TAG_PREFIXES = new Set(["@", "#", "!", "*", "/"]);
/**
 * Describe the syntactic portions of a Squirrelly tag body.
 *
 * @param {string} inner - Text between the tag delimiters
 * @param {boolean} isTriple - Whether the tag used triple braces
 * @returns {{prefix: string, prefixIndex: number, closingSlash: boolean, bodyStart: number, bodyEnd: number, isOutput: boolean, isExecution: boolean}}
 */
export function describeTag(inner, isTriple) {
    let contentStart = inner[0] === "-" || inner[0] === "_" ? 1 : 0;
    let bodyEnd = inner.at(-1) === "-" || inner.at(-1) === "_" ? inner.length - 1 : inner.length;

    while (contentStart < bodyEnd && /\s/u.test(inner[contentStart])) {
        ++contentStart;
    }

    const candidatePrefix = TAG_PREFIXES.has(inner[contentStart]) ? inner[contentStart] : "";
    const contentWithoutControls = inner.slice(
        inner[0] === "-" || inner[0] === "_" ? 1 : 0,
        bodyEnd,
    );
    const prefix =
        candidatePrefix === "/" && !BLOCK_CLOSE_PATTERN.test(contentWithoutControls)
            ? ""
            : candidatePrefix;
    // The engine consumes an attached slash before the closing control.
    // Keep regex literals and JavaScript comment terminators in the payload.
    const closingSlash =
        bodyEnd > contentStart &&
        inner[bodyEnd - 1] === "/" &&
        inner[bodyEnd - 2] !== "*" &&
        inner[contentStart] !== "/";
    if (closingSlash) {
        --bodyEnd;
    }
    const prefixIndex = prefix ? contentStart : -1;
    let bodyStart = prefix ? contentStart + 1 : contentStart;
    while (bodyStart < bodyEnd && /\s/u.test(inner[bodyStart])) {
        ++bodyStart;
    }

    return {
        prefix,
        prefixIndex,
        closingSlash,
        bodyStart,
        bodyEnd,
        isOutput: isTriple || prefix === "" || prefix === "*",
        isExecution: prefix === "!",
    };
}

/**
 * Scan all complete Squirrelly tags in a template.
 *
 * @param {string} source - Complete template source
 * @param {boolean} [asyncMode=false] - Recognize async modifiers
 * @returns {{tags: Array<object>, unclosedIndex: (number|undefined), ambiguousIndex: (number|undefined)}}
 */
export function scanTemplateTags(source, asyncMode = false) {
    const stack = [];
    const tags = [];
    let cursor = 0;

    while (cursor < source.length) {
        const start = source.indexOf("{{", cursor);
        if (start === -1) {
            break;
        }

        const isTriple = source[start + 2] === "{";
        const openDelimiter = isTriple ? "{{{" : "{{";
        const closeDelimiter = isTriple ? "}}}" : "}}";
        const innerStart = start + openDelimiter.length;
        const closeIndex = findCloseDelimiter(source, innerStart, closeDelimiter);

        if (closeIndex === AMBIGUOUS_CLOSE_DELIMITER) {
            return { tags, ambiguousIndex: start };
        }
        if (closeIndex === -1) {
            return { tags, unclosedIndex: start };
        }

        const inner = source.slice(innerStart, closeIndex);
        const description = describeTag(inner, isTriple);
        const { prefix, bodyStart, bodyEnd, closingSlash } = description;
        const body = inner.slice(bodyStart, bodyEnd);
        const split = splitExpressionAndFilters(body);
        const parent = stack.at(-1);
        const kind =
            { "@": "helper", "#": "branch", "/": "close", "!": "execute", "*": "raw" }[prefix] ??
            (isTriple ? "raw" : "output");
        const named =
            asyncMode && (kind === "helper" || kind === "branch")
                ? body.replace(/^async +/u, "")
                : body;
        const selfClosing = kind === "helper" && (closingSlash || /\/\s*$/u.test(body));
        // Squirrelly consumes a trimmed name up to the arguments, result
        // binding or filters. A helper name need not be a JS identifier.
        const nameBody = selfClosing && !closingSlash ? named.replace(/\/\s*$/u, "") : named;
        const name = ["helper", "close", "branch"].includes(kind)
            ? nameBody.split(/[()|]|=>/u, 1)[0].trimEnd() || undefined
            : undefined;
        const tag = {
            start,
            end: closeIndex + closeDelimiter.length,
            innerStart,
            closeIndex,
            inner,
            isTriple,
            ...description,
            body,
            split,
            kind,
            name,
            nameStart: innerStart + bodyStart + (body.length - named.length),
            selfClosing,
            parentIndex: parent?.index,
            parentHelper: parent?.name,
            seenElse: parent?.seenElse ?? false,
        };
        const index = tags.length;
        tags.push(tag);
        if (kind === "helper" && name && !selfClosing) {
            stack.push({ index, name, seenElse: false });
        } else if (kind === "close" && parent && name === parent.name) {
            tag.matchingIndex = parent.index;
            tags[parent.index].matchingIndex = index;
            stack.pop();
        } else if (kind === "branch" && parent && /^else(?:\s*\(|\s*$)/u.test(named)) {
            parent.seenElse = true;
        }
        cursor = closeIndex + closeDelimiter.length;
    }

    return { tags };
}

/**
 * Validate a filter's optional parenthesized argument list using the same
 * parenthesis-oriented view Squirrelly applies while parsing filters.
 *
 * @param {string} remainder - Text after the filter name
 * @returns {boolean} Whether it is empty or one complete argument list
 */
function hasValidFilterArguments(remainder) {
    const trimmed = remainder.trim();
    if (trimmed.length === 0) {
        return true;
    }
    if (trimmed[0] !== "(") {
        return false;
    }

    const masked = maskStringsAndComments(trimmed);
    let depth = 0;
    for (let index = 0; index < masked.length; ++index) {
        if (masked[index] === "(") {
            ++depth;
        } else if (masked[index] === ")") {
            --depth;
            if (depth < 0) {
                return false;
            }
            if (depth === 0 && masked.slice(index + 1).trim().length > 0) {
                return false;
            }
        }
    }

    return depth === 0;
}

/**
 * Split an output body into its JavaScript expression and top-level filters.
 *
 * @param {string} body - Tag body after any prefix
 * @returns {{expression: string, expressionEnd: number, filters: Array<{name: string, index: number, async: boolean}>, invalidFilters: Array<{index: number, length:number, text: string}>}}
 */
export function splitExpressionAndFilters(body) {
    const operators = findFilterDepthOperators(body, ["||=", "|=", "||", "|"]);
    const leadingWhitespace = /^\s*/u.exec(body)?.[0].length ?? 0;
    const leadingRegexEnd =
        body[leadingWhitespace] === "/"
            ? skipRegexLiteral(body, leadingWhitespace)
            : leadingWhitespace;
    const protectedRegexEnd = leadingRegexEnd > leadingWhitespace + 1 ? leadingRegexEnd : 0;
    const filterPipes = operators.filter(
        ({ index, operator }) => operator === "|" && index >= protectedRegexEnd,
    );
    const expressionEnd = filterPipes[0]?.index ?? body.length;
    const filters = [];
    const invalidFilters = [];

    for (let index = 0; index < filterPipes.length; ++index) {
        const pipe = filterPipes[index];
        const segmentEnd = filterPipes[index + 1]?.index ?? body.length;
        const segment = body.slice(pipe.index + 1, segmentEnd);
        const leadingWhitespace = /^\s*/u.exec(segment)?.[0].length ?? 0;
        let segmentCursor = leadingWhitespace;
        const asyncMatch = /^async +/u.exec(segment.slice(segmentCursor));
        if (asyncMatch) {
            segmentCursor += asyncMatch[0].length;
        }
        const nameMatch = /^([A-Za-z_$][\w$.-]*)/u.exec(segment.slice(segmentCursor));
        const name = nameMatch?.[1];
        const remainder = name
            ? segment.slice(segmentCursor + name.length)
            : segment.slice(segmentCursor);

        if (name && hasValidFilterArguments(remainder)) {
            filters.push({
                name,
                index: pipe.index + 1 + segmentCursor,
                async: Boolean(asyncMatch),
            });
        } else {
            invalidFilters.push({
                index: pipe.index,
                length: segmentEnd - pipe.index,
                text: segment.trim(),
            });
        }
    }

    return {
        expression: body.slice(0, expressionEnd),
        expressionEnd,
        filters,
        invalidFilters,
    };
}

/**
 * Mask string and comment contents before a conservative token search.
 *
 * @param {string} source - JavaScript-like source
 * @param {boolean} [maskRegex=false] - Whether JavaScript regex literals should also be masked
 * @returns {string} Equal-length masked text
 */
export function maskStringsAndComments(source, maskRegex = false) {
    const output = source.split("");

    function mask(index) {
        if (source[index] !== "\n" && source[index] !== "\r") {
            output[index] = " ";
        }
    }

    function maskQuoted(start, quote) {
        let cursor = start;
        mask(cursor);
        ++cursor;
        while (cursor < source.length) {
            const character = source[cursor];
            mask(cursor);
            if (character === "\\") {
                ++cursor;
                if (cursor < source.length) {
                    mask(cursor);
                }
            } else if (character === quote) {
                return cursor + 1;
            }
            ++cursor;
        }
        return cursor;
    }

    function maskComment(start, closeToken) {
        const end = source.indexOf(closeToken, start + 2);
        const limit = end === -1 ? source.length : end + closeToken.length;
        for (let cursor = start; cursor < limit; ++cursor) {
            mask(cursor);
        }
        return limit;
    }

    function maskTemplate(start) {
        let cursor = start;
        mask(cursor);
        ++cursor;
        while (cursor < source.length) {
            const character = source[cursor];
            if (character === "\\") {
                mask(cursor);
                ++cursor;
                if (cursor < source.length) {
                    mask(cursor);
                    ++cursor;
                }
            } else if (character === "`") {
                mask(cursor);
                return cursor + 1;
            } else if (character === "$" && source[cursor + 1] === "{") {
                mask(cursor);
                cursor = scanCode(cursor + 2, true);
            } else {
                mask(cursor);
                ++cursor;
            }
        }
        return cursor;
    }

    function scanCode(start, stopAtClosingBrace = false) {
        let cursor = start;
        let braceDepth = stopAtClosingBrace ? 1 : 0;

        while (cursor < source.length) {
            const character = source[cursor];
            if (character === '"' || character === "'") {
                cursor = maskQuoted(cursor, character);
            } else if (character === "`") {
                cursor = maskTemplate(cursor);
            } else if (source.startsWith("/*", cursor)) {
                cursor = maskComment(cursor, "*/");
            } else if (source.startsWith("//", cursor)) {
                const newline = source.indexOf("\n", cursor + 2);
                const limit = newline === -1 ? source.length : newline;
                for (; cursor < limit; ++cursor) {
                    mask(cursor);
                }
            } else if (maskRegex && character === "/" && canStartRegex(source, start, cursor)) {
                const regexEnd = skipRegexLiteral(source, cursor);
                if (regexEnd > cursor + 1) {
                    for (; cursor < regexEnd; ++cursor) {
                        mask(cursor);
                    }
                } else {
                    ++cursor;
                }
            } else if (stopAtClosingBrace && character === "{") {
                ++braceDepth;
                ++cursor;
            } else if (stopAtClosingBrace && character === "}") {
                --braceDepth;
                ++cursor;
                if (braceDepth === 0) {
                    return cursor;
                }
            } else {
                ++cursor;
            }
        }
        return cursor;
    }

    scanCode(0);

    return output.join("");
}

/**
 * Parse without compiling, executing or changing a template. Offsets are
 * zero-based UTF-16 code units. Ends are exclusive, as in String.slice.
 *
 * @param {string} source - Template source
 * @param {object} [options] - Parser options
 * @param {boolean} [options.async=false] - Recognize async helper modifiers
 * @returns {object} Complete tags and an optional unresolved suffix
 */
export function parseTemplate(source, options = {}) {
    if (
        !isPlainObject(options) ||
        Object.keys(options).some((key) => key !== "async") ||
        (options.async !== undefined && typeof options.async !== "boolean")
    ) {
        throw new TypeError("Parser options accept only an optional boolean async setting.");
    }
    const { async = false } = options;
    const { tags, unclosedIndex, ambiguousIndex } = scanTemplateTags(source, async);
    const unresolved = unclosedIndex ?? ambiguousIndex;
    return {
        tags: tags.map((tag) => {
            const start = tag.innerStart + tag.bodyStart;
            const expression = tag.split.expression.trimEnd();
            return {
                kind: tag.kind,
                range: { start: tag.start, end: tag.end },
                bodyRange: { start, end: Math.max(start, tag.innerStart + tag.bodyEnd) },
                expressionRange: { start, end: start + expression.length },
                name: tag.name,
                selfClosing: tag.selfClosing,
                parentIndex: tag.parentIndex,
                matchingIndex: tag.matchingIndex,
                filters: tag.split.filters.map((filter) => ({
                    name: filter.name,
                    async: filter.async,
                    range: {
                        start: start + filter.index,
                        end: start + filter.index + filter.name.length,
                    },
                })),
            };
        }),
        ...(unresolved === undefined
            ? {}
            : {
                  unresolved: {
                      reason: unclosedIndex === undefined ? "ambiguous" : "unclosed",
                      range: { start: unresolved, end: source.length },
                  },
              }),
    };
}
