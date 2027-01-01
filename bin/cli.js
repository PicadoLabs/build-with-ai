#!/usr/bin/env node
const fs = require('fs');
const path = require('path');
const { fetchRegistry, filterTemplates } = require('../lib/registry');
const { Command } = require('commander');
const pc = require('picocolors');

const {
  isInitialized,
  loadState,
  saveState,
  loadContext,
  loadContextStrict,
  saveContext,
  saveHistory,
  getAllHistory,
  resetProject,
  saveSnapshot,
  loadSnapshot,
  deleteSnapshot,
  undoLastStep
} = require('../lib/state');
const { loadTemplates, getTemplate, resolveStepPrompt } = require('../lib/promptEngine');
const { setByPath, getByPath, deleteByPath, flattenObject } = require('../lib/contextBuilder');
const { runConfigEditor, formatEditorValue } = require('../lib/configEditor');
const { copyToClipboard, readFromClipboard } = require('../lib/clipboard');
const { parseDecisions } = require('../lib/decisionParser');
const {
  displayStep,
  renderProgressBar,
  countUniqueCompletedSteps,
  displayBanner,
  formatElapsedTime,
  printTargetFileTips,
  getGitChangedFiles,
  safePrompt
} = require('../lib/ui');
const { runInit } = require('../lib/init');
const { runValidate } = require('../lib/validate');
const { scaffoldTemplateFile, lintTemplateFile } = require('../lib/template');
const { runResume } = require('../lib/resume');
const { runExport, runSkillExport } = require('../lib/export');
const { runRulesExport } = require('../lib/rules');
const { buildStatusSummary } = require('../lib/status');
const { DEFAULT_PORT, startDashboardServer, openBrowser } = require('../lib/dashboard');
const { parseFileBlocks } = require('../lib/aiClient');
const { detectSlopMarkers } = require('../lib/stepRunner');
const logger = require('../lib/logger');

const program = new Command();
let activeDoneSnapshot = null;

function markActiveDoneContextWritten() {
  if (activeDoneSnapshot) activeDoneSnapshot.wroteContext = true;
}

function setDoneContextValue(context, key, value) {
  const keys = String(key).split('.');
  const ancestors = [];
  if (activeDoneSnapshot) {
    for (let index = 1; index < keys.length; index++) {
      const prefix = keys.slice(0, index).join('.');
      const ancestor = getByPath(context, prefix);
      if (ancestor === undefined || ancestor === null || typeof ancestor !== 'object') {
        ancestors.push(prefix);
      }
    }
  }
  if (!setByPath(context, key, value)) return false;
  if (activeDoneSnapshot) {
    activeDoneSnapshot.contextWrites.push({ key, value, ancestors });
  }
  return true;
}

function saveDoneContext(context) {
  if (!activeDoneSnapshot) {
    saveContext(context);
    return;
  }
  const { storageDir, contextWrites } = activeDoneSnapshot;
  let current;
  try {
    current = loadContextStrict(process.cwd(), storageDir);
  } catch {
    current = context;
  }
  for (const { key, value } of contextWrites) {
    setByPath(current, key, value);
  }
  saveContext(current, process.cwd(), storageDir);
}

function sameContextValue(left, right) {
  if (Object.is(left, right)) return true;
  if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object') {
    return false;
  }
  return JSON.stringify(left) === JSON.stringify(right);
}

function rollbackActiveDoneSnapshot() {
  if (!activeDoneSnapshot) return false;
  const { step, storageDir, wroteContext, contextWrites } = activeDoneSnapshot;
  activeDoneSnapshot = null;
  const snapshot = loadSnapshot(step, process.cwd(), storageDir);
  if (wroteContext && contextWrites.length > 0 && snapshot && snapshot.context) {
    let current;
    try {
      current = loadContextStrict(process.cwd(), storageDir);
    } catch (error) {
      logger.warn(
        `Could not read context.json while rolling back Step ${step}: ${error.message}. Left context.json and snapshot unchanged.`
      );
      return false;
    }
    for (let index = contextWrites.length - 1; index >= 0; index--) {
      const { key, value: writtenValue, ancestors = [] } = contextWrites[index];
      if (!sameContextValue(getByPath(current, key), writtenValue)) continue;
      const previousValue = getByPath(snapshot.context, key);
      if (previousValue === undefined) {
        deleteByPath(current, key);
      } else {
        setByPath(current, key, previousValue);
      }
      for (const ancestorPath of [...ancestors].reverse()) {
        const ancestorValue = getByPath(current, ancestorPath);
        if (ancestorValue === null || typeof ancestorValue !== 'object' || Array.isArray(ancestorValue)) continue;
        if (Object.keys(ancestorValue).length > 0) continue;
        const previousAncestor = getByPath(snapshot.context, ancestorPath);
        if (previousAncestor === undefined) {
          deleteByPath(current, ancestorPath);
        } else {
          setByPath(current, ancestorPath, previousAncestor);
        }
      }
    }
    saveContext(current, process.cwd(), storageDir);
  }
  deleteSnapshot(step, process.cwd(), storageDir);
  return true;
}

function requireInitializedProject() {
  if (isInitialized()) return;
  logger.error('No project found in this directory. Run `npx build-with-ai init` first.');
  process.exit(1);
}

const { getMappings } = require('../lib/models');
const { buildTokenBudget, formatBudgetWarning } = require('../lib/tokenBudget');

program
  .command('models')
  .description('Display active AI model capability mappings')
  .action(() => {
    const mappings = getMappings();
    console.log('\nActive Capability Mappings:\n');
    console.table(
      Object.entries(mappings).map(([alias, model]) => ({
        'Capability Alias': alias,
        'Mapped Model(s)': model
      }))
    );
  });

program
  .name('build-with-ai')
  .description('A minimal, zero-API CLI guiding developers through building software projects with AI.')
  .version(require('../package.json').version);

program
  .command('mcp')
  .description('Start a native Model Context Protocol (MCP) stdio server exposing the workflow as tools.')
  .action(() => {
    const { runMcpServer } = require('../lib/mcp');
    runMcpServer().catch((err) => {
      process.stderr.write(`MCP server error: ${err && err.message ? err.message : String(err)}\n`);
      process.exitCode = 1;
    });
  });

/**
 * Validates a CLI stepNumber argument against 1..totalSteps.
 *
 * @param {string|number} stepNumber
 * @param {number} totalSteps
 * @returns {{ valid: true, step: number } | { valid: false, reason: 'format' | 'range' }}
 */
function validateStepNumberArg(stepNumber, totalSteps) {
  const raw = String(stepNumber);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) < 1) {
    return { valid: false, reason: 'format' };
  }
  const step = Number(raw);
  if (!Number.isInteger(totalSteps) || totalSteps < 1 || step > totalSteps) {
    return { valid: false, reason: 'range' };
  }
  return { valid: true, step };
}

program
  .command('history [stepNumber]')
  .description('List recorded step logs or display the full markdown for a step.')
  .option('--json', 'Output history entries as JSON')
  .action((stepNumber, options) => {
    requireInitializedProject();
    let requestedStep = null;
    if (stepNumber !== undefined) {
      const state = loadState();
      const template = getTemplate(state.templateId);
      const totalSteps = template ? template.steps.length : state.totalSteps || 0;
      const validation = validateStepNumberArg(stepNumber, totalSteps);
      if (!validation.valid) {
        if (validation.reason === 'range' && totalSteps > 0) {
          logger.error(
            `Step number must be a positive integer between 1 and ${totalSteps}. Example: \`npx build-with-ai history 2\`.`
          );
        } else {
          logger.error('Step number must be a positive integer. Example: `npx build-with-ai history 2`.');
        }
        process.exit(1);
      }
      requestedStep = validation.step;
    }
    const history = getAllHistory();
    if (options.json) {
      if (requestedStep !== null) {
        const entry = history.find((item) => item.step === requestedStep);
        if (!entry) {
          logger.error(
            `No recorded history for step ${requestedStep}. Run \`npx build-with-ai history\` to list available logs.`
          );
          process.exit(1);
        }
        console.log(JSON.stringify(entry, null, 2));
        return;
      }
      console.log(JSON.stringify(history, null, 2));
      return;
    }
    if (requestedStep !== null) {
      const entry = history.find((item) => item.step === requestedStep);
      if (!entry) {
        logger.error(
          `No recorded history for step ${requestedStep}. Run \`npx build-with-ai history\` to list available logs.`
        );
        process.exit(1);
      }
      process.stdout.write(entry.content);
      return;
    }
    if (history.length === 0) {
      console.log('No recorded step history yet. Complete a step with `npx build-with-ai done` first.');
      return;
    }
    for (const entry of history) {
      console.log(`${entry.filename}  ${entry.modifiedAt}`);
    }
  });

