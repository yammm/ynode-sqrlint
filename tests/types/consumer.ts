import {
    analyzeProject,
    DEFAULT_LINT_OPTIONS,
    lintContent,
    parseTemplate,
    resolveRules,
    ruleRegistry,
    rules,
    type LintDiagnostic,
    type LintRule,
} from "@ynode/sqrlint";
import metadata from "@ynode/sqrlint/package.json" with { type: "json" };
import { languages, options, parsers, printers } from "@ynode/sqrlint/prettier";

const result = lintContent("Hello {{ it.name }}", {
    compile: false,
    logicalOrFix: "parenthesize",
});
const diagnostics: readonly LintDiagnostic[] = result.diagnostics;
const immutableRules: readonly LintRule[] = rules;
const firstRule = rules[0];

if (firstRule) {
    firstRule.pattern.test(" it.name ");
    // @ts-expect-error Public rules are immutable.
    firstRule.name = "changed";
}

// @ts-expect-error Public rules are immutable.
rules.push({ name: "unsafe", pattern: /.*/u, replacement: "" });

void [DEFAULT_LINT_OPTIONS, diagnostics, immutableRules, languages, options, parsers, printers];
metadata.name satisfies string;

lintContent("{{ it. }}", { compile: undefined, knownFilters: undefined });
const parsed = parseTemplate("{{ it.name }}");
parsed.tags[0]?.range.end satisfies number | undefined;
parsed.tags[0]?.filters[0]?.name satisfies string | undefined;
result.diagnostics[0]?.range.start satisfies number | undefined;
resolveRules({
    extends: ["strict"],
    rules: { "no-unparenthesized-logical-or": ["warn", { strategy: "nullish" }] },
}).formatting satisfies "off" | "warn" | "error";
ruleRegistry["no-safe-filter"].description satisfies string;
result.formattingDiagnostic?.severity satisfies "warning" | "error" | undefined;
// @ts-expect-error Unknown rule identifiers are rejected.
lintContent("", { rules: { "unknown-rule": "warn" } });
// @ts-expect-error Only logical OR accepts a strategy.
lintContent("", { rules: { "valid-elif": ["warn", { strategy: "nullish" }] } });

analyzeProject(
    { "a.sqrl": "" },
    {
        knownHelpers: ["custom"],
        templates: { external: null },
        rules: { "circular-include": "warn" },
    },
)[0]?.references[0]?.target satisfies string | null | undefined;
