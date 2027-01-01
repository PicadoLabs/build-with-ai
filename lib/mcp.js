/**
 * Native Model Context Protocol (MCP) stdio server.
 *
 * Exposes the build-with-ai workflow to AI-native editors (Cursor, Windsurf,
 * Claude Code, Claude Desktop) over JSON-RPC 2.0 on stdio, following the MCP
 * specification (newline-delimited JSON-RPC messages). It serves three MCP
 * primitives: tools (drive the workflow), prompts (`/build-with-ai` and one
 * prompt per step) and resources (`buildwithai://context`, the context.json).
 *
 * IMPORTANT: stdout carries only JSON-RPC messages. All diagnostics go to
 * stderr so editor MCP clients never see corrupted frames.
 *
 * Run with: `npx build-with-ai mcp`
 */

const path = require('path');
const readline = require('readline');
const {
  isInitialized,
  initState,
  loadState,
  saveState,
  loadContext,
  saveContext,
  saveHistory,
  saveSnapshot,
  deleteSnapshot,
  undoLastStep
} = require('./state');
const { getTemplate, loadTemplates, resolveStepPrompt } = require('./promptEngine');
const {
  findBuiltinTemplate,
  formatUnknownTemplateError,
  normalizeExperienceLevel,
  DEFAULT_TEMPLATE_ID,
  DEFAULT_EXPERIENCE_LEVEL
} = require('./init');
const { runRulesExport } = require('./rules');
const { buildRunSystemPrompt } = require('./aiClient');
const { planStepResponse, applyStepResponse } = require('./stepRunner');
const { countUniqueCompletedSteps } = require('./ui');
const { getByPath, setByPath, flattenObject } = require('./contextBuilder');

const PROTOCOL_VERSION = '2024-11-05';
const SERVER_NAME = 'build-with-ai';
const DEFAULT_REQUEST_TIMEOUT_MS = 5 * 60 * 1000;
const SAMPLING_TIMEOUT_ENV_VAR = 'BUILD_WITH_AI_SAMPLING_TIMEOUT_MS';
const DEFAULT_SAMPLING_MAX_TOKENS = 8192;

/**
 * Timeout for server-to-client requests. Sampling usually waits for the user
 * to approve the request in the editor, so the default is generous.
 * @returns {number}
 */
function requestTimeoutFromEnv() {
  const value = Number(process.env[SAMPLING_TIMEOUT_ENV_VAR]);
  return Number.isInteger(value) && value > 0 ? value : DEFAULT_REQUEST_TIMEOUT_MS;
}

/**
 * Extracts the text of a sampling/createMessage result. Accepts a single
 * content block or an array of blocks; non-text replies are rejected.
 * @param {object} result
 * @returns {{ text: string, model: string|null, stopReason: string|null }}
 */
function parseSamplingResult(result) {
  if (!result || typeof result !== 'object') {
    throw new Error('The client returned an empty sampling result.');
  }
  const blocks = Array.isArray(result.content) ? result.content : [result.content];
  const text = blocks
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n');
  if (!text.trim()) {
    throw new Error('The client returned a sampling result without text content.');
  }
  return {
    text,
    model: typeof result.model === 'string' ? result.model : null,
    stopReason: typeof result.stopReason === 'string' ? result.stopReason : null
  };
}

function packageVersion() {
  try {
    return require('../package.json').version;
  } catch {
    return '0.0.0';
  }
}

function diag(message) {
  process.stderr.write(`${message}\n`);
}

