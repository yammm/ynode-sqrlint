import { posix } from "node:path";

import { parseExpressionAt } from "acorn";

import { processTemplate } from "./engine.js";
import { scanTemplateTags } from "./parser.js";
import { resolveRules } from "./registry.js";
import { assignLocations } from "./safety.js";

const dependencyHelpers = new Set(["include", "extends", "includeFile", "extendsFile"]);

// Parse the arguments as a call to a placeholder since "extends" is reserved.
// Keep the expression aligned with the original offsets after the helper name.
function literalArgument(tag) {
    const offset = tag.nameStart + tag.name.length - 1;
    const expression = "f" + tag.body.slice(offset + 1 - tag.innerStart - tag.bodyStart);
    let call;
    try {
        call = parseExpressionAt(expression, 0, {
            ecmaVersion: "latest",
            allowAwaitOutsideFunction: true,
        });
    } catch {
        return undefined;
    }
    if (
        call.type !== "CallExpression" ||
        call.callee.type !== "Identifier" ||
        call.callee.name !== "f"
    ) {
        return undefined;
    }
    const arg = call.arguments[0];
    const specifier =
        arg?.type === "TemplateLiteral" && !arg.expressions.length
            ? arg.quasis[0].value.cooked
            : arg?.value;
    if (typeof specifier !== "string") {
        return undefined;
    }
    const range = { start: offset + arg.start, end: offset + arg.end };
    return { helper: tag.name, specifier, range, index: range.start };
}

export function collectReferences(source, scan) {
    const references = [];
    for (const tag of scan.tags) {
        if (tag.kind === "helper" && dependencyHelpers.has(tag.name)) {
            const ref = literalArgument(tag);
            if (ref) {
                references.push(ref);
            }
        }
    }
    assignLocations(source, references);
    return references;
}

export function projectPath(file) {
    if (
        typeof file !== "string" ||
        !file ||
        file.includes("\\") ||
        file.includes("\0") ||
        /^(?:\/|[A-Za-z]:)/u.test(file)
    ) {
        throw new TypeError("Expected a relative template path: " + file);
    }
    const key = posix.normalize(file);
    if (key === "." || key === ".." || key.startsWith("../") || key.endsWith("/")) {
        throw new TypeError("Expected a file inside the project root: " + file);
    }
    return key;
}

function resolveTarget(file, ref, files, templates) {
    const { specifier, helper } = ref;
    const fileHelper = helper.endsWith("File");
    if (!fileHelper && Object.hasOwn(templates, specifier)) {
        const alias = templates[specifier];
        return alias === null || files.has(alias) ? alias : undefined;
    }
    if (!specifier) {
        return undefined;
    }
    const rooted = specifier.startsWith("/");
    const name = specifier.replace(/^\/+/u, "");
    const bases = rooted
        ? ["."]
        : fileHelper
          ? [posix.dirname(file), "."]
          : /^\.\.?\//u.test(name)
            ? [posix.dirname(file)]
            : ["."];
    for (const base of bases) {
        const key = posix.join(base, name);
        if (!fileHelper && files.has(key)) {
            return key;
        }
        const candidate = fileHelper && posix.extname(name) ? key : key + ".sqrl";
        if (files.has(candidate)) {
            return candidate;
        }
    }
    return undefined;
}

// Iterative Kosaraju traversal. A directed edge participates in a cycle
// exactly when its endpoints share a strongly connected component.
function components(graph) {
    const reverse = new Map();
    for (const file of graph.keys()) {
        reverse.set(file, []);
    }
    for (const [file, refs] of graph) {
        for (const ref of refs) {
            reverse.get(ref.target)?.push(file);
        }
    }
    const visited = new Set();
    const order = [];
    for (const root of graph.keys()) {
        if (visited.has(root)) {
            continue;
        }
        visited.add(root);
        const stack = [{ file: root, next: 0 }];
        while (stack.length) {
            const frame = stack.at(-1);
            const ref = graph.get(frame.file)[frame.next++];
            if (!ref) {
                order.push(stack.pop().file);
            } else if (ref.target && !visited.has(ref.target)) {
                visited.add(ref.target);
                stack.push({ file: ref.target, next: 0 });
            }
        }
    }
    const labels = new Map();
    for (const root of order.reverse()) {
        if (labels.has(root)) {
            continue;
        }
        const stack = [root];
        labels.set(root, root);
        while (stack.length) {
            for (const file of reverse.get(stack.pop())) {
                if (!labels.has(file)) {
                    labels.set(file, root);
                    stack.push(file);
                }
            }
        }
    }
    return labels;
}

export function validateTemplates(templates) {
    if (!templates || typeof templates !== "object" || Array.isArray(templates)) {
        throw new TypeError(
            "templates must be a map of registered names to project paths or null.",
        );
    }
    return Object.fromEntries(
        Object.entries(templates).map(([name, file]) => [
            name,
            file === null ? null : projectPath(file),
        ]),
    );
}

export function linkProject(graph, templates = {}) {
    const aliases = validateTemplates(templates);
    for (const [file, refs] of graph) {
        for (const ref of refs) {
            ref.target = resolveTarget(file, ref, graph, aliases);
        }
    }
    const labels = components(graph);
    return function check(file, options) {
        const levels = resolveRules(options);
        const diagnostics = [];
        for (const ref of graph.get(file) ?? []) {
            const { helper, specifier, target, index, range, line, column } = ref;
            let ruleId;
            let message;
            if (target === undefined) {
                ruleId = helper.startsWith("extends") ? "resolve-extends" : "resolve-include";
                message =
                    "Cannot resolve " +
                    helper +
                    " template " +
                    JSON.stringify(specifier) +
                    " in this project.";
            } else if (target !== null && labels.get(file) === labels.get(target)) {
                ruleId = "circular-include";
                message =
                    "Circular template dependency from " +
                    JSON.stringify(file) +
                    " to " +
                    JSON.stringify(target) +
                    ".";
            } else {
                continue;
            }
            if (levels[ruleId] !== "off") {
                diagnostics.push({
                    ruleId,
                    message,
                    index,
                    range,
                    line,
                    column,
                    fixable: false,
                    severity: levels[ruleId] === "warn" ? "warning" : "error",
                });
            }
        }
        return diagnostics;
    };
}

/**
 * Lint a closed set of virtual templates without accessing the filesystem.
 * @param {Record<string,string>} files - Root-relative template paths and source text
 * @param {object} [options] - Lint options and registered template aliases
 * @returns {object[]} Lint results and static references in path order
 */
export function analyzeProject(files, options = {}) {
    const graph = new Map();
    const results = [];
    for (const path of Object.keys(files)) {
        const file = projectPath(path);
        if (graph.has(file)) {
            throw new TypeError("Duplicate template path: " + file);
        }
        const source = files[path];
        if (typeof source !== "string") {
            throw new TypeError("Expected template text for " + file);
        }
        const scanResult = scanTemplateTags(source, options.async);
        const references = collectReferences(source, scanResult);
        graph.set(file, references);
        results.push({
            file,
            references,
            ...processTemplate(source, options, { repairBranches: true, scanResult }),
        });
    }
    const check = linkProject(graph, options.templates);
    for (const result of results) {
        result.diagnostics.push(...check(result.file, options));
        result.diagnostics.sort((a, b) => a.index - b.index);
    }
    return results.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
}
