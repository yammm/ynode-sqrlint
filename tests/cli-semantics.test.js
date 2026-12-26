import assert from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

const cliPath = path.resolve(process.cwd(), "cli.js");

function runCli(args, { input, cwd } = {}) {
    return spawnSync(process.execPath, [cliPath, ...args], {
        cwd,
        encoding: "utf8",
        input,
    });
}

function withTempDir(callback) {
    const directory = mkdtempSync(path.join(tmpdir(), "sqrlint-cli-semantics-"));
    try {
        callback(directory);
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
}

test("check mode fails and prints source locations for semantic diagnostics", () => {
    withTempDir((directory) => {
        const file = path.join(directory, "assignment.sqrl");
        writeFileSync(file, "{{ it.value = 1 }}", "utf8");

        const result = runCli([file, "--no-color", "--no-diff"]);

        assert.strictEqual(result.status, 1);
        assert.strictEqual(result.stdout, "");
        assert.match(
            result.stderr,
            new RegExp(`${file.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}:1:4`, "u"),
        );
        assert.match(result.stderr, /\[no-output-assignment\]/u);
    });
});

test("JSON reports include structured diagnostics", () => {
    withTempDir((directory) => {
        const file = path.join(directory, "assignment.sqrl");
        writeFileSync(file, "{{ it.value = 1 }}", "utf8");

        const result = runCli([file, "--report", "json", "--no-diff"]);
        const payload = JSON.parse(result.stdout);

        assert.strictEqual(result.status, 1);
        assert.strictEqual(payload.success, false);
        assert.strictEqual(payload.lintErrors, 1);
        assert.strictEqual(payload.results[0].status, "lint-error");
        assert.deepStrictEqual(payload.results[0].diagnostics[0], {
            ruleId: "no-output-assignment",
            severity: "error",
            message:
                "Assignments and updates in output tags render their resulting value. Use an execution tag (`{{! ... }}`) for side effects.",
            index: 3,
            range: { start: 3, end: 15 },
            line: 1,
            column: 4,
            fixable: false,
        });
    });
});

test("fix mode writes safe formatting but still fails for unresolved diagnostics", () => {
    withTempDir((directory) => {
        const file = path.join(directory, "assignment.sqrl");
        writeFileSync(file, "{{it.value = 1}}", "utf8");

        const result = runCli([file, "--fix", "--no-color"]);

        assert.strictEqual(result.status, 1);
        assert.strictEqual(readFileSync(file, "utf8"), "{{ it.value = 1 }}");
        assert.match(result.stdout, /Formatted:/u);
        assert.match(result.stderr, /\[no-output-assignment\]/u);
        assert.match(result.stderr, /still have semantic errors/u);
    });
});

test("fix mode repairs top-level logical OR and exits cleanly", () => {
    withTempDir((directory) => {
        const file = path.join(directory, "fallback.sqrl");
        writeFileSync(file, '{{ it.value || "fallback" }}', "utf8");

        const check = runCli([file, "--no-color", "--no-diff"]);
        assert.strictEqual(check.status, 1);
        assert.match(check.stderr, /\[no-unparenthesized-logical-or\]/u);

        const fixed = runCli([file, "--fix", "--quiet"]);
        assert.strictEqual(fixed.status, 0);
        assert.strictEqual(readFileSync(file, "utf8"), '{{ (it.value || "fallback") }}');
    });
});

test("project configuration selects nullish fixes for files and stdin", () => {
    withTempDir((directory) => {
        const file = path.join(directory, "fallback.sqrl");
        writeFileSync(
            path.join(directory, ".sqrl-lintrc.json"),
            JSON.stringify({ logicalOrFix: "nullish" }),
            "utf8",
        );
        writeFileSync(file, '{{ it.value || "fallback" }}', "utf8");

        const fileResult = runCli([file, "--fix", "--quiet"], { cwd: directory });
        const stdinResult = runCli(["--stdin", "--fix", "--quiet"], {
            cwd: directory,
            input: '{{ it.other || "fallback" }}',
        });

        assert.strictEqual(fileResult.status, 0);
        assert.strictEqual(readFileSync(file, "utf8"), '{{ it.value ?? "fallback" }}');
        assert.strictEqual(stdinResult.status, 0);
        assert.strictEqual(stdinResult.stdout, '{{ it.other ?? "fallback" }}');
        assert.strictEqual(stdinResult.stderr, "");
    });
});

test("the CLI loads an implicit .sqrl-lintrc.json from its working directory", () => {
    withTempDir((directory) => {
        const file = path.join(directory, "execution.sqrl");
        writeFileSync(
            path.join(directory, ".sqrl-lintrc.json"),
            JSON.stringify({ forbidExecute: true }),
            "utf8",
        );
        writeFileSync(file, "{{! it.ready = true; }}", "utf8");

        const result = runCli([file, "--no-color"], { cwd: directory });

        assert.strictEqual(result.status, 1);
        assert.match(result.stderr, /\[no-execute-tag\]/u);
    });
});

test("--config loads a strict explicit configuration", () => {
    withTempDir((directory) => {
        const file = path.join(directory, "filter.sqrl");
        writeFileSync(
            path.join(directory, "policy.json"),
            JSON.stringify({ knownFilters: ["date"] }),
            "utf8",
        );
        writeFileSync(file, "{{ it.value | data }}", "utf8");

        const result = runCli([file, "--config", "policy.json", "--no-color"], { cwd: directory });

        assert.strictEqual(result.status, 1);
        assert.match(result.stderr, /Unknown Squirrelly filter `data`/u);
        assert.match(result.stderr, /Did you mean `date`/u);
    });
});

test("ordered overrides apply per file with exclusions and later precedence", () => {
    withTempDir((directory) => {
        mkdirSync(path.join(directory, "views", "client", "admin"), { recursive: true });
        mkdirSync(path.join(directory, "views", "client", "vendor"), { recursive: true });
        mkdirSync(path.join(directory, "views", "server"), { recursive: true });
        writeFileSync(
            path.join(directory, ".sqrl-lintrc.json"),
            JSON.stringify({
                overrides: [
                    {
                        files: "views/client/**/*.sqrl",
                        excludedFiles: "views/client/vendor/**",
                        options: { forbidSafe: true },
                    },
                    {
                        files: "views/client/admin/**/*.sqrl",
                        options: { forbidSafe: false, forbidExecute: true },
                    },
                ],
            }),
            "utf8",
        );
        writeFileSync(
            path.join(directory, "views", "client", "card.sqrl"),
            "{{ it.html | safe }}",
            "utf8",
        );
        writeFileSync(
            path.join(directory, "views", "client", "admin", "panel.sqrl"),
            "{{! it.ready = true; }}{{ it.html | safe }}",
            "utf8",
        );
        writeFileSync(
            path.join(directory, "views", "client", "vendor", "widget.sqrl"),
            "{{ it.html | safe }}",
            "utf8",
        );
        writeFileSync(
            path.join(directory, "views", "server", "page.sqrl"),
            "{{ it.html | safe }}",
            "utf8",
        );

        const result = runCli(["views/**/*.sqrl", "--report", "json", "--no-diff"], {
            cwd: directory,
        });
        const payload = JSON.parse(result.stdout);
        const resultFor = (relativePath) =>
            payload.results.find(({ file }) => file.endsWith(relativePath));

        assert.strictEqual(result.status, 1);
        assert.deepStrictEqual(
            resultFor(path.join("views", "client", "card.sqrl")).diagnostics.map(
                ({ ruleId }) => ruleId,
            ),
            ["no-safe-filter"],
        );
        assert.deepStrictEqual(
            resultFor(path.join("views", "client", "admin", "panel.sqrl")).diagnostics.map(
                ({ ruleId }) => ruleId,
            ),
            ["no-execute-tag"],
        );
        assert.strictEqual(
            resultFor(path.join("views", "client", "vendor", "widget.sqrl")).status,
            "unchanged",
        );
        assert.strictEqual(
            resultFor(path.join("views", "server", "page.sqrl")).status,
            "unchanged",
        );
    });
});

test("--stdin-filepath selects matching configuration overrides without an on-disk file", () => {
    withTempDir((directory) => {
        writeFileSync(
            path.join(directory, ".sqrl-lintrc.json"),
            JSON.stringify({
                overrides: [
                    {
                        files: "**/*",
                        options: { forbidSafe: true },
                    },
                ],
            }),
            "utf8",
        );
        const input = "{{ it.html | safe }}";
        const base = runCli(["--stdin", "--quiet"], { cwd: directory, input });
        const overridden = runCli(
            ["--stdin", "--stdin-filepath", "views/client/virtual.sqrl", "--report", "json"],
            { cwd: directory, input },
        );
        const payload = JSON.parse(overridden.stderr);

        assert.strictEqual(base.status, 0);
        assert.strictEqual(overridden.status, 1);
        assert.strictEqual(overridden.stdout, input);
        assert.strictEqual(payload.results[0].file, "views/client/virtual.sqrl");
        assert.strictEqual(payload.results[0].diagnostics[0].ruleId, "no-safe-filter");
    });
});

test("invalid and missing explicit configurations are operational errors", () => {
    withTempDir((directory) => {
        const file = path.join(directory, "clean.sqrl");
        writeFileSync(file, "{{ it.value }}", "utf8");
        writeFileSync(
            path.join(directory, "invalid.json"),
            JSON.stringify({ forbidExec: true }),
            "utf8",
        );

        const invalid = runCli([file, "--config", "invalid.json", "--no-color"], {
            cwd: directory,
        });
        assert.strictEqual(invalid.status, 2);
        assert.match(invalid.stderr, /unknown option "forbidExec"/u);

        const missing = runCli([file, "--config", "missing.json", "--no-color"], {
            cwd: directory,
        });
        assert.strictEqual(missing.status, 2);
        assert.match(missing.stderr, /missing\.json/u);
    });
});

test("configured optional-chain protection is applied in fix mode", () => {
    withTempDir((directory) => {
        const file = path.join(directory, "optional.sqrl");
        writeFileSync(
            path.join(directory, ".sqrl-lintrc.json"),
            JSON.stringify({ noImplicitNullOutput: true }),
            "utf8",
        );
        writeFileSync(file, "{{ it.user?.name }}", "utf8");

        const result = runCli([file, "--fix", "--quiet"], { cwd: directory });

        assert.strictEqual(result.status, 0);
        assert.strictEqual(readFileSync(file, "utf8"), '{{ it.user?.name ?? "" }}');
    });
});

test("stdin text mode preserves stdout and reports semantic diagnostics on stderr", () => {
    const input = "{{ it.value = 1 }}";
    const result = runCli(["--stdin", "--no-color"], { input });

    assert.strictEqual(result.status, 1);
    assert.strictEqual(result.stdout, input);
    assert.match(result.stderr, /<stdin>:1:4/u);
    assert.match(result.stderr, /\[no-output-assignment\]/u);
});

test("stdin fix mode returns safely repaired content with exit code zero", () => {
    const result = runCli(["--stdin", "--fix"], { input: '{{ it.value || "fallback" }}' });

    assert.strictEqual(result.status, 0);
    assert.strictEqual(result.stdout, '{{ (it.value || "fallback") }}');
    assert.strictEqual(result.stderr, "");
});

test("stdin JSON mode keeps structured diagnostics on stderr", () => {
    const input = "{{ it.value = 1 }}";
    const result = runCli(["--stdin", "--report", "json"], { input });
    const payload = JSON.parse(result.stderr);

    assert.strictEqual(result.status, 1);
    assert.strictEqual(result.stdout, input);
    assert.strictEqual(payload.results[0].status, "lint-error");
    assert.strictEqual(payload.results[0].diagnostics[0].ruleId, "no-output-assignment");
});

test("stdin and file JSON use the same status precedence for formatting plus diagnostics", () => {
    const result = runCli(["--stdin", "--report", "json"], { input: "{{it.value = 1}}" });
    const payload = JSON.parse(result.stderr);

    assert.strictEqual(result.status, 1);
    assert.strictEqual(payload.results[0].status, "needs-formatting");
    assert.strictEqual(payload.results[0].diagnostics[0].ruleId, "no-output-assignment");
});

test("file JSON results account for both clean and failing matched files", () => {
    withTempDir((directory) => {
        const clean = path.join(directory, "a-clean.sqrl");
        const failing = path.join(directory, "b-failing.sqrl");
        writeFileSync(clean, "{{ it.value }}", "utf8");
        writeFileSync(failing, "{{ it.value = 1 }}", "utf8");

        const result = runCli([path.join(directory, "*.sqrl"), "--report", "json", "--no-diff"]);
        const payload = JSON.parse(result.stdout);

        assert.strictEqual(result.status, 1);
        assert.strictEqual(payload.filesMatched, 2);
        assert.strictEqual(payload.results.length, 2);
        assert.deepStrictEqual(
            payload.results.map(({ file, status }) => [file, status]),
            [
                [clean, "unchanged"],
                [failing, "lint-error"],
            ],
        );
    });
});

test("warnings use the same levels, ranges and exit policy in files, stdin and SARIF", () => {
    withTempDir((cwd) => {
        const input = "{{it.x++}}";
        writeFileSync(path.join(cwd, "warn.sqrl"), input);
        writeFileSync(
            path.join(cwd, ".sqrlintrc.json"),
            JSON.stringify({
                rules: { formatting: "warn", "no-output-assignment": "warn" },
                overrides: [
                    {
                        files: "strict.sqrl",
                        options: { rules: { "no-output-assignment": "error" } },
                    },
                ],
            }),
        );
        for (const args of [["warn.sqrl"], ["--stdin", "--stdin-filepath", "warn.sqrl"]]) {
            const json = runCli([...args, "--report", "json"], { cwd, input });
            assert.strictEqual(json.status, 0, json.stderr);
            const payload = JSON.parse(args.includes("--stdin") ? json.stderr : json.stdout);
            assert.strictEqual(payload.success, true);
            assert.strictEqual(payload.lintErrors, 0);
            const [entry] = payload.results;
            assert.strictEqual(entry.status, "warning");
            assert.strictEqual(entry.formattingDiagnostic.severity, "warning");
            assert.strictEqual(entry.diagnostics[0].severity, "warning");
            assert.deepStrictEqual(entry.diagnostics[0].range, { start: 2, end: 8 });
        }
        const sarif = runCli(["warn.sqrl", "--report", "sarif"], { cwd });
        assert.strictEqual(sarif.status, 0);
        assert.deepStrictEqual(
            JSON.parse(sarif.stdout).runs[0].results.map((r) => r.level),
            ["warning", "warning"],
        );
        const strict = runCli(["--stdin", "--stdin-filepath", "strict.sqrl", "--report", "json"], {
            cwd,
            input,
        });
        assert.strictEqual(strict.status, 1);
        assert.strictEqual(
            JSON.parse(strict.stderr).results[0].formattingDiagnostic.severity,
            "warning",
        );
        const text = runCli(["warn.sqrl", "--no-color", "--no-diff"], { cwd });
        assert.strictEqual(text.status, 0);
        assert.match(text.stderr, /Warning: .*no-output-assignment/u);
        const fixed = runCli(["warn.sqrl", "--fix", "--report", "json"], { cwd });
        assert.strictEqual(fixed.status, 0);
        assert.strictEqual(JSON.parse(fixed.stdout).results[0].diagnostics[0].severity, "warning");
        assert.strictEqual(readFileSync(path.join(cwd, "warn.sqrl"), "utf8"), "{{ it.x++ }}");
    });
});

test("disabled fixes leave files intact and invalid overrides fail before writing", () => {
    withTempDir((cwd) => {
        const config = path.join(cwd, ".sqrl-lintrc.json");
        const file = path.join(cwd, "sample.sqrl");
        const input = "{{it.x || it.y}}";
        writeFileSync(file, input);
        writeFileSync(
            config,
            JSON.stringify({
                rules: { formatting: "off", "no-unparenthesized-logical-or": "off" },
            }),
        );
        const result = runCli(["sample.sqrl", "--fix", "--quiet"], { cwd });
        assert.strictEqual(result.status, 0);
        assert.strictEqual(readFileSync(file, "utf8"), input);
        writeFileSync(
            config,
            JSON.stringify({
                overrides: [
                    { files: "unmatched/**", options: { rules: { "invalid-rule": "warn" } } },
                ],
            }),
        );
        const invalid = runCli(["sample.sqrl", "--fix", "--report", "json"], { cwd });
        assert.strictEqual(invalid.status, 2);
        assert.match(JSON.parse(invalid.stdout).results[0].error, /invalid-rule/u);
        assert.strictEqual(readFileSync(file, "utf8"), input);
    });
});

test("project fixes report final offsets and leave unselected dependencies untouched", () => {
    withTempDir((cwd) => {
        const views = path.join(cwd, "views");
        mkdirSync(views);
        const base = '{{@include("page") /}}';
        writeFileSync(path.join(views, "base.sqrl"), base);
        const page = path.join(views, "page.sqrl");
        writeFileSync(
            page,
            '{{@extends("layout")}}{{@money() /}}{{/extends}}{{@include("absent") /}}',
        );
        writeFileSync(
            path.join(cwd, ".sqrlintrc.json"),
            JSON.stringify({
                project: {
                    root: "views",
                    knownHelpers: ["money"],
                    templates: { layout: "base.sqrl" },
                },
                overrides: [
                    {
                        files: ["views/page.sqrl"],
                        options: { rules: { "resolve-include": "warn" } },
                    },
                ],
            }),
        );
        const result = runCli(["views/page.sqrl", "--fix", "--report", "json"], { cwd });
        assert.equal(result.status, 1, result.stderr);
        const { results } = JSON.parse(result.stdout);
        assert.equal(results.length, 1);
        assert.equal(results[0].status, "fixed-with-errors");
        assert.deepEqual(
            results[0].diagnostics.map((d) => [d.ruleId, d.severity]),
            [
                ["circular-include", "error"],
                ["resolve-include", "warning"],
            ],
        );
        const fixed = readFileSync(page, "utf8");
        assert.equal(results[0].diagnostics[1].index, fixed.indexOf('"absent"'));
        assert.equal(readFileSync(path.join(views, "base.sqrl"), "utf8"), base);
        const sarif = runCli(["views/page.sqrl", "--report", "sarif"], { cwd });
        assert.equal(sarif.status, 1);
        assert.deepEqual(
            JSON.parse(sarif.stdout).runs[0].results.map((r) => r.ruleId),
            ["circular-include", "resolve-include"],
        );
    });
});
test("virtual stdin replaces disk contents in the graph and respects ignores and file overrides", () => {
    withTempDir((cwd) => {
        writeFileSync(path.join(cwd, "page.sqrl"), "");
        writeFileSync(path.join(cwd, "part.sqrl"), '{{@ include("page") /}}');
        writeFileSync(
            path.join(cwd, ".sqrlintrc.json"),
            JSON.stringify({
                project: {},
                knownHelpers: [],
                rules: { "circular-include": "warn" },
                overrides: [{ files: "page.sqrl", options: { knownHelpers: ["custom"] } }],
            }),
        );
        const input = '{{@ include("part") /}}{{@ custom() /}}';
        const args = ["--stdin", "--stdin-filepath", "page.sqrl", "--report", "json"];
        const result = runCli(args, { cwd, input });
        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.stdout, input);
        assert.equal(
            JSON.parse(result.stderr).results[0].diagnostics[0].ruleId,
            "circular-include",
        );
        const ignored = runCli([...args, "--ignore", "part.sqrl"], { cwd, input });
        assert.equal(ignored.status, 1);
        assert.equal(
            JSON.parse(ignored.stderr).results[0].diagnostics[0].ruleId,
            "resolve-include",
        );
        const anon = runCli(["--stdin", "--report", "json"], { cwd, input });
        assert.deepEqual(
            JSON.parse(anon.stderr).results[0].diagnostics.map((d) => d.ruleId),
            ["known-helper"],
        );
    });
});
test("invalid project policies fail before writes", () => {
    withTempDir((cwd) => {
        const file = path.join(cwd, "page.sqrl");
        writeFileSync(file, "{{it.x}}");
        for (const config of [
            { project: { include: ["../**"] } },
            { project: { templates: { a: "../x" } } },
            { knownHelpers: ["bad(name)"] },
            { project: { knownHelpers: ["custom", "custom"] } },
            { rules: { "resolve-extends": "warn" } },
        ]) {
            writeFileSync(path.join(cwd, ".sqrlintrc.json"), JSON.stringify(config));
            const result = runCli(["page.sqrl", "--fix"], { cwd });
            assert.equal(result.status, 2, result.stderr);
            assert.match(result.stderr, /Invalid sqrlint configuration/u);
            assert.equal(readFileSync(file, "utf8"), "{{it.x}}");
        }
    });
});

