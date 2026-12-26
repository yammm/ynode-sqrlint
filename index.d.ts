/**
 * Interface representing the output of the Squirrelly formatting execution
 */
export interface LintResult {
    /**
     * True if the underlying source code was formatted and mutated
     */
    changed: boolean;
    /**
     * The finalized dynamically formatted text buffer
     */
    content: string;
    /** Semantic problems with locations anchored to the original input */
    diagnostics: LintDiagnostic[];
    /** First spacing change, independent of semantic repairs. */
    formattingDiagnostic?: LintDiagnostic;
}

/** A semantic Squirrelly lint finding with a stable source location. */
export interface LintDiagnostic {
    /** Stable rule identifier suitable for CI integrations */
    ruleId: RuleId;
    /** Warnings are reported without causing a nonzero CLI exit */
    severity: "error" | "warning";
    /** Human-readable explanation and remediation */
    message: string;
    /** Zero-based UTF-16 index in the original input */
    index: number;
    /** Original span, or a zero-width position for a compiler location. */
    range: SourceRange;
    /** One-based line in the original input */
    line: number;
    /** One-based column in the original input */
    column: number;
    /** Whether `content` contains an automatic repair for this finding */
    fixable: boolean;
}

/** Stable identifiers for built-in checks and formatting. */
export type RuleId =
    | "resolve-include"
    | "resolve-extends"
    | "circular-include"
    | "formatting"
    | "known-helper"
    | "known-filter"
    | "no-ambiguous-leading-prefix"
    | "no-execute-tag"
    | "no-implicit-null-output"
    | "no-output-assignment"
    | "no-safe-filter"
    | "no-unparenthesized-logical-or"
    | "no-unsafe-raw-json"
    | "valid-async-syntax"
    | "valid-elif"
    | "valid-filter"
    | "valid-native-branch"
    | "valid-squirrelly-syntax";
export type RuleLevel = "off" | "warn" | "error";
export type RulePreset = "recommended" | "legacy" | "strict" | "format";
export type RuleSettings = {
    [Id in RuleId]?: Id extends "no-unparenthesized-logical-or"
        ? RuleLevel | readonly [RuleLevel, { strategy: "parenthesize" | "nullish" }]
        : RuleLevel;
};

/** Frozen built-in descriptions and levels before project settings. */
export const ruleRegistry: Readonly<
    Record<RuleId, Readonly<{ description: string; defaultSeverity: RuleLevel }>>
>;
/** Resolve preset, legacy and per-rule settings into a fresh severity map. */
export function resolveRules(options?: LintOptions): Record<RuleId, RuleLevel>;

/** Optional semantic checks layered on top of the default formatter. */
export interface LintOptions {
    /** Ordered complete presets. Later presets take precedence. */
    extends?: readonly RulePreset[] | undefined;
    /** Per-rule settings take precedence over legacy opt-ins. */
    rules?: RuleSettings | undefined;
    /** Check compilation and withhold changes that break a compilable template. Defaults to true. */
    compile?: boolean | undefined;
    /** Compile with Squirrelly's async-template mode. Defaults to false. */
    async?: boolean | undefined;
    /** Repair exposed `||` by preserving it in parentheses or replacing it with `??`. */
    logicalOrFix?: "parenthesize" | "nullish" | undefined;
    /** Complete project filter registry; enables unknown-filter diagnostics. */
    knownFilters?: readonly string[] | undefined;
    /** Custom helper names in addition to the Squirrelly built-ins. */
    knownHelpers?: readonly string[] | undefined;
    /** Serializer filters that must not be emitted through raw output. */
    unsafeRawFilters?: readonly string[] | undefined;
    /** Add an empty-string fallback to bare optional-chain output. */
    noImplicitNullOutput?: boolean | undefined;
    /** Reject JavaScript execution tags for restricted template surfaces. */
    forbidExecute?: boolean | undefined;
    /** Reject the `safe` filter for restricted template surfaces. */
    forbidSafe?: boolean | undefined;
}

/** Immutable default semantic lint options. */
export const DEFAULT_LINT_OPTIONS: Readonly<{
    compile: true;
    async: false;
    logicalOrFix: "parenthesize";
    unsafeRawFilters: readonly string[];
    noImplicitNullOutput: false;
    forbidExecute: false;
    forbidSafe: false;
}>;

/**
 * A declarative formatting rule applied to the content within Squirrelly tags.
 */
export interface LintRule {
    /** Human-readable identifier for the rule */
    readonly name: string;
    /** Regex matched against the inner content of a tag (between delimiters) */
    readonly pattern: RegExp;
    /** Replacement string (may reference capture groups) */
    readonly replacement: string;
}

/**
 * Declarative formatting rules applied to content within Squirrelly tags.
 * Rules are evaluated in order; the first match wins for any given tag.
 */
export const rules: readonly LintRule[];

/**
 * Lints and safely fixes Squirrelly template formatting and semantics.
 * @param originalContent - The raw file content
 * @param lintOptions - Optional semantic checks and project policy
 * @returns The resulting formatted source and mutation state
 */
export function lintContent(originalContent: string, lintOptions?: LintOptions): LintResult;

/** Zero-based UTF-16 offsets into the original input, with an exclusive end. */
export interface SourceRange {
    start: number;
    end: number;
}

/** A complete tag. Links are zero-based indexes into the returned tags array. */
export interface TemplateTag {
    kind: "output" | "raw" | "execute" | "helper" | "branch" | "close";
    range: SourceRange;
    bodyRange: SourceRange;
    expressionRange: SourceRange;
    name: string | undefined;
    selfClosing: boolean;
    parentIndex: number | undefined;
    matchingIndex: number | undefined;
    filters: Array<{ name: string; async: boolean; range: SourceRange }>;
}

export interface ParsedTemplate {
    tags: TemplateTag[];
    unresolved?: { reason: "unclosed" | "ambiguous"; range: SourceRange };
}

/** Scan template syntax without compilation or execution. */
export function parseTemplate(source: string, options?: { async?: boolean }): ParsedTemplate;

export interface TemplateReference {
    helper: "include" | "extends" | "includeFile" | "extendsFile";
    specifier: string;
    /** Project path, null for registered externals, undefined for missing targets. */
    target: string | null | undefined;
    range: SourceRange;
    index: number;
    line: number;
    column: number;
}
export interface ProjectResult extends LintResult {
    file: string;
    references: TemplateReference[];
}
export interface ProjectOptions extends LintOptions {
    templates?: Readonly<Record<string, string | null>>;
}
/** Analyze root-relative POSIX paths without filesystem access. */
export function analyzeProject(
    files: Readonly<Record<string, string>>,
    options?: ProjectOptions,
): ProjectResult[];
