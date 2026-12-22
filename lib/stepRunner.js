/**
 * Shared handling of a model's reply to a step prompt, used by `next --run`
 * and the MCP `execute_step_sampled` tool: parse file blocks and decisions,
 * write files safely, record decisions, save history and advance the step.
 */

const { saveState, saveContext, saveHistory } = require('./state');
const { setByPath } = require('./contextBuilder');
const {
  parseFileBlocks,
  findTruncatedFileBlocks,
  parseDecisionsBlock,
  resolveTargetPath,
  writeFileBlocks
} = require('./aiClient');

const SLOP_MARKER_PATTERNS = [
  {
    marker: 'elision-comment',
    regex: /(?:\/\/|#|\/\*)\s*(?:\.\.\.|…)\s*(?:existing code|rest of|remaining code|unchanged|omitted|same as before)/i
  },
  {
    marker: 'placeholder-stub',
    regex: /(?:\/\/|#|\/\*)\s*(?:TODO|FIXME)\s*:\s*(?:implement|add implementation|replace this|fill in)/i
  },
  {
    marker: 'not-implemented-throw',
    regex: /throw\s+new\s+Error\(\s*['"`]not implemented['"`]\s*\)/i
  },
  {
    marker: 'empty-catch',
    regex: /\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}/
  }
];

const PLACEHOLDER_KEY_PATTERN = {
  marker: 'placeholder-api-key',
  regex: /\b(?:your[_-]?api[_-]?key[_-]?here|insert[_-]?api[_-]?key|replace[_-]?with[_-]?[a-z0-9_-]*key|sk-x{3,})\b/i
};

/**
 * Scans parsed file blocks for common LLM slop markers (elision comments,
 * placeholder stubs, empty catch blocks, and placeholder API keys outside
 * `.env.example`).
 * @param {Array<{path: string, content: string}>} blocks
 * @returns {Array<{path: string, line: number, marker: string, snippet: string}>}
 */
function detectSlopMarkers(blocks) {
  if (!Array.isArray(blocks) || blocks.length === 0) {
    return [];
  }

  const findings = [];
  for (const block of blocks) {
    if (!block || typeof block.content !== 'string') continue;
    const filePath = typeof block.path === 'string' ? block.path : '';
    const isEnvExample = /(?:^|[/\\])\.env\.example$/i.test(filePath);
    const patterns = isEnvExample ? SLOP_MARKER_PATTERNS : [...SLOP_MARKER_PATTERNS, PLACEHOLDER_KEY_PATTERN];
    const lines = block.content.split(/\r?\n/);

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      for (const { marker, regex } of patterns) {
        if (regex.test(line)) {
          findings.push({
            path: filePath,
            line: i + 1,
            marker,
            snippet: line.trim().slice(0, 120)
          });
        }
      }
    }

    // Catch multi-line empty catch blocks such as: catch (err) {\n  }
    const multiLineCatch = /\bcatch\s*(?:\([^)]*\))?\s*\{\s*\r?\n\s*\}/g;
    let match;
    while ((match = multiLineCatch.exec(block.content)) !== null) {
      const lineNo = block.content.slice(0, match.index).split(/\r?\n/).length;
      findings.push({
        path: filePath,
        line: lineNo,
        marker: 'empty-catch',
        snippet: match[0].replace(/\s+/g, ' ').slice(0, 120)
      });
    }
  }

  return findings;
}

/**
 * Parses a step response without touching the filesystem.
 * @param {string} cwd Project directory.
 * @param {string} response Model reply text.
 * @param {string[]} [targetFiles] Declared target files for the step.
 * @returns {{
 *   blocks: Array<{path: string, content: string}>,
 *   applicable: Array<{block: {path: string, content: string}, absolute: string}>,
 *   unsafe: string[],
 *   truncated: string[],
 *   slopWarnings: Array<{path: string, line: number, marker: string, snippet: string}>,
 *   decisions: Record<string, unknown>,
 *   decisionsError: string|null
 * }}
 */
function planStepResponse(cwd, response, targetFiles) {
  const blocks = parseFileBlocks(response, targetFiles);
  const applicable = [];
  const unsafe = [];
  for (const block of blocks) {
    const absolute = resolveTargetPath(cwd, block.path);
    if (absolute) {
      applicable.push({ block, absolute });
    } else {
      unsafe.push(block.path);
    }
  }

  // Blocks without a closing fence are truncated and never written (#213).
  const truncated = findTruncatedFileBlocks(response, targetFiles).map((block) => block.path);
  const slopWarnings = detectSlopMarkers(blocks);

  let decisions = {};
  let decisionsError = null;
  try {
    decisions = parseDecisionsBlock(response);
  } catch (err) {
    decisionsError = err.message;
  }

  return { blocks, applicable, unsafe, truncated, slopWarnings, decisions, decisionsError };
}

/**
 * Applies a planned step response: writes files (unless `writeFiles` is
 * false), records decisions into context.json under the `decisions.`
 * namespace (#226), saves the response to history/step-XX.md and advances
 * state.json past `stepNum`. Blocks that fail the syntax check are skipped
 * unless `force` is set (#213). With `finalize: false` only the files are
 * written — decisions, history and the step advance are left for the
 * caller — so a `--verify` run (#214) can test the files before the step
 * is recorded as complete.
 * @param {object} params
 * @param {string} params.cwd
 * @param {object} params.state Loaded state.json; mutated and saved.
 * @param {object} params.context Loaded context.json; mutated and saved when decisions are recorded.
 * @param {number} params.stepNum Step being completed.
 * @param {string} params.response Model reply text, saved to history.
 * @param {ReturnType<typeof planStepResponse>} params.plan
 * @param {boolean} [params.writeFiles=true] False discards file blocks (e.g. rejected in review).
 * @param {boolean} [params.force=false] Write blocks that fail the syntax check anyway.
 * @param {boolean} [params.finalize=true] False writes files only, without decisions, history or advancing.
 * @returns {{
 *   writes: ReturnType<typeof writeFileBlocks>,
 *   files: Array<{path: string, created: boolean, validationError: string|null}>,
 *   invalid: Array<{path: string, reason: string}>,
 *   recorded: string[],
 *   historyPath: string|null,
 *   nextStep: number
 * }}
 */
function applyStepResponse({
  cwd,
  state,
  context,
  stepNum,
  response,
  plan,
  writeFiles = true,
  force = false,
  finalize = true
}) {
  const writes =
    writeFiles && plan.applicable.length > 0
      ? writeFileBlocks(
          cwd,
          plan.applicable.map((entry) => entry.block),
          { force }
        )
      : [];
  const files = writes
    .filter((result) => result.written)
    .map((result) => ({ path: result.path, created: result.created, validationError: result.validationError }));
  const invalid = writes
    .filter((result) => !result.written && result.skipped)
    .map((result) => ({ path: result.path, reason: result.skipped }));

  if (!finalize) {
    // Verification-only pass (#214): files are on disk for the check, but
    // nothing is recorded yet — a failed verification must not record
    // decisions from broken code or advance the step.
    return { writes, files, invalid, recorded: [], historyPath: null, nextStep: stepNum };
  }

  // Models often omit the `decisions.` prefix; store every key under it (#226).
  const recorded = [];
  for (const [key, value] of Object.entries(plan.decisions)) {
    if (typeof key !== 'string' || !key.trim()) continue;
    const targetKey = key.startsWith('decisions.') ? key : `decisions.${key}`;
    if (setByPath(context, targetKey, value)) {
      recorded.push(targetKey);
    }
  }
  if (recorded.length > 0) {
    saveContext(context, cwd);
  }

  const historyPath = saveHistory(stepNum, response, cwd);
  if (!Array.isArray(state.completedSteps)) state.completedSteps = [];
  if (!state.completedSteps.includes(stepNum)) {
    state.completedSteps.push(stepNum);
  }
  state.currentStep = stepNum + 1;
  saveState(state, cwd);

  return { writes, files, invalid, recorded, historyPath, nextStep: state.currentStep };
}

module.exports = { planStepResponse, applyStepResponse, detectSlopMarkers };