const TOOL_DEFINITIONS = [
  {
    name: 'get_workflow_status',
    description:
      'Returns the current workflow step, total steps, progress percentage, completed steps, and recorded decisions.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'get_active_prompt',
    description: 'Returns the fully interpolated prompt, target files, and recommended AI for the current step.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'complete_step',
    description:
      'Records decisions, optionally saves the AI response markdown to history/, and advances to the next step.',
    inputSchema: {
      type: 'object',
      properties: {
        decisions: {
          type: 'object',
          description: 'Decision key/values to record (dot-notation paths, e.g. {"decisions.database": "PostgreSQL"}).',
          additionalProperties: true
        },
        response: {
          type: 'string',
          description: 'Full AI response markdown for this step; saved to history/step-XX.md.'
        }
      },
      additionalProperties: false
    }
  },
  {
    name: 'get_context',
    description: 'Returns the current context.json. Optionally pass a dot-notation key to look up one value.',
    inputSchema: {
      type: 'object',
      properties: {
        key: { type: 'string', description: 'Dot-notation key to look up (e.g. "decisions.database").' }
      },
      additionalProperties: false
    }
  },
  {
    name: 'undo_step',
    description:
      'Rolls back the most recently completed step: restores state.json and context.json from its snapshot and removes its history log.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false }
  },
  {
    name: 'export_rules',
    description:
      'Syncs recorded decisions into editor rule files (.cursorrules, .cursor/rules/project-decisions.mdc, .windsurfrules, CLAUDE.md, .github/copilot-instructions.md, AGENTS.md).',
    inputSchema: {
      type: 'object',
      properties: {
        dryRun: {
          type: 'boolean',
          description: 'List the rule files that would be synced without writing them.'
        }
      },
      additionalProperties: false
    }
  },
  {
    name: 'init_project',
    description:
      'Bootstraps a build-with-ai project in an uninitialized directory. templateId must be a built-in template id (defaults to "web-app"); projectName and projectIdea are required.',
    inputSchema: {
      type: 'object',
      properties: {
        templateId: { type: 'string', description: 'Built-in template id, e.g. "web-app".' },
        projectName: { type: 'string', description: 'Project name.' },
        projectIdea: { type: 'string', description: 'One-line project idea / problem description.' },
        experienceLevel: {
          type: 'string',
          description: 'Coding experience level: Beginner, Intermediate, or Experienced. Defaults to "Intermediate".'
        }
      },
      additionalProperties: false
    }
  }
];

// MCP Prompts: `build-with-ai` always points at the current step, so editors
// can offer a stable `/build-with-ai` command; `step-N` exposes each step.
const CURRENT_STEP_PROMPT = 'build-with-ai';
const STEP_PROMPT_PREFIX = 'step-';

// MCP Resources: the project's context.json, attachable as editor context.
const CONTEXT_RESOURCE_URI = 'buildwithai://context';

const RESOURCE_DEFINITIONS = [
  {
    uri: CONTEXT_RESOURCE_URI,
    name: 'Project context',
    description: 'The current context.json: project details, tech stack and recorded architectural decisions.',
    mimeType: 'application/json'
  }
];

/**
 * Builds the prompts/list payload from the project's template. Returns an
 * empty list when no project exists, so editors can still query the server.
 * @param {string} cwd
 * @returns {Array<{ name: string, description: string }>}
 */
function listPrompts(cwd) {
  if (!isInitialized(cwd)) return [];
  const state = loadState(cwd);
  if (!state) return [];
  const template = getTemplate(state.templateId, cwd);
  const steps = template && Array.isArray(template.steps) ? template.steps : [];

  const prompts = [
    {
      name: CURRENT_STEP_PROMPT,
      description: 'The fully interpolated prompt for the current workflow step.'
    }
  ];
  steps.forEach((step, index) => {
    prompts.push({
      name: `${STEP_PROMPT_PREFIX}${index + 1}`,
      description: `Step ${index + 1}: ${step.title || 'Untitled step'}`
    });
  });
  return prompts;
}

// JSON-RPC error codes used by the prompts/* and resources/* handlers.
const INVALID_PARAMS = -32602;
const RESOURCE_NOT_FOUND = -32002;

const NO_PROJECT_MESSAGE = 'No project found in this directory. Run `npx build-with-ai init` first.';

function promptMessage(description, text) {
  return { description, messages: [{ role: 'user', content: { type: 'text', text } }] };
}

/**
 * Builds the prompts/get payload. Returns `{ result }` on success or
 * `{ error: { code, message } }` for an unknown or malformed prompt name.
 * Read-only: never changes state.json or context.json.
 * @param {string} cwd
 * @param {object} params
 */
function getPrompt(cwd, params) {
  const name = params && typeof params.name === 'string' ? params.name : '';
  if (!name) {
    return { error: { code: INVALID_PARAMS, message: 'Missing required "name" parameter for prompts/get.' } };
  }
  if (!isInitialized(cwd)) {
    return { error: { code: INVALID_PARAMS, message: `Unknown prompt "${name}". ${NO_PROJECT_MESSAGE}` } };
  }

  const unknown = { error: { code: INVALID_PARAMS, message: `Unknown prompt "${name}".` } };
  const current = name === CURRENT_STEP_PROMPT;
  if (!current && !name.startsWith(STEP_PROMPT_PREFIX)) return unknown;

  const state = loadState(cwd);
  if (!state) {
    return { error: { code: INVALID_PARAMS, message: 'Cannot load project state. Check access to state.json.' } };
  }

  if (current) {
    const active = activePrompt(cwd, state);
    if (active.completed) {
      return { result: promptMessage('All workflow steps are complete.', active.message) };
    }
    return { result: promptMessage(`Step ${active.step}: ${active.title}`, active.prompt) };
  }

  const suffix = name.slice(STEP_PROMPT_PREFIX.length);
  const stepNum = /^\d+$/.test(suffix) ? Number(suffix) : NaN;
  const template = getTemplate(state.templateId, cwd);
  const steps = template && Array.isArray(template.steps) ? template.steps : [];
  if (Number.isInteger(stepNum) && stepNum >= 1 && stepNum <= steps.length) {
    const step = steps[stepNum - 1];
    const { resolvedPrompt } = resolveStepPrompt(step, loadContext(cwd));
    return { result: promptMessage(`Step ${stepNum}: ${step.title || 'Untitled step'}`, resolvedPrompt) };
  }

  return unknown;
}

