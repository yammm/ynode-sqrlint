import { readFile } from "node:fs/promises";
import path from "node:path";

import picomatch from "picomatch";

import { validateRules } from "./registry.js";

/** Default configuration filename searched for in the working directory. */
export const CONFIG_FILENAME = ".sqrlintrc.json";
const LEGACY_CONFIG_FILENAME = ".sqrl-lintrc.json";

const DEFAULT_UNSAFE_RAW_FILTERS = Object.freeze([]);
const DEFAULT_OVERRIDES = Object.freeze([]);

/**
 * Default lint options. Array values and the containing object are immutable;
 * {@link loadLintOptions} returns independent copies for callers to extend.
 */
export const DEFAULT_LINT_OPTIONS = Object.freeze({
    compile: true,
    async: false,
    logicalOrFix: "parenthesize",
    unsafeRawFilters: DEFAULT_UNSAFE_RAW_FILTERS,
    noImplicitNullOutput: false,
    forbidExecute: false,
    forbidSafe: false,
});

const SUPPORTED_KEYS = new Set([
    "rules",
    "extends",
    "compile",
    "async",
    "logicalOrFix",
    "knownHelpers",
    "knownFilters",
    "unsafeRawFilters",
    "noImplicitNullOutput",
    "forbidExecute",
    "forbidSafe",
    "project",
    "overrides",
]);

const LINT_OPTION_KEYS = new Set(
    [...SUPPORTED_KEYS].filter((key) => key !== "overrides" && key !== "project"),
);
const OVERRIDE_KEYS = new Set(["files", "excludedFiles", "options"]);

const BOOLEAN_KEYS = ["compile", "async", "noImplicitNullOutput", "forbidExecute", "forbidSafe"];
const FILTER_LIST_KEYS = ["knownFilters", "unsafeRawFilters"];
const LOGICAL_OR_FIX_VALUES = new Set(["parenthesize", "nullish"]);

/**
 * A resolved set of linter options.
 *
 * @typedef {Record<string, unknown>} LintOptions
 */

/**
 * A path-matched partial override applied to the base lint options.
 *
 * @typedef {object} LintOverride
 * @property {string[]} files - Working-directory-relative glob patterns.
 * @property {string[]} [excludedFiles] - Glob patterns excluded from the override.
 * @property {LintOptions} options - Partial options applied when the override matches.
 */

/**
 * Loaded base options and their ordered path overrides.
 *
 * @typedef {object} LintConfiguration
 * @property {object} [project] - Template discovery settings.
 * @property {LintOptions} options - Resolved base options.
 * @property {LintOverride[]} [overrides] - Ordered path-specific overrides.
 * @property {string} [path] - Absolute source configuration path when one was loaded.
 */

/**
 * Resolves effective lint options for one file path.
 *
 * @callback LintOptionsResolver
 * @param {string} filePath - File path to resolve relative to the configured working directory.
 * @returns {LintOptions} Detached effective options for the file.
 */

/**
 * Creates an error that identifies the configuration file being loaded.
 *
 * @param {string} configFilePath - Absolute configuration file path.
 * @param {string} message - Validation or parsing failure description.
 * @param {unknown} [cause] - Optional originating error.
 * @returns {Error} A contextual configuration error.
 */
function configError(configFilePath, message, cause) {
    if (configFilePath === undefined) {
        return new TypeError(message, { cause });
    }
    return new Error(`Invalid sqrlint configuration at ${configFilePath}: ${message}`, { cause });
}

/**
 * Returns whether a parsed JSON value is a plain object.
 *
 * @param {unknown} value - Parsed JSON value.
 * @returns {boolean} Whether the value is a plain object.
 */
export function isPlainObject(value) {
    return (
        value !== null &&
        typeof value === "object" &&
        !Array.isArray(value) &&
        [Object.prototype, null].includes(Object.getPrototypeOf(value))
    );
}

/**
 * Validates and copies a configured list of filter or helper names.
 *
 * @param {Record<string, unknown>} config - Parsed configuration object.
 * @param {string} key - Configuration property name.
 * @param {string} configFilePath - Absolute configuration file path.
 * @returns {string[] | undefined} A detached name list when configured.
 */
