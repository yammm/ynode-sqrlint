/** Built-in diagnostics and their default levels before project options. */
export const ruleRegistry = Object.freeze({
    "resolve-include": Object.freeze({
        description: "Resolve static includes in the project.",
        defaultSeverity: "error",
    }),
    "resolve-extends": Object.freeze({
        description: "Resolve static layouts in the project.",
        defaultSeverity: "error",
    }),
    "circular-include": Object.freeze({
        description: "Detect circular includes and layout dependencies.",
        defaultSeverity: "error",
    }),
    formatting: Object.freeze({
        description: "Template formatting differs from the canonical output.",
        defaultSeverity: "error",
    }),
    "known-helper": Object.freeze({
        description: "Require helper calls to use built-in or registered names.",
        defaultSeverity: "off",
    }),
    "known-filter": Object.freeze({
        description: "Require filters to appear in the configured project registry.",
        defaultSeverity: "off",
    }),
    "no-ambiguous-leading-prefix": Object.freeze({
        description: "Reject ambiguous Squirrelly tag prefixes.",
        defaultSeverity: "error",
    }),
    "no-execute-tag": Object.freeze({
        description: "Disallow execution tags on restricted template surfaces.",
        defaultSeverity: "off",
    }),
    "no-implicit-null-output": Object.freeze({
        description: "Require an explicit fallback for optional-chain output.",
        defaultSeverity: "off",
    }),
    "no-output-assignment": Object.freeze({
        description: "Disallow assignments and updates in output tags.",
        defaultSeverity: "error",
    }),
    "no-safe-filter": Object.freeze({
        description: "Disallow the safe filter on restricted template surfaces.",
        defaultSeverity: "off",
    }),
    "no-unparenthesized-logical-or": Object.freeze({
        description: "Protect logical OR from Squirrelly filter parsing.",
        defaultSeverity: "error",
    }),
    "no-unsafe-raw-json": Object.freeze({
        description: "Disallow unsafe raw JSON serialization.",
        defaultSeverity: "error",
    }),
    "valid-async-syntax": Object.freeze({
        description: "Require consistent Squirrelly async markers and mode.",
        defaultSeverity: "error",
    }),
    "valid-elif": Object.freeze({
        description: "Require Squirrelly's supported elif spelling.",
        defaultSeverity: "error",
    }),
    "valid-filter": Object.freeze({
        description: "Require well-formed Squirrelly filter segments.",
        defaultSeverity: "error",
    }),
    "valid-native-branch": Object.freeze({
        description: "Require valid native helper branch ordering.",
        defaultSeverity: "error",
    }),
    "valid-squirrelly-syntax": Object.freeze({
        description: "Require a template that the Squirrelly engine can parse.",
        defaultSeverity: "error",
    }),
});

const defaultLevels = Object.fromEntries(
    Object.entries(ruleRegistry).map(([id, rule]) => [id, rule.defaultSeverity]),
);
const presets = {
    recommended: defaultLevels,
    legacy: defaultLevels,
    strict: {
        ...defaultLevels,
        "no-execute-tag": "error",
        "no-safe-filter": "error",
        "no-implicit-null-output": "warn",
    },
    format: Object.fromEntries(
        Object.keys(ruleRegistry).map((id) => [id, id === "formatting" ? "error" : "off"]),
    ),
};
const levels = new Set(["off", "warn", "error"]);
const orRule = "no-unparenthesized-logical-or";

/**
 * Validate both programmatic settings and every config layer, including
 * overrides that don't happen to match any file in this invocation.
 *
 * @param {object} options - Partial lint options
 * @returns {void}
 */
export function validateRules(options) {
    const names = options.extends;
    if (
        names !== undefined &&
        (!Array.isArray(names) ||
            names.length === 0 ||
            !names.every((name) => typeof name === "string" && Object.hasOwn(presets, name)))
    ) {
        throw new TypeError(
            '"extends" must be a non-empty array of preset names (recommended, legacy, strict, format).',
        );
    }
    const rules = options.rules;
    if (rules === undefined) {
        return;
    }
    if (
        !rules ||
        typeof rules !== "object" ||
        Array.isArray(rules) ||
        ![Object.prototype, null].includes(Object.getPrototypeOf(rules))
    ) {
        throw new TypeError('"rules" must be an object.');
    }
    for (const [id, value] of Object.entries(rules)) {
        if (!Object.hasOwn(ruleRegistry, id)) {
            throw new TypeError("Unknown rule: " + id);
        }
        if (levels.has(value)) {
            continue;
        }
        if (id === orRule && Array.isArray(value) && value.length === 2 && levels.has(value[0])) {
            const settings = value[1];
            if (
                settings &&
                typeof settings === "object" &&
                Object.keys(settings).length === 1 &&
                Object.hasOwn(settings, "strategy") &&
                ["nullish", "parenthesize"].includes(settings.strategy)
            ) {
                continue;
            }
        }
        throw new TypeError("Invalid setting for " + id + ". Use off, warn or error.");
    }
}

/**
 * Resolve preset defaults, legacy opt-ins and explicit rule settings.
 * @param {object} [options] - Lint options
 * @returns {Record<string,string>} Independent effective severity map
 */
export function resolveRules(options = {}) {
    validateRules(options);
    const result = { ...defaultLevels };
    for (const name of options.extends ?? []) {
        Object.assign(result, presets[name]);
    }
    for (const [id, enabled] of [
        ["no-execute-tag", options.forbidExecute],
        ["no-safe-filter", options.forbidSafe],
        ["no-implicit-null-output", options.noImplicitNullOutput],
        ["known-helper", options.knownHelpers !== undefined],
        ["known-filter", options.knownFilters !== undefined],
    ]) {
        if (enabled) {
            result[id] = "error";
        }
    }
    for (const [id, value] of Object.entries(options.rules ?? {})) {
        result[id] = Array.isArray(value) ? value[0] : value;
    }
    return result;
}

/**
 * Apply the registry to existing rule-specific inputs without modifying callers.
 * @param {object} options - Normalized lint options
 * @returns {object} Prepared options with enabled checks and severity levels
 */
export function configureRules(options) {
    const severity = resolveRules(options);
    const orSetting = options.rules?.[orRule];
    return {
        ...options,
        severity,
        logicalOrFix: Array.isArray(orSetting) ? orSetting[1].strategy : options.logicalOrFix,
        forbidExecute: severity["no-execute-tag"] !== "off",
        forbidSafe: severity["no-safe-filter"] !== "off",
        noImplicitNullOutput: severity["no-implicit-null-output"] !== "off",
        knownHelpers: severity["known-helper"] === "off" ? undefined : (options.knownHelpers ?? []),
        knownFilters: severity["known-filter"] === "off" ? undefined : (options.knownFilters ?? []),
    };
}