/**
 * Builds the resources/read payload for buildwithai://context.
 * Returns `{ result }` or `{ error: { code, message } }`. Read-only.
 * @param {string} cwd
 * @param {object} params
 */
function readResource(cwd, params) {
  const uri = params && typeof params.uri === 'string' ? params.uri : '';
  if (!uri) {
    return { error: { code: INVALID_PARAMS, message: 'Missing required "uri" parameter for resources/read.' } };
  }
  if (uri !== CONTEXT_RESOURCE_URI) {
    return { error: { code: RESOURCE_NOT_FOUND, message: `Resource not found: ${uri}` } };
  }
  if (!isInitialized(cwd)) {
    return { error: { code: RESOURCE_NOT_FOUND, message: `Resource not found: ${uri}. ${NO_PROJECT_MESSAGE}` } };
  }
  const text = JSON.stringify(loadContext(cwd), null, 2);
  return { result: { contents: [{ uri, mimeType: 'application/json', text }] } };
}

const SAMPLED_TOOL_NAME = 'execute_step_sampled';
const MAX_SAMPLING_TOKENS = 64000;
const SAMPLED_TOOL_DEFINITION = {
  name: SAMPLED_TOOL_NAME,
  description:
    "Generates the current step with the editor's own model through MCP sampling (no API key needed), then " +
    'writes the returned file blocks inside the project (skipping unsafe paths, truncated blocks and files that ' +
    'fail a syntax check), records decisions, saves history and advances to the next step. Pass dryRun to preview ' +
    'the files and decisions without changing anything.',
  inputSchema: {
    type: 'object',
    properties: {
      maxTokens: {
        type: 'integer',
        minimum: 1,
        maximum: MAX_SAMPLING_TOKENS,
        description: `Maximum tokens the editor model may generate (default ${DEFAULT_SAMPLING_MAX_TOKENS}).`
      },
      dryRun: {
        type: 'boolean',
        description: 'Preview the proposed files and decisions without writing files or advancing the step.'
      }
    },
    additionalProperties: false
  }
};

function toolResult(text) {
  return { content: [{ type: 'text', text }] };
}

function toolError(text) {
  return { content: [{ type: 'text', text }], isError: true };
}

function workflowStatus(cwd) {
  const state = loadState(cwd);
  const context = loadContext(cwd);
  const template = getTemplate(state.templateId, cwd);
  const totalSteps = template ? template.steps.length : state.totalSteps || 0;
  const completedSteps = Array.isArray(state.completedSteps) ? state.completedSteps : [];
  const currentStepNum = state.currentStep || 1;
  return {
    projectName: state.projectName,
    templateId: state.templateId,
    currentStep: currentStepNum,
    totalSteps,
    completedSteps,
    progressPercent:
      totalSteps > 0 ? Math.round((countUniqueCompletedSteps(completedSteps, totalSteps) / totalSteps) * 100) : 0,
    allStepsComplete: totalSteps > 0 && currentStepNum > totalSteps,
    decisions: context.decisions || {}
  };
}

function activePrompt(cwd, state = loadState(cwd)) {
  const context = loadContext(cwd);
  const template = getTemplate(state.templateId, cwd);
  const totalSteps = template ? template.steps.length : state.totalSteps || 0;
  const currentStepNum = state.currentStep || 1;
  if (!template || currentStepNum > totalSteps) {
    return { completed: true, message: 'All workflow steps are complete. Run `npx build-with-ai export`.' };
  }
  const step = template.steps[currentStepNum - 1];
  const { resolvedPrompt, warnings, targetFiles, recommendedAI } = resolveStepPrompt(step, context);
  return {
    completed: false,
    step: currentStepNum,
    totalSteps,
    title: step.title,
    phase: step.phase || '',
    goal: step.goal,
    expectedOutput: step.expectedOutput,
    prompt: resolvedPrompt,
    targetFiles,
    recommendedAI,
    warnings
  };
}

