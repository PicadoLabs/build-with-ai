const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
let inquirer; // loaded on first prompt only
const pc = require('picocolors');

/**
 * Detects whether the terminal is likely to render UTF-8 glyphs correctly.
 * Older Windows CMD consoles on non-UTF-8 code pages (e.g. CP437/CP1252)
 * render block and box-drawing characters as mojibake, so we fall back
 * to plain ASCII symbols there.
 * @returns {boolean}
 */
function isUtf8Supported() {
  return (
    process.platform !== 'win32' ||
    Boolean(process.env.WT_SESSION) || // Windows Terminal
    process.env.TERM_PROGRAM === 'vscode' ||
    Boolean(process.env.VSCODE_PID) ||
    String(process.env.LANG || '').includes('UTF-8')
  );
}

/**
 * UI symbols: full Unicode glyphs where the terminal supports UTF-8,
 * plain ASCII fallbacks for legacy Windows CMD consoles.
 */
const SYMBOLS = isUtf8Supported()
  ? {
      block: '█',
      shade: '░',
      rule: '─',
      bullet: '•',
      cornerTL: '╔',
      cornerTR: '╗',
      cornerBL: '╚',
      cornerBR: '╝',
      side: '║',
      hLine: '═'
    }
  : {
      block: '=',
      shade: '-',
      rule: '-',
      bullet: '*',
      cornerTL: '+',
      cornerTR: '+',
      cornerBL: '+',
      cornerBR: '+',
      side: '|',
      hLine: '-'
    };

/** Formats the age of a stored timestamp; legacy or invalid values remain unknown. */
function formatElapsedTime(timestamp, now = Date.now()) {
  if (typeof timestamp !== 'string' || !timestamp.trim()) return 'Unknown';
  const started = Date.parse(timestamp);
  if (!Number.isFinite(started)) return 'Unknown';
  const minutes = Math.floor(Math.max(0, now - started) / 60000);
  if (minutes < 1) return 'less than a minute';
  const days = Math.floor(minutes / 1440);
  if (days > 0) return `${days} ${days === 1 ? 'day' : 'days'}`;
  const hours = Math.floor(minutes / 60);
  const remainder = minutes % 60;
  const parts = [];
  if (hours > 0) parts.push(`${hours} ${hours === 1 ? 'hr' : 'hrs'}`);
  if (remainder > 0) parts.push(`${remainder} ${remainder === 1 ? 'min' : 'mins'}`);
  return parts.join(' ');
}

/**
 * Creates a visual progress bar string.
 * @param {number} current 1-based current step index or completed count
 * @param {number} total
 * @param {number} [barLength=25]
 * @returns {string}
 */
function renderProgressBar(current, total, barLength = 25) {
  if (total <= 0) return '[                    ] 0%';
  const ratio = Math.min(Math.max(current / total, 0), 1);
  const filledLength = Math.round(barLength * ratio);
  const emptyLength = barLength - filledLength;
  const filled = SYMBOLS.block.repeat(filledLength);
  const empty = SYMBOLS.shade.repeat(emptyLength);
  const percent = Math.round(ratio * 100);
  return `${pc.cyan(`[${filled}${empty}]`)} ${pc.bold(`${percent}%`)} (${current}/${total} steps)`;
}

/**
 * Counts unique, in-bounds completed steps. `completedSteps` in state.json
 * can hold duplicates or numbers outside 1..totalSteps; the progress bar
 * must show the same count the `--json` output reports (#138).
 * @param {unknown} completedSteps raw completedSteps list from state
 * @param {number} totalSteps number of steps in the template
 * @returns {number} unique in-bounds completed step count
 */
function countUniqueCompletedSteps(completedSteps, totalSteps) {
  if (!Array.isArray(completedSteps)) return 0;
  if (!Number.isInteger(totalSteps) || totalSteps <= 0) return 0;
  return new Set(completedSteps.filter((step) => Number.isInteger(step) && step >= 1 && step <= totalSteps)).size;
}

/**
 * Formats and prints the step display block for `next`.
 * Supports optional targetFiles and recommendedAI fields.
 *
 * @param {object} params
 * @param {number} params.stepNum
 * @param {number} params.totalSteps
 * @param {string} params.title
 * @param {string} params.phase
 * @param {string} params.goal
 * @param {string} params.expectedOutput
 * @param {string} params.prompt
 * @param {string[]} [params.warnings]
 * @param {string[]} [params.targetFiles]
 * @param {string} [params.recommendedAI]
 */