// ─────────────────────────────────────────────────
// 1. `init` command
// ─────────────────────────────────────────────────
program
  .command('init')
  .description('Initialize a new AI-guided project workflow in the current directory.')
  .option('-f, --force', 'Force re-initialization if project already exists')
  .option(
    '-t, --template <id|path|url>',
    'Use a built-in template by ID, or load a custom template from a local file path or remote HTTPS URL'
  )
  .option('-y, --yes', 'Run without prompts, using defaults for any missing values')
  .option('--name <string>', 'Project name for non-interactive initialization')
  .option('--level <level>', 'Experience level: Beginner, Intermediate, or Experienced')
  .option('--idea <string>', 'One-line project idea / problem description')
  .option(
    '--rules',
    'Sync editor rule files (.cursorrules, .windsurfrules, CLAUDE.md, AGENTS.md) from context.json after init'
  )
  .action(async (options) => {
    await runInit({ ...options, nonInteractive: !process.stdin.isTTY });
    if (options.rules) {
      if (!isInitialized()) return;
      if ((await runRulesExport(process.cwd(), {})) === false) process.exitCode = 1;
    }
  });

program
  .command('validate')
  .description('Validate the project context and template without changing any files.')
  .option('-t, --template <path>', 'Validate a local template JSON file')
  .action((options) => {
    if (!runValidate(options)) process.exitCode = 1;
  });

// ─────────────────────────────────────────────────
// Git merge driver for context.json (#219)
// ─────────────────────────────────────────────────
// A custom driver (`merge-driver %O %A %B`) merges .buildwithai/context.json
// structurally across branches, so merging never leaves git conflict
// markers inside the JSON. `git-setup` registers it in this repository.
program
  .command('merge-driver <base> <current> <other>')
  .description(
    'Three-way merge for context.json (git merge driver: invoked as merge-driver %O %A %B, writes the result to <current>).'
  )
  .action((base, current, other) => {
    const { mergeContextFiles } = require('../lib/mergeDriver');
    let result;
    try {
      result = mergeContextFiles(base, current, other);
    } catch (error) {
      logger.error(error.message);
      process.exit(1);
    }
    try {
      fs.writeFileSync(current, `${JSON.stringify(result.merged, null, 2)}\n`, 'utf8');
    } catch (error) {
      logger.error(`Unable to write merged context to ${current}: ${error.message}`);
      process.exit(1);
    }
    for (const conflict of result.conflicts) {
      logger.warn(
        `Merge conflict on "${conflict.key}" (both branches changed it): kept the current-branch value; ` +
          `recorded under "mergeConflicts" in context.json.`
      );
    }
    logger.success(
      `Merged context.json${result.conflicts.length > 0 ? ` with ${result.conflicts.length} conflict(s) recorded` : ' cleanly'}.`
    );
  });

program
  .command('git-setup')
  .description('Register the build-with-ai merge driver for .buildwithai/context.json in this git repository.')
  .action(() => {
    const { setupGitMergeDriver } = require('../lib/mergeDriver');
    try {
      const { driver, attributesAdded } = setupGitMergeDriver(process.cwd());
      logger.success(`Merge driver registered: git config merge.buildwithai.driver "${driver}".`);
      if (attributesAdded) {
        logger.success('Added ".buildwithai/context.json merge=buildwithai" to .gitattributes.');
      } else {
        logger.info('.gitattributes already maps context.json to the merge driver.');
      }
    } catch (error) {
      logger.error(error.message);
      process.exit(1);
    }
  });

// ─────────────────────────────────────────────────
// Template authoring (#221)
// ─────────────────────────────────────────────────
const templateCommand = program.command('template').description('Author and validate workflow templates.');

templateCommand
  .command('new <name>')
  .description('Scaffold a boilerplate <name>.json template with metadata, steps, placeholders, and phases.')
  .action((name) => {
    try {
      const { filePath } = scaffoldTemplateFile(name);
      logger.success(`Template scaffolded at ${filePath}`);
      console.log();
      console.log(pc.dim('Next steps:'));
      console.log(pc.dim('  1. Edit the example steps to fit your workflow.'));
      console.log(pc.dim(`  2. Run \`npx build-with-ai template lint ${name}.json\` to validate it.`));
      console.log(pc.dim('  3. Use it with `npx build-with-ai init --template <path>`.'));
      console.log();
    } catch (error) {
      logger.error(error.message);
      process.exitCode = 1;
    }
  });

templateCommand
  .command('lint <path>')
  .description(
    'Strictly validate a template JSON file: schema, step numbers, kebab-case ids, and dependency resolution.'
  )
  .action((filePath) => {
    const { valid, errors } = lintTemplateFile(filePath);
    if (!valid) {
      console.error('Template lint failed:');
      for (const error of errors) console.error(`  ${error}`);
      process.exitCode = 1;
      return;
    }
    logger.success(`Template is valid: ${filePath}`);
  });

