const fs = require('fs');
const pc = require('picocolors');
const { loadState, loadContext, saveSnapshot } = require('./state');
const { getTemplate, resolveStepPrompt } = require('./promptEngine');
const { copyToClipboard } = require('./clipboard');
const { displayStep, safePrompt } = require('./ui');
const { buildTokenBudget, formatBudgetWarning } = require('./tokenBudget');
const { requireInitializedProject } = require('./commandGuards');
const logger = require('./logger');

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
  } = require('./aiClient');
  const { planStepResponse, applyStepResponse } = require('./stepRunner');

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
    const { parseMaxRetries, runVerificationCommand, buildSelfHealingPrompt } = require('./verify');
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

/**
 * Token budget for `next --json` (#215): what `next --run` would send (the
 * step prompt plus the run system prompt) against the provider and model it
 * would use. A provider that cannot be resolved yields an unknown window
 * instead of failing; an invalid --context-window is reported as an error.
 */
function buildNextTokenBudget({ currentStepNum, totalSteps, resolvedPrompt, targetFiles, options }) {
  const { resolveProviderConfig, buildRunSystemPrompt } = require('./aiClient');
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

module.exports = { runNextCommand };
