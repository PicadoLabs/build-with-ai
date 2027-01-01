const fs = require('fs');
const path = require('path');
const { getByPath, flattenObject } = require('./contextBuilder');
const { validateTemplate } = require('./validator');
const { resolveModel } = require('./models');
const { getStorageDir, TEMPLATE_FILE } = require('./state');
const logger = require('./logger');

const TEMPLATES_DIR = path.join(__dirname, '..', 'templates');
const REMOTE_TEMPLATE_TIMEOUT_MS = 10_000;
const REMOTE_TEMPLATE_MAX_BYTES = 1024 * 1024;
const REMOTE_TEMPLATE_MAX_REDIRECTS = 20;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

// In-memory cache of the built-in templates: they are read and validated
// once per process lifecycle instead of on every getTemplate() call.
let cachedTemplates = null;

/**
 * Loads all available template JSON files.
 * @param {object} [options]
 * @param {boolean} [options.forceReload=false] - bypass the cache and read from disk
 * @returns {Array<{ id, type, title, description, stepCount, steps }>}
 */
function loadTemplates({ forceReload = false } = {}) {
  if (cachedTemplates && !forceReload) {
    return cachedTemplates;
  }
  if (!fs.existsSync(TEMPLATES_DIR)) {
    return [];
  }
  const files = fs.readdirSync(TEMPLATES_DIR).filter((f) => f.endsWith('.json') && f !== 'index.json');
  // Prioritize web-app as the primary template
  files.sort((a, b) => {
    if (a === 'web-app.json') return -1;
    if (b === 'web-app.json') return 1;
    return a.localeCompare(b);
  });
  const templates = [];

  for (const file of files) {
    try {
      const fullPath = path.join(TEMPLATES_DIR, file);
      const raw = fs.readFileSync(fullPath, 'utf8');
      const data = JSON.parse(raw);

      const validation = validateTemplate(data);
      if (!validation.valid) {
        logger.error(`Template "${file}" is invalid:`);
        validation.errors.forEach((e) => logger.error(`  - ${e}`));
        continue;
      }

      const id = path.basename(file, '.json');
      templates.push({
        id,
        type: data.type || id,
        title: data.title || id,
        description: data.description || '',
        stepCount: Array.isArray(data.steps) ? data.steps.length : 0,
        steps: data.steps || []
      });
    } catch {
      // Ignore parse errors or other fs errors
    }
  }

  cachedTemplates = templates;
  return templates;
}

/**
 * Loads a template from a custom local file path.
 * @param {string} filePath
 * @returns {object|null}
 */
function loadCustomTemplate(filePath) {
  const resolved = path.resolve(filePath);
  if (!fs.existsSync(resolved)) {
    return null;
  }
  try {
    const raw = fs.readFileSync(resolved, 'utf8');
    const data = JSON.parse(raw);

    const validation = validateTemplate(data);
    if (!validation.valid) {
      logger.error(`Custom template at "${filePath}" is invalid:`);
      validation.errors.forEach((e) => logger.error(`  - ${e}`));
      return null;
    }

    const id = path.basename(resolved, '.json');
    return {
      id,
      type: data.type || id,
      title: data.title || id,
      description: data.description || '',
      stepCount: Array.isArray(data.steps) ? data.steps.length : 0,
      steps: data.steps || []
    };
  } catch (err) {
    logger.error(`Error loading custom template: ${err.message}`);
    return null;
  }
}

/**
 * Fetches a URL, requiring HTTPS for the initial request and every redirect.
 * Redirects are followed manually because the final response URL alone would
 * hide an insecure hop in the middle of the chain.
 * @param {string} url
 * @param {function} fetchImpl
 * @param {AbortSignal} signal
 * @returns {Promise<Response|null>} null when the request is refused
 */
async function fetchHttpsOnly(url, fetchImpl, signal) {
  let target = new URL(url);
  for (let redirects = 0; redirects <= REMOTE_TEMPLATE_MAX_REDIRECTS; redirects++) {
    if (target.protocol !== 'https:') {
      logger.error(
        redirects === 0
          ? 'Remote templates must use an https:// URL.'
          : 'Remote template redirected to a non-HTTPS URL; refusing to follow it.'
      );
      return null;
    }
    const res = await fetchImpl(target.href, { signal, redirect: 'manual' });
    const location = REDIRECT_STATUSES.has(res.status) ? res.headers.get('location') : null;
    if (!location) {
      return res;
    }
    target = new URL(location, target);
  }
  logger.error('Remote template redirected too many times.');
  return null;
}