function displayStep({
  stepNum,
  totalSteps,
  title,
  phase,
  goal,
  expectedOutput,
  prompt,
  warnings = [],
  targetFiles = [],
  recommendedAI = ''
}) {
  console.log('\n' + pc.bold(pc.bgCyan(pc.black(` STEP ${stepNum}/${totalSteps} — ${title} `))));
  console.log();

  if (phase) {
    console.log(`${pc.bold('PHASE:')} ${pc.magenta(phase)}`);
  }
  if (recommendedAI) {
    console.log(`${pc.bold('RECOMMENDED AI:')} ${pc.green(recommendedAI)}`);
  }
  if (targetFiles && targetFiles.length > 0) {
    console.log(`${pc.bold('TARGET FILES:')} ${pc.cyan(targetFiles.join(', '))}`);
  }
  if (phase || recommendedAI || (targetFiles && targetFiles.length > 0)) {
    console.log();
  }

  console.log(pc.bold(pc.yellow('WHY THIS STEP: ')) + goal);
  console.log(pc.bold(pc.green('WHAT AI SHOULD PRODUCE: ')) + expectedOutput);
  console.log();

  if (warnings && warnings.length > 0) {
    console.log(pc.yellow('Warning — Context Gaps:'));
    for (const w of warnings) {
      console.log(pc.yellow(`  ${SYMBOLS.bullet} ${w}`));
    }
    console.log();
  }

  console.log(pc.dim(SYMBOLS.rule.repeat(60)));
  console.log(pc.bold('PROMPT FOR YOUR AI:'));
  console.log(pc.dim(SYMBOLS.rule.repeat(60)));
  console.log(prompt);
  console.log(pc.dim(SYMBOLS.rule.repeat(60)));
}

/**
 * Formats a key-value summary table.
 * @param {string} title
 * @param {Array<[string, string]>} pairs
 */
function displayKeyValueTable(title, pairs) {
  if (title) {
    console.log('\n' + pc.bold(pc.cyan(title)));
  }
  for (const [key, val] of pairs) {
    console.log(`  ${pc.dim(SYMBOLS.bullet)} ${pc.bold(key)}: ${val || pc.dim('Not set')}`);
  }
}

/**
 * Prints a banner header for build-with-ai
 */
function displayBanner() {
  const version = require('../package.json').version;
  const g = SYMBOLS;
  const rows = [
    `           build-with-ai  v${String(version).padEnd(20)}`,
    '  Zero-API, Step-by-Step AI Project Copilot'
  ];
  const width = Math.max(48, ...rows.map((row) => row.length));
  const body = rows.map((row) => ` ${g.side}${row.padEnd(width)}${g.side}`).join('\n');
  console.log(
    pc.bold(
      pc.cyan(
        `\n ${g.cornerTL}${g.hLine.repeat(width)}${g.cornerTR}\n${body}\n ${g.cornerBL}${g.hLine.repeat(width)}${g.cornerBR}`
      )
    )
  );
}

// Inquirer 8 leaves a prompt pending if stdin ends before an answer arrives;
// its process-exit handler then tries to pause an already closed readline.
async function promptUntilInputEnd(prompt) {
  if (process.stdin.isTTY || !prompt.ui) return await prompt;

  let endListener;
  let timer;
  const inputEnded = new Promise((_, reject) => {
    endListener = () => {
      if (timer) return;
      // A valid answer followed by EOF may resolve the prompt in this turn.
      // Give it a chance to settle before treating EOF as an interruption.
      timer = setImmediate(() => {
        try {
          prompt.ui.close();
        } catch (err) {
          // close() removes Inquirer's exit handler before pausing readline.
          // EOF may have already closed readline; other errors still matter.
          if (err?.code !== 'ERR_USE_AFTER_CLOSE') {
            reject(err);
            return;
          }
        }
        const error = new Error('Input ended before all prompts were answered.');
        error.code = 'PROMPT_INPUT_ENDED';
        reject(error);
      });
    };
    process.stdin.once('end', endListener);
    if (process.stdin.readableEnded) endListener();
  });
  try {
    return await Promise.race([prompt, inputEnded]);
  } finally {
    clearImmediate(timer);
    process.stdin.removeListener('end', endListener);
  }
}

/**
 * Prompts the user via inquirer, exiting cleanly when the prompt is
 * cancelled with Ctrl+C instead of dumping a stack trace.
 *
 * Inquirer rejects the prompt promise on SIGINT (an `ExitPromptError` in
 * newer versions, a "force closed" error in inquirer v8). That specific
 * cancellation is caught here: a friendly message is printed and the
 * process exits with status 130, the conventional exit code for SIGINT.
 * An exhausted input pipe exits 1 with guidance instead of a readline stack.
 * Any other error is re-thrown unchanged.
 *
 * @param {Array|object} questions - Inquirer questions, as accepted by inquirer.prompt
 * @param {object} [answers] - Optional pre-filled answers, as accepted by inquirer.prompt
 * @returns {Promise<object>} The prompt answers
 */
