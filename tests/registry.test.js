import assert from "node:assert/strict";
import test from "node:test";

import { analyzeProject, lintContent, resolveRules, ruleRegistry, rules } from "@ynode/sqrlint";

test("registry metadata is immutable and resolved levels are detached", () => {
    assert.ok(Array.isArray(rules));
    assert.ok(Object.isFrozen(ruleRegistry));
    for (const [id, rule] of Object.entries(ruleRegistry)) {
        assert.ok(Object.isFrozen(rule));
        assert.ok(rule.description);
        assert.equal(resolveRules()[id], rule.defaultSeverity);
    }
    const levels = resolveRules({ extends: ["strict"] });
    assert.equal(levels["no-execute-tag"], "error");
    assert.equal(levels["no-implicit-null-output"], "warn");
    levels.formatting = "off";
    assert.equal(resolveRules().formatting, "error");
    assert.deepEqual(resolveRules({ extends: ["strict", "legacy"] }), resolveRules());
    assert.equal(
        resolveRules({ forbidSafe: true, rules: { "no-safe-filter": "warn" } })["no-safe-filter"],
        "warn",
    );
});

test("disabled rules do not perform repairs, including legacy opt-ins", () => {
    for (const [id, input] of [
        ["formatting", "{{it.x}}"],
        ["valid-elif", "{{@ if(false) }}a{{# elseif(true) }}b{{/ if }}"],
        ["no-implicit-null-output", "{{ it.user?.name }}"],
        ["no-unparenthesized-logical-or", "{{ it.a || it.b }}"],
        ["no-ambiguous-leading-prefix", "{{ /foo/.test(it.x) }}"],
    ]) {
        const result = lintContent(input, { noImplicitNullOutput: true, rules: { [id]: "off" } });
        assert.equal(result.content, input, id);
        assert.ok(!result.diagnostics.some((d) => d.ruleId === id));
        assert.equal(result.formattingDiagnostic, undefined);
    }
    const spaced = lintContent("{{it.x || it.y}}", { extends: ["format"] });
    assert.equal(spaced.content, "{{ it.x || it.y }}");
    assert.deepEqual(spaced.diagnostics, []);
    assert.equal(spaced.formattingDiagnostic.severity, "error");
});

test("rule options and warning severity remain independent of formatting", () => {
    const id = "no-unparenthesized-logical-or";
    const result = lintContent("{{ it.x || it.y }}", {
        rules: { [id]: ["warn", { strategy: "nullish" }] },
    });
    assert.equal(result.content, "{{ it.x ?? it.y }}");
    assert.equal(result.diagnostics[0].severity, "warning");
    assert.equal(result.formattingDiagnostic, undefined);
    const mixed = lintContent("{{ it.x || it.y }}\n{{z}}", { rules: { [id]: "warn" } });
    assert.equal(mixed.formattingDiagnostic.line, 2);
    assert.equal(mixed.formattingDiagnostic.column, 3);
    assert.equal(mixed.formattingDiagnostic.severity, "error");
    const guarded = lintContent("{{it.x || }}", { rules: { "valid-squirrelly-syntax": "off" } });
    assert.equal(guarded.changed, false);
    assert.equal(guarded.diagnostics[0].fixable, false);
    assert.equal(guarded.formattingDiagnostic, undefined);
});

test("all semantic rules respect severity and suppression", () => {
    const samples = {
        "no-ambiguous-leading-prefix": "{{ ! it.x }}",
        "no-implicit-null-output": "{{ it.user?.name }}",
        "no-output-assignment": "{{ it.x++ }}",
        "no-execute-tag": "{{! it.x++; }}",
        "no-unparenthesized-logical-or": "{{ it.x || it.y }}",
        "no-safe-filter": "{{ it.x | safe }}",
        "no-unsafe-raw-json": "{{* JSON.stringify(it.x) }}",
        "known-helper": "{{@ missing() /}}",
        "known-filter": "{{ it.x | missing }}",
        "valid-async-syntax": "{{ it.x | async date }}",
        "valid-elif": "{{# elseif(true) }}",
        "valid-filter": "{{ it.x | 1 }}",
        "valid-native-branch": "{{# else }}",
        "valid-squirrelly-syntax": "{{ unfinished",
    };
    assert.deepEqual(
        [
            ...Object.keys(samples),
            "formatting",
            "resolve-include",
            "resolve-extends",
            "circular-include",
        ].sort(),
        Object.keys(ruleRegistry).sort(),
    );
    for (const [id, input] of Object.entries(samples)) {
        for (const level of ["warn", "error", "off"]) {
            const result = lintContent(input, { rules: { [id]: level } });
            assert.equal(
                result.diagnostics.find((d) => d.ruleId === id)?.severity,
                level === "off" ? undefined : level === "warn" ? "warning" : "error",
                id,
            );
        }
    }
});

test("invalid rule and preset settings fail consistently", () => {
    for (const options of [
        { extends: ["missing"] },
        { extends: [] },
        { rules: null },
        { rules: [] },
        { rules: { constructor: "error" } },
        { rules: { formatting: "warning" } },
        { rules: { "no-unparenthesized-logical-or": ["error", { strategy: "unknown" }] } },
    ]) {
        assert.throws(() => lintContent("", options), TypeError);
        assert.throws(() => resolveRules(options), TypeError);
    }
});

test("known helpers include native blocks, file helpers and custom async calls", () => {
    const source =
        '{{@if(it.x)}}{{@currency() /}}{{#else}}{{@includeFile("x") /}}{{/if}}\r\n😀{{@ async currncy() /}}';
    const findings = (options) =>
        lintContent(source, { compile: false, async: true, ...options }).diagnostics.filter(
            (d) => d.ruleId === "known-helper",
        );
    assert.deepEqual(findings({}), []);
    const [finding, ...extra] = findings({ knownHelpers: ["currency"] });
    assert.deepEqual(extra, []);
    assert.match(finding.message, /currency/u);
    assert.equal(source.slice(finding.range.start, finding.range.end), "currncy");
    assert.equal(finding.line, 2);
    assert.equal(finding.fixable, false);
});

test("public APIs validate the same options even for an empty project", () => {
    for (const invalid of [
        null,
        [],
        { typo: true },
        { knownHelpers: "helper" },
        { knownFilters: ["date", "date"] },
        { unsafeRawFilters: [null] },
        { compile: "false" },
        { async: 1 },
        { logicalOrFix: "invalid" },
        { extends: [] },
        { rules: { typo: "error" } },
    ]) {
        for (const call of [
            (opts) => lintContent("", opts),
            resolveRules,
            (opts) => analyzeProject({}, opts),
            (opts) => analyzeProject({ "one.sqrl": "" }, opts),
        ]) {
            assert.throws(() => call(invalid), TypeError);
        }
    }
    const valid = Object.freeze({
        compile: undefined,
        knownHelpers: undefined,
        knownFilters: undefined,
    });
    assert.deepEqual(resolveRules(valid), resolveRules());
    assert.deepEqual(analyzeProject({}, valid), []);
    assert.deepEqual(lintContent("", valid), lintContent(""));
    assert.throws(() => analyzeProject([]), TypeError);
    for (const templates of [null, [], new Map(), { page: "../page.sqrl" }]) {
        assert.throws(() => analyzeProject({}, { templates }), TypeError);
    }
    assert.deepEqual(analyzeProject(Object.create(null), { templates: Object.create(null) }), []);
});
