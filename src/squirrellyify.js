import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { parse } from "acorn";

function keyOf(prop) {
    if (prop.type !== "Property") {
        return undefined;
    }
    return prop.computed
        ? prop.key.type === "Literal"
            ? prop.key.value
            : undefined
        : (prop.key.name ?? prop.key.value);
}

// A deliberately narrow reader for registration modules. Bindings are AST
// nodes, never imported values. Opaque expressions produce no inferred names.
function registration(source, file, root) {
    const ast = parse(source, { sourceType: "module", ecmaVersion: "latest" });
    const calls = [];
    function visit(node, scope) {
        if (!node?.type) {
            return;
        }
        if (node.type === "BlockStatement" || node.params) {
            scope = new Map(scope);
            for (const param of node.params ?? []) {
                scope.delete(param.name);
            }
        }
        if (node.type === "ImportDeclaration") {
            for (const spec of node.specifiers) {
                scope.set(spec.local.name, {
                    module: node.source.value,
                    member: spec.imported?.name ?? "default",
                });
            }
        }
        if (node.type === "VariableDeclaration") {
            for (const item of node.declarations) {
                scope.set(item.id.name, node.kind === "const" ? item.init : undefined);
            }
        }
        if (
            node.type === "CallExpression" &&
            node.callee.type === "MemberExpression" &&
            !node.callee.computed &&
            node.callee.property.name === "register" &&
            node.arguments[0]?.type === "Identifier"
        ) {
            const plugin = scope.get(node.arguments[0].name);
            if (plugin?.module === "@ynode/squirrellyify" && plugin.member === "default") {
                calls.push({ options: node.arguments[1], scope: new Map(scope) });
            }
        }
        for (const child of Object.values(node)) {
            if (Array.isArray(child)) {
                for (const item of child) {
                    visit(item, scope);
                }
            } else if (child?.type) {
                visit(child, scope);
            }
        }
    }
    visit(ast, new Map());
    if (calls.length !== 1) {
        throw new Error(
            "Expected one @ynode/squirrellyify default import registered with .register().",
        );
    }
    const { scope, options } = calls[0];
    function resolve(node) {
        const seen = new Set();
        while (node?.type === "Identifier" && !seen.has(node)) {
            seen.add(node);
            node = scope.get(node.name);
        }
        return node;
    }
    function properties(node) {
        const obj = resolve(node);
        return new Map(
            (obj?.properties ?? [])
                .map((prop) => [keyOf(prop), prop.value])
                .filter(([key]) => typeof key === "string"),
        );
    }
    if (resolve(options)?.type !== "ObjectExpression") {
        throw new Error("Expected a static squirrellyify options object.");
    }
    const opts = properties(options);
    const sqrl = properties(opts.get("sqrl"));
    const url = pathToFileURL(file).href;
    let remaining = 10000;
    function read(expr, locals = new Map(), depth = 0) {
        if (--remaining < 0) {
            throw new Error("Registration expressions are too complex.");
        }
        if (depth > 24) {
            return undefined;
        }
        if (expr?.type === "Identifier" && locals.has(expr.name)) {
            return locals.get(expr.name);
        }
        const node = resolve(expr);
        if (!node) {
            return undefined;
        }
        if (node.type === "Literal") {
            return node.value;
        }
        if (node.type === "TemplateLiteral" && !node.expressions.length) {
            return node.quasis[0].value.cooked;
        }
        if (
            node.type === "MemberExpression" &&
            !node.computed &&
            node.object.type === "MetaProperty" &&
            node.object.meta.name === "import"
        ) {
            return { url, dirname: path.dirname(file), filename: file }[node.property.name];
        }
        if (!["CallExpression", "NewExpression"].includes(node.type)) {
            return undefined;
        }
        const callee = node.callee;
        const target = resolve(callee.type === "MemberExpression" ? callee.object : callee);
        if (!target && !(node.type === "NewExpression" && callee.name === "URL")) {
            return undefined;
        }
        const args = node.arguments.map((arg) => read(arg, locals, depth + 1));
        if (
            !args.every((arg) => typeof arg === "string") ||
            args.reduce((size, arg) => size + arg.length, 0) > 32768
        ) {
            return undefined;
        }
        if (node.type === "NewExpression" && callee.name === "URL" && args[1] === url) {
            return new URL(args[0], url).href;
        }
        if (
            target?.type === "ArrowFunctionExpression" &&
            target.params.length === 1 &&
            args.length === 1 &&
            !locals.size
        ) {
            return read(target.body, new Map([[target.params[0].name, args[0]]]), depth + 1);
        }
        const member =
            callee.type === "MemberExpression" && !callee.computed
                ? callee.property.name
                : target?.member;
        if (["node:path", "path"].includes(target?.module)) {
            if (member === "dirname" && args.length === 1) {
                return path.dirname(args[0]);
            }
            if (member === "join") {
                return path.join(...args);
            }
            if (member === "resolve") {
                return path.resolve(root, ...args);
            }
        }
        if (
            ["node:url", "url"].includes(target?.module) &&
            member === "fileURLToPath" &&
            args.length === 1
        ) {
            return fileURLToPath(args[0]);
        }
        return undefined;
    }
    const partials = resolve(opts.get("partials"));
    const entries = partials?.type === "ArrayExpression" ? partials.elements : [partials];
    const dirs = [];
    for (const entry of entries) {
        const props = properties(entry);
        const dir = read(props.get("dir") ?? entry);
        const setting = props.get("namespace") ?? opts.get("partialsNamespace");
        const namespace = read(setting);
        if (setting && typeof namespace !== "string" && typeof namespace !== "boolean") {
            continue;
        }
        if (typeof dir === "string" && dir) {
            const absolute = path.resolve(root, dir);
            const prefix =
                namespace === true
                    ? path.basename(absolute)
                    : typeof namespace === "string"
                      ? namespace.replaceAll("\\", "/").replace(/^\/+|\/+$/gu, "")
                      : "";
            dirs.push({ absolute, prefix });
        }
    }
    const extension = opts.has("defaultExtension") ? read(opts.get("defaultExtension")) : "sqrl";
    const recursive = opts.has("partialsRecursive") ? read(opts.get("partialsRecursive")) : true;
    if (typeof recursive !== "boolean") {
        throw new Error("Expected a static partialsRecursive value.");
    }
    if (typeof extension !== "string" || !extension.replace(/^\.+/u, "")) {
        throw new Error("Invalid defaultExtension.");
    }
    return {
        dirs,
        extension: "." + extension.replace(/^\.+/u, ""),
        recursive,
        helpers: [...properties(sqrl.get("helpers")).keys()],
        filters: [...properties(sqrl.get("filters")).keys()],
    };
}

