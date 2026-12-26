import assert from "node:assert/strict";
import test from "node:test";

import { analyzeProject } from "@ynode/sqrlint";

test("distinguishes registered names, file lookup, external and dynamic targets", () => {
    const source = [
        '{{@ async include("header", it) /}}',
        '{{@ includeFile("header") /}}',
        '{{@ includeFile("/header") /}}',
        '{{@ extendsFile("../frame.sqrl") }}{{/ extendsFile }}',
        "{{@ include(\x60external\x60) /}}",
        "{{@ include(it.name) /}}",
        '{{@ include("prefix"+it.name) /}}',
        "{{@ include(\x60x${it.name}\x60) /}}",
        '{{ "include(123)" }}',
        "{{@ custom() /}}",
    ].join("\n");
    const result = analyzeProject(
        { "pages/page.sqrl": source, "pages/header.sqrl": "", "header.sqrl": "", "frame.sqrl": "" },
        {
            async: true,
            knownHelpers: ["custom"],
            templates: { header: "frame.sqrl", external: null },
        },
    ).at(-1);
    assert.deepEqual(
        result.references.map((ref) => ref.target),
        ["frame.sqrl", "pages/header.sqrl", "header.sqrl", "frame.sqrl", null],
    );
    assert.deepEqual(result.diagnostics, []);
});
test("missing targets have exact ranges, configurable severity and no repairs", () => {
    const source = '😀\r\n{{@ include("mis\\x73ing", it) /}}{{@ extends("layout") }}{{/ extends }}';
    const [result] = analyzeProject(
        { "page.sqrl": source },
        { rules: { "resolve-include": "warn" } },
    );
    assert.deepEqual(
        result.diagnostics.map((d) => [d.ruleId, d.severity, d.fixable]),
        [
            ["resolve-include", "warning", false],
            ["resolve-extends", "error", false],
        ],
    );
    assert.equal(result.references[0].specifier, "missing");
    const d = result.diagnostics[0];
    assert.equal(source.slice(d.range.start, d.range.end), '"mis\\x73ing"');
    assert.deepEqual([d.line, d.column], [2, 13]);
    assert.deepEqual(
        analyzeProject(
            { "page.sqrl": source },
            { rules: { "resolve-include": "off", "resolve-extends": "off" } },
        )[0].diagnostics,
        [],
    );
});
test("reports each edge in a mixed cycle and self loops, excluding shared dependencies and callers", () => {
    const files = {
        "a.sqrl": '{{@ extends("base") }}{{/ extends }}{{@ include("leaf") /}}',
        "b.sqrl": '{{@ includeFile("c") /}}',
        "c.sqrl": '{{@ include("a") /}}{{@ include("leaf") /}}',
        "d.sqrl": '{{@ include("c") /}}{{@ include("leaf") /}}',
        "leaf.sqrl": "",
        "self.sqrl": '{{@ include("self") /}}',
    };
    for (const level of ["warn", "error", "off"]) {
        const results = analyzeProject(files, {
            templates: { base: "b.sqrl" },
            rules: { "circular-include": level },
        });
        assert.deepEqual(
            results.flatMap((r) => r.diagnostics.map((d) => [r.file, d.ruleId, d.severity])),
            level === "off"
                ? []
                : ["a", "b", "c", "self"].map((n) => [
                      n + ".sqrl",
                      "circular-include",
                      level === "warn" ? "warning" : "error",
                  ]),
        );
    }
});
test("project paths cannot escape or collide", () => {
    assert.throws(() => analyzeProject({ a: "", "./a": "" }), /Duplicate/u);
    assert.throws(() => analyzeProject({ "../a": "" }), /inside/u);
    assert.throws(() => analyzeProject({}, { templates: { foo: "/a" } }), /relative/u);
});
test("long dependency chains are stack safe", () => {
    const files = {};
    for (let i = 0; i < 12000; i++) {
        files[i + ".sqrl"] = '{{@ include("' + (i + 1) + '") /}}';
    }
    files["12000.sqrl"] = "";
    assert.ok(analyzeProject(files, { compile: false }).every((r) => !r.diagnostics.length));
});

test("filtered helpers retain literal ranges, missing targets and cycle edges", () => {
    const source =
        '😀{{@ async include("a|b", it) | e /}}{{@ extends("base") | safe }}body{{/ extends }}{{@ includeFile("self") | e /}}{{@ include(it.name) | e /}}';
    const [result] = analyzeProject({ "self.sqrl": source }, { async: true });
    assert.deepEqual(
        result.references.map(({ range }) => source.slice(range.start, range.end)),
        ['"a|b"', '"base"', '"self"'],
    );
    assert.deepEqual(
        result.diagnostics.map((d) => d.ruleId),
        ["resolve-include", "resolve-extends", "circular-include"],
    );
});