// ─────────────────────────────────────────────────
// BYOK autonomous step runner (#108)
// ─────────────────────────────────────────────────
// Dispatches the current step's prompt to the developer's own AI provider,
// writes the returned file blocks into the project, records any decisions,
// saves the raw response to history, and advances the workflow — without
// the copy/paste round-trip. Default `next` behavior is untouched.
async function runAutonomousStep({ state, context, totalSteps, currentStepNum, resolvedPrompt, targetFiles, options }) {
  const {
    resolveProviderConfig,
    chatCompletion,
    runArchitectCoderPipeline,
    renderDiff,
    buildRunSystemPrompt
  } = require('../lib/aiClient');
  const { planStepResponse, applyStepResponse } = require('../lib/stepRunner');

  let providerConfig;
  try {
    providerConfig = resolveProviderConfig({
      provider: options.provider,
      apiKey: options.apiKey,
      baseUrl: options.baseUrl,
      model: options.model,
      contextWindow: options.contextWindow
    });
  } catch (err) {
    logger.error(err.message);
    process.exit(1);
  }

  if (providerConfig.needsKey && !providerConfig.apiKey) {
    logger.error(
      `No API key for provider "${providerConfig.provider}". ` +
        `Pass --api-key, set ${providerConfig.envPrefix}_API_KEY, ` +
        `or add ${providerConfig.envPrefix}_API_KEY=<key> to .buildwithai/.env (gitignored).`
    );
    process.exit(1);
  }

  console.log();
  logger.info(
    `Autonomous run: step ${currentStepNum}/${totalSteps} via ${providerConfig.provider} (${providerConfig.model}).`
  );

  const system = buildRunSystemPrompt({
    stepNum: currentStepNum,
    totalSteps,
    targetFiles
  });

  // Advisory only (#215): warn before sending a prompt that nears or
  // exceeds the model's context window, but never block the run.
  const budgetWarning = formatBudgetWarning(
    buildTokenBudget({
      prompt: resolvedPrompt,
      systemPrompt: system,
      provider: providerConfig.provider,
      model: providerConfig.model,
      contextWindow: providerConfig.contextWindow
    }),
    { envPrefix: providerConfig.envPrefix }
  );
  if (budgetWarning) {
    logger.warn(budgetWarning);
  }

  // Closed-loop verification (#214): when --verify is set, the step's
  // files are checked by running the command after each attempt, and a
  // failure sends the output back to the model for a corrected attempt.
  const verifyCommand =
    typeof options.verify === 'string' && options.verify.trim() !== '' ? options.verify.trim() : null;
  let maxRetries = 0;
  let verifyHelpers = null;
  if (verifyCommand) {
    const { parseMaxRetries, runVerificationCommand, buildSelfHealingPrompt } = require('../lib/verify');
    try {
      maxRetries = parseMaxRetries(options.maxRetries);
    } catch (err) {
      logger.error(err.message);
      process.exit(1);
    }
    verifyHelpers = { runVerificationCommand, buildSelfHealingPrompt };
  }

  // Dispatches one model call: the first attempt sends the step prompt;
  // a retry sends the step prompt plus the self-healing prompt built from
  // the failed verification output. A retry always uses a plain chat
  // completion, even when the first attempt ran the pipeline — re-running
  // Architect → Coder → Reviewer for a test failure would discard the
  // reviewer's approval of the rest of the step.
  async function callModel(healingPrompt) {
    try {
      if (healingPrompt) {
        return await chatCompletion(providerConfig, [
          { role: 'system', content: system },
          { role: 'user', content: `${resolvedPrompt}\n\n${healingPrompt}` }
        ]);
      }
      if (options.pipeline) {
        const requestedPipeline = options.pipeline.split(',').map((agent) => agent.trim().toLowerCase());

        if (requestedPipeline.join(',') !== 'architect,coder,reviewer') {
          throw new Error('Invalid pipeline. Use --pipeline architect,coder,reviewer');
        }

        logger.info('Running Architect → Coder → Reviewer pipeline...');

        const pipelineResult = await runArchitectCoderPipeline({
          providerConfig,
          resolvedPrompt,
          stepNum: currentStepNum,
          totalSteps,
          targetFiles,
          context
        });

        // Use only the Coder response returned after Reviewer approval.
        return pipelineResult.coderResponse;
      }
      return await chatCompletion(providerConfig, [
        { role: 'system', content: system },
        { role: 'user', content: resolvedPrompt }
      ]);
    } catch (err) {
      logger.error(`AI request failed: ${err.message}`);
      process.exit(1);
    }
  }

  let response = await callModel(null);
  const cwd = process.cwd();
  let plan;
  let apply = true;
  let result;
  let snapshotSaved = false;
  for (let attempt = 0; ; attempt++) {
    plan = planStepResponse(cwd, response, targetFiles);
    // Blocks without a closing fence are truncated: warn and never write
    // partial content to disk (#213).
    for (const truncatedPath of plan.truncated) {
      logger.warn(`Skipping truncated file block "${truncatedPath}" (missing closing fence) — not written.`);
    }
    for (const warning of plan.slopWarnings) {
      logger.warn(`Possible slop marker (${warning.marker}) in "${warning.path}:${warning.line}": ${warning.snippet}`);
    }
    if (plan.blocks.length === 0) {
      logger.warn('The AI response contained no file blocks.');
    } else {
      for (const unsafePath of plan.unsafe) {
        logger.warn(`Skipping unsafe path "${unsafePath}" (outside the project directory).`);
      }

      // The review prompt runs once, on the first attempt; a retry after a
      // failed verification re-applies the corrected blocks directly.
      if (options.review && attempt === 0 && plan.applicable.length > 0) {
        console.log();
        console.log(pc.bold(pc.cyan('Proposed changes:')));
        for (const { block, absolute } of plan.applicable) {
          const oldText = fs.existsSync(absolute) ? fs.readFileSync(absolute, 'utf8') : '';
          console.log();
          console.log(pc.bold(`--- ${block.path}${oldText ? '' : ' (new file)'}`));
          console.log(renderDiff(oldText, block.content));
        }
        console.log();
        ({ apply } = await safePrompt([
          { type: 'confirm', name: 'apply', message: 'Apply these file changes?', default: true }
        ]));
      }
      if (!apply) {
        console.log(pc.dim('File changes discarded.'));
        return;
      }
    }

    // Save the pre-step state once, after review approval and before
    // any files are written. Retain it for verification rollback (#182).
    if (!snapshotSaved) {
      saveSnapshot(currentStepNum);
      snapshotSaved = true;
    }

    // Without verification, apply and finalize the response immediately.
    if (!verifyCommand) {
      result = applyStepResponse({
        cwd,
        state,
        context,
        stepNum: currentStepNum,
        response,
        plan,
        writeFiles: apply,
        force: options.force === true
      });
      break;
    }

    // Verification pass: write the files WITHOUT recording decisions or
    // advancing, so the check runs against the real files while a failure
    // still leaves the step open.
    result = applyStepResponse({
      cwd,
      state,
      context,
      stepNum: currentStepNum,
      response,
      plan,
      writeFiles: apply,
      force: options.force === true,
      finalize: false
    });
    const { runVerificationCommand, buildSelfHealingPrompt } = verifyHelpers;
    const verification = runVerificationCommand(verifyCommand, cwd);
    if (verification.ok) {
      logger.success(`Verification passed: \`${verifyCommand}\`.`);
      // Record decisions, history and the advance from the passing
      // response; the files are already on disk, so do not write them
      // again. The write report still comes from the verification pass.
      const finalized = applyStepResponse({
        cwd,
        state,
        context,
        stepNum: currentStepNum,
        response,
        plan,
        writeFiles: false,
        force: options.force === true
      });
      result = { ...finalized, writes: result.writes, files: result.files, invalid: result.invalid };
      break;
    }
    if (attempt >= maxRetries) {
      logger.error(
        `Verification failed after ${attempt + 1} attempt(s): \`${verifyCommand}\` ` +
          (verification.timedOut
            ? 'timed out.'
            : `exited with code ${verification.exitCode === null ? 'unknown' : verification.exitCode}.`) +
          ` Step ${currentStepNum} was NOT advanced — fix the failing check and run ` +
          "`npx build-with-ai next --run` again. The last attempt's files are on disk for review; " +
          'run `npx build-with-ai undo` to roll back.'
      );
      process.exit(1);
    }
    logger.warn(
      `Verification failed (attempt ${attempt + 1}/${maxRetries + 1}): ` +
        (verification.timedOut ? 'the command timed out.' : `exit code ${verification.exitCode}.`) +
        ' Asking the model to fix it.'
    );
    response = await callModel(
      buildSelfHealingPrompt({
        command: verifyCommand,
        verification,
        stepNum: currentStepNum,
        totalSteps
      })
    );
  }
  for (const write of result.writes) {
    if (write.written) {
      logger.success(`${write.created ? 'Created' : 'Updated'} ${write.path}`);
      if (write.validationError) {
        logger.warn(`Wrote ${write.path} despite invalid syntax (--force): ${write.validationError}`);
      }
    } else if (write.skipped) {
      logger.warn(`Skipping "${write.path}": ${write.skipped}.`);
    }
  }
  if (plan.decisionsError) {
    logger.warn(plan.decisionsError);
  }

  const skipped = plan.truncated.length + plan.unsafe.length + result.invalid.length;
  console.log();
  logger.success(
    `Step ${currentStepNum} complete: ${result.files.length} file(s) written` +
      (skipped > 0 ? `, ${skipped} skipped` : '') +
      (result.recorded.length > 0 ? `, ${result.recorded.length} decision(s) recorded` : '') +
      `. Advanced to step ${result.nextStep}/${totalSteps}.`
  );
}

// ─────────────────────────────────────────────────
// Shared command controllers (#144).
// Each subcommand's action handler and the default interactive launcher
// call the same controller, so the menu can no longer drift out of sync
// with the direct CLI invocations (e.g. BUILD_WITH_AI_NO_COPY, --run,
// deduplicated status logic).
// ─────────────────────────────────────────────────

/**
 * Token budget for `next --json` (#215): what `next --run` would send (the
 * step prompt plus the run system prompt) against the provider and model it
 * would use. A provider that cannot be resolved yields an unknown window
 * instead of failing; an invalid --context-window is reported as an error.
 */
