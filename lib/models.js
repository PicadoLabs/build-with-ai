const fs = require('fs');
const path = require('path');
const { getStorageDir } = require('./state');

const DEFAULT_MODEL_MAPPINGS = {
  '@reasoning': 'Claude Opus 4.6 / GPT-5.6 / JEV / OpenAI o4',
  '@standard': 'Claude Sonnet 4.6 / Gemini 3.7 Flash / JEV Standard',
  '@fast': 'Gemini 3.7 Flash / Claude Haiku 4.6',
  '@local': 'Qwen 3 Coder 32B / DeepSeek-R2'
};

/**
 * Loads custom mappings from the active storage directory if available
 * and merges them over the default mappings.
 */
function getMappings() {
  const configPath = path.join(getStorageDir(process.cwd()), 'config.json');
  let customMappings = {};

  if (fs.existsSync(configPath)) {
    try {
      const configContent = fs.readFileSync(configPath, 'utf8');
      const config = JSON.parse(configContent);

      // Strictly read from config.models only
      if (config && typeof config.models === 'object' && config.models !== null) {
        customMappings = config.models;
      }
    } catch {
      // Ignore config parse errors gracefully
    }
  }

  return { ...DEFAULT_MODEL_MAPPINGS, ...customMappings };
}

/**
 * Resolves capability alias (e.g. '@reasoning') to actual model string.
 * @param {string} alias Tag name like '@reasoning' or direct model name
 * @param {string} [_provider] Optional provider parameter
 * @returns {string} Resolved model string
 */
function resolveModel(alias, _provider) {
  if (!alias || typeof alias !== 'string') {
    return alias;
  }

  const mappings = getMappings();

  if (alias.startsWith('@')) {
    if (mappings[alias]) {
      return mappings[alias];
    }
  }

  return alias;
}

module.exports = {
  DEFAULT_MODEL_MAPPINGS,
  getMappings,
  resolveModel
};
