import { processTemplate } from "./engine.js";

export { DEFAULT_LINT_OPTIONS } from "./config.js";
export { rules } from "./engine.js";
export { parseTemplate } from "./parser.js";
export { analyzeProject } from "./project.js";
export { resolveRules, ruleRegistry } from "./registry.js";

/**
 * Tag-aware scanner that finds Squirrelly tag boundaries and normalises
 * spacing only within those boundaries, leaving all surrounding content
 * (HTML, CSS, JS, plain text) completely untouched.
 *
 * Handles both double-brace `{{ ... }}` and triple-brace `{{{ ... }}}` tags.
 *
 * @param {string} originalContent - The raw file content
 * @param {object} [lintOptions] - Semantic lint options
 * @returns {{changed: boolean, content: string, diagnostics: object[], formattingDiagnostic: (object|undefined)}} The formatted source, mutation state, and findings
 */
export function lintContent(originalContent, lintOptions = {}) {
    return processTemplate(originalContent, lintOptions, { repairBranches: true });
}
