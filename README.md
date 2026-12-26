# @ynode/sqrlint

Copyright (c) 2026 Michael Welter <me@mikinho.com>

[![npm version](https://img.shields.io/npm/v/@ynode/sqrlint.svg)](https://www.npmjs.com/package/@ynode/sqrlint) [![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

A dedicated linter and formatter for Squirrelly (`.sqrl`) templates, built specifically for the `@ynode` Fastify ecosystem. It combines a tag-aware formatter with Squirrelly engine validation and targeted semantic rules based on real template failures. Surrounding HTML, CSS, and JavaScript remain untouched.

## Features

- **Strict Formatting:** Enforces consistent spacing for helpers (`{{@`, `{{#`), base brackets (`{{`, `}}`), raw outputs (`{{*`), whitespace controls, execution tags (`{{!`), and block closures (`{{/`).
- **Semantic Guardrails:** Catches bare logical OR expressions, dead `elseif` spellings, output assignments, unsafe JSON rendering, invalid native branches, malformed templates, and optional project policies.
- **Engine Validation:** Compiles each finalized template with Squirrelly so malformed JavaScript, comments, and helper structure fail during linting instead of at request time.
- **Actionable Diagnostics:** Emits stable rule IDs with one-based line and column locations in text, JSON, and SARIF 2.1.0 reports.
- **Read-Only Checks:** Fails CI with exit code `1` for error-level findings. Warnings remain visible without failing CI.
- **Quality of Life:** Automatically ignores `node_modules` by default and presents beautiful, colorized error logs and success reports.
- **Automatic repairs:** `--fix` applies formatting and supported repairs, including corrections to misspelled conditional branches.
- **Fast-Glob Powered:** Built-in `fast-glob` processing natively supports arbitrary inclusion and exclusion targeting.

## Node.js support

Version 2 requires Node.js 22.13.0 or later. The supported release lines are 22.x from 22.13.0, 24.x and 26.x. CI targets 22.13.0, 24.0.0 and 26.0.0. The installed-package checks use the minimum version on Ubuntu and Windows. Support for future majors starts when they join the CI matrix.

## Installation

```bash
npm install -D @ynode/sqrlint
```

### Migrating from `@ynode/sqrl-lint`

Replace the old dependency to avoid two packages installing the same executable.

```bash
npm uninstall @ynode/sqrl-lint
npm install -D @ynode/sqrlint
```

Change imports to `@ynode/sqrlint` and the Prettier plugin to `@ynode/sqrlint/prettier`. Existing scripts can still use `sqrl-lint` as an alias for `sqrlint`. Existing `.sqrl-lintrc.json` files still work. Rename yours to `.sqrlintrc.json` when convenient. If you filter SARIF by tool name, use `@ynode/sqrlint` for new reports.

## Migrating from 1.x to 2.0

### Upgrade the runtime and compare checks

1. Upgrade development machines, editors and CI runners to [Node.js 22.13.0 or later](#nodejs-support). Projects still on Node.js 20 should stay on sqrlint 1.x until their runtime upgrade.
2. Save a check-mode report using your current version. After installing v2, rerun the same glob from the same directory. Compare the findings before using `--fix`.
3. Keep your existing `sqrlint` or `sqrl-lint` scripts. The preferred configuration is `.sqrlintrc.json`. The CLI reads `.sqrl-lintrc.json` only if the preferred file is absent. Keep a single file to avoid accidentally hiding settings.

```bash
npx sqrlint "src/**/*.sqrl" --report json --no-diff
npm install --save-dev @ynode/sqrlint@^2
npx sqrlint "src/**/*.sqrl" --report json --no-diff
```

Existing single-file checks remain the default. To make the 1.x rule defaults explicit, add `"extends": ["legacy"]` to your config. This preset controls rule levels only. The v2 runtime, option validation and report schema still apply. Explicit `rules` settings override presets and existing opt-ins. Matching file overrides merge rules by ID. See [rule configuration](#rule-configuration).

### Update integrations

| Consumer | Action |
| --- | --- |
| CI scripts | Use the [exit code](#exit-codes) or JSON `success` for pass/fail. A file can have status `warning` and still pass. A glob matching no files exits with code 2. |
| JSON and SARIF | Read semantic findings from `diagnostics` and the optional spacing finding from `formattingDiagnostic`. In JSON, use `source.slice(range.start, range.end)`. SARIF exposes `charOffset` and `charLength`. Both count UTF-16 code units. After a fix, use the updated source for remaining findings. |
| TypeScript | Update diagnostic fixtures to include `range`. Use the exported `RuleId` union and handle both `"error"` and `"warning"` severities. Configuration uses `"warn"` for warnings. |
| JavaScript | Pass only supported options to each API. Invalid options throw `TypeError`, even when `analyzeProject` receives an empty file map. Keep CLI-only settings such as `overrides` and `project` out of `lintContent`. |
| Prettier | Keep `@ynode/sqrlint/prettier` and your existing `sqrlLogicalOrFix` setting. Run the CLI separately for project checks. |

### Enable project checks when ready

For a standalone Squirrelly app with templates in `src/views`, start with an explicit layout alias and your custom helper names. Set the cycle rule to a warning while reviewing intentional recursion.

```json
{
    "knownHelpers": ["currency"],
    "project": {
        "root": "src/views",
        "templates": { "base": "layouts/main.sqrl", "remoteNav": null }
    },
    "rules": { "circular-include": "warn" }
}
```

For an app registering `@ynode/squirrellyify` in `src/views.js`, use this alternative at the application root.

```json
{
    "project": { "squirrellyify": true }
}
```

With discovery enabled, call a partial by its registered name. For example, if `partials/nav.sqrl` is registered as `nav`, write `{{@ include("nav") /}}`. A page file on disk does not automatically create a registration. Supply runtime-only names through `project.templates`, `knownHelpers` and `knownFilters`. See [discovery settings](#discovering-squirrellyify-registrations) for namespaced directories.

Run the same check again. Review new findings before promoting warnings to errors. To return to single-file checks, remove `project` and any enabled dependency rules from your config and overrides.

## Usage

You can use the linter either manually via `npx` or wire it directly into your `package.json` scripts block.

### Check Formatting (Read-Only)

```bash
npx sqrlint "src/**/*.sqrl"
```

Text diagnostics go to `stderr`. Only errors cause a nonzero [exit code](#exit-codes).

### Auto-Fix Formatting

```bash
npx sqrlint "src/**/*.sqrl" --fix
```

Applies formatting and automatic repairs. Review the diff first because correcting a misspelled branch can change which content renders. With compilation enabled, the CLI, API and Prettier preserve the entire original template if a proposed change would make a compilable template fail compilation. The CLI and API report the rejected change as non-fixable. Unresolved error-level findings still produce exit code `1` after fix mode.

### JSON Reporting

```bash
npx sqrlint "src/**/*.sqrl" --report json
```

In file mode, this emits a machine-readable JSON summary to `stdout`, suitable for CI/log parsers. In `--stdin` mode, formatted template content uses `stdout`, so the JSON report is written to `stderr` instead. Both modes use the same summary schema: mode and success, aggregate file/error counts, concurrency and duration, plus a `results` array with per-file statuses and diagnostics. Each diagnostic includes `range`, `ruleId`, `severity`, `message`, `index`, `line`, `column`, and `fixable`. Each range covers the original token or expression from `start` through an exclusive `end`. Compiler positions and formatting insertion points can be zero-width. SARIF carries these offsets as `charOffset` and `charLength`. Indexes are zero-based UTF-16 offsets. Lines and UTF-16 columns start at one. LF, CRLF and CR each count as one line break. Check-mode locations refer to the invocation's original input. For compile errors without engine coordinates, sqrlint points to the responsible tag when identifiable and otherwise uses the start of the file. After `--fix` writes safe repairs, unresolved diagnostics are recalculated against the finalized file or stdout content.

### SARIF Reporting

```bash
npx sqrlint "src/**/*.sqrl" --report sarif > sqrlint.sarif
```

SARIF 2.1.0 output integrates with code-scanning systems while keeping rule IDs and source locations stable. Semantic diagnostics retain their normal IDs, and formatting differences use the dedicated `formatting` rule at the first changed source position. Successful `--fix` runs omit resolved findings. Project files use portable `%SRCROOT%`-relative artifact URIs, and operational failures appear as invocation notifications.

As with JSON reporting, file-mode SARIF is written to `stdout`; stdin template data stays on `stdout`, so `--stdin --report sarif` writes the report to `stderr`.

### Disable ANSI Colors

```bash
npx sqrlint "src/**/*.sqrl" --no-color
```

Disables ANSI color styling in text output.

### Diffs (Check Mode)

```bash
npx sqrlint "src/**/*.sqrl" --diff
```

Unified diffs are enabled by default for each file that needs formatting, making CI failures actionable. Use `--no-diff` to suppress them.

### Ignore Additional Files

```bash
npx sqrlint "src/**/*.sqrl" --ignore "src/vendor/**" --ignore "**/*.generated.sqrl"
```

Each `--ignore` takes one pattern. Repeat it for additional patterns. Place `--` before filenames beginning with a dash, as in `sqrlint first.sqrl -- -second.sqrl`. All arguments after `--` are input operands.

Supply `--report`, `--config`, `--stdin-filepath` and `--concurrency` at most once each. Duplicate values cause exit code `2`. The last requested report format is used to describe the error. If no input files match after ignores are applied, the command reports an operational error and exits with code `2`.

### Parallel Processing

```bash
npx sqrlint "src/**/*.sqrl" --fix --concurrency 4
```

Processes files with bounded parallelism for faster runs on large repositories.

### Stdin / Editor Integration

```bash
cat src/views/home.sqrl | npx sqrlint --stdin --fix
```

Use `--stdin` without file operands. Supplying both, or using `--stdin-filepath` without `--stdin`, exits with code `2`.

Reads template content from stdin and writes the formatted output to stdout, making it ideal for editor "format on save" integrations, shell pipelines, and git hooks. Anonymous stdin uses the base lint configuration. Use `--stdin-filepath <path>` to control the filename shown in error messages and diffs and opt that virtual path into matching configuration overrides.

### Quiet Mode

```bash
npx sqrlint "src/**/*.sqrl" --quiet
```

Suppresses reports and diagnostics, including JSON and SARIF reports; only the exit code indicates the result. In `--stdin` mode, the formatted template content remains on `stdout` because it is the command's data output.

### Version

```bash
npx sqrlint --version
```

Prints the installed package version and exits.

## Exit Codes

| Code | Meaning                                                               |
| ---- | --------------------------------------------------------------------- |
| `0`  | No error-level findings remain. Warnings are allowed.                 |
| `1`  | One or more formatting or semantic errors remain                      |
| `2`  | Operational error (I/O failure, invalid arguments, permission denied) |

## Formatting Rules

The linter enforces consistent spacing inside Squirrelly tag boundaries. Rules are applied in order; the first match wins.

| Tag Type            | Before                | After                   |
| ------------------- | --------------------- | ----------------------- |
| Helper / Macro open | `{{@extends()}}`      | `{{@ extends() }}`      |
| Native branch       | `{{#elif(user)}}`     | `{{# elif(user) }}`     |
| Self-closing helper | `{{@partial("x")/}}`  | `{{@ partial("x") /}}`  |
| Execution           | `{{!it.ready=true;}}` | `{{! it.ready=true; }}` |
| Block close         | `{{/if}}`             | `{{/ if }}`             |
| Expression          | `{{name}}`            | `{{ name }}`            |
| Raw output          | `{{*rawHtml}}`        | `{{* rawHtml }}`        |
| Whitespace controls | `{{-name-}}`          | `{{- name -}}`          |

An attached closing slash stays adjacent to the delimiter or whitespace control. In `{{@ demo() | e /}}`, the filter name is `e`.

Content outside `{{ ... }}` boundaries (HTML, CSS, JS) is never modified.

## Semantic Rules

The table describes the default checks and available repairs. [Rule configuration](#rule-configuration) controls individual checks.

| Rule ID | Behavior | Purpose |
| --- | --- | --- |
| `no-unparenthesized-logical-or` | Fix | Protects top-level `\|\|` with parentheses or the configured nullish rewrite |
| `valid-elif` | Fix | Rewrites `else if(...)`, `elseif(...)`, and `elf(...)` to Squirrelly's recognized `elif(...)` only inside an open `if`, before `else`, with a valid condition |
| `valid-squirrelly-syntax` | Report | Reports unclosed tags and failures from `Squirrelly.compile()` |
| `valid-native-branch` | Report | Rejects orphaned, duplicate, missing-condition, or out-of-order native branches |
| `valid-filter` | Report | Rejects empty or malformed filter segments |
| `valid-async-syntax` | Report | Requires async compilation when a helper, block, or filter uses the `async` modifier |
| `no-ambiguous-leading-prefix` | Mixed | Disambiguates leading regex output and rejects whitespace-obscured execution prefixes |
| `no-output-assignment` | Report | Reports assignments and updates in output expressions, including grouped expressions, arrays, object values, computed keys, arithmetic and conditional branches. Call arguments and function bodies are excluded |
| `no-unsafe-raw-json` | Report | Rejects raw `JSON.stringify(...)` and configured unsafe serializer output |
| `known-helper` | Opt-in | Reports calls absent from the built-in and custom helper registry |
| `resolve-include` / `resolve-extends` | Project | Reports missing literal include and layout targets |
| `circular-include` | Project | Reports references participating in a dependency cycle |
| `known-filter` | Opt-in | Reports filter names absent from the project's configured registry |
| `no-implicit-null-output` | Opt-in | Adds `?? ""` to a bare optional-chain output expression |
| `no-execute-tag` / `no-safe-filter` | Opt-in | Restricts execution or `safe` filters on sensitive template surfaces |

For example, this is not valid JavaScript from Squirrelly's parser's point of view:

```sqrl
{{ it.name || "Unknown" }}
```

Squirrelly sees each top-level `|` as a filter separator. The safe automatic repair preserves the author's JavaScript semantics:

```sqrl
{{ (it.name || "Unknown") }}
```

That semantics-preserving repair is the default. Projects that intentionally want nullish fallback semantics can set `logicalOrFix` to `"nullish"`:

```sqrl
{{ it.name ?? "Unknown" }}
```

Nullish mode rewrites each exposed JavaScript logical-OR operator, while distinguishing it from regex text, comments, and `||=`. It also adds the parentheses JavaScript requires when `??` is combined with `&&`. Already-parenthesized logical OR remains untouched because it is valid, intentional JavaScript. Opting in changes behavior for `""`, `0`, and `false`: those values no longer use the fallback.

Assignments are reported without an automatic rewrite because rendering the assigned value could theoretically be intentional:

```sqrl
{{ it.page = "dashboard" }}
```

For a side effect that should not render, use Squirrelly's JavaScript execution prefix:

```sqrl
{{! it.page = "dashboard"; }}
```

## Prettier Integration

The package ships a Prettier plugin so you can format `.sqrl` files alongside the rest of your codebase. Install Prettier alongside this package:

```bash
npm install -D prettier @ynode/sqrlint
```

Then add the plugin to your Prettier configuration:

```json
{
    "plugins": ["@ynode/sqrlint/prettier"]
}
```

When the project uses nullish fixes, configure Prettier consistently so it does not apply the default parenthesizing repair before the CLI runs:

```json
{
    "plugins": ["@ynode/sqrlint/prettier"],
    "sqrlLogicalOrFix": "nullish"
}
```

Prettier normalizes tag spacing and applies the selected logical OR strategy. It leaves `elseif`, `else if` and `elf` spellings intact because correcting them can activate a previously skipped branch. Review the CLI diagnostic before using `sqrlint --fix` or applying the result of `lintContent()` to repair those branches.

Prettier does not report lint diagnostics or load CLI configuration files. Keep the CLI in CI for semantic checks.

## Programmatic API

```js
import { lintContent } from "@ynode/sqrlint";

const result = lintContent('{{ it.name || "Unknown" }}', {
    logicalOrFix: "nullish",
});

console.log(result.content);
// {{ it.name ?? "Unknown" }}
console.log(result.diagnostics);
```

`lintContent(source, options)` returns `{ changed, content, diagnostics }` with an optional `formattingDiagnostic` for the first spacing difference. Library callers pass `LintOptions` directly; the exported `DEFAULT_LINT_OPTIONS` documents the defaults. The JSON config file and `--config` flag belong to the CLI, while the Prettier plugin has its own `sqrlLogicalOrFix` option and otherwise uses linter defaults. It reads neither CLI configuration filename.

### Parsing templates

`parseTemplate` returns complete tags in source order without compiling or executing a template. Pass `{ async: true }` to recognize async helper names.

```js
import { parseTemplate } from "@ynode/sqrlint";

const source = "{{@ if(it.ok) }}{{ it.name | e }}{{/ if }}";
const { tags } = parseTemplate(source);
const { start, end } = tags[1].expressionRange;
console.log(source.slice(start, end)); // it.name
console.log(tags[0].matchingIndex); // 2
```

Ranges use zero-based UTF-16 offsets and an exclusive end. A tag's `range` includes its delimiters. `bodyRange` skips the prefix, leading spaces and closing controls. `expressionRange` ends before trailing whitespace and filters. Each filter's range covers its name. `parentIndex` identifies the enclosing helper, including on its closing tag. `matchingIndex` links matched open and close tags in both directions. Self-closing helpers have no match. If scanning stops early, `unresolved` gives the remaining range and a reason of `unclosed` or `ambiguous`. Use `lintContent` for validation.

### Project analysis

```js
import { analyzeProject } from "@ynode/sqrlint";

const results = analyzeProject(
    {
        "pages/home.sqrl": '{{@ extends("base") }}{{@ includeFile("../nav") /}}{{/ extends }}',
        "layouts/main.sqrl": "{{@ currency(it.total) /}}",
        "nav.sqrl": "",
    },
    { knownHelpers: ["currency"], templates: { base: "layouts/main.sqrl", remote: null } },
);
```

Pass root-relative paths with forward slashes and the full source of each template. The API returns one lint result per file in path order, with additional `file` and `references` fields. Each reference includes the helper, decoded `specifier`, and the original quoted argument's UTF-16 range, index, line and column. Its `target` is a project path, `null` for a known external, or `undefined` for a missing template. No files are read by this API.

- `include` and `extends` use exact names from `templates` first. Map a name to a project file or use `null` for a runtime registration. Other names default to root-relative paths with optional `.sqrl`. Names starting with `./` or `../` resolve from the caller.
- `includeFile` and `extendsFile` search the caller's directory before the project root. A leading slash starts at the root. An extensionless filename gets `.sqrl`. Only indexed files can resolve.
- Filters on a helper preserve its dependency. Only literal first arguments count, including backtick strings without interpolation. Dynamic calls are skipped. Static edges count even inside conditional blocks, so deliberate recursion may need a rule override.
- `resolve-include`, `resolve-extends` and `circular-include` default to errors during project analysis. Each edge in a cycle gets a finding, including self references. Disabling a rule suppresses its findings while keeping edges for other checks. Dependency findings never generate fixes. Single-template `lintContent` and Prettier do no dependency analysis.

## Lint Configuration

Place `.sqrlintrc.json` in the working directory. The CLI falls back to the legacy `.sqrl-lintrc.json` only when the preferred file is absent. It never merges the files or skips an invalid configuration. An explicit `--config` selects only the specified file.

```bash
npx sqrlint "src/**/*.sqrl" --config config/sqrlint.json
```

```json
{
    "compile": true,
    "async": false,
    "logicalOrFix": "nullish",
    "knownFilters": ["date", "dateInput", "fixed", "json", "scriptJson", "timeInput"],
    "unsafeRawFilters": ["json"],
    "noImplicitNullOutput": false,
    "forbidExecute": false,
    "forbidSafe": false,
    "overrides": [
        {
            "files": "src/views/client/**/*.sqrl",
            "excludedFiles": ["src/views/client/vendor/**"],
            "options": {
                "forbidExecute": true,
                "forbidSafe": true
            }
        }
    ]
}
```

- `knownHelpers` lists custom helper names. Names are case-sensitive and can contain Unicode, digits, colons and internal spaces. An empty list enables built-ins only. The `known-helper` rule checks opening and self-closing calls, including async helpers. Branches and closing tags are excluded. Overrides replace the list.
- `knownFilters` enables a complete registry check. Squirrelly's built-in `e` filter and non-async `safe` raw-output marker are always accepted; an `async safe` callable must be explicitly registered.
- `logicalOrFix` accepts `"parenthesize"` (the semantics-preserving default) or `"nullish"` to replace exposed `||` fallbacks with `??`. Set Prettier's `sqrlLogicalOrFix` to the same strategy when using the plugin.
- `unsafeRawFilters` identifies serializers that must not be emitted through `{{* ... }}` or a chain containing `safe`.
- `noImplicitNullOutput` safely adds an empty-string fallback to simple optional-chain output expressions.
- `forbidExecute` and `forbidSafe` support restricted surfaces such as templates compiled into browser JavaScript.
- `compile` defaults to `true`; disable it only for projects that intentionally use nonstandard syntax the installed Squirrelly engine cannot compile.
- `async` enables Squirrelly's async-template compilation mode for templates that legitimately contain `await`.

### Project configuration

Enable dependency checks with a top-level `project` object in `.sqrlintrc.json`. For example, this configuration registers one layout on disk and one externally supplied partial.

```json
{
    "project": {
        "root": "src/views",
        "include": ["**/*.sqrl"],
        "templates": { "base": "layouts/main.sqrl", "remoteNav": null },
        "knownHelpers": ["currency", "permission"]
    },
    "rules": { "circular-include": "warn" }
}
```

Run `npx sqrlint "src/views/**/*.sqrl"` to check every matching file, or `npx sqrlint src/views/home.sqrl` to check one page against the same project. Both CLI names support these settings.

- `root` defaults to the configuration file's directory. Relative roots resolve from that directory. `include` defaults to `**/*.sqrl` and accepts a positive root-relative glob or array of globs with forward slashes. Discovery skips hidden files, symlinks, `node_modules` and CLI ignores.
- Selected files inside the root join the graph even when outside the discovery patterns. Only selected files receive reports or fixes. A file outside the root receives single-file checks. With `--stdin-filepath`, the editor buffer replaces its disk version for analysis. Anonymous stdin uses base options only.
- Set `knownHelpers` either at the top level or inside `project`. Both provide the same base list. Per-file overrides can replace it or change rule levels. Keep discovery settings at the top level. See [Project analysis](#project-analysis) for lookup rules and limitations.

### Discovering Squirrellyify registrations

If your application registers `@ynode/squirrellyify` in `src/views.js`, add this to `.sqrlintrc.json` and run `npx sqrlint "src/**/*.sqrl"` from the application root.

```json
{
    "project": { "squirrellyify": true }
}
```

The CLI parses the registration module as JavaScript without importing it or running application code. It expects one `.register(plugin, options)` call using the package's default ESM import. The import name can vary. Set `project.squirrellyify` to a path such as `"server/render.mjs"` to choose another file. Both the module path and plain relative partial directories start at `project.root`, which should be the application's working directory. Module-relative paths use the registration file's location.

- The CLI reads static `partials` entries, including layouts, and applies `partialsNamespace`, per-directory `namespace`, `partialsRecursive` and `defaultExtension`. Later directories take precedence. With discovery enabled, `include` and `extends` require an exact registered name or explicit mapping, even if a file matches the requested path. File helpers keep their filesystem lookup rules. Page lookup directories in `templates` do not register partials. For a custom extension, also set `project.include` and the CLI file glob to match it.
- Static `sqrl.helpers` and `sqrl.filters` keys enable the corresponding registry checks. Configured `knownHelpers` and `knownFilters` supplement discovered names. Explicit rule settings still apply. Entries in `project.templates` override discovered names, including `null` for external templates.
- Discovery recognizes literal paths, local constants, common Node path operations, `import.meta.dirname` and `fileURLToPath(new URL("./views", import.meta.url))`. It only maps files already in the project index. Missing, ignored, invalid or ambiguous registration modules stop the check before fixes with exit code 2.
- Runtime calculations, object spreads, imported options and arbitrary functions cannot be reliably inferred. Use a static options object and supply any missing names explicitly. The in-memory `analyzeProject` API continues to accept explicit registrations.

For an application that builds a list of namespaced partial directories at runtime, specify one `*` directory segment per pattern. For example, this maps `src/shop/views/partials/cart/row.sqrl` to `shop/cart/row`. These patterns supplement static directories and take precedence over them.

```json
{
    "project": {
        "squirrellyify": {
            "entry": "src/views.js",
            "namespacedPartials": ["src/*/views/partials"]
        }
    }
}
```

### Rule configuration

The v2 development API exports `ruleRegistry` (frozen descriptions and default severities) and `resolveRules(options)` (an independent map of effective levels). The existing `rules` export remains the ordered table of spacing patterns.

```json
{
    "extends": ["recommended"],
    "rules": {
        "formatting": "warn",
        "no-output-assignment": "error",
        "no-safe-filter": "off",
        "no-unparenthesized-logical-or": ["warn", { "strategy": "parenthesize" }]
    },
    "overrides": [
        {
            "files": "views/client/**/*.sqrl",
            "options": { "rules": { "no-safe-filter": "error" } }
        }
    ]
}
```

Use the identifiers in the semantic rules table plus `formatting`. The same settings work in `lintContent`. Unknown identifiers, unsupported options and invalid levels are configuration errors. The CLI exits with code 2 and the API throws a TypeError.

| Level   | Behavior                                                                        |
| ------- | ------------------------------------------------------------------------------- |
| `off`   | Suppress the finding and its automatic repair. Other checks still run.          |
| `warn`  | Report a warning. It does not fail CI. Eligible fixes still apply with `--fix`. |
| `error` | Fail checks with exit code 1 when the finding remains.                          |

Use `extends` to select complete presets. The last preset wins. `recommended` and `legacy` currently preserve the 1.x defaults. `strict` also rejects execution tags and safe filters and warns on implicit null output. `format` starts with spacing alone. Compilation still guards proposed changes even when the syntax diagnostic is off.

Legacy opt-ins such as `forbidSafe: true` and `knownFilters` enable their checks after preset selection. Explicit `rules` entries win last. Enabling `known-filter` without a list accepts only built-ins. The logical OR rule accepts an optional strategy of `parenthesize` or `nullish` that overrides `logicalOrFix`. Matching overrides merge rules by identifier and replace a rule's complete setting. An override's `extends` replaces the preset list.

JSON results keep semantic findings in `diagnostics` and expose the first spacing difference as `formattingDiagnostic`. Both use `warning` or `error` severity. Warning-only checks have status `warning` and count as successful. SARIF reports the same levels. The CLI checks the final content again after a fix.

### Per-Glob Overrides

`overrides` applies partial lint options to matching files within the same invocation. Each entry requires `files`, accepts optional `excludedFiles`, and contains its lint settings in `options`. A pattern may be one string or an array of strings. Patterns use forward slashes and are resolved relative to the directory where `sqrlint` runs, including when `--config` points elsewhere.

Matching entries are merged in declaration order after the base configuration, so later entries deterministically win. Array settings replace earlier arrays instead of being concatenated. An explicit `--stdin-filepath` participates in the same matching without requiring that path to exist, which keeps editor and file-mode policy consistent; anonymous stdin uses only the base configuration.

Negated patterns are rejected; use `excludedFiles` so inclusion and precedence stay explicit. Absolute patterns, backslash path separators, unknown override properties, nested `overrides`, and invalid option values are operational configuration errors with exit code `2`.

Configuration is strict: misspelled keys, invalid types, empty filter names, and duplicates are operational errors with exit code `2`.

## Package Script Integration

Because this is a standard ecosystem plugin, you can easily wire it into your `@ynode` `lint:guardrails` group alongside CSS and HTML linting:

```json
"scripts": {
    "lint:sqrl:format": "sqrlint \"src/**/*.sqrl\"",
    "lint:sqrl:format:fix": "sqrlint \"src/**/*.sqrl\" --fix",
    "lint:guardrails": "npm run lint:css && npm run lint:sqrl:format"
}
```

## Known Limitations

### Literal Opening Double-Braces and Custom Delimiters

The tag-aware scanner treats every `{{` sequence as the start of a Squirrelly tag and does not support custom tag delimiters. If a template needs to emit a literal opening double-brace or embed foreign Vue.js or Handlebars syntax, move the content to a partial that the linter does not process or exclude it with `--ignore`. Disabling engine compilation also opts out of the compilation safeguard. The tag scanner still runs. When calling `lintContent`, passing `undefined` for an option keeps its default. Leading regex expressions are parenthesized when that is unambiguous; delimiter-containing or irreducibly ambiguous regex/block-close sequences are reported and left unchanged.

## License

[MIT](LICENSE)