function completeStep(cwd, args) {
  const params = args && typeof args === 'object' ? args : {};
  const state = loadState(cwd);
  const context = loadContext(cwd);
  const template = getTemplate(state.templateId, cwd);
  const totalSteps = template ? template.steps.length : state.totalSteps || 0;
  const currentStepNum = state.currentStep || 1;

  if (!template || currentStepNum > totalSteps) {
    return toolError('All workflow steps are already complete. Nothing to advance.');
  }

  if (
    params.decisions !== undefined &&
    (typeof params.decisions !== 'object' || params.decisions === null || Array.isArray(params.decisions))
  ) {
    return toolError('"decisions" must be an object mapping dot-notation keys to values.');
  }

  // Snapshot state.json + context.json BEFORE this step's decisions are
  // recorded, so `npx build-with-ai undo` can roll back steps completed via
  // the MCP complete_step tool (#136). Mirrors the CLI `done` command.
  // A rejected step must not keep its snapshot: a later `undo` would target a
  // step that never completed and roll the state back to the same place (#174).
  saveSnapshot(currentStepNum, cwd);

  const recorded = [];
  const decisions = params.decisions || {};
  for (const [key, value] of Object.entries(decisions)) {
    if (typeof key !== 'string' || !key.trim()) {
      deleteSnapshot(currentStepNum, cwd);
      return toolError('Decision keys must be non-empty strings.');
    }
    // Normalize unprefixed keys into the `decisions.` namespace, mirroring
    // the CLI runner in lib/stepRunner.js (#255). Pre-prefixed keys are
    // kept as-is so they are not double-prefixed.
    const targetKey = key.startsWith('decisions.') ? key : `decisions.${key}`;
    if (!setByPath(context, targetKey, value)) {
      deleteSnapshot(currentStepNum, cwd);
      return toolError(
        `Cannot record decision "${targetKey}": the key is empty or contains a reserved segment ("__proto__", "prototype" or "constructor").`
      );
    }
    recorded.push(targetKey);
  }
  if (recorded.length > 0) {
    saveContext(context, cwd);
  }

  let historyPath = null;
  if (typeof params.response === 'string' && params.response.trim()) {
    historyPath = saveHistory(currentStepNum, params.response.trim(), cwd);
  }

  if (!state.completedSteps.includes(currentStepNum)) {
    state.completedSteps.push(currentStepNum);
  }
  state.currentStep = currentStepNum + 1;
  saveState(state, cwd);

  const summary = {
    completedStep: currentStepNum,
    advancedToStep: state.currentStep,
    totalSteps,
    recordedDecisions: recorded,
    historyPath
  };
  return toolResult(JSON.stringify(summary, null, 2));
}

/**
 * Rolls back the most recently completed step using the existing snapshot
 * restoration logic (lib/state.js undoLastStep): state.json and context.json
 * return to their pre-step values and the step's history log is removed.
 * @param {string} cwd
 * @returns {object} MCP tool result.
 */
function undoStep(cwd) {
  const undone = undoLastStep(cwd);
  if (!undone) {
    return toolError('Nothing to undo — no step snapshots found in .buildwithai/snapshots/.');
  }
  const state = loadState(cwd);
  return toolResult(
    JSON.stringify(
      {
        undoneStep: undone.step,
        currentStep: state ? state.currentStep : undone.step,
        totalSteps: state ? state.totalSteps || 0 : 0,
        completedSteps: state && Array.isArray(state.completedSteps) ? state.completedSteps : []
      },
      null,
      2
    )
  );
}

/**
 * Syncs recorded decisions into the editor rule files via runRulesExport.
 * Runs quiet so no stdout output corrupts the JSON-RPC stream.
 * @param {string} cwd
 * @param {object} args Tool arguments.
 * @returns {object} MCP tool result.
 */
function exportRules(cwd, args) {
  const params = args && typeof args === 'object' ? args : {};
  if (params.dryRun !== undefined && typeof params.dryRun !== 'boolean') {
    return toolError('"dryRun" must be a boolean.');
  }
  const written = runRulesExport(cwd, { dryRun: params.dryRun === true, quiet: true });
  if (written === false) {
    return toolError('Could not export rule files. Check the server log on stderr for details.');
  }
  return toolResult(
    JSON.stringify(
      {
        dryRun: params.dryRun === true,
        files: (Array.isArray(written) ? written : []).map((filePath) => path.relative(cwd, filePath) || filePath)
      },
      null,
      2
    )
  );
}

/**
 * Bootstraps a project in an uninitialized directory from a built-in
 * template. Reuses the init module's template lookup and level
 * normalization; only built-in template ids are accepted so no interactive
 * prompts or stdout output are involved.
 * @param {string} cwd
 * @param {object} args Tool arguments.
 * @returns {object} MCP tool result.
 */
