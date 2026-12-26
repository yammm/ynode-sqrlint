import {
    DEFAULT_LINT_OPTIONS,
    lintContent,
    parseTemplate,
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