/**
 * Reads a response body as text without buffering more than maxBytes.
 * Content-Length is only an early exit: it can be absent, wrong, or describe
 * the compressed size, so the received bytes are always counted as well.
 * @param {Response} res
 * @param {number} maxBytes
 * @returns {Promise<string|null>} null when the body exceeds the limit
 */
async function readTextWithLimit(res, maxBytes) {
  if (Number(res.headers.get('content-length')) > maxBytes) {
    return null;
  }
  const chunks = [];
  let received = 0;
  for await (const chunk of res.body || []) {
    received += chunk.byteLength;
    if (received > maxBytes) {
      return null;
    }
    chunks.push(chunk);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

/**
 * Fetches a template from a remote HTTPS URL.
 * HTTP redirects (301/302/303/307/308) are followed as long as every hop uses
 * HTTPS. Non-HTTPS URLs, oversized responses, network errors, non-2xx
 * statuses, empty or invalid JSON responses, and timeouts resolve as
 * a failed load so initialization can continue safely.
 * @param {string} url
 * @param {object} [options]
 * @param {number} [options.timeoutMs] abort timeout in ms
 * @param {function} [options.fetchImpl] injectable fetch (defaults to global fetch)
 * @returns {Promise<object|null>}
 */
function loadRemoteTemplate(url, { timeoutMs = REMOTE_TEMPLATE_TIMEOUT_MS, fetchImpl = globalThis.fetch } = {}) {
  return (async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchHttpsOnly(url, fetchImpl, controller.signal);
      if (!res || !res.ok) {
        // Refused, or non-2xx (404, 500, ...) — fail the load without crashing.
        return null;
      }
      const body = await readTextWithLimit(res, REMOTE_TEMPLATE_MAX_BYTES);
      if (body === null) {
        logger.error(`Remote template exceeds the ${REMOTE_TEMPLATE_MAX_BYTES / 1024 / 1024} MB size limit.`);
        return null;
      }
      let parsed;
      try {
        parsed = JSON.parse(body);
      } catch (err) {
        logger.error(`Error parsing remote template: ${err.message}`);
        return null;
      }

      const validation = validateTemplate(parsed);
      if (!validation.valid) {
        logger.error(`Remote template from "${url}" is invalid:`);
        validation.errors.forEach((e) => logger.error(`  - ${e}`));
        return null;
      }

      // Use the URL path only so query strings and fragments never leak into the id.
      const id = new URL(url).pathname.split('/').pop().replace('.json', '') || 'custom';
      return {
        id,
        type: parsed.type || id,
        title: parsed.title || id,
        description: parsed.description || '',
        stepCount: Array.isArray(parsed.steps) ? parsed.steps.length : 0,
        steps: parsed.steps || []
      };
    } catch (err) {
      // Network errors, timeouts, and redirect-follow failures resolve as a failed load.
      return null;
    } finally {
      clearTimeout(timer);
      // Release the connection when the body was rejected or never read.
      controller.abort();
    }
  })();
}

/**
 * Loads the custom template persisted in the workspace by `init --template`,
 * or null when there is none or it cannot be read.
 * @param {string} [cwd=process.cwd()]
 * @returns {object|null}
 */