function initProject(cwd, args) {
  const params = args && typeof args === 'object' ? args : {};
  if (isInitialized(cwd)) {
    return toolError(
      'Project is already initialized in this directory. Run `npx build-with-ai reset` first to start over.'
    );
  }
  for (const field of ['templateId', 'projectName', 'projectIdea', 'experienceLevel']) {
    if (params[field] !== undefined && typeof params[field] !== 'string') {
      return toolError(`"${field}" must be a string.`);
    }
  }
  const templateId =
    typeof params.templateId === 'string' && params.templateId.trim() ? params.templateId.trim() : DEFAULT_TEMPLATE_ID;
  const projectName = typeof params.projectName === 'string' ? params.projectName.trim() : '';
  const projectIdea = typeof params.projectIdea === 'string' ? params.projectIdea.trim() : '';
  const experienceLevel = normalizeExperienceLevel(
    params.experienceLevel === undefined ? DEFAULT_EXPERIENCE_LEVEL : params.experienceLevel
  );
  if (!projectName) {
    return toolError('"projectName" is required and cannot be empty.');
  }
  if (!projectIdea) {
    return toolError('"projectIdea" is required and cannot be empty.');
  }
  if (!experienceLevel) {
    return toolError('"experienceLevel" must be Beginner, Intermediate, or Experienced.');
  }
  const templates = loadTemplates();
  const template = findBuiltinTemplate(templateId, templates);
  if (!template) {
    return toolError(formatUnknownTemplateError(templateId, templates));
  }
  const state = initState(
    {
      projectName,
      templateId: template.id,
      templateTitle: template.title,
      experienceLevel,
      projectIdea,
      totalSteps: template.stepCount
    },
    cwd
  );
  return toolResult(
    JSON.stringify(
      {
        projectName: state.projectName,
        templateId: state.templateId,
        templateTitle: state.templateTitle,
        experienceLevel: state.experienceLevel,
        totalSteps: state.totalSteps,
        currentStep: state.currentStep
      },
      null,
      2
    )
  );
}

function handleToolsCall(cwd, params) {
  if (!params || typeof params.name !== 'string') {
    return toolError('Missing required "name" parameter for tools/call.');
  }
  const args = params.arguments && typeof params.arguments === 'object' ? params.arguments : {};

  switch (params.name) {
    case 'get_workflow_status':
      return toolResult(JSON.stringify(workflowStatus(cwd), null, 2));
    case 'get_active_prompt':
      return toolResult(JSON.stringify(activePrompt(cwd), null, 2));
    case 'complete_step':
      return completeStep(cwd, args);
    case 'undo_step':
      return undoStep(cwd);
    case 'export_rules':
      return exportRules(cwd, args);
    case 'init_project':
      return initProject(cwd, args);
    case 'get_context': {
      const context = loadContext(cwd);
      if (typeof args.key === 'string' && args.key.trim()) {
        const value = getByPath(context, args.key);
        if (value === undefined || value === null) {
          return toolError(`No value found for key "${args.key}" in context.json.`);
        }
        return toolResult(typeof value === 'object' ? JSON.stringify(value, null, 2) : String(value));
      }
      const flat = flattenObject(context);
      return toolResult(JSON.stringify({ raw: context, flattened: flat }, null, 2));
    }
    default:
      return toolError(`Unknown tool "${params.name}".`);
  }
}

/**
 * Handles one JSON-RPC request object. Returns the response object, or null
 * for notifications (which must not receive a response).
 * @param {object} request
 * @param {string} cwd
 * @returns {object|null}
 */
function handleRequest(request, cwd) {
  if (!request || typeof request !== 'object' || Array.isArray(request)) {
    return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
  }
  const { id, method, params } = request;
  const isNotification = id === undefined || id === null;

  const respond = (result) => (isNotification ? null : { jsonrpc: '2.0', id, result });
  const respondError = (code, message) => (isNotification ? null : { jsonrpc: '2.0', id, error: { code, message } });

  if (typeof method !== 'string') {
    return { jsonrpc: '2.0', id: id ?? null, error: { code: -32600, message: 'Invalid Request' } };
  }

  // Notifications never produce a response.
  if (isNotification) {
    return null;
  }

  try {
    switch (method) {
      case 'initialize':
        return respond({
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: {}, prompts: {}, resources: {} },
          serverInfo: { name: SERVER_NAME, version: packageVersion() }
        });
      case 'ping':
        return respond({});
      case 'tools/list':
        return respond({ tools: TOOL_DEFINITIONS });
      case 'tools/call':
        // init_project bootstraps a workspace, so it is the one tool that
        // runs before a project exists; every other tool needs state.
        if (params && params.name !== 'init_project' && !isInitialized(cwd)) {
          return respond(toolError('No project found in this directory. Run `npx build-with-ai init` first.'));
        }
        return respond(handleToolsCall(cwd, params));
      case 'prompts/list':
        return respond({ prompts: listPrompts(cwd) });
      case 'prompts/get': {
        const { result, error } = getPrompt(cwd, params);
        return error ? respondError(error.code, error.message) : respond(result);
      }
      case 'resources/list':
        return respond({ resources: isInitialized(cwd) ? RESOURCE_DEFINITIONS : [] });
      case 'resources/read': {
        const { result, error } = readResource(cwd, params);
        return error ? respondError(error.code, error.message) : respond(result);
      }
      default:
        return respondError(-32601, `Method not found: ${method}`);
    }
  } catch (err) {
    return respondError(-32603, `Internal error: ${err && err.message ? err.message : String(err)}`);
  }
}

