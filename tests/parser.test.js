import assert from "node:assert/strict";
import test from "node:test";

import { lintContent, parseTemplate } from "@ynode/sqrlint";

test("parsed ranges slice the original UTF-16 input, including controls and filter arguments", () => {
    const source = '😀\r\n{{- it.x | async date("a|b") | e -}}';
    const {
        tags: [tag],
        unresolved,
    } = parseTemplate(source);
    const slice = ({ start, end }) => source.slice(start, end);
    assert.equal(unresolved, undefined);
    assert.equal(tag.range.start, 4);
    assert.equal(slice(tag.range), source.slice(4));
    assert.equal(slice(tag.bodyRange), 'it.x | async date("a|b") | e ');
    assert.equal(slice(tag.expressionRange), "it.x");
    assert.deepEqual(
        tag.filters.map((f) => [f.name, f.async, slice(f.range)]),
        [
            ["date", true, "date"],
            ["e", false, "e"],
        ],
    );
});

test("helper links and branch state stay scoped to the owning helper", () => {
    const source =
        "{{@ async if(it.a) }}{{# else }}{{@ if(it.b) }}{{@ part() /}}{{# elseif(it.c) }}{{/ if }}{{# elseif(it.d) }}{{/ if }}";
    const { tags } = parseTemplate(source, { async: true });
    assert.deepEqual(
        tags.map((t) => t.parentIndex),
        [undefined, 0, 0, 2, 2, 2, 0, 0],
    );
    assert.deepEqual(
        tags.map((t) => t.matchingIndex),
        [7, undefined, 5, undefined, undefined, 2, undefined, 0],
    );
    assert.equal(tags[0].name, "if");
    assert.equal(tags[3].selfClosing, true);
    assert.deepEqual(
        lintContent(source, { async: true, compile: false })
            .diagnostics.filter((d) => d.ruleId === "valid-elif")
            .map((d) => d.fixable),
        [true, false],
    );
    assert.equal(parseTemplate("{{@ if(true) }}{{/ each }}").tags[0].matchingIndex, undefined);
});

test("parsing keeps raw, execution and output tags distinct and stops at unresolved input", () => {
    const prefix = "{{! throw Error() }}{{* html }}{{{ raw }}}{{ value }}";
    for (const [suffix, reason] of [
        ["{{ unfinished", "unclosed"],
        ["{{/if}}/.test(x)}}", "ambiguous"],
    ]) {
        const result = parseTemplate(prefix + suffix);
        assert.deepEqual(
            result.tags.map((tag) => tag.kind),
            ["execute", "raw", "raw", "output"],
        );
        assert.deepEqual(result.unresolved, {
            reason,
            range: { start: prefix.length, end: prefix.length + suffix.length },
        });
    }
});

test("diagnostic ranges isolate original tokens before repairs and nested mutations", () => {
    for (const [source, id, text] of [
        ["😀{{x}}\r\n{{ it.a ? (it.b = 3) : 0 }}", "no-output-assignment", "it.b = 3"],
        ["{{ it.a || it.b | e }}", "no-unparenthesized-logical-or", "||"],
        ["{{ it.a ||= it.b }}", "no-unparenthesized-logical-or", "||="],
        ["{{@if(true)}}{{#else if(false)}}{{/if}}", "valid-elif", "else if"],
        ["{{ it.x | missing(1) }}", "known-filter", "missing"],
        ["{{* (JSON.stringify(it.x)) }}", "no-unsafe-raw-json", "JSON.stringify"],
        ["{{ it.x | 1 }}", "valid-filter", "| 1 "],
        ["{{@ if(true) }}{{# wrong }}{{/ if }}", "valid-native-branch", "wrong"],
        ["{{ (it.a++) + (it.b++) }}", "no-output-assignment", "it.a++"],
    ]) {
        const finding = lintContent(source, { knownFilters: [] }).diagnostics.find(
            (d) => d.ruleId === id,
        );
        assert.equal(finding.index, finding.range.start);
        assert.equal(source.slice(finding.range.start, finding.range.end), text, source);
    }
});

test("helper names retain Unicode, digits, punctuation and internal whitespace", () => {
    for (const name of ["café", "foo:bar", "123", "foo bar", "商品"]) {
        const block = "{{@ " + name + "(it.x) }}yes{{/ " + name + " }}";
        const { tags } = parseTemplate(block);
        assert.deepEqual(
            tags.map((t) => [t.name, t.matchingIndex]),
            [
                [name, 1],
                [name, 0],
            ],
        );
        const source = "😀{{@ async " + name + "() /}}";
        assert.deepEqual(
            lintContent(source, { async: true, knownHelpers: [name] }).diagnostics,
            [],
        );
        const [d] = lintContent(source, { async: true, knownHelpers: ["foo", "caf"] }).diagnostics;
        assert.equal(d.ruleId, "known-helper");
        assert.equal(source.slice(d.range.start, d.range.end), name);
    }
});

test("parser rejects unsupported configuration before scanning", () => {
    for (const opts of [null, [], { compile: false }, { async: "false" }]) {
        assert.throws(() => parseTemplate("", opts), TypeError);
    }
    assert.deepEqual(parseTemplate("", { async: undefined }), parseTemplate(""));
});