function readNameList(config, key, configFilePath) {
    if (!Object.hasOwn(config, key)) {
        return undefined;
    }

    const value = config[key];
    if (!Array.isArray(value)) {
        throw configError(configFilePath, `"${key}" must be an array of non-empty strings.`);
    }

    const kind = key === "knownHelpers" ? "helper" : "filter";
    const names = [];
    const seen = new Set();
    for (const [index, name] of value.entries()) {
        if (typeof name !== "string" || name.trim().length === 0) {
            throw configError(configFilePath, `"${key}[${index}]" must be a non-empty string.`);
        }
        if (name !== name.trim()) {
            throw configError(
                configFilePath,
                `"${key}[${index}]" must not contain surrounding whitespace.`,
            );
        }
        const invalid =
            kind === "helper"
                ? /[()|\r\n]|=>|\}\}/u.test(name)
                : !/^[A-Za-z_$][\w$.-]*$/u.test(name);
        if (invalid) {
            throw configError(
                configFilePath,
                `"${key}[${index}]" must be a valid Squirrelly ${kind} name.`,
            );
        }
        if (seen.has(name)) {
            throw configError(
                configFilePath,
                `"${key}" contains duplicate ${kind} name "${name}".`,
            );
        }
        seen.add(name);
        names.push(name);
    }

    return names;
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
    const key = path.posix.normalize(file);
    if (key === "." || key === ".." || key.startsWith("../") || key.endsWith("/")) {
        throw new TypeError("Expected a file inside the project root: " + file);
    }
    return key;
}