/**
 * Splits a step's recommendedAI label ("Claude 3.5 Sonnet / GPT-4o") into
 * model names usable as sampling hints.
 * @param {string} recommendedAI
 * @returns {string[]}
 */
function modelHintsFrom(recommendedAI) {
  return String(recommendedAI || '')
    .split('/')
    .map((name) => name.trim())
    .filter(Boolean);
}

/**
 * Runs the current step through the client's model (MCP sampling) and
 * applies the reply like `next --run`: safe file writes, decisions, history
 * and step advancement, with an undo snapshot.
 * @param {string} cwd
 * @param {object} session Session from createMcpSession().
 * @param {object} args Tool arguments.
 * @returns {Promise<object>} MCP tool result.
 */
async function executeStepSampled(cwd, session, args) {
  const params = args && typeof args === 'object' ? args : {};
  if (
    params.maxTokens !== undefined &&
    (!Number.isInteger(params.maxTokens) || params.maxTokens < 1 || params.maxTokens > MAX_SAMPLING_TOKENS)
  ) {
    return toolError(`"maxTokens" must be a whole number between 1 and ${MAX_SAMPLING_TOKENS}.`);
  }
  if (params.dryRun !== undefined && typeof params.dryRun !== 'boolean') {
    return toolError('"dryRun" must be a boolean.');
  }

  const state = loadState(cwd);
  const template = getTemplate(state.templateId, cwd);
  const totalSteps = template ? template.steps.length : state.totalSteps || 0;
  const stepNum = state.currentStep || 1;
  if (!template || stepNum > totalSteps) {
    return toolError('All workflow steps are already complete. Nothing to execute.');
  }

  const step = template.steps[stepNum - 1];
  const { resolvedPrompt, targetFiles, recommendedAI } = resolveStepPrompt(step, loadContext(cwd));

  let sampled;
  try {
    sampled = await session.requestSampling({
      systemPrompt: buildRunSystemPrompt({ stepNum, totalSteps, targetFiles }),
      prompt: resolvedPrompt,
      maxTokens: params.maxTokens,
      modelHints: modelHintsFrom(recommendedAI)
    });
  } catch (err) {
    return toolError(`Sampling failed: ${err.message} Step ${stepNum} was not changed.`);
  }

  // The user may have advanced the workflow from a terminal while the client
  // was generating: never apply a reply to a step that is no longer current.
  const freshState = loadState(cwd);
  if (!freshState || (freshState.currentStep || 1) !== stepNum) {
    return toolError(
      `The workflow moved off step ${stepNum} while the client was generating. Nothing was written; run ` +
        `${SAMPLED_TOOL_NAME} again for the current step.`
    );
  }

  const plan = planStepResponse(cwd, sampled.text, targetFiles);
  if (params.dryRun) {
    return toolResult(
      JSON.stringify(
        {
          dryRun: true,
          step: stepNum,
          totalSteps,
          model: sampled.model,
          files: plan.applicable.map((entry) => entry.block.path),
          skippedUnsafePaths: plan.unsafe,
          skippedTruncatedPaths: plan.truncated,
          decisions: plan.decisions,
          decisionsError: plan.decisionsError,
          response: sampled.text
        },
        null,
        2
      )
    );
  }

  // Snapshot before any change so `undo` can roll the step back, like
  // complete_step and `done`; drop it if applying fails part way (#174).
  saveSnapshot(stepNum, cwd);
  let applied;
  try {
    applied = applyStepResponse({
      cwd,
      state: freshState,
      context: loadContext(cwd),
      stepNum,
      response: sampled.text,
      plan
    });
  } catch (err) {
    deleteSnapshot(stepNum, cwd);
    return toolError(`Could not apply the sampled response for step ${stepNum}: ${err.message}`);
  }

  return toolResult(
    JSON.stringify(
      {
        completedStep: stepNum,
        advancedToStep: applied.nextStep,
        totalSteps,
        model: sampled.model,
        filesWritten: applied.files,
        skippedUnsafePaths: plan.unsafe,
        skippedTruncatedPaths: plan.truncated,
        skippedInvalidFiles: applied.invalid,
        recordedDecisions: applied.recorded,
        decisionsError: plan.decisionsError,
        historyPath: applied.historyPath
      },
      null,
      2
    )
  );
}