function buildNextTokenBudget({ currentStepNum, totalSteps, resolvedPrompt, targetFiles, options }) {
  const { resolveProviderConfig, buildRunSystemPrompt } = require('../lib/aiClient');
  let providerConfig = null;
  try {
    providerConfig = resolveProviderConfig({
      provider: options.provider,
      baseUrl: options.baseUrl,
      model: options.model,
      contextWindow: options.contextWindow
    });
  } catch (err) {
    if (err.code === 'INVALID_CONTEXT_WINDOW') {
      logger.error(err.message);
      process.exit(1);
    }
  }
  return buildTokenBudget({
    prompt: resolvedPrompt,
    systemPrompt: buildRunSystemPrompt({ stepNum: currentStepNum, totalSteps, targetFiles }),
    provider: providerConfig ? providerConfig.provider : options.provider || null,
    model: providerConfig ? providerConfig.model : options.model || null,
    contextWindow: providerConfig ? providerConfig.contextWindow : null
  });
}

async function runNextCommand(options = {}) {
  requireInitializedProject();

  const state = loadState();
  const context = loadContext();
  const template = getTemplate(state.templateId);

  if (!template) {
    logger.error(
      `Template "${state.templateId}" not found. Run \`npx build-with-ai list\` to view available templates.`
    );
    process.exit(1);
  }

  const totalSteps = template.steps ? template.steps.length : 0;
  const currentStepNum = state.currentStep || 1;

  if (currentStepNum > totalSteps) {
    if (options.raw) {
      console.log('');
      return;
    }
    console.log();
    logger.success(pc.bold('All steps in this template are complete!'));
    console.log();
    console.log(
      pc.cyan('Run ') +
        pc.bold(pc.green('npx build-with-ai export')) +
        pc.cyan(' to generate your README, BUILD_LOG, and CONTEXT documentation.')
    );
    console.log();
    return;
  }

  const currentStep = template.steps[currentStepNum - 1];
  const { resolvedPrompt, warnings, targetFiles, recommendedAI } = resolveStepPrompt(currentStep, context);

  // BYOK autonomous mode: dispatch the prompt to the model, apply the
  // returned file blocks + decisions, and advance (#108)
  if (options.run) {
    await runAutonomousStep({
      state,
      context,
      totalSteps,
      currentStepNum,
      resolvedPrompt,
      targetFiles,
      options
    });
    return;
  }

  // --verify / --max-retries only mean anything with --run (#214).
  if (options.verify) {
    logger.warn('--verify only applies with --run; ignoring it for this command.');
  } else if (options.maxRetries !== undefined) {
    logger.warn('--max-retries only applies with --run --verify; ignoring it for this command.');
  }

  // --json mode
  if (options.json) {
    const output = {
      step: currentStepNum,
      totalSteps,
      title: currentStep.title,
      phase: currentStep.phase || '',
      goal: currentStep.goal,
      expectedOutput: currentStep.expectedOutput,
      recommendedAI,
      targetFiles,
      warnings,
      prompt: resolvedPrompt,
      tokenBudget: buildNextTokenBudget({ currentStepNum, totalSteps, resolvedPrompt, targetFiles, options })
    };
    console.log(JSON.stringify(output, null, 2));
    return;
  }

  // --raw mode: print only the prompt string
  if (options.raw) {
    console.log(resolvedPrompt);
    return;
  }

  // Standard display
  displayStep({
    stepNum: currentStepNum,
    totalSteps,
    title: currentStep.title,
    phase: currentStep.phase || '',
    goal: currentStep.goal,
    expectedOutput: currentStep.expectedOutput,
    prompt: resolvedPrompt,
    warnings,
    targetFiles,
    recommendedAI
  });

  const skipCopy = options.copy === false || process.env.BUILD_WITH_AI_NO_COPY === '1';
  const copied = skipCopy ? false : await copyToClipboard(resolvedPrompt);
  console.log();
  if (skipCopy) {
    console.log(pc.dim('Clipboard copy skipped.'));
  } else if (copied) {
    console.log(pc.green(pc.bold('Prompt copied to clipboard')));
  } else {
    console.log(pc.yellow('Copy the prompt above and paste it into your AI assistant.'));
  }
  console.log();
  console.log(pc.dim('When done with your AI conversation, run: ') + pc.bold(pc.cyan('npx build-with-ai done')));
  console.log();
}

async function runJumpCommand(stepNumber) {
  requireInitializedProject();

  const state = loadState();
  const template = getTemplate(state.templateId);
  const totalSteps = template ? template.steps.length : state.totalSteps || 0;

  let target;

  if (stepNumber !== undefined) {
    const validation = validateStepNumberArg(stepNumber, totalSteps);
    if (!validation.valid) {
      logger.error(`Invalid step number. Must be between 1 and ${totalSteps}.`);
      process.exit(1);
    }
    target = validation.step;
  } else {
    // Interactive step picker
    if (!template || !template.steps) {
      logger.error('Template not found. Cannot list steps.');
      process.exit(1);
    }
    const { picked } = await safePrompt([
      {
        type: 'list',
        name: 'picked',
        message: 'Select a step to jump to:',
        choices: template.steps.map((s, idx) => {
          const num = idx + 1;
          const isDone = (state.completedSteps || []).includes(num);
          const isCurrent = state.currentStep === num;
          const icon = isDone ? pc.green('✔') : isCurrent ? pc.cyan('➤') : pc.dim('○');
          return {
            name: `${icon} Step ${num}: ${s.title} [${s.phase || 'General'}]`,
            value: num
          };
        })
      }
    ]);
    target = picked;
  }

  if (!Number.isInteger(target) || target < 1 || target > totalSteps) {
    logger.error(`Invalid step number. Must be between 1 and ${totalSteps}.`);
    process.exit(1);
  }

  state.currentStep = target;
  saveState(state);

  console.log();
  logger.success(`Jumped to Step ${target}/${totalSteps}.`);
  console.log(pc.dim('History and context decisions are intact.'));
  console.log(
    pc.cyan('Run ') + pc.bold(pc.green('npx build-with-ai next')) + pc.cyan(" to generate this step's prompt.")
  );
  console.log();
}

function runContextCommand(key) {
  requireInitializedProject();

  const context = loadContext();

  if (key) {
    const val = getByPath(context, key);
    if (val === undefined || val === null) {
      logger.warn(`No value found for key "${key}" in context.json.`);
    } else {
      console.log();
      console.log(`${pc.bold(pc.cyan(key))}: ${typeof val === 'object' ? JSON.stringify(val, null, 2) : val}`);
      console.log();
    }
    return;
  }

  // Show all decisions
  const flat = flattenObject(context);
  const entries = Object.entries(flat);

  console.log();
  console.log(pc.bold(pc.cyan('RECORDED CONTEXT DECISIONS:')));
  console.log(pc.dim('─'.repeat(55)));

  if (entries.length === 0) {
    console.log(pc.dim('No decisions recorded yet. Run `npx build-with-ai done` after completing a step.'));
  } else {
    for (const [k, v] of entries) {
      const valStr = typeof v === 'object' ? JSON.stringify(v) : String(v);
      const truncated = valStr.length > 90 ? valStr.substring(0, 87) + '...' : valStr;
      console.log(`  ${pc.dim('•')} ${pc.bold(k)}: ${truncated}`);
    }
  }
  console.log();
  console.log(pc.dim('Tip: Use `npx build-with-ai set <key> <value>` to update any decision.'));
  console.log();
}