test("config-relative discovery limits the index and selected files still form a graph", () => {
    withTempDir((cwd) => {
        const dir = path.join(cwd, "config");
        mkdirSync(dir);
        mkdirSync(path.join(dir, "views"));
        const config = path.join(dir, ".sqrl-lintrc.json");
        writeFileSync(
            config,
            JSON.stringify({ project: { root: "views", include: "shared*.sqrl" } }),
        );
        for (const [name, source] of Object.entries({
            a: '{{@ include("b") /}}{{@ include("shared") /}}',
            b: '{{@ include("a") /}}',
            shared: "",
        })) {
            writeFileSync(path.join(dir, "views", name + ".sqrl"), source);
        }
        const args = ["--config", config, "--report", "json", "config/views/a.sqrl"];
        const single = runCli(args, { cwd });
        assert.equal(single.status, 1);
        assert.deepEqual(
            JSON.parse(single.stdout).results[0].diagnostics.map((d) => d.ruleId),
            ["resolve-include"],
        );
        const both = runCli([...args, "config/views/b.sqrl"], { cwd });
        assert.equal(both.status, 1);
        assert.deepEqual(
            JSON.parse(both.stdout).results.map((r) => r.diagnostics.map((d) => d.ruleId)),
            [["circular-include"], ["circular-include"]],
        );
    });
});