/**
 * Returns true for a JSON-RPC response object (a reply to a request this
 * server sent to the client), as opposed to a request or notification.
 * @param {object} message
 * @returns {boolean}
 */
function isResponseMessage(message) {
  return (
    Boolean(message) &&
    typeof message === 'object' &&
    !Array.isArray(message) &&
    message.method === undefined &&
    message.id !== undefined &&
    message.id !== null &&
    (Object.prototype.hasOwnProperty.call(message, 'result') || Object.prototype.hasOwnProperty.call(message, 'error'))
  );
}

/**
 * Creates a bidirectional MCP session. Besides answering client requests,
 * the server can send its own requests to the client (e.g. sampling) and
 * await the matching responses, which arrive on the same input stream.
 * @param {object} options
 * @param {string} options.cwd Project directory.
 * @param {(message: object) => void} options.write Sends one JSON-RPC message to the client.
 * @param {number} [options.requestTimeoutMs] Default timeout for server-to-client requests.
 */
function createMcpSession({ cwd, write, requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS }) {
  const pending = new Map();
  let nextRequestId = 1;
  let closed = false;
  // Capabilities the client declared in `initialize`. Sampling is a client
  // capability: the server may only send sampling/createMessage when the
  // client advertised `capabilities.sampling`.
  let clientCapabilities = {};

  /**
   * Sends a request to the client and resolves with its result.
   * @param {string} method
   * @param {object} params
   * @param {object} [options]
   * @param {number} [options.timeoutMs]
   * @returns {Promise<any>}
   */
  function sendRequest(method, params, { timeoutMs = requestTimeoutMs } = {}) {
    if (closed) {
      return Promise.reject(new Error('The MCP connection is closed.'));
    }
    const id = `build-with-ai-${nextRequestId++}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`The client did not answer ${method} within ${Math.round(timeoutMs / 1000)} seconds.`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer, method });
      write({ jsonrpc: '2.0', id, method, params });
    });
  }

  function handleResponse(message) {
    const entry = pending.get(message.id);
    if (!entry) {
      diag(`Ignoring response for unknown request id ${JSON.stringify(message.id)}.`);
      return;
    }
    pending.delete(message.id);
    clearTimeout(entry.timer);
    if (message.error) {
      const detail = message.error && message.error.message ? message.error.message : 'unknown error';
      entry.reject(new Error(`The client rejected ${entry.method}: ${detail}`));
    } else {
      entry.resolve(message.result);
    }
  }

  /**
   * Handles one incoming message. Resolves with the response to write, or
   * null when nothing should be written (notifications and responses).
   * @param {object} message
   * @returns {Promise<object|null>}
   */
  function supportsSampling() {
    return Boolean(clientCapabilities.sampling && typeof clientCapabilities.sampling === 'object');
  }

  /**
   * Asks the client's own model for a completion via sampling/createMessage.
   * @param {object} params
   * @param {string} params.systemPrompt
   * @param {string} params.prompt User message text.
   * @param {number} [params.maxTokens]
   * @param {string[]} [params.modelHints] Preferred model names, passed as advisory hints.
   * @returns {Promise<{ text: string, model: string|null, stopReason: string|null }>}
   */
  async function requestSampling({ systemPrompt, prompt, maxTokens = DEFAULT_SAMPLING_MAX_TOKENS, modelHints = [] }) {
    if (!supportsSampling()) {
      throw new Error('The connected MCP client does not support sampling.');
    }
    const params = {
      messages: [{ role: 'user', content: { type: 'text', text: prompt } }],
      systemPrompt,
      includeContext: 'none',
      maxTokens
    };
    const hints = modelHints.filter((name) => typeof name === 'string' && name.trim()).map((name) => name.trim());
    if (hints.length > 0) {
      params.modelPreferences = { hints: hints.map((name) => ({ name })) };
    }
    return parseSamplingResult(await sendRequest('sampling/createMessage', params));
  }

  async function handleMessage(message) {
    if (isResponseMessage(message)) {
      handleResponse(message);
      return null;
    }
    if (message && message.method === 'initialize' && message.params && typeof message.params === 'object') {
      const declared = message.params.capabilities;
      clientCapabilities = declared && typeof declared === 'object' && !Array.isArray(declared) ? declared : {};
    }

    const isRequest = message && typeof message === 'object' && message.id !== undefined && message.id !== null;
    if (isRequest && message.method === 'tools/list' && supportsSampling()) {
      // Only advertise the sampled tool to clients that can answer sampling.
      return { jsonrpc: '2.0', id: message.id, result: { tools: [...TOOL_DEFINITIONS, SAMPLED_TOOL_DEFINITION] } };
    }
    if (isRequest && message.method === 'tools/call' && message.params && message.params.name === SAMPLED_TOOL_NAME) {
      return { jsonrpc: '2.0', id: message.id, result: await callSampledTool(message.params.arguments) };
    }
    return handleRequest(message, cwd);
  }

  let sampledStepRunning = false;

  async function callSampledTool(args) {
    if (!isInitialized(cwd)) {
      return toolError('No project found in this directory. Run `npx build-with-ai init` first.');
    }
    if (!supportsSampling()) {
      return toolError(
        'This MCP client does not support sampling, so it cannot generate the step itself. Use get_active_prompt ' +
          'and complete_step instead, or run `npx build-with-ai next --run` with an API key.'
      );
    }
    if (sampledStepRunning) {
      return toolError(`Another ${SAMPLED_TOOL_NAME} call is still running. Wait for it to finish.`);
    }
    sampledStepRunning = true;
    try {
      return await executeStepSampled(cwd, session, args);
    } finally {
      sampledStepRunning = false;
    }
  }

  /** Rejects every outstanding server-to-client request. */
  function close() {
    closed = true;
    for (const [id, entry] of pending) {
      clearTimeout(entry.timer);
      entry.reject(new Error(`The MCP connection closed before the client answered ${entry.method}.`));
      pending.delete(id);
    }
  }

  const session = {
    handleMessage,
    sendRequest,
    requestSampling,
    supportsSampling,
    close,
    pendingCount: () => pending.size
  };
  return session;
}

/**
 * Runs the MCP stdio server. Resolves when stdin closes and every in-flight
 * request has been answered.
 * @param {object} [options]
 * @param {NodeJS.ReadableStream} [options.stdin]
 * @param {NodeJS.WritableStream} [options.stdout]
 * @param {string} [options.cwd]
 * @param {number} [options.requestTimeoutMs] Timeout for server-to-client requests; defaults to
 *   BUILD_WITH_AI_SAMPLING_TIMEOUT_MS or 5 minutes.
 * @returns {Promise<void>}
 */
function runMcpServer({
  stdin = process.stdin,
  stdout = process.stdout,
  cwd = process.cwd(),
  requestTimeoutMs = requestTimeoutFromEnv()
} = {}) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: stdin, crlfDelay: Infinity });
    const inFlight = new Set();
    let finished = false;

    const write = (message) => {
      stdout.write(`${JSON.stringify(message)}\n`);
    };
    const session = createMcpSession({ cwd, write, requestTimeoutMs });

    const finish = () => {
      if (finished) return;
      finished = true;
      session.close();
      Promise.allSettled(Array.from(inFlight)).then(() => resolve());
    };

    rl.on('line', (line) => {
      const text = line.trim();
      if (!text) return;
      let request;
      try {
        request = JSON.parse(text);
      } catch {
        write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
        return;
      }
      // Handle messages concurrently: a tool call may be waiting on a
      // response from the client that arrives on a later line.
      const task = Promise.resolve()
        .then(() => session.handleMessage(request))
        .catch((err) => ({
          jsonrpc: '2.0',
          id: request && request.id !== undefined ? request.id : null,
          error: { code: -32603, message: `Internal error: ${err && err.message ? err.message : String(err)}` }
        }))
        .then((response) => {
          if (response) write(response);
        });
      inFlight.add(task);
      task.finally(() => inFlight.delete(task));
    });

    rl.on('close', finish);
    stdin.on('error', (err) => {
      diag(`MCP server stdin error: ${err && err.message ? err.message : String(err)}`);
      finish();
    });
  });
}

module.exports = {
  runMcpServer,
  createMcpSession,
  isResponseMessage,
  parseSamplingResult,
  SAMPLED_TOOL_DEFINITION,
  handleRequest,
  TOOL_DEFINITIONS,
  RESOURCE_DEFINITIONS,
  CONTEXT_RESOURCE_URI,
  listPrompts,
  getPrompt,
  readResource,
  PROTOCOL_VERSION,
  // Re-exported for tests
  initState,
  workflowStatus,
  activePrompt
};