function loadWorkspaceTemplate(cwd = process.cwd()) {
  try {
    const templatePath = path.join(getStorageDir(cwd), TEMPLATE_FILE);
    if (!fs.existsSync(templatePath)) return null;
    const parsed = JSON.parse(fs.readFileSync(templatePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed;
  } catch {
    // A corrupt workspace template must not break template resolution:
    // fall back to the built-in templates below.
    return null;
  }
}

/**
 * Gets a specific template by id or type.
 *
 * A custom/remote template persisted by `init --template` wins when its id
 * (or type) matches, so later commands keep working even after the original
 * file or URL is gone (#133).
 * @param {string} templateId
 * @param {string} [cwd=process.cwd()]
 * @returns {object|null}
 */
function getTemplate(templateId, cwd = process.cwd()) {
  const workspaceTemplate = loadWorkspaceTemplate(cwd);
  if (workspaceTemplate && (workspaceTemplate.id === templateId || workspaceTemplate.type === templateId)) {
    return workspaceTemplate;
  }
  const templates = loadTemplates();
  return templates.find((t) => t.id === templateId || t.type === templateId) || null;
}

/**
 * Canonical architectural decision keys anchored in every generated prompt.
 * Each maps a `decisions.<key>` context path to a human-readable label.
 */
const CONTRACT_DECISION_KEYS = [
  { key: 'framework', label: 'Primary Framework' },
  { key: 'database', label: 'Database / ORM' },
  { key: 'auth', label: 'Authentication' }
];

/**
 * Renders a recorded decision value for the contract block.
 * Returns null when the value is missing/empty so missing decision
 * variables are omitted cleanly — never "undefined" or placeholder markers.
 * @param {*} value
 * @returns {string|null}
 */
function formatContractValue(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'object') {
    const rendered = JSON.stringify(value);
    if (rendered === '{}' || rendered === '[]') return null;
    return rendered;
  }
  const text = String(value).trim();
  return text ? text : null;
}

/**
 * Builds the immutable architectural contract block from every decision
 * recorded in context.json (all previous `step.writes`).
 *
 * The block pins the choices the developer already made so AI models do not
 * drift to substitutes (e.g. MongoDB/Mongoose instead of PostgreSQL/Prisma)
 * in later steps. Returns an empty string when no decisions are recorded.
 *
 * @param {object} context
 * @returns {string} The contract markdown block, or '' when there is nothing to anchor
 */
function buildArchitecturalContract(context = {}) {
  const decisions = context && typeof context.decisions === 'object' && context.decisions ? context.decisions : {};
  const flat = flattenObject(decisions);
  const defined = Object.entries(flat).filter(([, value]) => formatContractValue(value) !== null);
  if (defined.length === 0) return '';

  const lines = ['### STRICT ARCHITECTURAL CONSTRAINTS (DO NOT ALTER)'];

  const project = context && typeof context.project === 'object' && context.project ? context.project : {};
  const projectName = typeof project.name === 'string' ? project.name.trim() : '';
  const experienceLevel = typeof project.experienceLevel === 'string' ? project.experienceLevel.trim() : '';
  if (projectName) {
    lines.push(`- Project: ${projectName}${experienceLevel ? ` (Level: ${experienceLevel})` : ''}`);
  }

  const used = new Set();
  for (const { key, label } of CONTRACT_DECISION_KEYS) {
    const value = formatContractValue(getByPath(decisions, key));
    if (value !== null) {
      lines.push(`- ${label}: ${value}`);
      used.add(key);
    }
  }

  // Dynamically gather every other recorded decision (all previous step.writes)
  for (const [key, raw] of defined) {
    if (used.has(key) || used.has(key.split('.')[0])) continue;
    const value = formatContractValue(raw);
    if (value === null) continue;
    const label = key.replace(/([A-Z])/g, ' $1').replace(/^./, (str) => str.toUpperCase());
    lines.push(`- ${label}: ${value}`);
  }

  lines.push(
    'Strict Requirement: Adhere to these exact choices. Do NOT substitute or introduce alternative libraries.'
  );
  return lines.join('\n');
}

/**
 * Builds an optional Output Contract block from step metadata (`constraints`,
 * `avoid`, and `targetFiles`) to prevent elisions, stubs, and drift.
 * @param {object} step
 * @returns {string}
 */
function buildOutputContract(step = {}) {
  const constraints = Array.isArray(step.constraints)
    ? step.constraints.filter((c) => typeof c === 'string' && c.trim())
    : [];
  const avoid = Array.isArray(step.avoid) ? step.avoid.filter((a) => typeof a === 'string' && a.trim()) : [];
  if (constraints.length === 0 && avoid.length === 0) {
    return '';
  }

  const lines = ['### OUTPUT CONTRACT'];
  const targetFiles = Array.isArray(step.targetFiles)
    ? step.targetFiles.filter((f) => typeof f === 'string' && f.trim())
    : [];
  if (targetFiles.length > 0) {
    lines.push(`- Return complete contents only for: ${targetFiles.join(', ')}`);
  }
  lines.push('- Do not elide code with placeholder comments (e.g. `...existing code...`) or `TODO` stubs.');
  lines.push('- Handle errors explicitly; avoid empty `catch {}` blocks or unrequested mock data.');
  for (const item of constraints) {
    lines.push(`- Constraint: ${item.trim()}`);
  }
  for (const item of avoid) {
    lines.push(`- Avoid: ${item.trim()}`);
  }
  return lines.join('\n');
}

/**
 * Builds the instruction that asks the model for a structured decisions block
 * containing the step's `writes` keys. Steps whose prompt already asks for one
 * are left unchanged.
 * @param {object} step
 * @param {string} [prompt]
 * @returns {string}
 */
function buildDecisionsInstruction(step = {}, prompt = '') {
  const writes = Array.isArray(step.writes) ? step.writes.filter((key) => typeof key === 'string' && key.trim()) : [];
  if (writes.length === 0) return '';
  if (/```\s*decisions/i.test(prompt) || /fenced code block tagged\s+`?decisions/i.test(prompt)) {
    return '';
  }
  return (
    'End with a fenced code block tagged decisions holding a JSON object with the keys ' +
    `${writes.join(', ')}, each a short plain-text string.`
  );
}

/**
 * Resolves prompt placeholders, checks `requires` dependencies, and exposes
 * optional targetFiles and recommendedAI from the step definition.
 *
 * @param {object} step
 * @param {object} context
 * @returns {{ resolvedPrompt, warnings, missingKeys, targetFiles, recommendedAI, architecturalContract, outputContract }}
 */
function resolveStepPrompt(step, context = {}) {
  const warnings = [];
  const missingKeys = [];
  const requires = Array.isArray(step.requires) ? step.requires : [];

  // Check required keys
  for (const reqKey of requires) {
    const val = getByPath(context, reqKey);
    if (val === undefined || val === null || val === '') {
      missingKeys.push(reqKey);
      warnings.push(`Missing prerequisite decision: "${reqKey}" is not recorded in context.json`);
    }
  }

  // Regex to match {{key.path}} or {{ key.path }}; identifiers may contain hyphens, e.g. {{decisions.api-key}}
  const placeholderRegex = /\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g;
  let resolvedPrompt = step.prompt || '';

  resolvedPrompt = resolvedPrompt.replace(placeholderRegex, (match, keyPath) => {
    const value = getByPath(context, keyPath);
    if (value !== undefined && value !== null && value !== '') {
      if (typeof value === 'object') {
        return JSON.stringify(value);
      }
      return String(value);
    }

    if (!missingKeys.includes(keyPath)) {
      missingKeys.push(keyPath);
      warnings.push(`Unresolved placeholder: "${keyPath}" has no value in context.json`);
    }
    return `[MISSING: ${keyPath}]`;
  });

  // Extract optional step metadata and resolve model capability alias
  const targetFiles = Array.isArray(step.targetFiles) ? step.targetFiles : [];
  const rawAI = typeof step.recommendedAI === 'string' ? step.recommendedAI : '';
  const recommendedAI = rawAI ? resolveModel(rawAI) : '';

  // Immutable architectural contract anchoring (#109): pin every recorded
  // decision at the top of the prompt so later steps cannot drift to
  // substitute libraries. The block only appears when decisions exist.
  const architecturalContract = buildArchitecturalContract(context);
  const outputContract = buildOutputContract(step);
  const decisionsInstruction = buildDecisionsInstruction(step, step.prompt || '');
  let combinedPrompt = architecturalContract ? `${architecturalContract}\n\n${resolvedPrompt}` : resolvedPrompt;
  if (outputContract) {
    combinedPrompt = `${combinedPrompt}\n\n${outputContract}`;
  }
  if (decisionsInstruction) {
    combinedPrompt = `${combinedPrompt}\n\n${decisionsInstruction}`;
  }

  return {
    resolvedPrompt: combinedPrompt.trim(),
    warnings,
    missingKeys,
    targetFiles,
    recommendedAI,
    architecturalContract,
    outputContract
  };
}

module.exports = {
  loadTemplates,
  loadCustomTemplate,
  loadRemoteTemplate,
  loadWorkspaceTemplate,
  getTemplate,
  resolveStepPrompt,
  buildArchitecturalContract,
  buildOutputContract,
  buildDecisionsInstruction
};