// Only already-indexed paths can supply aliases. No path in the application
// source is ever used to open a file or enumerate an additional directory.
export function discoverRegistrations(source, settings, root, files) {
    const { dirs, extension, recursive, helpers, filters } = registration(
        source,
        path.resolve(root, settings.entry),
        root,
    );
    const templates = new Map();
    for (const { absolute, prefix } of dirs) {
        const base = path.relative(root, absolute);
        if (base === ".." || base.startsWith(".." + path.sep) || path.isAbsolute(base)) {
            continue;
        }
        const start = base ? base.split(path.sep).join("/") + "/" : "";
        for (const file of files) {
            if (!file.startsWith(start) || !file.endsWith(extension)) {
                continue;
            }
            const name = file.slice(start.length, -extension.length);
            if (!recursive && name.includes("/")) {
                continue;
            }
            templates.set(prefix ? prefix + "/" + name : name, file);
        }
    }
    // Dynamic namespace patterns are explicit additions, evaluated in one
    // pass per pattern even when the project has thousands of domains.
    for (const pattern of settings.namespacedPartials) {
        const segments = pattern.split("/");
        const slot = segments.indexOf("*");
        for (const file of files) {
            if (!file.endsWith(extension)) {
                continue;
            }
            const parts = file.split("/");
            if (
                parts.length <= segments.length ||
                (!recursive && parts.length !== segments.length + 1) ||
                !segments.every((part, i) => i === slot || part === parts[i])
            ) {
                continue;
            }
            const name = parts.slice(segments.length).join("/").slice(0, -extension.length);
            templates.set(parts[slot] + "/" + name, file);
        }
    }
    return { helpers, filters, templates: Object.fromEntries(templates) };
}
