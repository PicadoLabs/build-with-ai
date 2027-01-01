const pc = require('picocolors');
const { loadState, loadContext, saveState } = require('./state');
const { getTemplate } = require('./promptEngine');
const { getByPath, flattenObject } = require('./contextBuilder');
const { safePrompt, renderProgressBar, formatElapsedTime } = require('./ui');
const { buildStatusSummary } = require('./status');
const { requireInitializedProject, validateStepNumberArg } = require('./commandGuards');
const logger = require('./logger');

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

module.exports = { runJumpCommand, runContextCommand, runStatusCommand };
