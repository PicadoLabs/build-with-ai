const path = require('path');

/**
 * Validates a template JSON object for required fields and proper Context DAG contracts.
 * @param {object} data - Parsed template JSON
 * @param {object} [options]
 * @param {boolean} [options.strictProjectKeys=false] - Check project keys against the actual initial context.
 * @returns {{ valid: boolean, errors: string[] }}
 */
function validateTemplate(data, { strictProjectKeys = false } = {}) {
  const errors = [];

  // 1. Structure Validation
  if (!data || typeof data !== 'object') {
    return { valid: false, errors: ['Template must be a JSON object'] };
  }

  if (typeof data.title !== 'string' || data.title.trim() === '') {
    errors.push('Template missing required string field: "title"');
  }

  if (!Array.isArray(data.steps) || data.steps.length === 0) {
    errors.push('Template missing required array field: "steps" (must contain at least one step)');
    return { valid: false, errors };
  }

  // 2. DAG Contract Validation (Placeholders and Requires)
  const availableKeys = new Set([
    'project.name',
    'project.type',
    'project.templateId',
    'project.templateTitle',
    'project.experienceLevel',
    'project.idea',
    'project'
  ]);

  // Keep legacy template loading permissive; stricter checks are for authoring lint.
  if (!strictProjectKeys) availableKeys.add('project.totalSteps');

  function isAvailable(key) {
    if (strictProjectKeys && key.startsWith('project.')) {
      return availableKeys.has(key);
    }
    for (const available of availableKeys) {
      if (key === available || key.startsWith(available + '.')) return true;
    }
    return false;
  }

  const stepIds = new Set();
  const placeholderRegex = /\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g;

  data.steps.forEach((step, index) => {
    if (!step || typeof step !== 'object') {
      errors.push(`Step at index ${index} is not an object.`);
      return;
    }

    if (typeof step.id !== 'string' || step.id.trim() === '') {
      errors.push(`Step at index ${index} missing required string field: "id"`);
    } else {
      if (stepIds.has(step.id)) {
        errors.push(`Duplicate step id found: "${step.id}"`);
      }
      stepIds.add(step.id);
    }

    if (typeof step.prompt !== 'string' || step.prompt.trim() === '') {
      errors.push(`Step "${step.id || index}" missing required string field: "prompt"`);
    } else {
      let match;
      while ((match = placeholderRegex.exec(step.prompt)) !== null) {
        const placeholder = match[1];
        if (!isAvailable(placeholder)) {
          errors.push(
            `Step "${step.id || index}" uses placeholder "{{${placeholder}}}" which is never written by previous steps.`
          );
        }
      }
    }

    if (step.requires !== undefined) {
      if (!Array.isArray(step.requires)) {
        errors.push(`Step "${step.id || index}" field "requires" must be an array of strings.`);
      } else {
        step.requires.forEach((req) => {
          if (typeof req !== 'string') {
            errors.push(`Step "${step.id || index}" requires array contains non-string: ${req}`);
          } else if (!isAvailable(req)) {
            errors.push(`Step "${step.id || index}" requires "${req}" which is never written by previous steps.`);
          }
        });
      }
    }

    if (step.writes !== undefined) {
      if (!Array.isArray(step.writes)) {
        errors.push(`Step "${step.id || index}" field "writes" must be an array of strings.`);
      } else {
        step.writes.forEach((w) => {
          if (typeof w !== 'string') {
            errors.push(`Step "${step.id || index}" writes array contains non-string: ${w}`);
          } else {
            availableKeys.add(w);
          }
        });
      }
    }

    if (step.targetFiles !== undefined) {
      if (!Array.isArray(step.targetFiles)) {
        errors.push(`Step "${step.id || index}": targetFiles must be an array of strings`);
      } else {
        step.targetFiles.forEach((file) => {
          if (typeof file !== 'string' || !file.trim()) {
            errors.push(`Step "${step.id || index}": targetFiles must contain non-empty strings`);
          } else if (
            path.posix.isAbsolute(file) ||
            path.win32.isAbsolute(file) ||
            file.startsWith('..') ||
            file.includes('/../') ||
            file.includes('\\..\\')
          ) {
            errors.push(
              `Step "${step.id || index}": targetFiles cannot contain path traversal or absolute paths: "${file}"`
            );
          }
        });
      }
    }

    for (const field of ['constraints', 'avoid']) {
      if (step[field] !== undefined) {
        if (!Array.isArray(step[field])) {
          errors.push(`Step "${step.id || index}": ${field} must be an array of strings`);
        } else {
          step[field].forEach((entry) => {
            if (typeof entry !== 'string' || !entry.trim()) {
              errors.push(`Step "${step.id || index}": ${field} must contain non-empty strings`);
            }
          });
        }
      }
    }
  });

  return {
    valid: errors.length === 0,
    errors
  };
}

module.exports = { validateTemplate };
