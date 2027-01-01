#!/usr/bin/env node
const fs = require('fs');
const { fetchRegistry, filterTemplates } = require('../lib/registry');
const { Command } = require('commander');
const pc = require('picocolors');

const {
  isInitialized,
  loadState,
  saveState,
  loadContext,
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
const { setByPath, getByPath } = require('../lib/contextBuilder');
const { runConfigEditor, formatEditorValue } = require('../lib/configEditor');
const { readFromClipboard } = require('../lib/clipboard');
const { parseDecisions } = require('../lib/decisionParser');
const {
  renderProgressBar,
  countUniqueCompletedSteps,
  displayBanner,
  printTargetFileTips,
  getGitChangedFiles,
  safePrompt
} = require('../lib/ui');
const { runInit } = require('../lib/init');
const { runValidate } = require('../lib/validate');
const { scaffoldTemplateFile, lintTemplateFile } = require('../lib/template');
const { runResume } = require('../lib/resume');
const { runExportCommand } = require('../lib/export');
const { runRulesExport } = require('../lib/rules');
const { DEFAULT_PORT, runUiCommand } = require('../lib/dashboard');
const { parseFileBlocks } = require('../lib/aiClient');
const { detectSlopMarkers } = require('../lib/stepRunner');
const logger = require('../lib/logger');
const { requireInitializedProject, validateStepNumberArg } = require('../lib/commandGuards');
const { runNextCommand } = require('../lib/nextCommand');
const { runJumpCommand, runContextCommand, runStatusCommand } = require('../lib/workflowCommands');

const program = new Command();

const { getMappings } = require('../lib/models');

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
// Shared command controllers (#144).
// Each subcommand's action handler and the default interactive launcher
// call the same functions, so the two cannot drift apart. The functions live
// in lib/nextCommand.js, lib/workflowCommands.js, lib/dashboard.js (ui) and
// lib/export.js (export).
// ─────────────────────────────────────────────────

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
    saveSnapshot(currentStepNum);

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
        deleteSnapshot(currentStepNum);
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
          setByPath(context, writeKey, found[writeKey]);
        }
        saveContext(context);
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
            setByPath(context, writeKey, val.trim());
          }
        }
        saveContext(context);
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
          setByPath(context, `decisions.${currentStep.id.replace(/-/g, '_')}`, generalDecision.trim());
        }
        saveContext(context);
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
              setByPath(context, writeKey, val.trim());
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
            setByPath(context, `decisions.${currentStep.id.replace(/-/g, '_')}`, generalDecision.trim());
          }
        }

        saveContext(context);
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
        const snapshot = loadSnapshot(currentStepNum);
        if (snapshot && snapshot.context) {
          saveContext(snapshot.context);
        }
        deleteSnapshot(currentStepNum);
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
    saveState(state);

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
  // Corrupted state with no snapshot to restore from already carries a
  // complete, actionable message: print it without a stack trace (#211).
  if (error && error.code === 'CORRUPTED_STATE_NO_SNAPSHOT') {
    console.error(error.message);
  } else {
    console.error(error);
  }
  process.exitCode = 1;
});