function runStatusCommand(options = {}) {
  requireInitializedProject();

  const state = loadState();
  const context = loadContext();
  const template = getTemplate(state.templateId);

  const summary = buildStatusSummary(state, context, template);
  if (options.json) {
    console.log(JSON.stringify(summary, null, 2));
    return;
  }

  const {
    totalSteps,
    currentStep: currentStepNum,
    completedSteps: completedList,
    completedCount,
    exportReady,
    decisions
  } = summary;

  console.log();
  console.log(pc.bold(pc.cyan(`PROJECT STATUS: ${state.projectName}`)));
  console.log(pc.dim('─'.repeat(55)));
  console.log(`${pc.bold('Template:')} ${state.templateTitle || state.templateId}`);
  console.log(`${pc.bold('Experience:')} ${state.experienceLevel}`);
  console.log(`${pc.bold('Idea:')} ${state.projectIdea}`);
  console.log(`${pc.bold('Progress:')} ${renderProgressBar(completedCount, totalSteps)}`);
  const now = Date.now();
  const updatedAge = formatElapsedTime(state.updatedAt, now);
  console.log(`${pc.bold('Time Elapsed:')} ${formatElapsedTime(state.startedAt, now)}`);
  console.log(`${pc.bold('Last Updated:')} ${updatedAge === 'Unknown' ? updatedAge : `${updatedAge} ago`}`);
  console.log(`${pc.bold('Decisions Count:')} ${Object.keys(flattenObject(context.decisions || {})).length}`);
  console.log(`${pc.bold('Export Readiness:')} ${exportReady ? 'Ready' : 'In progress'}`);
  console.log();

  if (template && template.steps) {
    console.log(pc.bold('WORKFLOW STEPS:'));
    template.steps.forEach((step, idx) => {
      const stepNum = idx + 1;
      let prefix;
      let titleFormatted;

      if (completedList.includes(stepNum)) {
        prefix = pc.green('  ✔');
        titleFormatted = pc.dim(`${stepNum}. ${step.title} [${step.phase || 'General'}]`);
      } else if (stepNum === currentStepNum) {
        prefix = pc.cyan('  ➤');
        titleFormatted = pc.bold(pc.cyan(`${stepNum}. ${step.title} [${step.phase || 'General'}] (Current)`));
      } else {
        prefix = pc.dim('  ○');
        titleFormatted = pc.dim(`${stepNum}. ${step.title} [${step.phase || 'General'}]`);
      }
      console.log(`${prefix} ${titleFormatted}`);
    });
    console.log();
  }

  const entries = Object.entries(decisions);
  if (entries.length > 0) {
    console.log(pc.bold(pc.magenta('RECORDED DECISIONS:')));
    for (const [k, v] of entries) {
      const label = k.replace(/([A-Z])/g, ' $1').replace(/^./, (str) => str.toUpperCase());
      const valStr = typeof v === 'object' ? JSON.stringify(v) : String(v);
      console.log(`  ${pc.dim('•')} ${pc.bold(label)}: ${valStr}`);
    }
    console.log();
  }

  console.log(pc.dim('Tip: Use `npx build-with-ai set <key> <value>` to update any recorded decision.'));
  console.log();
}