test("squirrellyify discovery links cycles without running application code and merges manual registrations", () => {
    withTempDir((cwd) => {
        const src = path.join(cwd, "src");
        mkdirSync(path.join(src, "layouts"), { recursive: true });
        writeFileSync(
            path.join(src, "views.js"),
            `
 import view from "@ynode/squirrellyify";
 import path from "node:path";
 import {writeFileSync} from "node:fs";
 writeFileSync("executed","unexpected");
 app.register(view,{partials:path.join(import.meta.dirname,"layouts"),sqrl:{helpers:{asset(){}},filters:{money(){}}}});
 `,
        );
        writeFileSync(path.join(src, "layouts", "base.sqrl"), '{{@ include("page") /}}');
        writeFileSync(path.join(src, "layouts", "external.sqrl"), '{{@ include("page") /}}');
        const config = path.join(cwd, ".sqrlintrc.json");
        writeFileSync(
            config,
            JSON.stringify({
                knownFilters: ["manual"],
                project: {
                    squirrellyify: true,
                    knownHelpers: ["custom"],
                    templates: { external: null },
                },
            }),
        );
        const input =
            '{{@ extends("base") }}{{@ include("external") /}}{{@ asset() /}}{{@ custom() /}}{{ it.value | money | manual }}{{@ typo() /}}{{/ extends }}';
        const args = ["--stdin", "--stdin-filepath", "src/layouts/page.sqrl", "--report", "json"];
        const result = runCli(args, { cwd, input });
        assert.equal(result.status, 1, result.stderr);
        const findings = JSON.parse(result.stderr).results[0].diagnostics;
        assert.deepEqual(
            findings.map((d) => d.ruleId),
            ["circular-include", "known-helper"],
        );
        assert.match(findings[1].message, /typo/u);
        assert.throws(() => readFileSync(path.join(cwd, "executed")), { code: "ENOENT" });
    });
});

