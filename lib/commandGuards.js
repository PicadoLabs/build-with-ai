const { isInitialized } = require('./state');
const logger = require('./logger');

function requireInitializedProject() {
  if (isInitialized()) return;
  logger.error('No project found in this directory. Run `npx build-with-ai init` first.');
  process.exit(1);
}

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

module.exports = { requireInitializedProject, validateStepNumberArg };