async function safePrompt(questions, answers) {
  if (!inquirer) {
    inquirer = require('inquirer');
  }
  try {
    return await promptUntilInputEnd(inquirer.prompt(questions, answers));
  } catch (err) {
    const inputEnded =
      err?.code === 'PROMPT_INPUT_ENDED' ||
      (err?.code === 'ERR_USE_AFTER_CLOSE' && !process.stdin.isTTY && process.stdin.readableEnded);
    if (inputEnded) {
      console.error(
        '\n' +
          pc.red(
            'Input ended before all prompts were answered. Run in an interactive terminal or pipe the remaining answers.'
          ) +
          '\nFor non-interactive init, use --yes or supply --template, --name, --level and --idea.'
      );
      process.exit(1);
    }
    const message = err && err.message ? String(err.message) : '';
    const cancelled = err && (err.name === 'ExitPromptError' || /force closed/i.test(message));
    if (!cancelled) {
      throw err;
    }
    console.log('\n' + pc.dim('Operation cancelled.'));
    process.exit(130);
  }
}

/**
 * Returns the entries of a step's `targetFiles` that do not exist under `baseDir`.
 * Non-string or blank entries are ignored.
 *
 * @param {string[]} [targetFiles] declared target files for the step
 * @param {string} [baseDir=process.cwd()] directory to resolve entries against
 * @returns {string[]} the missing entries, in their original order
 */
function findMissingTargetFiles(targetFiles, baseDir = process.cwd()) {
  if (!Array.isArray(targetFiles) || targetFiles.length === 0) return [];
  return targetFiles.filter(
    (entry) => typeof entry === 'string' && entry.trim() !== '' && !fs.existsSync(path.join(baseDir, entry))
  );
}

/**
 * Prints a friendly, non-blocking tip for each target file that has not been
 * created in the workspace yet. Safe to call with no or empty `targetFiles`.
 *
 * @param {string[]} [targetFiles] declared target files for the step
 * @param {string} [baseDir=process.cwd()] directory to resolve entries against
 * @returns {string[]} the missing entries
 */
function printTargetFileTips(targetFiles, baseDir = process.cwd()) {
  const missing = findMissingTargetFiles(targetFiles, baseDir);
  for (const entry of missing) {
    console.log(
      pc.dim(
        ` Tip: Target file "${entry}" was not found in the workspace yet. Remember to create it before proceeding!`
      )
    );
  }
  return missing;
}

/**
 * Returns the set of paths changed in the working tree according to
 * `git status --porcelain` (staged, unstaged and untracked files, relative
 * to `baseDir`), or `null` when `baseDir` is not inside a git repository or
 * git is unavailable. Never throws, so the `done` command stays clean
 * outside git repositories.
 *
 * @param {string} [baseDir=process.cwd()] directory to inspect
 * @returns {Set<string> | null} changed paths, or null when git is unusable
 */
function parseGitStatusPorcelain(out) {
  const files = new Set();
  // Split on CRLF too (Windows); do not trim, the leading space of a status code is significant.
  for (const line of String(out).split(/\r?\n/)) {
    if (line.length < 4) continue;
    let entry = line.slice(3);
    const arrow = entry.indexOf(' -> ');
    if (arrow !== -1) entry = entry.slice(arrow + 4); // renames: keep the new path
    if (entry.startsWith('"') && entry.endsWith('"') && entry.length > 1) {
      entry = entry.slice(1, -1); // git quotes paths with special characters
    }
    if (entry) files.add(entry);
  }
  return files;
}

function getGitChangedFiles(baseDir = process.cwd()) {
  try {
    const out = execFileSync('git', ['status', '--porcelain=v1'], {
      cwd: baseDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore']
    });
    return parseGitStatusPorcelain(out);
  } catch {
    return null;
  }
}

module.exports = {
  isUtf8Supported,
  SYMBOLS,
  formatElapsedTime,
  renderProgressBar,
  countUniqueCompletedSteps,
  displayStep,
  displayKeyValueTable,
  displayBanner,
  findMissingTargetFiles,
  printTargetFileTips,
  getGitChangedFiles,
  parseGitStatusPorcelain,
  safePrompt
};