test("invalid or ignored registration modules stop discovery before fixes", () => {
    withTempDir((cwd) => {
        const page = path.join(cwd, "page.sqrl");
        writeFileSync(page, "{{it.x}}");
        writeFileSync(
            path.join(cwd, "app.mjs"),
            'import render from "@ynode/squirrellyify";app.register(render,{});',
        );
        for (const value of [
            true,
            "../outside.js",
            { entry: "app.mjs", namespacedPartials: ["src/**/partials"] },
            "app.mjs",
        ]) {
            writeFileSync(
                path.join(cwd, ".sqrlintrc.json"),
                JSON.stringify({ project: { squirrellyify: value } }),
            );
            const result = runCli(["page.sqrl", "--fix", "--ignore", "app.mjs"], { cwd });
            assert.equal(result.status, 2, result.stderr);
            assert.match(result.stderr, /project\.squirrellyify/u);
            assert.equal(readFileSync(page, "utf8"), "{{it.x}}");
        }
        const valid = runCli(["page.sqrl", "--report", "json"], { cwd });
        assert.equal(valid.status, 1, valid.stderr);
        assert.equal(JSON.parse(valid.stdout).results[0].status, "needs-formatting");
    });
});

test("discovery requires registered names for filtered calls while file helpers use the index", () => {
    withTempDir((cwd) => {
        mkdirSync(path.join(cwd, "partials"));
        mkdirSync(path.join(cwd, "pages"));
        writeFileSync(
            path.join(cwd, "views.js"),
            'import plugin from "@ynode/squirrellyify";app.register(plugin,{templates:"pages",partials:[{dir:"partials",namespace:"ui"}]});',
        );
        writeFileSync(path.join(cwd, "partials/nav.sqrl"), "nav");
        writeFileSync(path.join(cwd, "pages/title.sqrl"), "title");
        writeFileSync(
            path.join(cwd, ".sqrlintrc.json"),
            JSON.stringify({
                project: {
                    squirrellyify: "views.js",
                    templates: { manual: "pages/title.sqrl", external: null },
                },
            }),
        );
        const input = [
            '{{@ include("ui/nav") | e /}}',
            '{{@ include("manual") /}}',
            '{{@ include("external") /}}',
            '{{@ includeFile("partials/nav") /}}',
            '{{@ extendsFile("pages/title") }}{{/ extendsFile }}',
            '{{@ include("partials/nav") | e /}}',
            '{{@ extends("pages/title") | safe }}{{/ extends }}',
        ].join("\n");
        const run = runCli(["--stdin", "--stdin-filepath", "page.sqrl", "--report", "json"], {
            cwd,
            input,
        });
        assert.equal(run.status, 1, run.stderr);
        assert.deepEqual(
            JSON.parse(run.stderr).results[0].diagnostics.map((d) => [d.ruleId, d.line]),
            [
                ["resolve-include", 6],
                ["resolve-extends", 7],
            ],
        );
    });
});