export function validateTemplates(templates) {
    if (!isPlainObject(templates)) {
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

function discoverySettings(value) {
    if (value === undefined || value === false) {
        return undefined;
    }
    const options = value === true ? {} : typeof value === "string" ? { entry: value } : value;
    if (
        !options ||
        typeof options !== "object" ||
        Array.isArray(options) ||
        Object.keys(options).some((key) => !["entry", "namespacedPartials"].includes(key))
    ) {
        throw new TypeError("Expected a boolean, module path or discovery options.");
    }
    const { entry = "src/views.js", namespacedPartials = [] } = options;
    if (
        !Array.isArray(namespacedPartials) ||
        namespacedPartials.some(
            (pattern) =>
                typeof pattern !== "string" ||
                pattern.split("/").filter((part) => part === "*").length !== 1 ||
                pattern
                    .split("/")
                    .some(
                        (part) =>
                            !part ||
                            part === "." ||
                            part === ".." ||
                            (part !== "*" && part.includes("*")),
                    ),
        )
    ) {
        throw new TypeError("namespacedPartials requires directory patterns with one * segment.");
    }
    return { entry: projectPath(entry), namespacedPartials: namespacedPartials.map(projectPath) };
}

function readProject(value, configFilePath) {
    if (!isPlainObject(value)) {
        throw configError(configFilePath, "project must be an object.");
    }
    for (const name of Object.keys(value)) {
        if (!["root", "include", "templates", "knownHelpers", "squirrellyify"].includes(name)) {
            throw configError(configFilePath, "Unknown project option: " + name);
        }
    }
    let squirrellyify;
    try {
        squirrellyify = discoverySettings(value.squirrellyify);
    } catch (error) {
        throw configError(configFilePath, "project.squirrellyify: " + error.message, error);
    }
    const { root = ".", include = ["**/*.sqrl"], templates = {} } = value;
    if (typeof root !== "string" || !root.trim() || root.includes("\0")) {
        throw configError(configFilePath, "project.root must be a non-empty directory path.");
    }
    const patterns = typeof include === "string" ? [include] : include;
    if (
        !Array.isArray(patterns) ||
        !patterns.length ||
        patterns.some(
            (pattern) =>
                typeof pattern !== "string" ||
                !pattern.trim() ||
                pattern.includes("\\") ||
                pattern.split("/").includes("..") ||
                /^(?:[!/]|[A-Za-z]:)/u.test(pattern),
        )
    ) {
        throw configError(
            configFilePath,
            "project.include must contain positive root-relative glob patterns.",
        );
    }
    try {
        return {
            squirrellyify,
            root: path.resolve(path.dirname(configFilePath), root),
            include: patterns,
            templates: validateTemplates(templates),
        };
    } catch (error) {
        throw configError(configFilePath, "project.templates: " + error.message, error);
    }
}

/**
 * Strictly validates a parsed configuration and applies defaults.
 *
 * @param {unknown} parsed - Parsed JSON configuration.
 * @param {string} configFilePath - Absolute configuration file path.
 * @returns {LintOptions} Validated lint options.
 */
function validateLintOptions(parsed, configFilePath, { context = "configuration" } = {}) {
    if (!isPlainObject(parsed)) {
        throw configError(configFilePath, `${context} must be an object.`);
    }

    for (const key of Object.keys(parsed)) {
        if (!LINT_OPTION_KEYS.has(key)) {
            throw configError(configFilePath, `${context} contains unknown option "${key}".`);
        }
    }

    try {
        validateRules(parsed);
    } catch (error) {
        throw configError(configFilePath, context + " " + error.message, error);
    }
    for (const key of BOOLEAN_KEYS) {
        if (Object.hasOwn(parsed, key) && typeof parsed[key] !== "boolean") {
            throw configError(configFilePath, `"${key}" must be a boolean.`);
        }
    }

    if (
        Object.hasOwn(parsed, "logicalOrFix") &&
        (typeof parsed.logicalOrFix !== "string" || !LOGICAL_OR_FIX_VALUES.has(parsed.logicalOrFix))
    ) {
        throw configError(
            configFilePath,
            '"logicalOrFix" must be either "parenthesize" or "nullish".',
        );
    }

    const knownHelpers = readNameList(parsed, "knownHelpers", configFilePath);
    const knownFilters = readNameList(parsed, FILTER_LIST_KEYS[0], configFilePath);
    const unsafeRawFilters = readNameList(parsed, FILTER_LIST_KEYS[1], configFilePath);
    const options = {
        ...(parsed.rules ? { rules: structuredClone(parsed.rules) } : {}),
        ...(parsed.extends ? { extends: [...parsed.extends] } : {}),
        compile: parsed.compile ?? DEFAULT_LINT_OPTIONS.compile,
        async: parsed.async ?? DEFAULT_LINT_OPTIONS.async,
        logicalOrFix: parsed.logicalOrFix ?? DEFAULT_LINT_OPTIONS.logicalOrFix,
        unsafeRawFilters: unsafeRawFilters ?? [...DEFAULT_LINT_OPTIONS.unsafeRawFilters],
        noImplicitNullOutput:
            parsed.noImplicitNullOutput ?? DEFAULT_LINT_OPTIONS.noImplicitNullOutput,
        forbidExecute: parsed.forbidExecute ?? DEFAULT_LINT_OPTIONS.forbidExecute,
        forbidSafe: parsed.forbidSafe ?? DEFAULT_LINT_OPTIONS.forbidSafe,
    };

    if (knownHelpers !== undefined) {
        options.knownHelpers = knownHelpers;
    }
    if (knownFilters !== undefined) {
        options.knownFilters = knownFilters;
    }

    return options;
}

// Public JS callers can explicitly pass undefined for optional fields.
// Keep the CLI's key, type, list and rule validation at the API boundary.
export function apiOptions(input, { project = false } = {}) {
    if (!isPlainObject(input)) {
        throw new TypeError("Options must be a plain object.");
    }
    const parsed = Object.fromEntries(
        Object.entries(input).filter(
            ([key, value]) => value !== undefined || !LINT_OPTION_KEYS.has(key),
        ),
    );
    let templates;
    if (project) {
        templates = validateTemplates(parsed.templates === undefined ? {} : parsed.templates);
        delete parsed.templates;
    }
    const options = validateLintOptions(parsed, undefined, { context: "options" });
    return project ? { ...options, templates } : options;
}

/**
 * Validates and copies one override glob field.
 *
 * Config patterns always use forward slashes and are evaluated relative to the
 * CLI working directory. Negation belongs in `excludedFiles`, which keeps
 * ordered override precedence unambiguous.
 *
 * @param {Record<string, unknown>} override - Parsed override entry.
 * @param {"files"|"excludedFiles"} key - Override property to read.
 * @param {string} configFilePath - Absolute configuration file path.
 * @param {number} overrideIndex - Zero-based override index.
 * @param {boolean} required - Whether at least one pattern is required.
 * @returns {string[]} Detached glob pattern list.
 */
function readOverridePatterns(override, key, configFilePath, overrideIndex, required) {
    if (!Object.hasOwn(override, key)) {
        if (required) {
            throw configError(configFilePath, `"overrides[${overrideIndex}].${key}" is required.`);
        }
        return [];
    }

    const raw = override[key];
    const patterns = typeof raw === "string" ? [raw] : raw;
    if (!Array.isArray(patterns) || (required && patterns.length === 0)) {
        throw configError(
            configFilePath,
            `"overrides[${overrideIndex}].${key}" must be ${required ? "a non-empty string or array of strings" : "a string or array of strings"}.`,
        );
    }

    return patterns.map((pattern, patternIndex) => {
        const label = `overrides[${overrideIndex}].${key}[${patternIndex}]`;
        if (typeof pattern !== "string" || pattern.length === 0) {
            throw configError(configFilePath, `"${label}" must be a non-empty string.`);
        }
        if (pattern !== pattern.trim()) {
            throw configError(
                configFilePath,
                `"${label}" must not contain surrounding whitespace.`,
            );
        }
        if (pattern.startsWith("!")) {
            throw configError(
                configFilePath,
                `"${label}" must not be negated; use "excludedFiles" instead.`,
            );
        }
        if (pattern.includes("\\")) {
            throw configError(
                configFilePath,
                `"${label}" must use forward slashes as path separators.`,
            );
        }
        if (path.posix.isAbsolute(pattern) || path.win32.isAbsolute(pattern)) {
            throw configError(
                configFilePath,
                `"${label}" must be relative to the lint working directory.`,
            );
        }
        try {
            picomatch.makeRe(pattern);
        } catch (error) {
            throw configError(
                configFilePath,
                `"${label}" is not a valid glob pattern (${error.message}).`,
                error,
            );
        }
        return pattern;
    });
}

/**
 * Validates ordered per-glob lint option overrides.
 *
 * @param {unknown} rawOverrides - Parsed `overrides` value.
 * @param {string} configFilePath - Absolute configuration file path.
 * @returns {LintOverride[]} Validated overrides.
 */
function validateOverrides(rawOverrides, configFilePath) {
    if (rawOverrides === undefined) {
        return [];
    }
    if (!Array.isArray(rawOverrides)) {
        throw configError(configFilePath, '"overrides" must be an array.');
    }

    return rawOverrides.map((override, overrideIndex) => {
        if (!isPlainObject(override)) {
            throw configError(configFilePath, `"overrides[${overrideIndex}]" must be an object.`);
        }
        for (const key of Object.keys(override)) {
            if (!OVERRIDE_KEYS.has(key)) {
                throw configError(
                    configFilePath,
                    `"overrides[${overrideIndex}]" contains unknown property "${key}".`,
                );
            }
        }

        const files = readOverridePatterns(override, "files", configFilePath, overrideIndex, true);
        const excludedFiles = readOverridePatterns(
            override,
            "excludedFiles",
            configFilePath,
            overrideIndex,
            false,
        );
        if (!Object.hasOwn(override, "options")) {
            throw configError(configFilePath, `"overrides[${overrideIndex}].options" is required.`);
        }
        const options = validateLintOptions(override.options, configFilePath, {
            context: `"overrides[${overrideIndex}].options"`,
        });

        // Override entries are partial. Remove defaults for keys the entry did
        // not explicitly provide so base settings and earlier matches survive.
        for (const key of LINT_OPTION_KEYS) {
            if (!Object.hasOwn(override.options, key)) {
                delete options[key];
            }
        }

        return { files, excludedFiles, options };
    });
}

/**
 * Strictly validates a parsed configuration and applies base defaults.
 *
 * @param {unknown} parsed - Parsed JSON configuration.
 * @param {string} configFilePath - Absolute configuration file path.
 * @returns {LintConfiguration} Validated configuration.
 */
function validateConfig(parsed, configFilePath) {
    if (!isPlainObject(parsed)) {
        throw configError(configFilePath, "the top-level JSON value must be an object.");
    }
    for (const key of Object.keys(parsed)) {
        if (!SUPPORTED_KEYS.has(key)) {
            throw configError(configFilePath, `unknown option "${key}".`);
        }
    }

    const baseInput = Object.fromEntries(
        Object.entries(parsed).filter(([key]) => LINT_OPTION_KEYS.has(key)),
    );
    const project =
        parsed.project === undefined ? undefined : readProject(parsed.project, configFilePath);
    if (project && parsed.project.knownHelpers !== undefined) {
        if (baseInput.knownHelpers !== undefined) {
            throw configError(
                configFilePath,
                "Define knownHelpers once at the top level or in project.",
            );
        }
        baseInput.knownHelpers = parsed.project.knownHelpers;
    }
    const options = validateLintOptions(baseInput, configFilePath);
    const overrides = validateOverrides(parsed.overrides, configFilePath);
    if (
        !project &&
        [options, ...overrides.map((o) => o.options)].some((layer) =>
            ["resolve-include", "resolve-extends", "circular-include"].some((id) =>
                ["error", "warn"].includes(layer.rules?.[id]),
            ),
        )
    ) {
        throw configError(configFilePath, "Dependency rules require a project object.");
    }
    return {
        ...(project ? { project } : {}),
        options,
        overrides,
    };
}

/**
 * Creates a per-path lint option resolver. Override globs are matched against a
 * forward-slash, working-directory-relative path. Matching entries are applied
 * in declaration order, so later entries deterministically win.
 *
 * @param {LintConfiguration} config - Loaded lint configuration.
 * @param {object} [settings] - Resolver settings.
 * @param {string} [settings.cwd=process.cwd()] - Base directory for file paths and override globs.
 * @returns {LintOptionsResolver} Per-file option resolver.
 */
export function createLintOptionsResolver(config, { cwd = process.cwd() } = {}) {
    const resolvedCwd = path.resolve(cwd);
    const preparedOverrides = (config.overrides ?? DEFAULT_OVERRIDES).map((override) => ({
        options: override.options,
        matches: picomatch(override.files, { dot: true }),
        excluded:
            override.excludedFiles?.length > 0
                ? picomatch(override.excludedFiles, { dot: true })
                : () => false,
    }));

    return (filePath) => {
        const absolutePath = path.resolve(resolvedCwd, filePath);
        const relativePath = path.relative(resolvedCwd, absolutePath).split(path.sep).join("/");
        const outsideCwd = relativePath === ".." || relativePath.startsWith("../");
        const options = {
            ...config.options,
            ...(config.options.rules ? { rules: structuredClone(config.options.rules) } : {}),
            ...(config.options.extends ? { extends: [...config.options.extends] } : {}),
            unsafeRawFilters: [...(config.options.unsafeRawFilters ?? [])],
            ...(config.options.knownHelpers === undefined
                ? {}
                : { knownHelpers: [...config.options.knownHelpers] }),
            ...(config.options.knownFilters === undefined
                ? {}
                : { knownFilters: [...config.options.knownFilters] }),
        };

        if (outsideCwd) {
            return options;
        }
        for (const override of preparedOverrides) {
            if (!override.matches(relativePath) || override.excluded(relativePath)) {
                continue;
            }
            const { rules, extends: names, ...other } = override.options;
            Object.assign(options, other);
            if (rules) {
                options.rules = { ...options.rules, ...structuredClone(rules) };
            }
            if (names) {
                options.extends = [...names];
            }
            if (override.options.unsafeRawFilters !== undefined) {
                options.unsafeRawFilters = [...override.options.unsafeRawFilters];
            }
            if (override.options.knownHelpers !== undefined) {
                options.knownHelpers = [...override.options.knownHelpers];
            }
            if (override.options.knownFilters !== undefined) {
                options.knownFilters = [...override.options.knownFilters];
            }
        }
        return options;
    };
}

/**
 * Loads lint options from an explicit JSON file or the preferred or legacy file in
 * the working directory. A missing conventional file is not an error.
 *
 * @param {object} [settings] - Configuration lookup settings.
 * @param {string} [settings.configPath] - Explicit configuration path, relative to `cwd` when needed.
 * @param {string} [settings.cwd=process.cwd()] - Directory used for implicit lookup and relative paths.
 * @returns {Promise<LintConfiguration>} Loaded options, ordered overrides, and source path.
 */
export async function loadLintOptions({ configPath, cwd = process.cwd() } = {}) {
    const candidates =
        configPath === undefined ? [CONFIG_FILENAME, LEGACY_CONFIG_FILENAME] : [configPath];
    for (const filename of candidates) {
        const configFilePath = path.resolve(cwd, filename);
        let source;
        try {
            source = await readFile(configFilePath, "utf8");
        } catch (error) {
            if (configPath === undefined && error?.code === "ENOENT") {
                continue;
            }
            throw configError(configFilePath, `could not read file (${error.message}).`, error);
        }

        let parsed;
        try {
            parsed = JSON.parse(source);
        } catch (error) {
            throw configError(configFilePath, `invalid JSON (${error.message}).`, error);
        }

        const config = validateConfig(parsed, configFilePath);
        return {
            ...config,
            path: configFilePath,
        };
    }

    return {
        options: {
            ...DEFAULT_LINT_OPTIONS,
            unsafeRawFilters: [...DEFAULT_LINT_OPTIONS.unsafeRawFilters],
        },
        overrides: [],
        path: undefined,
    };
}
