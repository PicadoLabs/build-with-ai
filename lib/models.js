const fs = require('fs');
const path = require('path');
const { getStorageDir } = require('./state');

// Labels are "/"-separated display names in order of preference, also sent as MCP model hints.
const DEFAULT_MODEL_MAPPINGS = {
  '@reasoning': 'Claude Opus 5.6 / GPT-6.3 Astra / JEV',
  '@standard': 'Claude Sonnet 5.6 / Gemini Helium / JEV Standard',
  '@fast': 'Gemini 3.5 Flash-Lite / Claude Haiku 5.5',
  '@local': 'Qwen4-35B-A3B / gpt-oss-20b'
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