async function runUiCommand(options = {}) {
  requireInitializedProject();

  const port = Number(options.port);
  if (!/^\d+$/.test(String(options.port)) || port > 65535) {
    logger.error('Invalid port. Use a whole number between 0 and 65535.');
    process.exit(1);
  }

  let server;
  let url;
  try {
    ({ server, url } = await startDashboardServer({ cwd: process.cwd(), port }));
  } catch (error) {
    logger.error(error.message);
    process.exit(1);
  }

  console.log();
  logger.success(`Dashboard running at ${pc.bold(pc.cyan(url))}`);
  console.log(pc.dim('  Serving this project on 127.0.0.1 only. Press Ctrl+C to stop.'));
  console.log();

  if (options.open && process.stdout.isTTY && !process.env.CI) {
    if (!(await openBrowser(url))) {
      logger.warn(`Could not open a browser automatically. Visit ${url} instead.`);
    }
  }

  const shutdown = () => {
    server.close(() => process.exit(0));
    // Idle keep-alive connections from the browser would otherwise delay exit.
    server.closeAllConnections?.();
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

async function runExportCommand(options = {}) {
  requireInitializedProject();
  if (options.rules) {
    if ((await runRulesExport(process.cwd(), options)) === false) {
      process.exitCode = 1;
      return;
    }
    if (options.skill && (await runSkillExport(process.cwd(), options)) === false) {
      process.exitCode = 1;
    }
    return;
  }
  if ((await runExport(process.cwd(), options)) === false) process.exitCode = 1;
}

// ─────────────────────────────────────────────────
// 2. `next` command
// ─────────────────────────────────────────────────
program
  .command('next')
  .description('Generate and copy the prompt for the current step.')
  .option('--raw', 'Print only the raw prompt string (useful for piping to other tools)')
  .option('--json', 'Print the full step data as JSON')
  .option('--no-copy', 'Skip copying the prompt to the clipboard')
  .option(
    '--run',
    'BYOK autonomous mode: send the step prompt to your AI provider, write the returned files, and advance'
  )
  .option(
    '--provider <name>',
    'AI provider for --run: openai, anthropic, gemini, deepseek, groq, together, ollama, jev'
  )
  .option('--api-key <key>', 'API key for --run (overrides env vars and .buildwithai/.env)')
  .option('--model <model>', 'Model id override for --run')
  .option('--base-url <url>', 'API base URL override for --run')
  .option(
    '--context-window <tokens>',
    'Model context window in tokens for --run and --json token budgets (overrides the built-in estimate)'
  )
  .option('--review', 'With --run: show a colored diff of the proposed file changes and confirm before applying')
  .option('--force', 'With --run: write file blocks even when syntax validation fails')
  .option('--pipeline <agents>', 'Run a multi-agent pipeline: architect,coder,reviewer')
  .option(
    '--verify <command>',
    'With --run: run this command (e.g. "npm test") after writing the step files, and retry the step with a self-healing prompt when it fails'
  )
  .option(
    '--max-retries <n>',
    'With --verify: how many self-healing retries to attempt after a failed verification (default 2)'
  )
  .action(async (options) => {
    await runNextCommand(options);
  });

// ─────────────────────────────────────────────────
// 3. `done` command
// ─────────────────────────────────────────────────
program
  .command('done')
  .description('Record AI decisions/response for the current step and advance.')
  .option('--from-clipboard', 'Read the AI response from the system clipboard and auto-extract decisions')
  .option('--auto', 'Alias for --from-clipboard')
  .action(async (options) => {
    requireInitializedProject();

    const state = loadState();
    const context = loadContext();
    const template = getTemplate(state.templateId);

    if (!template) {
      logger.error(`Template "${state.templateId}" not found.`);
      process.exit(1);
    }

    const totalSteps = template.steps ? template.steps.length : 0;
    const currentStepNum = state.currentStep || 1;

    if (currentStepNum > totalSteps) {
      logger.info('All steps have already been completed.');
      console.log(
        pc.cyan('Run ') + pc.bold(pc.green('npx build-with-ai export')) + pc.cyan(' to generate documentation.')
      );
      return;
    }

    const currentStep = template.steps[currentStepNum - 1];
    const stepWrites = Array.isArray(currentStep.writes) ? currentStep.writes : [];

    const useClipboard = Boolean(options.fromClipboard || options.auto);
    const clipboardText = useClipboard ? await readFromClipboard() : null;
    if (clipboardText) {
      const { resolvedPrompt } = resolveStepPrompt(currentStep, context);
      const normalize = (text) => text.replace(/\r\n/g, '\n').trim();
      if (normalize(clipboardText) === normalize(resolvedPrompt)) {
        logger.error('Clipboard still contains the current step prompt. Copy the AI response and try again.');
        process.exitCode = 1;
        return;
      }
    }

    console.log('\n' + pc.bold(pc.cyan(`Completing Step ${currentStepNum}/${totalSteps}: ${currentStep.title}`)));
    console.log();

    // Snapshot state.json + context.json BEFORE this step's decisions are
    // recorded, so `npx build-with-ai undo` can restore the exact pre-step
    // state (#115). Removed again below if the user declines to advance.
    const snapshotPath = saveSnapshot(currentStepNum);
    activeDoneSnapshot = snapshotPath
      ? {
          step: currentStepNum,
          storageDir: path.dirname(path.dirname(snapshotPath)),
          wroteContext: false,
          contextWrites: []
        }
      : null;

    // Soft, non-blocking nudge: warn if the step's declared target files
    // have not been created in the workspace yet.
    const missingTargets = printTargetFileTips(currentStep.targetFiles);

    // Pre-flight verification (#112): compare the git working tree against
    // the step's target files. Missing targets get an explicit warning and
    // the developer can keep the step open instead of advancing.
    if (missingTargets.length > 0) {
      const declaredTargets = Array.isArray(currentStep.targetFiles) ? currentStep.targetFiles : [];
      const changed = getGitChangedFiles();
      if (changed) {
        const touched = declaredTargets.filter((entry) => typeof entry === 'string' && changed.has(entry));
        if (touched.length > 0) {
          console.log(pc.dim(` Changed in git: ${touched.map((entry) => `"${entry}"`).join(', ')}`));
        }
      }
      for (const entry of missingTargets) {
        console.log(pc.yellow(`Warning: Target file "${entry}" was not found in the workspace.`));
      }
      console.log();
      const { advanceAnyway } = await safePrompt([
        {
          type: 'confirm',
          name: 'advanceAnyway',
          message: 'Some target files are missing. Advance to the next step anyway?',
          default: false
        }
      ]);
      if (!advanceAnyway) {
        rollbackActiveDoneSnapshot();
        console.log(
          pc.dim('Keeping the current step open. Create the missing files, then run `npx build-with-ai done` again.')
        );
        return;
      }
    }

    // --from-clipboard / --auto (#111): read the AI response straight from the
    // system clipboard, save the full markdown to history/, and heuristically
    // extract the step's decision keys. Falls back to interactive prompts when
    // the clipboard is empty or unreadable.
    if (useClipboard) {
      if (clipboardText) {
        const savedPath = saveHistory(currentStepNum, clipboardText);
        logger.success(`Saved clipboard response to ${savedPath}`);
      } else {
        console.log(pc.yellow('Could not read any text from the clipboard. Falling back to interactive prompts.'));
      }
    }

    if (clipboardText) {
      try {
        const targetFiles = Array.isArray(currentStep?.targetFiles) ? currentStep.targetFiles : undefined;
        const slopWarnings = detectSlopMarkers(parseFileBlocks(clipboardText, targetFiles));
        for (const warning of slopWarnings) {
          logger.warn(
            `Possible slop marker (${warning.marker}) in "${warning.path}:${warning.line}": ${warning.snippet}`
          );
        }
      } catch {
        // Slop marker warnings are advisory and must not break done --from-clipboard.
      }
      const { found, missing } = parseDecisions(clipboardText, stepWrites);
      const extractedKeys = Object.keys(found);

      if (extractedKeys.length > 0) {
        console.log();
        console.log(pc.bold(pc.green('Extracted decisions from clipboard:')));
        for (const writeKey of extractedKeys) {
          const keyLabel = writeKey
            .replace(/^decisions\./, '')
            .replace(/([A-Z])/g, ' $1')
            .replace(/^./, (str) => str.toUpperCase());
          console.log(`  ${pc.dim('•')} ${pc.bold(keyLabel)}: ${found[writeKey]}`);
          setDoneContextValue(context, writeKey, found[writeKey]);
        }
        saveDoneContext(context);
        markActiveDoneContextWritten();
        logger.success('Saved decisions to context.json');
      } else {
        console.log();
        console.log(pc.yellow('No decision values could be detected in the clipboard text.'));
      }

      if (missing.length > 0) {
        console.log();
        console.log(pc.bold(pc.yellow('The following decisions were not detected — please enter them manually:')));
        for (const writeKey of missing) {
          const keyLabel = writeKey
            .replace(/^decisions\./, '')
            .replace(/([A-Z])/g, ' $1')
            .replace(/^./, (str) => str.toUpperCase());
          const { val } = await safePrompt([
            {
              type: 'input',
              name: 'val',
              message: `Decision for "${keyLabel}" (${writeKey}):`,
              default: ''
            }
          ]);
          if (val && val.trim()) {
            setDoneContextValue(context, writeKey, val.trim());
          }
        }
        saveDoneContext(context);
        markActiveDoneContextWritten();
        logger.success('Saved decisions to context.json');
      } else if (stepWrites.length === 0) {
        const { generalDecision } = await safePrompt([
          {
            type: 'input',
            name: 'generalDecision',
            message: 'Summary / decision for this step:',
            default: ''
          }
        ]);
        if (generalDecision && generalDecision.trim()) {
          setDoneContextValue(context, `decisions.${currentStep.id.replace(/-/g, '_')}`, generalDecision.trim());
        }
        saveDoneContext(context);
        markActiveDoneContextWritten();
        logger.success('Saved decisions to context.json');
      }
    } else {
      const { recordChoice } = await safePrompt([
        {
          type: 'list',
          name: 'recordChoice',
          message: 'How would you like to record the result of this step?',
          choices: [
            { name: 'Enter short summary / decisions (Recommended for context injection)', value: 'decisions' },
            { name: 'Paste full AI response (Saves raw markdown to history/)', value: 'full' },
            { name: 'Both (Enter decisions AND save full AI response)', value: 'both' },
            { name: 'Skip saving details (Just mark step complete)', value: 'skip' }
          ]
        }
      ]);

      // Full AI response
      if (recordChoice === 'full' || recordChoice === 'both') {
        // Multi-line paste safety (#187): Inquirer's single-line `input`
        // prompt captures only the first line of a pasted multi-line
        // response and spills the rest into the shell. On an interactive
        // terminal, open the `editor` prompt instead so the whole paste
        // is captured. Piped (non-TTY) input keeps `input` so scripted
        // and e2e flows are unaffected.
        const fullResponseType = useClipboard || process.stdin.isTTY ? 'editor' : 'input';
        const { fullResponse } = await safePrompt([
          {
            type: fullResponseType,
            name: 'fullResponse',
            message: 'Paste or enter the AI response (summary or key notes):',
            default: ''
          }
        ]);

        if (fullResponse && fullResponse.trim()) {
          const savedPath = saveHistory(currentStepNum, fullResponse.trim());
          logger.success(`Saved response to ${savedPath}`);
        }
      }

      // Decisions input
      if (recordChoice === 'decisions' || recordChoice === 'both') {
        console.log();
        console.log(pc.bold(pc.yellow('Recording key decisions for future step prompts:')));

        if (stepWrites.length > 0) {
          for (const writeKey of stepWrites) {
            const keyLabel = writeKey
              .replace(/^decisions\./, '')
              .replace(/([A-Z])/g, ' $1')
              .replace(/^./, (str) => str.toUpperCase());
            const { val } = await safePrompt([
              {
                type: 'input',
                name: 'val',
                message: `Decision for "${keyLabel}" (${writeKey}):`,
                default: ''
              }
            ]);
            if (val && val.trim()) {
              setDoneContextValue(context, writeKey, val.trim());
            }
          }
        } else {
          const { generalDecision } = await safePrompt([
            {
              type: 'input',
              name: 'generalDecision',
              message: 'Summary / decision for this step:',
              default: ''
            }
          ]);
          if (generalDecision && generalDecision.trim()) {
            setDoneContextValue(context, `decisions.${currentStep.id.replace(/-/g, '_')}`, generalDecision.trim());
          }
        }

        saveDoneContext(context);
        markActiveDoneContextWritten();
        logger.success('Saved decisions to context.json');
      }
    }

    // Soft-check confirmation
    if (stepWrites.length > 0) {
      console.log();
      console.log(pc.bold('Expected outcomes for this step:'));
      for (const w of stepWrites) {
        const label = w
          .replace(/^decisions\./, '')
          .replace(/([A-Z])/g, ' $1')
          .replace(/^./, (str) => str.toUpperCase());
        console.log(`  ${pc.dim('•')} ${label}`);
      }
      console.log();

      const { confirmDecision } = await safePrompt([
        {
          type: 'list',
          name: 'confirmDecision',
          message: 'Have these been decided?',
          choices: [
            { name: 'Yes, continue', value: 'yes' },
            { name: 'Not yet', value: 'not_yet' },
            { name: 'Review later', value: 'later' }
          ]
        }
      ]);
      if (confirmDecision !== 'yes') {
        rollbackActiveDoneSnapshot();
        console.log(
          pc.dim(
            confirmDecision === 'later'
              ? 'Keeping the current step open. Revisit these decisions, then run `npx build-with-ai done` again.'
              : 'Keeping the current step open. Decide the remaining outcomes, then run `npx build-with-ai done` again.'
          )
        );
        return;
      }
    }

    // Mark step complete and advance
    if (!state.completedSteps.includes(currentStepNum)) {
      state.completedSteps.push(currentStepNum);
    }
    state.currentStep = currentStepNum + 1;
    saveState(state, process.cwd(), activeDoneSnapshot ? activeDoneSnapshot.storageDir : undefined);
    activeDoneSnapshot = null;

    console.log();
    logger.success(pc.bold(`Step ${currentStepNum} completed! Advanced to Step ${state.currentStep}/${totalSteps}.`));
    console.log();

    if (state.currentStep <= totalSteps) {
      console.log(
        pc.cyan('Next: Run ') + pc.bold(pc.green('npx build-with-ai next')) + pc.cyan(' to generate the next prompt.')
      );
    } else {
      console.log(pc.green('All workflow steps completed!'));
      console.log(
        pc.cyan('Run ') +
          pc.bold(pc.green('npx build-with-ai export')) +
          pc.cyan(' to generate README.md and documentation.')
      );
    }
    console.log();
  });

// ─────────────────────────────────────────────────
// 4. `back` command
// ─────────────────────────────────────────────────
program
  .command('back')
  .description('Move back to the previous step without deleting history.')
  .action(() => {
    requireInitializedProject();

    const state = loadState();
    const current = state.currentStep || 1;

    if (current <= 1) {
      logger.warn('Already at the first step (Step 1). Cannot go further back.');
      return;
    }

    const prev = current - 1;
    state.currentStep = prev;
    state.completedSteps = (state.completedSteps || []).filter((s) => s !== prev);
    saveState(state);

    console.log();
    logger.success(`Moved back to Step ${prev}.`);
    console.log(pc.dim('History and recorded decisions were preserved.'));
    console.log(pc.cyan('Run ') + pc.bold(pc.green('npx build-with-ai next')) + pc.cyan(' to view this step prompt.'));
    console.log();
  });

// ─────────────────────────────────────────────────
// `undo` command — NEW in V1.4 (#115)
// ─────────────────────────────────────────────────
program
  .command('undo')
  .description('Undo the last completed step, restoring its state and context decisions.')
  .action(() => {
    requireInitializedProject();

    const result = undoLastStep();

    if (!result) {
      console.log();
      logger.warn('Nothing to undo — no step snapshots found in .buildwithai/snapshots/.');
      console.log(
        pc.dim('Snapshots are saved automatically each time a step is completed with `npx build-with-ai done`.')
      );
      console.log();
      return;
    }

    console.log();
    logger.success(`Undone Step ${result.step}: restored the step counter and its context decisions.`);
    console.log(pc.dim("The step's history file was removed."));
    console.log(pc.cyan('Run ') + pc.bold(pc.green('npx build-with-ai next')) + pc.cyan(' to redo the step.'));
    console.log();
  });

// ─────────────────────────────────────────────────
// 5. `jump` command — NEW in V1.1
// ─────────────────────────────────────────────────
program
  .command('jump [stepNumber]')
  .description('Jump directly to any step number (preserves history and context).')
  .action(async (stepNumber) => {
    await runJumpCommand(stepNumber);
  });

// ─────────────────────────────────────────────────
// 6. `context` command — NEW in V1.1
// ─────────────────────────────────────────────────
program
  .command('context [key]')
  .description('View recorded context decisions. Optionally pass a dot-notation key to look up a specific value.')
  .action((key) => {
    runContextCommand(key);
  });

// ─────────────────────────────────────────────────
// 7. `set` command — NEW in V1.1
// ─────────────────────────────────────────────────
program
  .command('set <key> <value>')
  .description('Update a context.json decision by dot-notation key (e.g. set decisions.database "PostgreSQL").')
  .action((key, value) => {
    requireInitializedProject();

    const context = loadContext();
    const prev = getByPath(context, key);
    let parsedValue = value;
    try {
      parsedValue = JSON.parse(value);
    } catch {
      // Ordinary text and invalid JSON remain strings.
    }
    if (!setByPath(context, key, parsedValue)) {
      logger.error(
        `Cannot set "${key}": the key is empty or contains an empty or reserved segment ("__proto__", "prototype" or "constructor").`
      );
      process.exit(1);
    }
    saveContext(context);

    console.log();
    if (prev !== undefined && prev !== null && prev !== '') {
      logger.success(`Updated "${key}"`);
      console.log(`  ${pc.dim('Before:')} ${pc.dim(typeof prev === 'object' ? JSON.stringify(prev) : String(prev))}`);
      console.log(`  ${pc.bold('After: ')} ${pc.green(value)}`);
    } else {
      logger.success(`Set "${key}" = "${value}"`);
    }
    console.log();
  });

// ─────────────────────────────────────────────────
// `config` command — interactive context editor
// ─────────────────────────────────────────────────
program
  .command('config')
  .description('Interactively browse and edit recorded context decisions.')
  .action(async () => {
    requireInitializedProject();

    // Non-interactive fallback: point at the headless equivalents instead of hanging on a prompt.
    if (!process.stdin.isTTY) {
      logger.error(
        'The config editor needs an interactive terminal. Use `npx build-with-ai context` to view decisions or `npx build-with-ai set <key> <value>` to update one.'
      );
      process.exit(1);
    }

    const context = loadContext();
    const result = await runConfigEditor({
      context,
      inquirer: { prompt: safePrompt },
      save: (updated) => saveContext(updated)
    });

    console.log();
    if (result.updated) {
      logger.success(`Updated "${result.key}"`);
      console.log(`  ${pc.dim('Before:')} ${pc.dim(formatEditorValue(result.before))}`);
      console.log(`  ${pc.bold('After: ')} ${pc.green(formatEditorValue(result.after))}`);
    } else if (result.reason === 'empty') {
      console.log(pc.dim('No decisions recorded yet. Run `npx build-with-ai done` after completing a step.'));
    } else if (result.reason === 'unchanged') {
      console.log(pc.dim(`"${result.key}" unchanged — no save needed.`));
    } else {
      console.log(pc.dim('Edit cancelled — nothing changed.'));
    }
    console.log();
  });

// ─────────────────────────────────────────────────
// 8. `status` command
// ─────────────────────────────────────────────────
program
  .command('status')
  .description('Display project progress, step status list, and recorded decisions.')
  .option('--json', 'Output project status as JSON')
  .action((options) => {
    runStatusCommand(options);
  });

// ─────────────────────────────────────────────────
// 9. `resume` command
// ─────────────────────────────────────────────────
program
  .command('resume')
  .description('Resume workflow and show a welcome-back overview.')
  .action(() => {
    runResume();
  });

// ─────────────────────────────────────────────────
// 10. `export` command
// ─────────────────────────────────────────────────
program
  .command('export')
  .description('Export project, architecture, and agent documentation (or editor rule files with --rules).')
  .option(
    '--rules',
    'Sync editor rule files (.cursorrules, .cursor/rules/project-decisions.mdc, .windsurfrules, CLAUDE.md, .github/copilot-instructions.md, AGENTS.md) from context.json'
  )
  .option('--skill', 'Generate SKILL.md with concise project context, workflow commands, and key decisions')
  .option('--dry-run', 'Show which files would be generated without writing them')
  .option('-o, --out-dir <path>', 'Write documentation to a custom output directory')
  .option('-f, --force', 'Overwrite existing README.md, BUILD_LOG.md, ARCHITECTURE.md, AGENTS.md, and SKILL.md')
  .action(async (options) => {
    await runExportCommand(options);
  });

// ─────────────────────────────────────────────────
// 11. `list` command
// ─────────────────────────────────────────────────
program
  .command('list')
  .description('List all available project templates and their step counts.')
  .option('-s, --search <query>', 'Filter templates by ID, title, or description')
  .option('--json', 'Print template summaries as a JSON array')
  .action((options) => {
    const query = (options.search || '').toLowerCase();
    const templates = loadTemplates().filter(
      (template) =>
        !query ||
        [template.id, template.title, template.description].some((value) => String(value).toLowerCase().includes(query))
    );
    if (options.json) {
      console.log(
        JSON.stringify(
          templates.map(({ id, title, description, stepCount }) => ({
            id,
            title,
            description,
            stepCount
          })),
          null,
          2
        )
      );
      return;
    }
    console.log();
    console.log(pc.bold(pc.cyan('AVAILABLE TEMPLATES:')));
    console.log(pc.dim('─'.repeat(55)));

    if (templates.length === 0) {
      console.log(
        pc.yellow(
          options.search ? `No templates match "${options.search}".` : 'No templates found in templates directory.'
        )
      );
      return;
    }

    templates.forEach((tpl, idx) => {
      console.log(`${pc.bold(`${idx + 1}. ${tpl.title}`)} (${pc.green(`${tpl.stepCount} steps`)})`);
      console.log(`   ${pc.dim('Type / ID:')} ${pc.cyan(tpl.id)}`);
      if (tpl.description) {
        console.log(`   ${pc.dim('Description:')} ${tpl.description}`);
      }
      console.log();
    });

    console.log(pc.dim('Tip: Use `npx build-with-ai init --template <path-or-url>` to load a custom template.'));
    console.log();
  });

// ─────────────────────────────────────────────────
// 12. `reset` command
// ─────────────────────────────────────────────────
program
  .command('reset')
  .description('Reset the .buildwithai state for the current project (never touches user code).')
  .action(async () => {
    if (!isInitialized()) {
      logger.info('No .buildwithai configuration found in this directory.');
      return;
    }

    const { confirmReset } = await safePrompt([
      {
        type: 'confirm',
        name: 'confirmReset',
        message: pc.yellow('Are you sure you want to reset and delete all .buildwithai progress in this directory?'),
        default: false
      }
    ]);

    if (!confirmReset) {
      logger.info('Reset cancelled.');
      return;
    }

    resetProject();
    logger.success('Reset .buildwithai directory. Source files were not touched.');
    console.log();
  });
// ─────────────────────────────────────────────────
// `search` command
// ─────────────────────────────────────────────────
program
  .command('search [keyword]')
  .description('Search community templates from the remote registry.')
  .action(async (keyword) => {
    let templates;
    try {
      templates = await fetchRegistry();
    } catch (err) {
      if (err.name === 'AbortError') {
        console.log(pc.red('Registry request timed out after 5 seconds.'));
      } else if (err.status) {
        console.log(pc.red(`Registry request failed with status ${err.status}.`));
      } else {
        console.log(pc.red('Could not reach the registry. Check your internet connection.'));
      }
      return;
    }

    const matches = filterTemplates(templates, keyword);

    if (matches.length === 0) {
      console.log(pc.yellow(keyword ? `No templates match "${keyword}".` : 'No templates found in the registry.'));
      return;
    }

    console.log();
    console.log(pc.bold(pc.cyan('COMMUNITY TEMPLATES:')));
    console.log(pc.dim('─'.repeat(55)));
    matches.forEach((tpl, idx) => {
      console.log(`${pc.bold(`${idx + 1}. ${tpl.title}`)} (${pc.green(`${tpl.stepCount ?? '?'} steps`)})`);
      console.log(`   ${pc.dim('ID:')} ${pc.cyan(tpl.id)}`);
      console.log(`   ${pc.dim('Author:')} ${tpl.author || 'Unknown'}`);
      if (tpl.description) {
        console.log(`   ${pc.dim('Description:')} ${tpl.description}`);
      }
      console.log();
    });

    if (!process.stdin.isTTY) return;

    let chosen = matches[0];
    if (matches.length > 1) {
      const { templateId } = await safePrompt([
        {
          type: 'list',
          name: 'templateId',
          message: 'Select a template:',
          choices: [
            ...matches.map((t) => ({ name: `${t.title} (${t.id})`, value: t.id })),
            { name: 'Cancel', value: null }
          ]
        }
      ]);
      if (!templateId) return;
      chosen = matches.find((t) => t.id === templateId);
    }

    const { confirmInit } = await safePrompt([
      {
        type: 'confirm',
        name: 'confirmInit',
        message: `Would you like to initialize with "${chosen.title}"?`,
        default: false
      }
    ]);

    if (confirmInit) {
      if (!chosen.url) {
        console.log(pc.red('This template has no download URL in the registry.'));
        return;
      }
      await runInit({ template: chosen.url });
    }
  });

// ─────────────────────────────────────────────────
// `ui` command
// ─────────────────────────────────────────────────
program
  .command('ui')
  .description('Open a local browser dashboard for progress, decisions, history and exports.')
  .option('-p, --port <number>', 'Port to serve the dashboard on (127.0.0.1 only)', String(DEFAULT_PORT))
  .option('--no-open', 'Do not open the dashboard in a browser automatically')
  .action(async (options) => {
    await runUiCommand(options);
  });

// ─────────────────────────────────────────────────
// Default action (no subcommand provided)
// ─────────────────────────────────────────────────
program.action(async () => {
  if (program.args.length > 0) {
    program.error(`error: unknown command '${program.args[0]}'`, { code: 'commander.unknownCommand' });
  }
  displayBanner();
  console.log();

  if (isInitialized()) {
    const state = loadState();
    const template = getTemplate(state.templateId);
    const totalSteps = template ? template.steps.length : state.totalSteps || 0;
    const completedCount = countUniqueCompletedSteps(state.completedSteps, totalSteps);

    console.log(`${pc.bold('Active Project:')} ${pc.cyan(state.projectName || 'Current Project')}`);
    console.log(`${pc.bold('Progress:')} ${renderProgressBar(completedCount, totalSteps)}`);
    console.log();

    const { nextAction } = await safePrompt([
      {
        type: 'list',
        name: 'nextAction',
        message: 'What would you like to do?',
        choices: [
          { name: 'Generate current step prompt (next)', value: 'next' },
          { name: 'View / edit context decisions (context)', value: 'context' },
          { name: 'Jump to a specific step (jump)', value: 'jump' },
          { name: 'Resume overview (resume)', value: 'resume' },
          { name: 'View detailed project status (status)', value: 'status' },
          { name: 'Export documentation (export)', value: 'export' },
          { name: 'Exit', value: 'exit' }
        ]
      }
    ]);

    if (nextAction === 'next') {
      await runNextCommand({});
    } else if (nextAction === 'context') {
      runContextCommand();
    } else if (nextAction === 'jump') {
      await runJumpCommand();
    } else if (nextAction === 'resume') {
      runResume();
    } else if (nextAction === 'status') {
      runStatusCommand({});
    } else if (nextAction === 'export') {
      await runExportCommand({});
    }
  } else {
    console.log(pc.yellow('No active project found in this directory.'));
    const { startInit } = await safePrompt([
      {
        type: 'confirm',
        name: 'startInit',
        message: 'Would you like to initialize a new project with build-with-ai now?',
        default: true
      }
    ]);

    if (startInit) {
      await runInit();
    } else {
      console.log();
      console.log(pc.dim('You can run ') + pc.bold('npx build-with-ai init') + pc.dim(' whenever you are ready!'));
      console.log();
    }
  }
});

program.parseAsync(process.argv).catch((error) => {
  if (error && error.code === 'PROMPT_INPUT_ENDED') {
    if (activeDoneSnapshot !== null) {
      rollbackActiveDoneSnapshot();
      console.log(
        pc.dim('Keeping the current step open. Run `npx build-with-ai done` again after the input is available.')
      );
    }
    const [firstLine, ...rest] = error.message.split('\n');
    console.error('\n' + pc.red(firstLine) + (rest.length ? '\n' + rest.join('\n') : ''));
  } else if (error && error.code === 'CORRUPTED_STATE_NO_SNAPSHOT') {
    // Corrupted state with no snapshot to restore from already carries a
    // complete, actionable message: print it without a stack trace (#211).
    console.error(error.message);
  } else {
    console.error(error);
  }
  process.exitCode = 1;
});
