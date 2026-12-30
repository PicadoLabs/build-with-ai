const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const { execSync, spawnSync } = require('child_process');
const {
  isInitialized,
  initState,
  loadState,
  saveState,
  loadContext,
  saveContext,
  saveHistory,
  loadHistory,
  getAllHistory,
  resetProject,
  getStorageDir,
  isBranchScopedEnabled,
  getCurrentGitBranch,
  sanitizeBranchName,
  getSnapshotsDir,
  saveSnapshot,
  loadSnapshot,
  listSnapshots,
  deleteSnapshot,
  undoLastStep,
  findLatestValidSnapshot,
  recoverCorruptedFile
} = require('../lib/state');

const {
  loadTemplates,
  loadRemoteTemplate,
  getTemplate,
  resolveStepPrompt,
  buildArchitecturalContract
} = require('../lib/promptEngine');

const { resolveModel, DEFAULT_MODEL_MAPPINGS, getMappings } = require('../lib/models');

const { fetchRegistry, filterTemplates } = require('../lib/registry');

const { getByPath, setByPath, flattenObject } = require('../lib/contextBuilder');

const { parseEditorValue, formatEditorValue, summarizeValue, runConfigEditor } = require('../lib/configEditor');

const {
  runExport,
  runSkillExport,
  generateReadme,
  generateArchitecture,
  generateAgentInstructions,
  generateSkill,
  resolveReadmePath
} = require('../lib/export');

const {
  runRulesExport,
  generateRulesContent,
  mergeRulesFile,
  getRuleFilePaths,
  getRulesConfigPath,
  RULES_BLOCK_START,
  RULES_BLOCK_END
} = require('../lib/rules');

const { copyToClipboard, copyOsc52, readFromClipboard } = require('../lib/clipboard');

const { parseDecisions } = require('../lib/decisionParser');

const { validateTemplate } = require('../lib/validator');

const { runInit, DEFAULT_TEMPLATE_ID, DEFAULT_EXPERIENCE_LEVEL, DEFAULT_PROJECT_IDEA } = require('../lib/init');

const {
  findMissingTargetFiles,
  printTargetFileTips,
  getGitChangedFiles,
  parseGitStatusPorcelain,
  countUniqueCompletedSteps
} = require('../lib/ui');

async function runIsolatedClipboardFallback(moduleSource, options = {}) {
  const isolatedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'buildwithai-clipboard-'));
  const helperDir = path.join(isolatedRoot, 'lib');
  const helperPath = path.join(helperDir, 'clipboard.js');

  const hadIsTTY = Object.prototype.hasOwnProperty.call(process.stdout, 'isTTY');
  const origIsTTY = process.stdout.isTTY;
  const origWrite = process.stdout.write;

  const isTTY = typeof options === 'object' && options !== null && 'isTTY' in options ? Boolean(options.isTTY) : false;
  const capturedWrites = Array.isArray(options?.writes) ? options.writes : null;
  const text = options?.text !== undefined ? options.text : 'fallback test';

  try {
    process.stdout.isTTY = isTTY;
    if (isTTY || capturedWrites) {
      process.stdout.write = (chunk, encoding, cb) => {
        const callback = typeof encoding === 'function' ? encoding : cb;
        const str = typeof chunk === 'string' ? chunk : chunk.toString();
        if (capturedWrites) {
          capturedWrites.push(str);
        }
        if (typeof callback === 'function') {
          callback();
        }
        return true;
      };
    }

    fs.mkdirSync(helperDir, { recursive: true });
    fs.copyFileSync(path.join(__dirname, '..', 'lib', 'clipboard.js'), helperPath);

    if (moduleSource !== null) {
      const moduleDir = path.join(isolatedRoot, 'node_modules', 'clipboardy');
      fs.mkdirSync(moduleDir, { recursive: true });
      fs.writeFileSync(
        path.join(moduleDir, 'package.json'),
        JSON.stringify({
          name: 'clipboardy',
          version: '0.0.0',
          main: 'index.js'
        }),
        'utf8'
      );
      fs.writeFileSync(path.join(moduleDir, 'index.js'), moduleSource, 'utf8');
    }

    const isolatedHelper = require(helperPath);
    return await isolatedHelper.copyToClipboard(text);
  } finally {
    if (hadIsTTY) {
      process.stdout.isTTY = origIsTTY;
    } else {
      delete process.stdout.isTTY;
    }
    process.stdout.write = origWrite;
    delete require.cache[helperPath];
    fs.rmSync(isolatedRoot, { recursive: true, force: true });
  }
}

async function runIsolatedClipboardRead(moduleSource) {
  const isolatedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'buildwithai-clipboard-read-'));
  const helperDir = path.join(isolatedRoot, 'lib');
  const helperPath = path.join(helperDir, 'clipboard.js');

  try {
    fs.mkdirSync(helperDir, { recursive: true });
    fs.copyFileSync(path.join(__dirname, '..', 'lib', 'clipboard.js'), helperPath);

    if (moduleSource !== null) {
      const moduleDir = path.join(isolatedRoot, 'node_modules', 'clipboardy');
      fs.mkdirSync(moduleDir, { recursive: true });
      fs.writeFileSync(
        path.join(moduleDir, 'package.json'),
        JSON.stringify({
          name: 'clipboardy',
          version: '0.0.0',
          main: 'index.js'
        }),
        'utf8'
      );
      fs.writeFileSync(path.join(moduleDir, 'index.js'), moduleSource, 'utf8');
    }

    const isolatedHelper = require(helperPath);
    return await isolatedHelper.readFromClipboard();
  } finally {
    delete require.cache[helperPath];
    fs.rmSync(isolatedRoot, { recursive: true, force: true });
  }
}

async function runTests() {
  console.log('▶ Test: Model Capability Aliasing');
  assert.deepStrictEqual(
    Object.keys(DEFAULT_MODEL_MAPPINGS).sort(),
    ['@fast', '@local', '@reasoning', '@standard'],
    `Unexpected default aliases: ${Object.keys(DEFAULT_MODEL_MAPPINGS).join(', ')}`
  );
  // Superseded or unlisted model names (#292).
  const outdatedModels = [
    'Claude Opus 4.6',
    'Claude Sonnet 4.6',
    'Claude Haiku 4.6',
    'GPT-5.6',
    'Gemini 3.7 Flash',
    'OpenAI o4',
    'Qwen 3 Coder 32B',
    'DeepSeek-R2'
  ];
  const staleDefaults = [];
  for (const [alias, label] of Object.entries(DEFAULT_MODEL_MAPPINGS)) {
    assert.strictEqual(typeof label, 'string', `${alias} default must be a string`);
    // lib/mcp.js splits labels on '/' into ordered model hints.
    const names = label.split('/').map((name) => name.trim());
    assert.ok(names.every(Boolean), `${alias} has a blank model name: '${label}'`);
    assert.strictEqual(new Set(names).size, names.length, `${alias} repeats a model name: '${label}'`);
    staleDefaults.push(...names.filter((name) => outdatedModels.includes(name)).map((name) => `${alias}: ${name}`));
  }
  // getMappings() reads config from process.cwd(), so resolve from an empty directory.
  const aliasDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buildwithai-alias-'));
  const aliasCwd = process.cwd();
  try {
    process.chdir(aliasDir);
    const aliasStep = { id: 'alias', prompt: 'Do it.', recommendedAI: '@fast' };
    assert.strictEqual(resolveStepPrompt(aliasStep).recommendedAI, DEFAULT_MODEL_MAPPINGS['@fast']);
  } finally {
    process.chdir(aliasCwd);
    fs.rmSync(aliasDir, { recursive: true, force: true });
  }
  assert.deepStrictEqual(staleDefaults, [], `Outdated default models (#292): ${staleDefaults.join(', ')}`);
  assert.strictEqual(resolveModel('@reasoning'), DEFAULT_MODEL_MAPPINGS['@reasoning']);
  assert.strictEqual(resolveModel('@standard'), DEFAULT_MODEL_MAPPINGS['@standard']);
  assert.strictEqual(resolveModel('@fast'), DEFAULT_MODEL_MAPPINGS['@fast']);
  assert.strictEqual(resolveModel('@local'), DEFAULT_MODEL_MAPPINGS['@local']);
  assert.strictEqual(resolveModel('Claude 3.5 Sonnet'), 'Claude 3.5 Sonnet');
  const testMappings = getMappings();
  assert.strictEqual(typeof testMappings, 'object');
  assert.ok(testMappings['@reasoning']);
  console.log('  ✔ Model Capability Aliasing verified.');
  const invalidStateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buildwithai-export-state-'));
  try {
    fs.mkdirSync(getStorageDir(invalidStateDir));
    const statePath = path.join(getStorageDir(invalidStateDir), 'state.json');
    const readmePath = path.join(invalidStateDir, 'README.md');
    fs.writeFileSync(readmePath, 'Existing documentation', 'utf8');
    for (const args of [[], ['--dry-run'], ['--out-dir', 'new-output']]) {
      // Corrupted state is archived by recovery on every run (#211), so
      // re-corrupt it before each invocation.
      fs.writeFileSync(statePath, '{ invalid JSON', 'utf8');
      const result = require('child_process').spawnSync(
        process.execPath,
        [path.join(__dirname, '..', 'bin', 'cli.js'), 'export', ...args],
        { cwd: invalidStateDir, encoding: 'utf8', timeout: 10000 }
      );
      assert.ifError(result.error);
      assert.strictEqual(result.status, 1, 'Unreadable state must fail export');
      assert(result.stderr.includes('no valid snapshot'), 'Keep the recovery guidance');
      assert(result.stderr.includes('build-with-ai reset'), 'Point at re-initialization');
      assert(!result.stderr.includes('TypeError'), 'Do not crash after reporting unreadable state');
      assert(!result.stdout.includes('Documentation exported successfully'));
      assert.strictEqual(fs.readFileSync(readmePath, 'utf8'), 'Existing documentation');
      assert(!fs.existsSync(statePath), 'damaged state must be archived, not left in place');
      const stateBackups = fs
        .readdirSync(getStorageDir(invalidStateDir))
        .filter((file) => file.startsWith('state.json.corrupted.'));
      assert(stateBackups.length >= 1, 'damaged state must be archived before recovery is attempted');
      assert.strictEqual(
        fs.readFileSync(path.join(getStorageDir(invalidStateDir), stateBackups[0]), 'utf8'),
        '{ invalid JSON',
        'the archived copy must preserve the damaged bytes'
      );
      assert(!fs.existsSync(path.join(invalidStateDir, 'new-output')));
      assert(!fs.existsSync(path.join(invalidStateDir, 'BUILD_LOG.md')));
      assert(!fs.existsSync(path.join(getStorageDir(invalidStateDir), 'CONTEXT.md')));
    }
  } finally {
    fs.rmSync(invalidStateDir, { recursive: true, force: true });
  }

  const historyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buildwithai-history-order-'));
  try {
    assert.deepStrictEqual(getAllHistory(historyDir), []);
    for (const step of [100, 2, 20, 99, 101]) {
      saveHistory(step, `Response for step ${step}`, historyDir);
    }
    const history = getAllHistory(historyDir);
    assert.deepStrictEqual(
      history.map((entry) => entry.step),
      [2, 20, 99, 100, 101],
      'History must stay in numeric order beyond two-digit step numbers'
    );
    for (const entry of history) {
      assert.strictEqual(entry.content, `Response for step ${entry.step}`);
      assert.strictEqual(entry.filename, `step-${String(entry.step).padStart(2, '0')}.md`);
      assert(!Number.isNaN(Date.parse(entry.modifiedAt)));
    }
  } finally {
    fs.rmSync(historyDir, { recursive: true, force: true });
  }

  const failedE2E = spawnSync(
    process.execPath,
    [
      '-e',
      `
    require('child_process').execFileSync = () => {
      throw new Error('Injected E2E command failure');
    };
    require(${JSON.stringify(path.join(__dirname, 'e2e-test.js'))});
  `
    ],
    { encoding: 'utf8', timeout: 10000 }
  );
  assert.ifError(failedE2E.error);
  assert(failedE2E.stderr.includes('Injected E2E command failure'), 'Exercise the E2E failure handler');
  assert(failedE2E.stdout.includes('OVERALL STATUS: FAIL'), 'Retain the final failure summary');
  assert.strictEqual(failedE2E.status, 1, 'Failed E2E runs must fail CI');

  const atomicDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buildwithai-atomic-'));
  const originalWrite = fs.writeFileSync;
  const originalRename = fs.renameSync;
  try {
    for (const [filename, save, load] of [
      ['state.json', saveState, loadState],
      ['context.json', saveContext, loadContext]
    ]) {
      save({ value: 'original' }, atomicDir);
      const target = path.join(getStorageDir(atomicDir), filename);
      const original = fs.readFileSync(target, 'utf8');
      const stale = `${target}.tmp`;
      originalWrite(stale, '{interrupted', 'utf8');
      assert.strictEqual(load(atomicDir).value, 'original', 'Ignore incomplete temporary artifacts');
      for (const failure of ['write', 'rename']) {
        let attempted = false;
        try {
          if (failure === 'write') {
            fs.writeFileSync = (file, ...args) => {
              if (path.dirname(file) === path.dirname(target)) {
                attempted = true;
                originalWrite(file, '{partial', 'utf8');
                throw new Error('simulated write failure');
              }
              return originalWrite(file, ...args);
            };
          } else {
            fs.renameSync = (from, to) => {
              attempted = true;
              assert.strictEqual(to, target);
              assert.strictEqual(path.dirname(from), path.dirname(to));
              assert.strictEqual(JSON.parse(fs.readFileSync(from, 'utf8')).value, 'replacement');
              throw new Error('simulated rename failure');
            };
          }
          assert.throws(() => save({ value: 'replacement' }, atomicDir), /simulated/);
          assert(attempted, 'Exercise the failing filesystem operation');
        } finally {
          fs.writeFileSync = originalWrite;
          fs.renameSync = originalRename;
        }
        assert.strictEqual(fs.readFileSync(target, 'utf8'), original, 'Failed save preserves original bytes');
        assert.deepStrictEqual(
          fs.readdirSync(getStorageDir(atomicDir)).filter((file) => file.startsWith(filename)),
          [filename, `${filename}.tmp`],
          'Clean only the temporary file owned by this save'
        );
      }
      save({ value: 'recovered' }, atomicDir);
      assert.strictEqual(load(atomicDir).value, 'recovered', 'Save succeeds despite stale temporary artifacts');
      assert.strictEqual(fs.readFileSync(stale, 'utf8'), '{interrupted');
      const recovered = fs.readFileSync(target, 'utf8');
      const circular = {};
      circular.self = circular;
      assert.throws(() => save(circular, atomicDir), /Unable to save/);
      assert.strictEqual(fs.readFileSync(target, 'utf8'), recovered, 'Serialization errors preserve saved data');

      // With no snapshot to restore from, a corrupted read must fail cleanly
      // with re-init instructions instead of returning empty data (#211).
      originalWrite(target, '{invalid', 'utf8');
      assert.throws(
        () => load(atomicDir),
        (error) =>
          error.code === 'CORRUPTED_STATE_NO_SNAPSHOT' &&
          error.message.includes(filename) &&
          error.message.includes('build-with-ai reset'),
        'Corruption diagnostic identifies the file and recovery action'
      );
      assert(!fs.existsSync(target), 'damaged file must be archived, not left in place');
      const corruptBackups = fs
        .readdirSync(getStorageDir(atomicDir))
        .filter((file) => file.startsWith(`${filename}.corrupted.`));
      assert.strictEqual(corruptBackups.length, 1, 'damaged file must be archived before recovery is attempted');
      assert.strictEqual(
        fs.readFileSync(path.join(getStorageDir(atomicDir), corruptBackups[0]), 'utf8'),
        '{invalid',
        'the archived copy must preserve the damaged bytes'
      );
    }
  } finally {
    fs.writeFileSync = originalWrite;
    fs.renameSync = originalRename;
    fs.rmSync(atomicDir, { recursive: true, force: true });
  }

  // A transient lock on the destination (antivirus, search indexer, editor watcher) is common on Windows.
  const retryDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buildwithai-retry-'));
  const failRename = (code, message = `simulated ${code}`) => Object.assign(new Error(message), { code });
  try {
    for (const code of ['EPERM', 'EBUSY', 'EACCES']) {
      let renames = 0;
      try {
        fs.renameSync = (from, to) => {
          renames += 1;
          if (renames < 3) throw failRename(code);
          return originalRename(from, to);
        };
        saveState({ value: `after-${code}` }, retryDir);
      } finally {
        fs.renameSync = originalRename;
      }
      assert.strictEqual(renames, 3, `${code} is retried until the rename succeeds`);
      assert.strictEqual(loadState(retryDir).value, `after-${code}`, `Save completes after a transient ${code}`);
    }

    saveState({ value: 'original' }, retryDir);
    const retryTarget = path.join(getStorageDir(retryDir), 'state.json');
    for (const [code, expectedAttempts] of [
      ['EBUSY', 3],
      ['ENOSPC', 1]
    ]) {
      let attempts = 0;
      try {
        fs.renameSync = () => {
          attempts += 1;
          throw failRename(code);
        };
        assert.throws(
          () => saveState({ value: 'replacement' }, retryDir),
          new RegExp(`Unable to save.*simulated ${code}`)
        );
      } finally {
        fs.renameSync = originalRename;
      }
      assert.strictEqual(attempts, expectedAttempts, `${code} is attempted ${expectedAttempts} time(s) before failing`);
      assert.strictEqual(loadState(retryDir).value, 'original', 'A save that gives up preserves the original');
      assert.deepStrictEqual(
        fs.readdirSync(getStorageDir(retryDir)).filter((file) => file.startsWith('state.json')),
        [path.basename(retryTarget)],
        'A save that gives up leaves no temporary file behind'
      );
    }
  } finally {
    fs.renameSync = originalRename;
    fs.rmSync(retryDir, { recursive: true, force: true });
  }
  console.log('Atomic persistence tests passed.');

  const { formatElapsedTime } = require('../lib/ui');
  const metricsNow = Date.parse('2026-01-03T12:00:00Z');
  for (const [minutes, expected] of [
    [0, 'less than a minute'],
    [1, '1 min'],
    [2, '2 mins'],
    [60, '1 hr'],
    [85, '1 hr 25 mins'],
    [120, '2 hrs'],
    [1440, '1 day'],
    [2880, '2 days'],
    [-10, 'less than a minute']
  ]) {
    assert.strictEqual(formatElapsedTime(new Date(metricsNow - minutes * 60000).toISOString(), metricsNow), expected);
  }
  for (const value of [undefined, null, '', 'invalid', 0]) {
    assert.strictEqual(formatElapsedTime(value, metricsNow), 'Unknown');
  }

  // UTF-8 detection and ASCII fallback glyphs in lib/ui.
  console.log('\n\u25b6 Test: UTF-8 detection and ASCII fallback glyphs');
  const uiPath = require.resolve('../lib/ui');
  const stripAnsi = (text) => text.replace(new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g'), '');
  // Loads a fresh copy of lib/ui with overridden platform/env. The callback
  // runs while the overrides are active because isUtf8Supported() reads
  // process.platform/process.env at call time; SYMBOLS is frozen at require.
  function withFreshUi({ platform, env }, fn) {
    const savedEnv = process.env;
    const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');
    try {
      process.env = { ...savedEnv };
      for (const key of ['WT_SESSION', 'VSCODE_PID', 'TERM_PROGRAM', 'LANG']) {
        delete process.env[key];
      }
      Object.assign(process.env, env || {});
      Object.defineProperty(process, 'platform', { value: platform, configurable: true });
      delete require.cache[uiPath];
      return fn(require(uiPath));
    } finally {
      process.env = savedEnv;
      Object.defineProperty(process, 'platform', platformDescriptor);
    }
  }

  // isUtf8Supported() logic: non-Windows always supports UTF-8.
  for (const platform of ['linux', 'darwin']) {
    withFreshUi({ platform }, (ui) => {
      assert.strictEqual(ui.isUtf8Supported(), true, `${platform} must support UTF-8`);
      assert.strictEqual(ui.SYMBOLS.block, '\u2588', `${platform} must use Unicode glyphs`);
    });
  }
  // Plain legacy Windows CMD (no UTF-8 indicators) falls back to ASCII.
  withFreshUi({ platform: 'win32' }, (ui) => {
    assert.strictEqual(ui.isUtf8Supported(), false, 'Legacy CMD must not support UTF-8');
    assert.strictEqual(ui.SYMBOLS.block, '=', 'Legacy CMD must use ASCII glyphs');
    assert.strictEqual(ui.SYMBOLS.side, '|', 'Legacy CMD must use ASCII box sides');
  });
  // Each UTF-8 indicator re-enables Unicode glyphs on Windows.
  for (const env of [
    { WT_SESSION: '1' },
    { TERM_PROGRAM: 'vscode' },
    { VSCODE_PID: '1234' },
    { LANG: 'en_US.UTF-8' }
  ]) {
    withFreshUi({ platform: 'win32', env }, (ui) => {
      assert.strictEqual(ui.isUtf8Supported(), true, `win32 with ${JSON.stringify(env)} must support UTF-8`);
      assert.strictEqual(ui.SYMBOLS.block, '\u2588', 'UTF-8-capable Windows must use Unicode glyphs');
    });
  }

  // renderProgressBar: Unicode vs ASCII fallback rendering (SYMBOLS is frozen at require).
  const unicodeBar = withFreshUi({ platform: 'linux' }, (ui) => stripAnsi(ui.renderProgressBar(5, 10)));
  assert(unicodeBar.includes('\u2588'), 'UTF-8 bar must use block glyphs');
  assert(unicodeBar.includes('\u2591'), 'UTF-8 bar must use shade glyphs');
  assert(!unicodeBar.includes('='), 'UTF-8 bar must not use ASCII fallbacks');
  assert(unicodeBar.includes('50%'), 'Bar must show the completion percentage');
  assert(unicodeBar.includes('(5/10 steps)'), 'Bar must show the step counts');

  const asciiBar = withFreshUi({ platform: 'win32' }, (ui) => stripAnsi(ui.renderProgressBar(5, 10)));
  assert(asciiBar.includes('='), 'ASCII bar must use = for filled blocks');
  assert(asciiBar.includes('-'), 'ASCII bar must use - for empty blocks');
  assert(!asciiBar.includes('\u2588'), 'ASCII bar must not use Unicode glyphs');
  assert(!asciiBar.includes('\u2591'), 'ASCII bar must not use Unicode shade glyphs');
  assert(asciiBar.includes('50%'), 'ASCII bar must still show the completion percentage');

  // Both variants keep the same bar geometry.
  for (const platform of ['linux', 'win32']) {
    withFreshUi({ platform }, (ui) => {
      assert.strictEqual(stripAnsi(ui.renderProgressBar(0, 0)), '[                    ] 0%');
      const full = stripAnsi(ui.renderProgressBar(10, 10));
      const expectedFill = platform === 'win32' ? '='.repeat(25) : '\u2588'.repeat(25);
      assert(full.includes(expectedFill), 'Full bar must fill all 25 cells');
    });
  }
  console.log('  \u2714 UTF-8 detection and ASCII fallback glyphs verified.');

  // Test: Unique completed steps deduplication (#138)
  console.log('\n\u25b6 Test: countUniqueCompletedSteps helper');
  assert.strictEqual(
    countUniqueCompletedSteps([1, 1, 2, 0, 9, 99, 'a', null, 2], 4),
    2,
    'duplicates, non-integers, and out-of-range steps must be filtered out'
  );
  assert.strictEqual(countUniqueCompletedSteps([], 5), 0, 'empty list returns 0');
  assert.strictEqual(countUniqueCompletedSteps(null, 5), 0, 'null input returns 0');
  assert.strictEqual(countUniqueCompletedSteps([1, 2, 3], 0), 0, 'totalSteps <= 0 returns 0');
  assert.strictEqual(countUniqueCompletedSteps([-1, -2], 3), 0, 'negative steps returns 0');
  console.log('  \u2714 countUniqueCompletedSteps deduplicates and filters in-bounds steps.');

  // Context paths: preserve existing dot-separator semantics and value types.
  const deepContext = {};
  setByPath(deepContext, 'decisions.auth.oauth.providers.google.clientId', 'client-123');
  assert.deepStrictEqual(deepContext, {
    decisions: { auth: { oauth: { providers: { google: { clientId: 'client-123' } } } } }
  });
  assert.strictEqual(getByPath(deepContext, 'decisions.auth.oauth.providers.google.clientId'), 'client-123');
  assert.strictEqual(getByPath(deepContext, 'decisions.auth.oauth.providers.missing.clientId'), undefined);

  for (const parent of [undefined, null, 'old', 42, false]) {
    const nested = { decisions: { auth: parent, database: 'SQLite' } };
    setByPath(nested, 'decisions.auth.clientId', 'new');
    assert.deepStrictEqual(nested, { decisions: { auth: { clientId: 'new' }, database: 'SQLite' } });
  }
  for (const value of ['', false, 0, null]) {
    const nested = {};
    setByPath(nested, 'decisions.value', value);
    assert.strictEqual(getByPath(nested, 'decisions.value'), value);
    assert.deepStrictEqual(flattenObject(nested), { 'decisions.value': value });
  }

  const specialKeys = { 'a.b': 'literal', a: { b: 'nested' } };
  assert.strictEqual(getByPath(specialKeys, 'a.b'), 'nested', 'Dots are path separators, not literal key lookups');
  setByPath(specialKeys, 'a.b', 'updated');
  assert.deepStrictEqual(specialKeys, { 'a.b': 'literal', a: { b: 'updated' } });
  setByPath(specialKeys, ' settings.oauth-provider.client_id@prod ', 'key');
  assert.strictEqual(getByPath(specialKeys, ' settings.oauth-provider.client_id@prod '), 'key');
  assert.deepStrictEqual(flattenObject({ 'a.b': 'literal' }), { 'a.b': 'literal' });

  const arrayValue = [{ enabled: false }, ['nested', 0]];
  const flattenInput = { decisions: { options: { retries: 0 }, providers: arrayValue, empty: {} } };
  assert.deepStrictEqual(flattenObject(flattenInput), {
    'decisions.options.retries': 0,
    'decisions.providers': [{ enabled: false }, ['nested', 0]],
    'decisions.empty': {}
  });
  assert.strictEqual(flattenObject(flattenInput)['decisions.providers'], arrayValue, 'Nested arrays remain intact');
  assert.deepStrictEqual(flattenObject({ options: { enabled: false } }, 'project'), {
    'project.options.enabled': false
  });
  assert.deepStrictEqual(
    flattenInput,
    {
      decisions: { options: { retries: 0 }, providers: [{ enabled: false }, ['nested', 0]], empty: {} }
    },
    'Flattening does not mutate its input'
  );
  for (const emptyInput of [null, undefined, '', 0, false, {}]) {
    assert.deepStrictEqual(flattenObject(emptyInput), {});
  }
  assert.strictEqual(getByPath({ decisions: null }, 'decisions.auth'), undefined);
  assert.strictEqual(getByPath({}, ''), undefined);
  const unchanged = { name: 'project' };
  setByPath(unchanged, '', 'ignored');
  assert.deepStrictEqual(unchanged, { name: 'project' });

  // Context paths: prototype-affecting segments are rejected and never reach Object.prototype.
  for (const unsafePath of [
    '__proto__.polluted',
    'constructor.prototype.polluted',
    'prototype.polluted',
    'decisions.__proto__.polluted',
    'decisions.constructor.prototype.polluted',
    ' __proto__.polluted ',
    '__proto__',
    'constructor',
    'prototype'
  ]) {
    const target = { decisions: { database: 'SQLite' } };
    setByPath(target, unsafePath, 'yes');
    assert.strictEqual({}.polluted, undefined, `setByPath(${unsafePath}) must not pollute Object.prototype`);
    assert.deepStrictEqual(
      target,
      { decisions: { database: 'SQLite' } },
      `setByPath(${unsafePath}) must leave the object unchanged`
    );
    assert.strictEqual(getByPath(target, unsafePath), undefined, `getByPath(${unsafePath}) must return undefined`);
  }
  assert.strictEqual(getByPath({}, 'constructor.name'), undefined);
  assert.strictEqual(getByPath({ decisions: {} }, 'decisions.__proto__'), undefined);
  const lookalikeKeys = {};
  setByPath(lookalikeKeys, 'decisions.constructorType.prototypeName', 'ok');
  assert.deepStrictEqual(lookalikeKeys, { decisions: { constructorType: { prototypeName: 'ok' } } });
  assert.strictEqual(getByPath(lookalikeKeys, 'decisions.constructorType.prototypeName'), 'ok');
  // setByPath reports whether it stored the value, so callers can tell the user when it did not
  assert.strictEqual(setByPath({}, 'decisions.database', 'SQLite'), true);
  for (const rejected of ['__proto__.polluted', 'decisions.constructor.prototype.x', '']) {
    assert.strictEqual(
      setByPath({}, rejected, 'yes'),
      false,
      `setByPath(${JSON.stringify(rejected)}) reports a rejection`
    );
  }
  assert.strictEqual(setByPath(null, 'decisions.database', 'SQLite'), false);
  for (const invalidPath of [
    '',
    '   ',
    '.',
    '.key',
    'decisions.',
    'decisions..key',
    ' decisions..key ',
    42,
    true,
    {},
    []
  ]) {
    const target = { decisions: { database: 'SQLite' } };
    assert.strictEqual(setByPath(target, invalidPath, 'changed'), false);
    assert.deepStrictEqual(target, { decisions: { database: 'SQLite' } });
    assert.strictEqual(getByPath(target, invalidPath), undefined);
  }
  const validPathTarget = {};
  assert.strictEqual(setByPath(validPathTarget, ' decisions.database ', 'SQLite'), true);
  assert.strictEqual(getByPath(validPathTarget, ' decisions.database '), 'SQLite');

  const invalidPathDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buildwithai-invalid-path-'));
  try {
    saveState({ templateId: 'web-app', currentStep: 1 }, invalidPathDir);
    saveContext({ decisions: { database: 'SQLite' } }, invalidPathDir);
    const contextPath = path.join(getStorageDir(invalidPathDir), 'context.json');
    const originalContext = fs.readFileSync(contextPath, 'utf8');
    for (const key of ['', '   ', '.key', 'decisions.', 'decisions..key']) {
      const result = spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'cli.js'), 'set', key, 'changed'], {
        cwd: invalidPathDir,
        encoding: 'utf8',
        timeout: 10000
      });
      assert.ifError(result.error);
      assert.strictEqual(result.status, 1);
      assert((result.stdout + result.stderr).includes('Cannot set'));
      assert.strictEqual(fs.readFileSync(contextPath, 'utf8'), originalContext);
    }
  } finally {
    fs.rmSync(invalidPathDir, { recursive: true, force: true });
  }
  console.log('Context path edge cases passed.');

  const remoteData = { type: 'remote-test', title: 'Remote test', steps: [{ id: 'first', prompt: 'test prompt' }] };
  const responses = [
    { status: 200, body: JSON.stringify(remoteData), valid: true },
    { status: 201, body: JSON.stringify(remoteData), valid: true },
    { status: 404, body: JSON.stringify(remoteData) },
    { status: 500, body: JSON.stringify(remoteData) },
    { status: 302, body: JSON.stringify(remoteData) },
    { status: 204, body: '' },
    { status: 200, body: '' },
    { status: 200, body: '   ' },
    { status: 200, body: '{broken' }
  ];
  const server = http.createServer((req, res) => {
    const response = responses[Number(req.url.slice(1).split('?')[0].replace('.json', ''))];
    res.writeHead(response.status, { 'Content-Type': 'application/json', Connection: 'close' });
    res.end(response.body);
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    for (const [index, response] of responses.entries()) {
      const result = await loadRemoteTemplate(`http://127.0.0.1:${server.address().port}/${index}.json`);
      if (response.valid) {
        assert.deepStrictEqual(result, {
          id: String(index),
          ...remoteData,
          description: '',
          stepCount: 1
        });
      } else {
        assert.strictEqual(
          result,
          null,
          `HTTP ${response.status} with body ${JSON.stringify(response.body)} must fail to load`
        );
      }
    }
    // The template id comes from the URL path only; query strings and fragments must not leak into it.
    for (const [suffix, expectedId] of [
      ['0.json?raw=true', '0'],
      ['0.json#section', '0'],
      ['0.json?raw=true#section', '0'],
      ['0.json?token=a/b.json', '0'],
      ['', 'custom'],
      ['?raw=true', 'custom']
    ]) {
      const result = await loadRemoteTemplate(`http://127.0.0.1:${server.address().port}/${suffix}`);
      assert(result, `Remote template with URL suffix "${suffix}" must load`);
      assert.strictEqual(result.id, expectedId, `URL suffix "${suffix}" must produce id "${expectedId}"`);
    }
    assert(getTemplate('web-app'), 'Local templates remain available after failed remote loads');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  console.log('🧪 Starting build-with-ai Test Suite...\n');

  // Test 1: Template Loading & Verification
  console.log('▶ Test 1: Templates Loading');
  const templates = loadTemplates();
  assert(templates.length >= 2, 'Should load at least 2 templates');
  assert(
    !templates.some((t) => t.id === 'index'),
    'templates/index.json is a registry file and must not load as a template'
  );

  const webAppTemplate = getTemplate('web-app');
  assert(webAppTemplate !== null, 'web-app template must exist');
  assert(webAppTemplate.stepCount >= 20, `web-app template should have >= 20 steps, found ${webAppTemplate.stepCount}`);
  assert(webAppTemplate.steps[0].id === 'step-01-discovery', 'Step 1 should be discovery');
  assert(Array.isArray(webAppTemplate.steps[0].requires), 'Step 1 requires must be array');
  assert(Array.isArray(webAppTemplate.steps[0].writes), 'Step 1 writes must be array');

  const flutterAppTemplate = getTemplate('flutter-app');
  assert(flutterAppTemplate !== null, 'flutter-app template must exist');
  assert(
    flutterAppTemplate.stepCount >= 10 && flutterAppTemplate.stepCount <= 20,
    `flutter-app template should have 10-20 steps, found ${flutterAppTemplate.stepCount}`
  );
  assert(flutterAppTemplate.steps[0].id === 'step-01-discovery', 'Flutter Step 1 should be discovery');
  assert(Array.isArray(flutterAppTemplate.steps[0].requires), 'Flutter Step 1 requires must be array');
  assert(Array.isArray(flutterAppTemplate.steps[0].writes), 'Flutter Step 1 writes must be array');

  const discordBotTemplate = getTemplate('discord-bot');
  assert(discordBotTemplate !== null, 'discord-bot template must exist');
  assert(
    discordBotTemplate.stepCount >= 10 && discordBotTemplate.stepCount <= 20,
    `discord-bot template should have 10-20 steps, found ${discordBotTemplate.stepCount}`
  );
  assert(discordBotTemplate.steps[0].id === 'step-01-bot-purpose', 'Discord bot Step 1 should be bot purpose');
  assert(Array.isArray(discordBotTemplate.steps[0].requires), 'Discord bot Step 1 requires must be array');
  assert(Array.isArray(discordBotTemplate.steps[0].writes), 'Discord bot Step 1 writes must be array');

  const discordStep1 = discordBotTemplate.steps[0];
  const discordContext = { project: { name: 'ChaiBot', idea: 'A news and debate bot.', experienceLevel: 'Beginner' } };
  const discordRes1 = resolveStepPrompt(discordStep1, discordContext);
  assert(discordRes1.resolvedPrompt.includes('ChaiBot'), 'Discord bot Step 1 prompt must resolve project.name');
  assert(
    discordRes1.warnings.length === 0,
    'Discord bot Step 1 should resolve with no warnings given project.* context'
  );

  const aiOrchestration = getTemplate('ai-orchestration');
  assert(aiOrchestration !== null, 'ai-orchestration template must exist');
  assert.strictEqual(aiOrchestration.stepCount, 14, 'ai-orchestration template should have exactly 14 steps');
  assert.strictEqual(
    aiOrchestration.steps[0].id,
    'step-01-system-objective',
    'AI Orchestration Step 1 should be system objective'
  );
  assert(Array.isArray(aiOrchestration.steps[0].requires), 'AI Orchestration Step 1 requires must be array');

  const aiOrchStep1 = aiOrchestration.steps[0];
  const aiOrchContext = {
    project: { name: 'AutoDev', idea: 'Autonomous software developer crew', experienceLevel: 'Advanced' }
  };
  const aiOrchRes1 = resolveStepPrompt(aiOrchStep1, aiOrchContext);
  assert(aiOrchRes1.resolvedPrompt.includes('AutoDev'), 'AI Orchestration Step 1 prompt must resolve project.name');
  assert.strictEqual(
    aiOrchRes1.warnings.length,
    0,
    'AI Orchestration Step 1 should resolve with no warnings given project.* context'
  );

  console.log('  ✔ Templates loaded successfully with dynamic step counts.');

  // Remote templates must fail in bounded time when the server stalls.
  // loadRemoteTemplate follows redirects via fetch (see #141), so this test
  // exercises the fetch-based path: a stalled fetch that rejects when its
  // abort signal fires, and asserts the timeout still bounds the load.
  console.log('\n▶ Remote Template Timeout');
  const originalSetTimeout = global.setTimeout;
  const originalClearTimeout = global.clearTimeout;
  let configuredTimeout;
  let abortObserved = false;
  const stalledFetch = (url, { signal } = {}) =>
    new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => {
        abortObserved = true;
        const err = new Error('This operation was aborted');
        err.name = 'AbortError';
        reject(err);
      });
    });
  global.setTimeout = (onTimeout, timeoutMs) => {
    configuredTimeout = timeoutMs;
    setImmediate(onTimeout);
    return 1;
  };
  global.clearTimeout = () => {};

  try {
    const didNotResolve = Symbol('did-not-resolve');
    const remoteTemplate = await Promise.race([
      loadRemoteTemplate('https://example.test/stalled-template.json', {
        fetchImpl: stalledFetch
      }),
      new Promise((resolve) => originalSetTimeout(() => resolve(didNotResolve), 100))
    ]);
    assert.notStrictEqual(
      remoteTemplate,
      didNotResolve,
      'Stalled request should resolve within its configured timeout'
    );
    assert.strictEqual(remoteTemplate, null, 'Timed-out remote template should fail to load');
    assert(configuredTimeout > 0, 'Remote request should configure a positive timeout');
    assert(configuredTimeout <= 10_000, 'Remote request timeout should remain short');
    assert.strictEqual(abortObserved, true, 'Timed-out request should be aborted');
    assert(getTemplate('web-app') !== null, 'Built-in templates should remain usable after a remote timeout');
  } finally {
    global.setTimeout = originalSetTimeout;
    global.clearTimeout = originalClearTimeout;
  }
  console.log('  ✔ Stalled remote template fails cleanly without blocking local templates.');

  const remoteServer = http.createServer((req, res) => {
    if (req.url === '/interrupted.json') {
      res.writeHead(200, { 'Content-Length': 100, Connection: 'close' });
      res.end('{"title":');
      return;
    }
    if (req.url === '/moved.json') {
      res.writeHead(302, { location: '/valid.json' });
      res.end();
      return;
    }
    res.end(JSON.stringify({ title: 'Remote template', steps: [{ id: 'step-1', prompt: 'test prompt' }] }));
  });
  await new Promise((resolve) => remoteServer.listen(0, '127.0.0.1', resolve));
  let disconnectDeadline;
  try {
    const remoteUrl = `http://127.0.0.1:${remoteServer.address().port}`;
    const interrupted = await Promise.race([
      loadRemoteTemplate(`${remoteUrl}/interrupted.json`),
      new Promise((resolve) => {
        disconnectDeadline = setTimeout(() => resolve('still waiting'), 2000);
      })
    ]);
    assert.strictEqual(
      interrupted,
      null,
      'A disconnected response should fail promptly without waiting for the network timeout'
    );
    const validRemote = await loadRemoteTemplate(`${remoteUrl}/valid.json`);
    assert.strictEqual(validRemote.title, 'Remote template', 'Later remote loads should still work');
    const redirected = await loadRemoteTemplate(`${remoteUrl}/moved.json`);
    assert(redirected !== null, 'A 302 redirect should be followed instead of failing (#141)');
    assert.strictEqual(redirected.title, 'Remote template', 'Redirected template should load from the redirect target');
    assert(getTemplate('web-app') !== null, 'Built-in templates should remain usable after a disconnect');
  } finally {
    clearTimeout(disconnectDeadline);
    await new Promise((resolve) => remoteServer.close(resolve));
  }

  // Create isolated temp workspace
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buildwithai-test-'));
  console.log(`\n▶ Test 2: State & Storage Management in ${tempDir}`);

  assert.strictEqual(isInitialized(tempDir), false, 'Should not be initialized yet');

  // Init project
  const state = initState(
    {
      projectName: 'Expense Tracker',
      templateId: 'web-app',
      templateTitle: 'Full-Stack Web Application',
      experienceLevel: 'Beginner',
      projectIdea: 'A minimalist expense tracker for freelancers',
      totalSteps: webAppTemplate.stepCount
    },
    tempDir
  );

  assert.strictEqual(isInitialized(tempDir), true, 'Should now be initialized');
  assert.strictEqual(state.currentStep, 1, 'Current step should start at 1');
  assert.strictEqual(state.completedSteps.length, 0, 'Completed steps should be empty');

  // Check initial context
  const context = loadContext(tempDir);
  assert.strictEqual(context.project.name, 'Expense Tracker');
  assert.strictEqual(context.project.type, 'web-app');
  assert.strictEqual(context.project.experienceLevel, 'Beginner');
  assert.strictEqual(context.project.idea, 'A minimalist expense tracker for freelancers');
  console.log('  ✔ State and initial context initialized correctly.');

  // Test 3: Prompt Engine Resolution for Step 1
  console.log('\n▶ Test 3: Prompt Resolution for Step 1');
  const step1 = webAppTemplate.steps[0];
  const res1 = resolveStepPrompt(step1, context);
  assert(res1.resolvedPrompt.includes('Expense Tracker'), 'Prompt must contain resolved project name');
  assert(res1.resolvedPrompt.includes('Beginner'), 'Prompt must contain resolved experience level');
  assert.strictEqual(res1.warnings.length, 0, 'Step 1 has all required keys in initial context');
  console.log('  ✔ Step 1 prompt interpolated without warnings.');

  // Test 4: Clipboard copying
  console.log('\n▶ Test 4: Safe Clipboard Copy');
  const missingClipboard = await runIsolatedClipboardFallback(null);
  assert.strictEqual(missingClipboard, false, 'Missing clipboard module should return false');

  const unsupportedClipboard = await runIsolatedClipboardFallback('module.exports = {};\n');
  assert.strictEqual(unsupportedClipboard, false, 'Clipboard module without write methods should return false');

  const copied = await copyToClipboard(res1.resolvedPrompt);
  console.log(`  ✔ Clipboard fallbacks returned false without crashing (environment copy result: ${copied}).`);

  // Test 4b: Clipboard reading for `done --from-clipboard`
  console.log('\n▶ Test 4b: Safe Clipboard Read');
  const missingRead = await runIsolatedClipboardRead(null);
  assert.strictEqual(missingRead, null, 'Missing clipboard module should return null');

  const unsupportedRead = await runIsolatedClipboardRead('module.exports = {};\n');
  assert.strictEqual(unsupportedRead, null, 'Clipboard module without read methods should return null');

  const syncRead = await runIsolatedClipboardRead(
    'module.exports = { readSync: () => "# Step 1\\n\\nDatabase: PostgreSQL" };\n'
  );
  assert.strictEqual(syncRead, '# Step 1\n\nDatabase: PostgreSQL', 'readSync clipboard text must be returned');

  const asyncRead = await runIsolatedClipboardRead('module.exports = { read: async () => "async clipboard text" };\n');
  assert.strictEqual(asyncRead, 'async clipboard text', 'Async read clipboard text must be returned');

  const emptyRead = await runIsolatedClipboardRead('module.exports = { readSync: () => "   " };\n');
  assert.strictEqual(emptyRead, null, 'Blank clipboard text should return null');

  const throwingRead = await runIsolatedClipboardRead(
    'module.exports = { readSync: () => { throw new Error("no X server"); } };\n'
  );
  assert.strictEqual(throwingRead, null, 'Clipboard read errors must resolve to null');

  const envRead = await readFromClipboard();
  assert(
    envRead === null || typeof envRead === 'string',
    'readFromClipboard must resolve to a string or null without crashing'
  );
  console.log('  ✔ Clipboard reading falls back to null and returns text when available.');

  // A prompt copied by next is not an AI response. Reject it before any workflow writes.
  const clipboardGuardDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buildwithai-clipboard-guard-'));
  try {
    const preload = path.join(clipboardGuardDir, 'clipboard.cjs');
    const cli = path.join(__dirname, '..', 'bin', 'cli.js');
    const storage = getStorageDir(tempDir);
    const beforeState = fs.readFileSync(path.join(storage, 'state.json'));
    const beforeContext = fs.readFileSync(path.join(storage, 'context.json'));
    const beforeHistory = fs.readdirSync(path.join(storage, 'history'));
    assert.strictEqual(fs.existsSync(getSnapshotsDir(tempDir)), false);
    for (const [flag, text] of [
      ['--from-clipboard', res1.resolvedPrompt],
      ['--auto', res1.resolvedPrompt.replace(/\n/g, '\r\n') + '\r\n']
    ]) {
      fs.writeFileSync(
        preload,
        'require(' +
          JSON.stringify(require.resolve('../lib/clipboard')) +
          ').readFromClipboard = async () => ' +
          JSON.stringify(text) +
          ';'
      );
      const result = spawnSync(process.execPath, ['--require', preload, cli, 'done', flag], {
        cwd: tempDir,
        encoding: 'utf8',
        timeout: 5000
      });
      assert.strictEqual(result.status, 1);
      assert.match(result.stderr, /Clipboard still contains the current step prompt/);
      assert.deepStrictEqual(fs.readFileSync(path.join(storage, 'state.json')), beforeState);
      assert.deepStrictEqual(fs.readFileSync(path.join(storage, 'context.json')), beforeContext);
      assert.deepStrictEqual(fs.readdirSync(path.join(storage, 'history')), beforeHistory);
      assert.strictEqual(fs.existsSync(getSnapshotsDir(tempDir)), false);
    }
  } finally {
    fs.rmSync(clipboardGuardDir, { recursive: true, force: true });
  }

  // Test 4c: OSC 52 clipboard fallback for remote/headless sessions (#199)
  console.log('\n▶ Test 4c: OSC 52 Clipboard Fallback');
  const oscWrites = [];
  const fakeTty = {
    isTTY: true,
    write: (chunk) => {
      oscWrites.push(chunk);
      return true;
    }
  };
  assert.strictEqual(copyOsc52('fallback test', fakeTty), true, 'OSC 52 must write on a TTY stream');
  assert.strictEqual(oscWrites.length, 1, 'OSC 52 must write exactly one sequence');
  assert.strictEqual(
    oscWrites[0],
    `\x1b]52;c;${Buffer.from('fallback test', 'utf8').toString('base64')}\x07`,
    'OSC 52 sequence must carry the base64 payload with the c selector and BEL terminator'
  );
  assert.strictEqual(
    copyOsc52('fallback test', { isTTY: false, write: () => true }),
    false,
    'OSC 52 must not write when the stream is not a TTY'
  );
  // A clipboardy failure in a remote session must fall through to OSC 52
  // instead of crashing; without a TTY the copy still resolves to false (#199, #258).
  const throwingClipboard = await runIsolatedClipboardFallback(
    'module.exports = { writeSync: () => { throw new Error("no X server"); } };\n'
  );
  assert.strictEqual(throwingClipboard, false, 'Throwing clipboardy must resolve to false without a TTY');

  // When a TTY stream is present and clipboardy fails, copyToClipboard() must fall through
  // to OSC 52, write the sequence, and return true (#199, #258).
  const origIsTTYBefore = process.stdout.isTTY;
  const origWriteBefore = process.stdout.write;
  const ttyWrites = [];
  const ttyClipboard = await runIsolatedClipboardFallback(
    'module.exports = { writeSync: () => { throw new Error("no X server"); } };\n',
    { isTTY: true, writes: ttyWrites }
  );
  assert.strictEqual(ttyClipboard, true, 'Throwing clipboardy with a TTY must resolve to true via OSC 52');
  assert.strictEqual(ttyWrites.length, 1, 'OSC 52 must write exactly one sequence when falling back');
  assert.strictEqual(
    ttyWrites[0],
    `\x1b]52;c;${Buffer.from('fallback test', 'utf8').toString('base64')}\x07`,
    'OSC 52 sequence must match expected base64 payload when falling back'
  );
  assert.strictEqual(
    process.stdout.isTTY,
    origIsTTYBefore,
    'process.stdout.isTTY must be restored after isolated fallback'
  );
  assert.strictEqual(
    process.stdout.write,
    origWriteBefore,
    'process.stdout.write must be restored after isolated fallback'
  );

  // Verify stream state and mocks are restored even when the fallback throws an error (#258)
  await assert.rejects(
    runIsolatedClipboardFallback(null, { isTTY: true, text: Symbol('invalid-text') }),
    (error) => error instanceof TypeError
  );
  assert.strictEqual(process.stdout.isTTY, origIsTTYBefore, 'process.stdout.isTTY must be restored after error');
  assert.strictEqual(process.stdout.write, origWriteBefore, 'process.stdout.write must be restored after error');
  console.log('  ✔ OSC 52 fallback writes the base64 sequence on a TTY and stays silent otherwise.');

  // Test 4d: Heuristic decision parsing for `done --from-clipboard`
  console.log('\n▶ Test 4d: Heuristic decision parsing');
  const decisionText = [
    '# Tech Stack Recommendation',
    '',
    '- **Database**: PostgreSQL',
    '- Framework: Next.js 14',
    'decisions.auth = NextAuth.js',
    'Deployment Platform: "Vercel"',
    'Some unrelated line: not a decision'
  ].join('\n');
  const parsed = parseDecisions(decisionText, [
    'decisions.database',
    'decisions.framework',
    'decisions.auth',
    'decisions.deploymentPlatform',
    'decisions.missingKey'
  ]);
  assert.deepStrictEqual(parsed.found, {
    'decisions.database': 'PostgreSQL',
    'decisions.framework': 'Next.js 14',
    'decisions.auth': 'NextAuth.js',
    'decisions.deploymentPlatform': 'Vercel'
  });
  assert.deepStrictEqual(parsed.missing, ['decisions.missingKey']);

  // Regression (#183): numbered lists and Markdown decision tables.
  const numberedText = '1. **Database**: PostgreSQL\n2. Auth Strategy: NextAuth.js with JWT';
  const numbered = parseDecisions(numberedText, ['decisions.database', 'decisions.authStrategy', 'decisions.missing']);
  assert.strictEqual(numbered.found['decisions.database'], 'PostgreSQL');
  assert.strictEqual(numbered.found['decisions.authStrategy'], 'NextAuth.js with JWT');
  assert.deepStrictEqual(numbered.missing, ['decisions.missing']);

  const tableText = '| Decision | Selected Technology |\n| --- | --- |\n| Database | PostgreSQL |';
  const tableParsed = parseDecisions(tableText, ['decisions.database', 'decisions.missing']);
  assert.strictEqual(tableParsed.found['decisions.database'], 'PostgreSQL');
  assert.deepStrictEqual(tableParsed.missing, ['decisions.missing']);

  const authTable = '| **Auth Strategy** | `NextAuth.js with JWT` |';
  const authParsed = parseDecisions(authTable, ['decisions.authStrategy']);
  assert.strictEqual(authParsed.found['decisions.authStrategy'], 'NextAuth.js with JWT');

  // Regression (#252): bold labels with the colon inside the asterisks,
  // and decision tables with extra (rationale) columns.
  const boldColon = parseDecisions('- **Database:** PostgreSQL\n* **Auth:** JWT', [
    'decisions.database',
    'decisions.auth'
  ]);
  assert.strictEqual(boldColon.found['decisions.database'], 'PostgreSQL');
  assert.strictEqual(boldColon.found['decisions.auth'], 'JWT');
  assert.deepStrictEqual(boldColon.missing, []);

  const wideTable = parseDecisions(
    '| Decision Key | Selected Choice | Rationale |\n| --- | --- | --- |\n| Database | PostgreSQL | Fast |\n| Auth | JWT | Standard |',
    ['decisions.database', 'decisions.auth']
  );
  assert.strictEqual(wideTable.found['decisions.database'], 'PostgreSQL');
  assert.strictEqual(wideTable.found['decisions.auth'], 'JWT');
  assert.deepStrictEqual(wideTable.missing, []);

  const optionalPipes = parseDecisions('Database | `SQLite`', ['decisions.database']);
  assert.strictEqual(optionalPipes.found['decisions.database'], 'SQLite');

  const emptyCell = parseDecisions('| Database |  |', ['decisions.database']);
  assert.deepStrictEqual(emptyCell.missing, ['decisions.database']);

  const preserved = parseDecisions('## **Database**: SQLite\n* Auth: JWT', ['decisions.database', 'decisions.auth']);
  assert.strictEqual(preserved.found['decisions.database'], 'SQLite');
  assert.strictEqual(preserved.found['decisions.auth'], 'JWT');

  // Case-insensitive matching and value cleanup
  const loose = parseDecisions('DATABASE: `postgres`\n\nAuth : bearer tokens', [
    'decisions.database',
    'decisions.auth'
  ]);
  assert.strictEqual(loose.found['decisions.database'], 'postgres', 'Backtick-wrapped values are cleaned');
  assert.strictEqual(loose.found['decisions.auth'], 'bearer tokens', 'Spaced separators are tolerated');
  assert.deepStrictEqual(loose.missing, []);

  // Empty / non-string input reports every key as missing
  for (const input of ['', '   ', null, undefined, 42]) {
    const empty = parseDecisions(input, ['decisions.database']);
    assert.deepStrictEqual(empty.found, {});
    assert.deepStrictEqual(empty.missing, ['decisions.database']);
  }

  // Non-array write keys are treated as no keys
  assert.deepStrictEqual(parseDecisions('Database: X', null), { found: {}, missing: [] });

  // ```decisions JSON block takes precedence over line-by-line heuristics (#145)
  const blockText = [
    '# Tech Stack Recommendation',
    '```decisions',
    '{ "decisions.database": "PostgreSQL", "decisions.framework": "Next.js" }',
    '```',
    'Database: MySQL'
  ].join('\n');
  const blocked = parseDecisions(blockText, ['decisions.database', 'decisions.framework', 'decisions.auth']);
  assert.strictEqual(
    blocked.found['decisions.database'],
    'PostgreSQL',
    'JSON block value wins over line-by-line match'
  );
  assert.strictEqual(blocked.found['decisions.framework'], 'Next.js');
  assert.deepStrictEqual(blocked.missing, ['decisions.auth'], 'Keys missing from the block still report as missing');

  // Unprefixed and nested ```decisions JSON blocks resolve dotted keys (#173)
  const unprefixedBlock = ['```decisions', '{ "database": "PostgreSQL" }', '```'].join('\n');
  const unprefixed = parseDecisions(unprefixedBlock, ['decisions.database']);
  assert.strictEqual(
    unprefixed.found['decisions.database'],
    'PostgreSQL',
    'Unprefixed key resolves a dotted write key'
  );
  assert.deepStrictEqual(unprefixed.missing, []);
  const nestedBlock = ['```decisions', '{ "decisions": { "database": "PostgreSQL" } }', '```'].join('\n');
  const nested = parseDecisions(nestedBlock, ['decisions.database']);
  assert.strictEqual(nested.found['decisions.database'], 'PostgreSQL', 'Nested object resolves a dotted write key');
  assert.deepStrictEqual(nested.missing, []);
  const literalBlock = ['```decisions', '{ "decisions.database": "PostgreSQL" }', '```'].join('\n');
  const literal = parseDecisions(literalBlock, ['decisions.database']);
  assert.strictEqual(literal.found['decisions.database'], 'PostgreSQL', 'Literal dotted key still resolves');

  // A malformed ```decisions block falls back to line-by-line parsing
  const malformed = parseDecisions('```decisions\n{bad json}\n```\nDatabase: MySQL', ['decisions.database']);
  assert.strictEqual(malformed.found['decisions.database'], 'MySQL', 'Malformed block falls back to heuristics');

  console.log('  ✔ Heuristic decision parsing extracts values and reports missing keys.');

  // Test 5: Simulating Step 1 Completion (`done`)
  console.log('\n▶ Test 5: Simulating Step 1 Completion');
  setByPath(context, 'decisions.targetAudience', 'Freelancers and digital nomads');
  setByPath(
    context,
    'decisions.coreValueProp',
    'Instantly capture receipts and categorize expenses with zero friction.'
  );
  saveContext(context, tempDir);

  saveHistory(
    1,
    '# Step 1 AI Response\n\nTarget Persona: Freelancer Alex\nPain Point: Loses receipts at tax time.\nValue Prop: Single-click receipt categorization.',
    tempDir
  );

  const loadedHist1 = loadHistory(1, tempDir);
  assert(loadedHist1.includes('Freelancer Alex'), 'History file must contain raw response');

  state.completedSteps.push(1);
  state.currentStep = 2;
  saveState(state, tempDir);

  const updatedState = loadState(tempDir);
  assert.strictEqual(updatedState.currentStep, 2);
  assert.deepStrictEqual(updatedState.completedSteps, [1]);
  console.log('  ✔ Step 1 saved to history, context updated, state advanced to 2.');

  // Test 6: Step 2 and Step 3 Resolution with Context Injection
  console.log('\n▶ Test 6: Context Injection into Step 2');
  const step2 = webAppTemplate.steps[1];
  const res2 = resolveStepPrompt(step2, context);
  assert(
    res2.resolvedPrompt.includes('Instantly capture receipts'),
    'Step 2 must inject decisions.coreValueProp from step 1'
  );
  console.log('  ✔ Step 2 prompt correctly received context from Step 1.');

  // Simulate Step 2 Completion
  setByPath(context, 'decisions.mvpFeatures', ['Receipt upload', 'Category breakdown dashboard', 'CSV export']);
  saveContext(context, tempDir);
  state.completedSteps.push(2);
  state.currentStep = 3;
  saveState(state, tempDir);

  // Step 3 requires tech stack
  console.log('\n▶ Test 7: Context Injection into Step 3 & 4');
  setByPath(context, 'decisions.frontendStack', 'Next.js 14 + Tailwind CSS');
  setByPath(context, 'decisions.backendStack', 'Next.js App Router API');
  setByPath(context, 'decisions.database', 'PostgreSQL with Prisma');
  saveContext(context, tempDir);

  const step4 = webAppTemplate.steps[3];
  const res4 = resolveStepPrompt(step4, context);
  assert(res4.resolvedPrompt.includes('Next.js 14 + Tailwind CSS'), 'Step 4 prompt has frontendStack');
  assert(res4.resolvedPrompt.includes('PostgreSQL with Prisma'), 'Step 4 prompt has database');
  console.log('  ✔ Multi-step context injection verified end-to-end.');

  // Test 8: Missing Requires Warning Check
  console.log('\n▶ Test 8: Missing Requires Warning Detection');
  const emptyContext = { project: { name: 'Test' } };
  const resMissing = resolveStepPrompt(step4, emptyContext);
  assert(resMissing.warnings.length > 0, 'Should detect missing required keys');
  assert(resMissing.missingKeys.includes('decisions.database'), 'Should identify missing database key');
  assert(
    resMissing.resolvedPrompt.includes('[MISSING: decisions.database]'),
    'Should flag missing placeholder cleanly'
  );
  console.log('  ✔ Missing requirements flagged cleanly without silent undefined injection.');

  // Placeholders may use kebab-case identifiers, such as {{decisions.api-key}}
  console.log('\n▶ Test 8b: Kebab-case Placeholders');
  const kebabContext = {};
  setByPath(kebabContext, 'decisions.api-key', 'sk-test');
  setByPath(kebabContext, 'decisions.stripe-secret', 'whsec-test');
  const kebabStep = {
    id: 'kebab',
    prompt: 'Key {{decisions.api-key}} and {{ decisions.stripe-secret }} and {{ decisions.not-set }}'
  };
  const kebabRes = resolveStepPrompt(kebabStep, kebabContext);
  assert(
    kebabRes.resolvedPrompt.endsWith('Key sk-test and whsec-test and [MISSING: decisions.not-set]'),
    'Kebab-case placeholders resolve, and a missing one is flagged instead of left as raw text'
  );
  assert(
    kebabRes.resolvedPrompt.startsWith('### STRICT ARCHITECTURAL CONSTRAINTS (DO NOT ALTER)'),
    'Recorded decisions anchor an architectural contract at the top of the prompt'
  );
  assert.deepStrictEqual(kebabRes.missingKeys, ['decisions.not-set']);
  const kebabTemplate = (secondPrompt) => ({
    title: 'Kebab template',
    steps: [
      { id: 'first', prompt: 'Record the key', writes: ['decisions.api-key'] },
      { id: 'second', prompt: secondPrompt, requires: ['decisions.api-key'] }
    ]
  });
  assert.deepStrictEqual(validateTemplate(kebabTemplate('Use {{decisions.api-key}}')), { valid: true, errors: [] });
  const kebabInvalid = validateTemplate(kebabTemplate('Use {{decisions.other-key}}'));
  assert.strictEqual(kebabInvalid.valid, false, 'A kebab-case placeholder that no step writes is reported');
  assert(kebabInvalid.errors.some((e) => e.includes('decisions.other-key')));
  console.log('  ✔ Kebab-case placeholders resolve and validate.');

  // Test 8c: Immutable architectural contract anchoring (#109)
  console.log('\n▶ Test 8c: Architectural contract anchoring');
  const contractContext = {
    project: { name: 'ShopStack', experienceLevel: 'Intermediate' },
    decisions: {
      framework: 'Next.js 14',
      database: 'PostgreSQL with Prisma',
      auth: 'NextAuth.js',
      deploymentPlatform: 'Vercel'
    }
  };
  const anchoredStep = { id: 'anchored', prompt: 'Build the {{decisions.database}} schema.' };
  const anchoredRes = resolveStepPrompt(anchoredStep, contractContext);
  assert(
    anchoredRes.resolvedPrompt.startsWith('### STRICT ARCHITECTURAL CONSTRAINTS (DO NOT ALTER)'),
    'Prompt must start with the contract header when decisions exist'
  );
  assert(anchoredRes.resolvedPrompt.includes('- Project: ShopStack (Level: Intermediate)'), 'Contract pins project');
  assert(anchoredRes.resolvedPrompt.includes('- Primary Framework: Next.js 14'), 'Contract pins framework');
  assert(anchoredRes.resolvedPrompt.includes('- Database / ORM: PostgreSQL with Prisma'), 'Contract pins database');
  assert(anchoredRes.resolvedPrompt.includes('- Authentication: NextAuth.js'), 'Contract pins auth');
  assert(
    anchoredRes.resolvedPrompt.includes('- Deployment Platform: Vercel'),
    'Contract dynamically gathers all other recorded step.writes'
  );
  assert(
    anchoredRes.resolvedPrompt.includes('Strict Requirement: Adhere to these exact choices.'),
    'Contract ends with the strict requirement'
  );
  assert(
    anchoredRes.resolvedPrompt.includes('Build the PostgreSQL with Prisma schema.'),
    'Original prompt follows the contract block'
  );
  assert(!anchoredRes.resolvedPrompt.includes('undefined'), 'No undefined values leak into the contract');
  assert(!anchoredRes.resolvedPrompt.includes('[MISSING:'), 'No missing markers leak into the contract');

  // Missing decision variables are omitted cleanly.
  const partialContext = { project: { name: 'Partial' }, decisions: { database: 'SQLite' } };
  const partialRes = resolveStepPrompt(anchoredStep, partialContext);
  assert(partialRes.resolvedPrompt.includes('- Database / ORM: SQLite'), 'Recorded decision is anchored');
  assert(!partialRes.resolvedPrompt.includes('Primary Framework:'), 'Missing framework is omitted cleanly');
  assert(!partialRes.resolvedPrompt.includes('Authentication:'), 'Missing auth is omitted cleanly');
  assert(partialRes.resolvedPrompt.includes('- Project: Partial'), 'Project line renders without a level');

  // No decisions → no contract block at all.
  const emptyRes = resolveStepPrompt({ id: 'empty', prompt: 'Do the thing.' }, { project: { name: 'X' } });
  assert.strictEqual(emptyRes.architecturalContract, '', 'No decisions means no contract');
  assert(
    !emptyRes.resolvedPrompt.includes('STRICT ARCHITECTURAL CONSTRAINTS'),
    'Prompt stays clean when no decisions exist'
  );
  assert.strictEqual(emptyRes.resolvedPrompt, 'Do the thing.', 'Prompt is unchanged without decisions');

  // Object decision values render as JSON rather than [object Object].
  const objectContract = buildArchitecturalContract({ decisions: { auth: { provider: 'Auth0', mfa: true } } });
  assert(objectContract.includes('- Authentication:'), 'Object decision is anchored');
  assert(objectContract.includes('"provider":"Auth0"'), 'Object decision renders as JSON');
  // Regression (#190): canonical object decisions must not repeat their flattened leaf keys.
  const nestedContract = buildArchitecturalContract({
    decisions: {
      database: { name: 'PostgreSQL', orm: 'Prisma' },
      auth: { provider: 'Auth0', mfa: true },
      cache: { provider: 'Redis', ttl: 3600 }
    }
  });
  const nestedLines = nestedContract.split('\n');
  assert(nestedLines.includes('- Database / ORM: {"name":"PostgreSQL","orm":"Prisma"}'));
  assert(nestedLines.includes('- Authentication: {"provider":"Auth0","mfa":true}'));
  assert(!nestedLines.some((line) => line.startsWith('- Database.')), 'Database leaves must not be repeated');
  assert(!nestedLines.some((line) => line.startsWith('- Auth.')), 'Authentication leaves must not be repeated');
  assert(nestedLines.includes('- Cache.provider: Redis'), 'Unanchored nested decisions remain visible');
  assert(nestedLines.includes('- Cache.ttl: 3600'), 'Other nested leaves remain visible');
  console.log('  ✔ Architectural contract anchoring verified.');

  // Test 9: `back` Command Logic
  console.log('\n▶ Test 9: Back Navigation');
  const stepBeforeBack = state.currentStep;
  state.currentStep = Math.max(1, state.currentStep - 1);
  state.completedSteps = state.completedSteps.filter((s) => s !== state.currentStep);
  saveState(state, tempDir);

  const stateAfterBack = loadState(tempDir);
  assert.strictEqual(stateAfterBack.currentStep, stepBeforeBack - 1, 'Current step should decrement');
  assert(
    fs.existsSync(path.join(tempDir, '.buildwithai', 'history', 'step-01.md')),
    'History file must NOT be deleted on back'
  );
  console.log('  ✔ Back command moved step back while preserving history.');

  // Test 9b: Undo restores state and context from snapshots
  console.log('\\n▶ Test 9b: Undo Step Snapshots & Rollback');
  const undoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buildwithai-undo-'));
  try {
    initState(
      {
        projectName: 'Undo Demo',
        templateId: 'web-app',
        templateTitle: 'Web App',
        experienceLevel: 'Intermediate',
        projectIdea: 'A demo project.',
        totalSteps: 4
      },
      undoDir
    );
    saveContext({ project: { name: 'Undo Demo' }, decisions: { database: 'SQLite' } }, undoDir);

    // Simulate completing step 1: snapshot first, then mutate.
    const snapshotPath = saveSnapshot(1, undoDir);
    assert.strictEqual(
      snapshotPath,
      path.join(undoDir, '.buildwithai', 'snapshots', 'step-01.json'),
      'snapshot must live under .buildwithai/snapshots/'
    );
    assert.strictEqual(
      getSnapshotsDir(undoDir),
      path.join(undoDir, '.buildwithai', 'snapshots'),
      'getSnapshotsDir resolves the snapshots directory'
    );
    const loaded = loadSnapshot(1, undoDir);
    assert.strictEqual(loaded.step, 1, 'loadSnapshot reads the snapshot back');
    assert.strictEqual(loaded.state.currentStep, 1, 'snapshot holds pre-step state');
    assert.strictEqual(loaded.context.decisions.database, 'SQLite', 'snapshot holds pre-step context');
    const ctxAfter = loadContext(undoDir);
    ctxAfter.decisions.database = 'PostgreSQL';
    ctxAfter.decisions.authStrategy = 'Clerk';
    saveContext(ctxAfter, undoDir);
    const stAfter = loadState(undoDir);
    stAfter.currentStep = 2;
    stAfter.completedSteps = [1];
    saveState(stAfter, undoDir);
    saveHistory(1, 'Step 1 AI response', undoDir);

    // Snapshot a second completed step so the latest one is undone first.
    saveSnapshot(2, undoDir);
    const stAfter2 = loadState(undoDir);
    stAfter2.currentStep = 3;
    stAfter2.completedSteps = [1, 2];
    saveState(stAfter2, undoDir);
    assert.strictEqual(listSnapshots(undoDir).length, 2, 'two snapshots must be listed');

    // Undo the latest step (step 2).
    const undone2 = undoLastStep(undoDir);
    assert.strictEqual(undone2.step, 2, 'undo must target the latest snapshot');
    const restored2 = loadState(undoDir);
    assert.strictEqual(restored2.currentStep, 2, 'step counter must move back to step 2');
    assert.deepStrictEqual(restored2.completedSteps, [1], 'step 2 must leave completedSteps');
    assert.strictEqual(loadContext(undoDir).decisions.database, 'PostgreSQL', 'context must be the pre-step-2 state');
    assert.strictEqual(listSnapshots(undoDir).length, 1, 'consumed snapshot must be removed');

    // Undo step 1: both step counter AND context decisions roll back.
    const undone1 = undoLastStep(undoDir);
    assert.strictEqual(undone1.step, 1);
    const restored1 = loadState(undoDir);
    assert.strictEqual(restored1.currentStep, 1, 'step counter restored to 1');
    assert.deepStrictEqual(restored1.completedSteps, [], 'no completed steps remain');
    const rolledBack = loadContext(undoDir);
    assert.strictEqual(rolledBack.decisions.database, 'SQLite', 'step 1 decision must be rolled back');
    assert.strictEqual(rolledBack.decisions.authStrategy, undefined, 'later decisions must not survive undo');
    assert(
      !fs.existsSync(path.join(undoDir, '.buildwithai', 'history', 'step-01.md')),
      'the undone step history file must be removed'
    );

    // Safe fallback when no snapshot exists.
    assert.strictEqual(undoLastStep(undoDir), null, 'undo with no snapshots must return null');
    assert(deleteSnapshot(99, undoDir) === false, 'deleting a missing snapshot must be a no-op');

    // Corrupt snapshots are consumed so undo can fall back instead of getting stuck.
    saveSnapshot(1, undoDir);
    fs.writeFileSync(path.join(undoDir, '.buildwithai', 'snapshots', 'step-01.json'), '{ broken', 'utf8');
    assert.strictEqual(undoLastStep(undoDir), null, 'corrupt snapshot must fall back to no-op');
    assert.strictEqual(listSnapshots(undoDir).length, 0, 'corrupt snapshot must be consumed');

    // Snapshots are isolated per branch when BUILD_WITH_AI_BRANCH_SCOPED=1.
    const previousScoped = process.env.BUILD_WITH_AI_BRANCH_SCOPED;
    process.env.BUILD_WITH_AI_BRANCH_SCOPED = '1';
    try {
      execSync('git init -q -b main', { cwd: undoDir, stdio: 'ignore' });
      execSync('git config user.email test@example.com && git config user.name Test', {
        cwd: undoDir,
        stdio: 'ignore'
      });
      initState(
        {
          projectName: 'Scoped Undo',
          templateId: 'web-app',
          templateTitle: 'Web App',
          experienceLevel: 'Intermediate',
          projectIdea: 'Scoped demo.',
          totalSteps: 4
        },
        undoDir
      );
      saveSnapshot(1, undoDir);
      assert(
        fs.existsSync(path.join(undoDir, '.buildwithai', 'branches', 'main', 'snapshots', 'step-01.json')),
        'snapshots must be branch-scoped when enabled'
      );
      const undoneScoped = undoLastStep(undoDir);
      assert.strictEqual(undoneScoped.step, 1, 'undo works inside branch-scoped storage');
    } finally {
      process.env.BUILD_WITH_AI_BRANCH_SCOPED = previousScoped || '';
    }
    console.log('  ✔ undo restores step counter and context decisions, cleans history, and falls back safely.');
  } finally {
    fs.rmSync(undoDir, { recursive: true, force: true });
  }

  console.log('\n▶ Regression: Undo chooses the most recently rewritten snapshot');
  const redoUndoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buildwithai-redo-undo-'));
  try {
    initState(
      {
        projectName: 'Redo Undo Demo',
        templateId: 'web-app',
        templateTitle: 'Web App',
        experienceLevel: 'Intermediate',
        projectIdea: 'A non-linear undo demo.',
        totalSteps: 4
      },
      redoUndoDir
    );

    for (let step = 1; step <= 4; step++) {
      const beforeState = loadState(redoUndoDir);
      beforeState.currentStep = step;
      beforeState.completedSteps = Array.from({ length: step - 1 }, (_, index) => index + 1);
      saveState(beforeState, redoUndoDir);
      saveContext({ project: { name: 'Redo Undo Demo' }, decisions: { lastCompletedStep: step - 1 } }, redoUndoDir);
      saveSnapshot(step, redoUndoDir);

      const afterState = loadState(redoUndoDir);
      afterState.currentStep = step + 1;
      afterState.completedSteps.push(step);
      saveState(afterState, redoUndoDir);
      saveContext({ project: { name: 'Redo Undo Demo' }, decisions: { lastCompletedStep: step } }, redoUndoDir);
    }

    const rewoundState = loadState(redoUndoDir);
    rewoundState.currentStep = 2;
    rewoundState.completedSteps = [1];
    saveState(rewoundState, redoUndoDir);
    saveContext({ project: { name: 'Redo Undo Demo' }, decisions: { lastCompletedStep: 1 } }, redoUndoDir);
    const redoneSnapshot = saveSnapshot(2, redoUndoDir);
    const newestTime = new Date(Date.now() + 10_000);
    fs.utimesSync(redoneSnapshot, newestTime, newestTime);

    const redoneState = loadState(redoUndoDir);
    redoneState.currentStep = 3;
    redoneState.completedSteps = [1, 2];
    saveState(redoneState, redoUndoDir);
    saveContext({ project: { name: 'Redo Undo Demo' }, decisions: { lastCompletedStep: 2 } }, redoUndoDir);

    assert.strictEqual(listSnapshots(redoUndoDir).at(-1).step, 2, 're-completed step snapshot should be newest');
    assert.deepStrictEqual(undoLastStep(redoUndoDir), { step: 2 }, 'undo should roll back the re-completed step');
    assert.strictEqual(loadState(redoUndoDir).currentStep, 2);
    assert.deepStrictEqual(loadState(redoUndoDir).completedSteps, [1]);
    assert.strictEqual(loadContext(redoUndoDir).decisions.lastCompletedStep, 1);
    console.log('  ✔ Undo follows snapshot modification time after non-linear navigation.');
  } finally {
    fs.rmSync(redoUndoDir, { recursive: true, force: true });
  }

  console.log('\n▶ Test: Corrupted state/context recovery from snapshots (#211)');
  const corruptDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buildwithai-corrupt-'));
  try {
    initState(
      {
        projectName: 'Corrupt Demo',
        templateId: 'web-app',
        templateTitle: 'Web App',
        experienceLevel: 'Intermediate',
        projectIdea: 'A recovery demo.',
        totalSteps: 4
      },
      corruptDir
    );
    const storageDir = path.join(corruptDir, '.buildwithai');
    saveContext({ project: { name: 'Corrupt Demo' }, decisions: { database: 'SQLite' } }, corruptDir);
    saveSnapshot(1, corruptDir);

    // Advance past the snapshot, then take a second snapshot and corrupt it.
    const advancedState = loadState(corruptDir);
    advancedState.currentStep = 2;
    advancedState.completedSteps = [1];
    saveState(advancedState, corruptDir);
    saveContext({ project: { name: 'Corrupt Demo' }, decisions: { database: 'PostgreSQL' } }, corruptDir);
    saveSnapshot(2, corruptDir);
    fs.writeFileSync(path.join(storageDir, 'snapshots', 'step-02.json'), '{ broken', 'utf8');

    // Corrupted context.json restores from the latest VALID snapshot only.
    fs.writeFileSync(path.join(storageDir, 'context.json'), '{ nope', 'utf8');
    assert.strictEqual(findLatestValidSnapshot(corruptDir).step, 1, 'corrupt snapshot must be skipped');
    const recoveredContext = loadContext(corruptDir);
    assert.strictEqual(recoveredContext.decisions.database, 'SQLite', 'context must roll back to snapshot 1');
    const contextBackups = fs.readdirSync(storageDir).filter((file) => file.startsWith('context.json.corrupted.'));
    assert.strictEqual(contextBackups.length, 1, 'exactly one context backup must be created');
    assert.strictEqual(
      fs.readFileSync(path.join(storageDir, contextBackups[0]), 'utf8'),
      '{ nope',
      'the damaged file must be archived before recovery'
    );
    assert.strictEqual(loadState(corruptDir).currentStep, 2, 'healthy state.json must not roll back');

    // Corrupted state.json restores the same way, leaving context untouched.
    fs.writeFileSync(path.join(storageDir, 'state.json'), '{"projectName": ', 'utf8');
    const recoveredState = loadState(corruptDir);
    assert.strictEqual(recoveredState.currentStep, 1, 'state must roll back to snapshot 1');
    const stateBackups = fs.readdirSync(storageDir).filter((file) => file.startsWith('state.json.corrupted.'));
    assert.strictEqual(stateBackups.length, 1, 'exactly one state backup must be created');
    assert.strictEqual(loadContext(corruptDir).decisions.database, 'SQLite', 'healthy context must not roll back');

    // Direct recovery reports the backup path and the snapshot step used.
    fs.writeFileSync(path.join(storageDir, 'context.json'), '{ again', 'utf8');
    const direct = recoverCorruptedFile(path.join(storageDir, 'context.json'), corruptDir);
    assert.strictEqual(direct.snapshotStep, 1, 'recovery must report the snapshot step');
    assert.ok(direct.backupPath.endsWith('.corrupted.') || direct.backupPath.includes('.corrupted.'));
    assert.strictEqual(fs.readFileSync(direct.backupPath, 'utf8'), '{ again');
    console.log('  ✔ Corrupted files are archived first, then restored from the latest valid snapshot.');
  } finally {
    fs.rmSync(corruptDir, { recursive: true, force: true });
  }

  console.log('\n▶ Test: Corrupted state with no snapshots fails cleanly (#211)');
  const noSnapshotDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buildwithai-corrupt-none-'));
  try {
    initState(
      {
        projectName: 'No Snapshot Demo',
        templateId: 'web-app',
        templateTitle: 'Web App',
        experienceLevel: 'Intermediate',
        projectIdea: 'A no-snapshot demo.',
        totalSteps: 4
      },
      noSnapshotDir
    );
    const storageDir = path.join(noSnapshotDir, '.buildwithai');
    fs.writeFileSync(path.join(storageDir, 'state.json'), '{ broken', 'utf8');
    assert.throws(
      () => loadState(noSnapshotDir),
      (error) =>
        error.code === 'CORRUPTED_STATE_NO_SNAPSHOT' &&
        error.message.includes('build-with-ai reset') &&
        error.message.includes('build-with-ai init'),
      'corrupted state with no snapshot must fail with re-init instructions'
    );
    const stateBackups = fs.readdirSync(storageDir).filter((file) => file.startsWith('state.json.corrupted.'));
    assert.strictEqual(stateBackups.length, 1, 'damaged file must be archived even when recovery fails');
    assert.strictEqual(fs.readFileSync(path.join(storageDir, stateBackups[0]), 'utf8'), '{ broken');
    fs.writeFileSync(path.join(storageDir, 'context.json'), '{ broken', 'utf8');
    assert.throws(
      () => loadContext(noSnapshotDir),
      (error) => error.code === 'CORRUPTED_STATE_NO_SNAPSHOT',
      'a corrupted context read must fail the same clean way'
    );
    console.log('  ✔ Corrupted state with no snapshot fails cleanly with re-init instructions.');
  } finally {
    fs.rmSync(noSnapshotDir, { recursive: true, force: true });
  }

  console.log('\n▶ Test 9c: Step Cancellation Snapshots & Context Reversion');
  const cancelDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buildwithai-cancel-'));
  try {
    for (const choice of ['not_yet', 'later']) {
      initState(
        {
          projectName: 'Cancel Demo',
          templateId: 'web-app',
          templateTitle: 'Web App',
          experienceLevel: 'Intermediate',
          projectIdea: 'A cancel demo.',
          totalSteps: 23
        },
        cancelDir
      );
      saveContext({ project: { name: 'Cancel Demo' }, decisions: { database: 'PostgreSQL' } }, cancelDir);
      saveSnapshot(1, cancelDir);
      const st = loadState(cancelDir);
      st.currentStep = 2;
      st.completedSteps = [1];
      saveState(st, cancelDir);

      const runnerScript = path.join(cancelDir, 'run-cancel-test.js');
      const cliScriptPath = path.resolve(__dirname, '..', 'bin', 'cli.js');
      const inquirerModPath = require.resolve('inquirer', { paths: [path.join(__dirname, '..')] });

      fs.writeFileSync(
        runnerScript,
        [
          'const inquirer = require(' + JSON.stringify(inquirerModPath) + ');',
          'inquirer.prompt = async (questions) => {',
          '  const q = Array.isArray(questions) ? questions[0] : questions;',
          "  if (q.name === 'recordChoice') return { recordChoice: 'decisions' };",
          "  if (q.name === 'val') return { val: 'Unconfirmed Decision' };",
          "  if (q.name === 'confirmDecision') return { confirmDecision: " + JSON.stringify(choice) + ' };',
          '  return {};',
          '};',
          'process.argv = [process.execPath, ' + JSON.stringify(cliScriptPath) + ", 'done'];",
          'require(' + JSON.stringify(cliScriptPath) + ');'
        ].join('\n'),
        'utf8'
      );

      const res = require('child_process').spawnSync(process.execPath, [runnerScript], {
        cwd: cancelDir,
        encoding: 'utf8'
      });
      assert.strictEqual(res.status, 0, 'CLI done should exit cleanly on cancellation');

      const snapshots = listSnapshots(cancelDir);
      assert.strictEqual(snapshots.length, 1, 'Pending step 2 snapshot must be deleted on cancellation');
      assert.strictEqual(snapshots[0].step, 1, 'Only completed step 1 snapshot remains');

      const ctx = loadContext(cancelDir);
      assert.strictEqual(ctx.decisions.database, 'PostgreSQL', 'Pre-step decisions must be restored');
      assert.strictEqual(ctx.decisions.mvpFeatures, undefined, 'Unconfirmed decisions must not persist');

      const undone = undoLastStep(cancelDir);
      assert.deepStrictEqual(undone, { step: 1 }, 'Undo must only roll back completed steps');
      const stateAfter = loadState(cancelDir);
      assert.strictEqual(stateAfter.currentStep, 1, 'Step counter rolled back to completed step');
      assert.deepStrictEqual(stateAfter.completedSteps, [], 'Completed steps rolled back');

      resetProject(cancelDir);
    }
    console.log(
      '  ✔ step cancellation reverts context decisions, deletes pending snapshot, and undo rolls back safely.'
    );
  } finally {
    fs.rmSync(cancelDir, { recursive: true, force: true });
  }

  // Restore step for export test
  state.currentStep = 3;
  saveState(state, tempDir);

  // Test 10: Export Documentation
  console.log('\n▶ Test 10: Export (README.md, BUILD_LOG.md, CONTEXT.md, ARCHITECTURE.md, AGENTS.md)');
  const exportedPaths = await runExport(tempDir);
  assert.deepStrictEqual(
    exportedPaths,
    [
      path.join(tempDir, 'README.md'),
      path.join(tempDir, 'BUILD_LOG.md'),
      path.join(tempDir, '.buildwithai', 'CONTEXT.md'),
      path.join(tempDir, 'ARCHITECTURE.md'),
      path.join(tempDir, 'AGENTS.md')
    ],
    'runExport must return the written file paths'
  );

  assert(fs.existsSync(path.join(tempDir, 'README.md')), 'README.md must be generated');
  assert(fs.existsSync(path.join(tempDir, 'BUILD_LOG.md')), 'BUILD_LOG.md must be generated');
  assert(fs.existsSync(path.join(tempDir, '.buildwithai', 'CONTEXT.md')), 'CONTEXT.md must be generated');
  assert(fs.existsSync(path.join(tempDir, 'ARCHITECTURE.md')), 'ARCHITECTURE.md must be generated');
  assert(fs.existsSync(path.join(tempDir, 'AGENTS.md')), 'AGENTS.md must be generated');
  assert(!fs.existsSync(path.join(tempDir, 'SKILL.md')), 'SKILL.md must remain opt-in for default export');

  const readmeContent = fs.readFileSync(path.join(tempDir, 'README.md'), 'utf8');
  assert(readmeContent.includes('Expense Tracker'), 'README must contain project name');
  assert(readmeContent.includes('Next.js 14 + Tailwind CSS'), 'README must contain chosen frontend');
  assert(readmeContent.includes('PostgreSQL with Prisma'), 'README must contain chosen database');

  const buildLogContent = fs.readFileSync(path.join(tempDir, 'BUILD_LOG.md'), 'utf8');
  assert(buildLogContent.includes('Freelancer Alex'), 'BUILD_LOG must contain raw step history');

  const contextMdContent = fs.readFileSync(path.join(tempDir, '.buildwithai', 'CONTEXT.md'), 'utf8');
  assert(contextMdContent.includes('Project Context & Architecture Decisions'), 'CONTEXT.md header check');
  const architectureContent = fs.readFileSync(path.join(tempDir, 'ARCHITECTURE.md'), 'utf8');
  assert(architectureContent.includes('PostgreSQL with Prisma'), 'ARCHITECTURE.md includes saved database decision');
  const agentsContent = fs.readFileSync(path.join(tempDir, 'AGENTS.md'), 'utf8');
  assert(agentsContent.includes('## Testing commands'), 'AGENTS.md includes testing instructions');
  assert(agentsContent.includes('## Restricted paths'), 'AGENTS.md includes path restrictions');
  console.log('  ✔ All export files generated with deterministic content.');

  const architectureExample = generateArchitecture(
    { projectName: 'Architecture Demo' },
    {
      project: { idea: 'A small inventory service.' },
      decisions: {
        frontendStack: 'React',
        backendStack: 'Express',
        database: 'PostgreSQL',
        dataModels: ['Product', 'Warehouse'],
        serviceBoundaries: ['API service', 'Inventory worker']
      }
    }
  );
  assert(architectureExample.includes('Product'), 'Architecture includes recorded data models');
  assert(architectureExample.includes('Inventory worker'), 'Architecture includes recorded service boundaries');

  const agentExample = generateAgentInstructions(
    { projectName: 'Agent Demo' },
    {
      decisions: {
        testCommand: 'npm test',
        lintCommand: 'npm run lint',
        codingStyle: 'Use two-space indentation.',
        disallowedPaths: ['.env', 'secrets/']
      }
    }
  );
  assert(agentExample.includes('npm test'), 'Agent instructions include recorded test commands');
  assert(agentExample.includes('Use two-space indentation.'), 'Agent instructions include recorded coding style');
  assert(agentExample.includes('secrets/'), 'Agent instructions include recorded restricted paths');

  // Test 10b: Existing README preservation and explicit overwrite
  const generatedReadme = fs.readFileSync(path.join(tempDir, 'README.md'), 'utf8');
  fs.writeFileSync(path.join(tempDir, 'README.md'), 'User-authored documentation', 'utf8');
  await runExport(tempDir, { interactive: false });
  assert.strictEqual(
    fs.readFileSync(path.join(tempDir, 'README.md'), 'utf8'),
    'User-authored documentation',
    'Non-interactive export must preserve an existing README.md'
  );
  assert.strictEqual(
    fs.readFileSync(path.join(tempDir, 'README.ai.md'), 'utf8'),
    generatedReadme,
    'Non-interactive export must write generated content to README.ai.md'
  );
  await runExport(tempDir, { force: true });
  assert.notStrictEqual(
    fs.readFileSync(path.join(tempDir, 'README.md'), 'utf8'),
    'User-authored documentation',
    'Force export must overwrite README.md explicitly'
  );
  console.log('  ✔ Existing README.md is preserved unless --force is used.');

  // Test 10b.1: user-authored architecture and agent instructions must survive a normal export.
  fs.writeFileSync(path.join(tempDir, 'ARCHITECTURE.md'), 'My architecture notes', 'utf8');
  fs.writeFileSync(path.join(tempDir, 'AGENTS.md'), 'My agent instructions', 'utf8');
  const preservedPaths = await runExport(tempDir, { interactive: false });
  assert(!preservedPaths.includes(path.join(tempDir, 'ARCHITECTURE.md')));
  assert(!preservedPaths.includes(path.join(tempDir, 'AGENTS.md')));
  assert.strictEqual(fs.readFileSync(path.join(tempDir, 'ARCHITECTURE.md'), 'utf8'), 'My architecture notes');
  assert.strictEqual(fs.readFileSync(path.join(tempDir, 'AGENTS.md'), 'utf8'), 'My agent instructions');

  const buildLogPath = path.join(tempDir, 'BUILD_LOG.md');
  const userBuildLog = 'My own build notes';
  fs.writeFileSync(buildLogPath, userBuildLog, 'utf8');
  const originalBuildLogMtime = fs.statSync(buildLogPath).mtimeMs;
  const dryRunOutput = [];
  const originalLog = console.log;
  console.log = (...args) => dryRunOutput.push(args.join(' '));
  try {
    await runExport(tempDir, { dryRun: true, interactive: false });
  } finally {
    console.log = originalLog;
  }
  assert(
    dryRunOutput.some((line) => line.includes('BUILD_LOG.md (exists; will be preserved)')),
    'Dry run must report that an existing BUILD_LOG.md will be preserved'
  );
  assert.strictEqual(
    dryRunOutput.filter((line) => line.includes('BUILD_LOG.md')).length,
    1,
    'Dry run must list the existing BUILD_LOG.md exactly once'
  );
  assert.strictEqual(fs.readFileSync(buildLogPath, 'utf8'), userBuildLog, 'Dry run must not change BUILD_LOG.md');
  assert.strictEqual(fs.statSync(buildLogPath).mtimeMs, originalBuildLogMtime, 'Dry run must not rewrite BUILD_LOG.md');

  const preservedBuildLogPaths = await runExport(tempDir, { interactive: false });
  assert(!preservedBuildLogPaths.includes(buildLogPath), 'Preserved BUILD_LOG.md must not be reported as written');
  assert.strictEqual(
    fs.readFileSync(buildLogPath, 'utf8'),
    userBuildLog,
    'Normal export must preserve an existing BUILD_LOG.md'
  );

  dryRunOutput.length = 0;
  console.log = (...args) => dryRunOutput.push(args.join(' '));
  try {
    await runExport(tempDir, { dryRun: true, force: true, interactive: false });
  } finally {
    console.log = originalLog;
  }
  const forcedBuildLogLines = dryRunOutput.filter((line) => line.includes('BUILD_LOG.md'));
  assert.strictEqual(forcedBuildLogLines.length, 1, 'Forced dry run must list BUILD_LOG.md exactly once');
  assert(!forcedBuildLogLines[0].includes('preserved'), 'Forced dry run must not claim BUILD_LOG.md is preserved');
  assert.strictEqual(
    fs.readFileSync(buildLogPath, 'utf8'),
    userBuildLog,
    'Dry run with --force must not change BUILD_LOG.md'
  );
  await runExport(tempDir, { force: true, interactive: false });
  assert.notStrictEqual(
    fs.readFileSync(buildLogPath, 'utf8'),
    userBuildLog,
    '--force must overwrite an existing BUILD_LOG.md'
  );
  await runExport(tempDir, { force: true });
  assert.notStrictEqual(fs.readFileSync(path.join(tempDir, 'ARCHITECTURE.md'), 'utf8'), 'My architecture notes');
  assert.notStrictEqual(fs.readFileSync(path.join(tempDir, 'AGENTS.md'), 'utf8'), 'My agent instructions');

  // Test 10b.2: a user's own BUILD_LOG.md survives, while a generated one is refreshed (#337).
  const logPath = path.join(tempDir, 'BUILD_LOG.md');
  const exportCli = (...args) =>
    spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'cli.js'), 'export', ...args], {
      cwd: tempDir,
      encoding: 'utf8',
      env: { ...process.env, NO_COLOR: '1' }
    });
  fs.writeFileSync(logPath, 'My build notes', 'utf8');
  assert.match(exportCli('--dry-run').stdout, /BUILD_LOG\.md \(exists; will be preserved\)/);
  const preservedLog = exportCli();
  assert.strictEqual(preservedLog.status, 0);
  assert.match(preservedLog.stdout, /BUILD_LOG\.md was not generated by build-with-ai; preserving it/);
  assert(!preservedLog.stdout.includes('Full step-by-step history log'), 'A preserved log is not reported as written');
  assert.strictEqual(fs.readFileSync(logPath, 'utf8'), 'My build notes');
  assert(!(await runExport(tempDir, { interactive: false })).includes(logPath));
  assert((await runExport(tempDir, { force: true })).includes(logPath), '--force replaces the log');
  fs.appendFileSync(logPath, 'stale entry');
  assert(!exportCli('--dry-run').stdout.includes('BUILD_LOG.md (exists'));
  assert((await runExport(tempDir, { interactive: false })).includes(logPath));
  assert(!fs.readFileSync(logPath, 'utf8').includes('stale entry'), 'A generated log is refreshed without --force');

  // Git can check a generated log out with CRLF line endings; it is still a generated log.
  fs.writeFileSync(logPath, fs.readFileSync(logPath, 'utf8').replace(/\n/g, '\r\n'), 'utf8');
  assert((await runExport(tempDir, { interactive: false })).includes(logPath));

  // Names and titles are free text, so they can contain newlines or even the heading itself.
  const exportState = loadState(tempDir);
  for (const templateTitle of [
    `Custom\n${'x'.repeat(5000)}`,
    'Guide to # Build Log: reports',
    'Two\n# Build Log: headings'
  ]) {
    saveState({ ...exportState, templateTitle }, tempDir);
    await runExport(tempDir, { force: true });
    assert((await runExport(tempDir, { interactive: false })).includes(logPath), 'An unusual title is recognized');
  }
  saveState(exportState, tempDir);
  await runExport(tempDir, { force: true });
  const generatedLog = fs.readFileSync(logPath, 'utf8');

  saveState({ ...exportState, projectName: 'Renamed' }, tempDir);
  assert(
    (await runExport(tempDir, { interactive: false })).includes(logPath),
    'A log from before a rename is refreshed'
  );
  saveState(exportState, tempDir);

  // New logs keep a multi-line title on one line, so they are recognized after the title changes.
  saveState({ ...exportState, templateTitle: 'Custom\nTemplate' }, tempDir);
  await runExport(tempDir, { interactive: false });
  assert(fs.readFileSync(logPath, 'utf8').includes('- **Template:** Custom Template\n'));
  saveState(exportState, tempDir);
  assert((await runExport(tempDir, { interactive: false })).includes(logPath), 'A changed title is refreshed');

  // Logs from earlier releases can have a multi-line title.
  saveState({ ...exportState, templateTitle: 'Custom\nTemplate' }, tempDir);
  fs.writeFileSync(logPath, generatedLog.replace(/(Template:\*\* ).*/, '$1Custom\nTemplate'), 'utf8');
  assert(
    (await runExport(tempDir, { interactive: false })).includes(logPath),
    'An earlier multi-line log is refreshed'
  );
  saveState(exportState, tempDir);

  // An interrupted export can leave an empty log, or one cut off after the start time that identifies it.
  const exportedAt = generatedLog.indexOf('- **Exported At:** ');
  for (const length of [0, exportedAt + 24, generatedLog.indexOf('Completed Steps:** ') + 20]) {
    fs.writeFileSync(logPath, generatedLog.slice(0, length), 'utf8');
    assert((await runExport(tempDir, { interactive: false })).includes(logPath), 'An interrupted log is regenerated');
  }

  const ownLog = '# Build Log: my notes\n\nWritten by hand\n';
  for (const content of [
    ownLog,
    generatedLog.split('\n')[0],
    generatedLog.slice(0, exportedAt),
    `${ownLog}\n${generatedLog}`,
    generatedLog.replace(/(Exported At:\*\* )[^]*/, '$1not recorded\n\nWritten by hand\n'),
    `${ownLog}- **Exported At:** 2026-12-27T12:00:00.000Z\n- **Completed Steps:** 1 of 4\n`
  ]) {
    fs.writeFileSync(logPath, content, 'utf8');
    assert(!(await runExport(tempDir, { interactive: false })).includes(logPath));
    assert.strictEqual(fs.readFileSync(logPath, 'utf8'), content, 'A log with only part of the header is preserved');
  }

  fs.rmSync(logPath);
  await runExport(tempDir, {
    interactive: true,
    prompt: async () => {
      fs.writeFileSync(logPath, ownLog, 'utf8');
      return { action: 'fallback' };
    }
  });
  assert.strictEqual(fs.readFileSync(logPath, 'utf8'), ownLog, 'A log created during the README prompt is preserved');

  // Root can open any file, so the read-only case only applies to other users.
  if (process.platform !== 'win32' && process.getuid() !== 0) {
    fs.writeFileSync(logPath, generatedLog, 'utf8');
    fs.chmodSync(logPath, 0o444);
    const readOnlyExport = exportCli();
    assert.strictEqual(readOnlyExport.status, 0, 'A read-only log does not stop the export');
    assert.match(readOnlyExport.stdout, /BUILD_LOG\.md could not be opened for updating \(EACCES\); preserving it/);
    fs.chmodSync(logPath, 0o644);
  }

  if (process.platform !== 'win32') {
    fs.rmSync(logPath);
    assert.strictEqual(spawnSync('mkfifo', [logPath]).status, 0);
    const pipeExport = spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'cli.js'), 'export'], {
      cwd: tempDir,
      encoding: 'utf8',
      timeout: 30000
    });
    assert.strictEqual(pipeExport.status, 0, 'Export does not block on a named pipe');
  }
  fs.rmSync(logPath);

  await runExport(tempDir, { outDir: 'export-preview', interactive: false });
  assert(fs.existsSync(path.join(tempDir, 'export-preview', 'ARCHITECTURE.md')));
  assert(fs.existsSync(path.join(tempDir, 'export-preview', 'AGENTS.md')));
  console.log('  ✔ User-authored documents are preserved, --force overwrites, and custom export folders work.');

  const promptDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buildwithai-export-prompt-'));
  try {
    fs.writeFileSync(path.join(promptDir, 'README.md'), 'User-authored documentation', 'utf8');
    assert.strictEqual(
      await resolveReadmePath(promptDir, {
        interactive: true,
        prompt: async () => ({ action: 'fallback' })
      }),
      path.join(promptDir, 'README.ai.md'),
      'Interactive fallback choice must select README.ai.md'
    );
    assert.strictEqual(
      await resolveReadmePath(promptDir, {
        interactive: true,
        prompt: async () => ({ action: 'cancel' })
      }),
      null,
      'Interactive cancel choice must preserve the existing README.md'
    );
  } finally {
    fs.rmSync(promptDir, { recursive: true, force: true });
  }

  // Test 10c: export --rules syncs editor rule files from context.json
  console.log('\n▶ Test 10c: Export --rules (editor rule files)');
  const rulesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buildwithai-export-rules-'));
  try {
    initState(
      {
        projectName: 'Rules Demo',
        templateId: 'web-app',
        templateTitle: 'Web App',
        experienceLevel: 'Intermediate',
        projectIdea: 'A demo project.',
        totalSteps: 6
      },
      rulesDir
    );
    saveContext(
      {
        project: { name: 'Rules Demo', idea: 'A demo project.' },
        decisions: {
          frontendStack: 'Next.js 14',
          database: 'PostgreSQL with Prisma',
          deploymentPlatform: 'Vercel',
          customApi: 'Custom API decision',
          scratchNotes: 'Private scratch notes'
        }
      },
      rulesDir
    );

    // --dry-run must only list paths and write nothing.
    const listed = await runRulesExport(rulesDir, { dryRun: true });
    assert.strictEqual(listed.length, 6, 'dry run must list all 6 rule files');
    assert(listed.includes(path.join(rulesDir, 'AGENTS.md')), 'dry run must include AGENTS.md');
    assert(!fs.existsSync(path.join(rulesDir, 'CLAUDE.md')), 'dry run must not create rule files');
    assert(!fs.existsSync(path.join(rulesDir, 'AGENTS.md')), 'dry run must not create AGENTS.md');

    // Existing AGENTS.md user content must survive managed-block syncing.
    const existingAgentsBefore = '# Team Agent Guide\n\nKeep PRs small and focused.\n';
    fs.writeFileSync(path.join(rulesDir, 'AGENTS.md'), existingAgentsBefore, 'utf8');

    // Real run generates/syncs all six files.
    const written = await runRulesExport(rulesDir);
    assert.strictEqual(written.length, 6, 'all 6 rule files must be written');
    const expectedFiles = [
      '.cursorrules',
      path.join('.cursor', 'rules', 'project-decisions.mdc'),
      '.windsurfrules',
      'CLAUDE.md',
      path.join('.github', 'copilot-instructions.md'),
      'AGENTS.md'
    ];
    for (const rel of expectedFiles) {
      assert(fs.existsSync(path.join(rulesDir, rel)), `${rel} must be generated`);
    }

    const syncedAgents = fs.readFileSync(path.join(rulesDir, 'AGENTS.md'), 'utf8');
    assert(syncedAgents.startsWith('# Team Agent Guide\n\nKeep PRs small and focused.\n'), 'AGENTS.md keeps user text');
    assert(syncedAgents.includes(RULES_BLOCK_START) && syncedAgents.includes(RULES_BLOCK_END), 'AGENTS.md has markers');
    assert(syncedAgents.includes('PostgreSQL with Prisma'), 'AGENTS.md carries synced decisions');

    const claude = fs.readFileSync(path.join(rulesDir, 'CLAUDE.md'), 'utf8');
    assert(claude.includes('Rules Demo'), 'rules must contain the project name');
    assert(claude.includes('Next.js 14'), 'rules must contain the tech stack');
    assert(claude.includes('PostgreSQL with Prisma'), 'rules must contain the database choice');
    assert(claude.includes('Vercel'), 'rules must contain the hosting decision');
    assert(claude.includes('- Hosting: Vercel'), 'hosting must appear under Tech stack');
    assert.strictEqual(claude.split('Vercel').length - 1, 1, 'hosting decision must appear only once');
    assert(!claude.includes('**Deployment Platform:**'), 'hosting must not repeat under Decisions');
    assert(claude.includes('Custom API decision'), 'default rules export must include custom decisions');
    assert(claude.includes('Private scratch notes'), 'default rules export must include all decisions');
    assert(claude.includes(RULES_BLOCK_START) && claude.includes(RULES_BLOCK_END), 'managed block markers present');

    const mdc = fs.readFileSync(path.join(rulesDir, '.cursor', 'rules', 'project-decisions.mdc'), 'utf8');
    assert(mdc.startsWith('---'), '.mdc rule file must carry Cursor frontmatter');
    assert(mdc.includes('description:'), '.mdc frontmatter must describe the rule');

    // Unrelated custom instructions must survive re-sync: they are kept and the
    // managed block is appended rather than clobbering the file.
    const customNote = 'Always use TypeScript strict mode.';
    fs.writeFileSync(path.join(rulesDir, '.windsurfrules'), customNote, 'utf8');
    await runRulesExport(rulesDir);
    const wind = fs.readFileSync(path.join(rulesDir, '.windsurfrules'), 'utf8');
    assert(wind.includes(customNote), 'custom instructions must be preserved');
    assert(wind.includes(RULES_BLOCK_START), 'managed block must be appended to custom files');

    // Idempotency: a second run replaces the block in place — never duplicates it.
    const agentsBeforeResync = fs.readFileSync(path.join(rulesDir, 'AGENTS.md'), 'utf8');
    await runRulesExport(rulesDir);
    const claude2 = fs.readFileSync(path.join(rulesDir, 'CLAUDE.md'), 'utf8');
    assert.strictEqual(claude2.split(RULES_BLOCK_START).length - 1, 1, 're-sync must not duplicate the managed block');
    assert(claude2.includes('PostgreSQL with Prisma'), 're-sync keeps generated content fresh');
    assert.strictEqual(
      fs.readFileSync(path.join(rulesDir, 'AGENTS.md'), 'utf8'),
      agentsBeforeResync,
      'AGENTS.md managed-block re-sync must be byte-for-byte idempotent'
    );

    // User instructions both before and after the managed block in AGENTS.md survive updates.
    const agentsFooter = '\n## Local notes\n\nDo not touch legacy scripts.\n';
    fs.writeFileSync(path.join(rulesDir, 'AGENTS.md'), agentsBeforeResync + agentsFooter, 'utf8');
    await runRulesExport(rulesDir);
    const agentsWithFooter = fs.readFileSync(path.join(rulesDir, 'AGENTS.md'), 'utf8');
    assert(agentsWithFooter.includes('Keep PRs small and focused.'), 'AGENTS.md preserves header user instructions');
    assert(agentsWithFooter.includes('Do not touch legacy scripts.'), 'AGENTS.md preserves footer user instructions');
    assert.strictEqual(agentsWithFooter.split(RULES_BLOCK_START).length - 1, 1, 'AGENTS.md keeps a single block');

    // Include and exclude filters cover every generated section; exclusions win.
    fs.writeFileSync(
      path.join(rulesDir, '.buildwithai', 'rules.config.json'),
      JSON.stringify(
        {
          includeKeys: ['decisions.database', 'decisions.customApi'],
          excludeKeys: ['decisions.database', 'decisions.scratchNotes']
        },
        null,
        2
      ),
      'utf8'
    );
    await runRulesExport(rulesDir);
    const filteredFiles = expectedFiles.map((rel) => fs.readFileSync(path.join(rulesDir, rel), 'utf8'));
    for (const content of filteredFiles) {
      assert(content.includes('Custom API decision'), 'included decisions must appear in every editor rule file');
      assert(!content.includes('PostgreSQL with Prisma'), 'excluded database must not leak through Tech stack');
      assert(!content.includes('Private scratch notes'), 'excluded decisions must not appear in rule files');
      assert(!content.includes('Next.js 14'), 'decisions outside includeKeys must be omitted');
    }
    assert(
      fs.readFileSync(path.join(rulesDir, '.windsurfrules'), 'utf8').includes(customNote),
      'filtered re-sync must preserve custom instructions'
    );

    fs.writeFileSync(
      path.join(rulesDir, '.buildwithai', 'rules.config.json'),
      JSON.stringify({ includeKeys: ['decisions.customApi'] }),
      'utf8'
    );
    await runRulesExport(rulesDir);
    for (const rel of expectedFiles) {
      const content = fs.readFileSync(path.join(rulesDir, rel), 'utf8');
      assert(content.includes('Custom API decision'), 'includeKeys must work without excludeKeys');
      assert(!content.includes('PostgreSQL with Prisma'), 'includeKeys must omit unselected Tech stack decisions');
    }

    fs.writeFileSync(
      path.join(rulesDir, '.buildwithai', 'rules.config.json'),
      JSON.stringify({ includeKeys: ['decisions.database'] }),
      'utf8'
    );
    await runRulesExport(rulesDir);
    for (const rel of expectedFiles) {
      const content = fs.readFileSync(path.join(rulesDir, rel), 'utf8');
      assert(
        content.includes('- Database: PostgreSQL with Prisma'),
        'explicitly included database appears in Tech stack'
      );
      assert(!content.includes('Custom API decision'), 'includeKeys excludes decisions not selected');
    }

    fs.writeFileSync(
      path.join(rulesDir, '.buildwithai', 'rules.config.json'),
      JSON.stringify({ excludeKeys: ['decisions.database', 'decisions.scratchNotes'] }),
      'utf8'
    );
    await runRulesExport(rulesDir);
    for (const rel of expectedFiles) {
      const content = fs.readFileSync(path.join(rulesDir, rel), 'utf8');
      assert(content.includes('Next.js 14'), 'unconfigured decisions remain included with excludeKeys only');
      assert(!content.includes('PostgreSQL with Prisma'), 'excludeKeys must filter Tech stack decisions');
      assert(!content.includes('Private scratch notes'), 'excludeKeys must filter other decisions');
    }

    const rulesFilesBeforeInvalidConfig = expectedFiles.map((rel) => fs.readFileSync(path.join(rulesDir, rel), 'utf8'));
    fs.writeFileSync(path.join(rulesDir, '.buildwithai', 'rules.config.json'), '{ malformed json', 'utf8');
    assert.strictEqual(await runRulesExport(rulesDir), false, 'malformed rules config must fail export');
    for (let index = 0; index < expectedFiles.length; index++) {
      assert.strictEqual(
        fs.readFileSync(path.join(rulesDir, expectedFiles[index]), 'utf8'),
        rulesFilesBeforeInvalidConfig[index],
        'malformed rules config must not modify existing rule files'
      );
    }

    // Unit checks for the merge helper.
    assert.strictEqual(
      mergeRulesFile(null, 'body'),
      `${RULES_BLOCK_START}\nbody\n${RULES_BLOCK_END}\n`,
      'missing file becomes just the managed block'
    );
    const replaced = mergeRulesFile(
      `before\n${RULES_BLOCK_START}\nold decisions\n${RULES_BLOCK_END}\nafter`,
      'new decisions'
    );
    assert(
      replaced.includes('before') && replaced.includes('after') && replaced.includes('new decisions'),
      'in-place replacement keeps surrounding custom text'
    );
    assert(!replaced.includes('old decisions'), 'stale managed content is replaced');
    assert.throws(
      () => mergeRulesFile(`before\n${RULES_BLOCK_START}\nunclosed user content`, 'new decisions'),
      /Malformed managed block/,
      'unclosed start marker must fail rather than cause data loss'
    );
    assert.throws(
      () => mergeRulesFile(`before\n${RULES_BLOCK_END}\norphan end`, 'new decisions'),
      /Malformed managed block/,
      'orphan end marker must fail rather than corrupt the file'
    );
    assert.throws(
      () => mergeRulesFile([RULES_BLOCK_START, 'keep', RULES_BLOCK_START, RULES_BLOCK_END].join('\n'), 'body'),
      /Malformed managed block/,
      'a second start marker must not silently discard instructions'
    );
    for (const marker of [RULES_BLOCK_START, RULES_BLOCK_END]) {
      assert.throws(() => mergeRulesFile(null, 'decision: ' + marker), /managed block/);
    }
    const custom = 'User instructions  \r\n\r\n';
    const appended = mergeRulesFile(custom, 'first\nsecond');
    assert.strictEqual(appended, custom + [RULES_BLOCK_START, 'first', 'second', RULES_BLOCK_END, ''].join('\r\n'));
    assert.strictEqual(mergeRulesFile(appended, 'first\nsecond'), appended);
    assert.strictEqual(getRuleFilePaths(rulesDir).length, 6, 'getRuleFilePaths covers all 6 targets');

    // Malformed markers in AGENTS.md must fail without modifying any rule file.
    fs.writeFileSync(path.join(rulesDir, '.buildwithai', 'rules.config.json'), '{}', 'utf8');
    const brokenAgents = `# Keep me\n${RULES_BLOCK_START}\nUser notes with missing end marker\n`;
    fs.writeFileSync(path.join(rulesDir, 'AGENTS.md'), brokenAgents, 'utf8');
    const claudeBeforeBroken = fs.readFileSync(path.join(rulesDir, 'CLAUDE.md'), 'utf8');
    assert.strictEqual(await runRulesExport(rulesDir), false, 'malformed managed block must fail export');
    assert.strictEqual(
      fs.readFileSync(path.join(rulesDir, 'AGENTS.md'), 'utf8'),
      brokenAgents,
      'malformed AGENTS.md must remain untouched'
    );
    assert.strictEqual(
      fs.readFileSync(path.join(rulesDir, 'CLAUDE.md'), 'utf8'),
      claudeBeforeBroken,
      'failing rules sync must not modify sibling rule files'
    );
    fs.writeFileSync(path.join(rulesDir, 'AGENTS.md'), existingAgentsBefore, 'utf8');

    // Symlinked AGENTS.md must be refused without touching the target outside the project.
    const symlinkOutside = fs.mkdtempSync(path.join(os.tmpdir(), 'buildwithai-rules-symlink-'));
    try {
      const outsideTarget = path.join(symlinkOutside, 'outside.md');
      fs.writeFileSync(outsideTarget, 'outside-secret\n', 'utf8');
      fs.rmSync(path.join(rulesDir, 'AGENTS.md'), { force: true });
      let symlinkCreated = false;
      try {
        fs.symlinkSync(outsideTarget, path.join(rulesDir, 'AGENTS.md'), 'file');
        symlinkCreated = true;
      } catch (error) {
        console.log(`Skipping AGENTS.md symlink test: ${error.code || error.message}`);
      }
      if (symlinkCreated) {
        assert.strictEqual(await runRulesExport(rulesDir), false, 'symlinked AGENTS.md must be rejected');
        assert.strictEqual(
          fs.readFileSync(outsideTarget, 'utf8'),
          'outside-secret\n',
          'symlinked AGENTS.md target must not be modified'
        );
      }
    } finally {
      fs.rmSync(symlinkOutside, { recursive: true, force: true });
    }
    console.log('  ✔ export --rules generates rule files, preserves custom instructions, and stays idempotent.');
  } finally {
    fs.rmSync(rulesDir, { recursive: true, force: true });
  }

  // Test 10d: Optional SKILL.md generation and export
  console.log('\nTest 10d: Optional SKILL.md export (--skill)');
  const skillDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buildwithai-export-skill-'));
  try {
    initState(
      {
        projectName: 'Skill Demo',
        templateId: 'web-app',
        templateTitle: 'Web App',
        experienceLevel: 'Intermediate',
        projectIdea: 'An invoice tool for studios.',
        totalSteps: 6
      },
      skillDir
    );
    saveContext(
      {
        project: { name: 'Skill Demo', idea: 'An invoice tool for studios.' },
        decisions: {
          frontendStack: 'Next.js 14',
          backendStack: 'Node.js',
          database: 'PostgreSQL',
          authProvider: 'Clerk',
          testCommand: 'npm test',
          lintCommand: 'npm run lint',
          billingModel: 'Usage-based tiers'
        }
      },
      skillDir
    );

    const skillText = generateSkill(loadState(skillDir), loadContext(skillDir));
    assert.strictEqual(
      skillText,
      generateSkill(loadState(skillDir), loadContext(skillDir)),
      'generateSkill deterministic'
    );
    assert(skillText.startsWith('---\nname: skill-demo\ndescription: '), 'SKILL.md includes YAML frontmatter');
    assert(skillText.includes('## Project context'), 'SKILL.md includes Project context section');
    assert(skillText.includes('An invoice tool for studios.'), 'SKILL.md includes project idea');
    assert(skillText.includes('## Workflow commands'), 'SKILL.md includes Workflow commands section');
    assert(skillText.includes('npx build-with-ai next'), 'SKILL.md includes workflow CLI commands');
    assert(skillText.includes('npm test'), 'SKILL.md includes recorded test command');
    assert(skillText.includes('## Key decisions'), 'SKILL.md includes Key decisions section');
    assert(skillText.includes('Usage-based tiers'), 'SKILL.md includes recorded key decisions');

    // Dry run with --skill lists SKILL.md without writing.
    await runExport(skillDir, { skill: true, dryRun: true, interactive: false });
    assert(!fs.existsSync(path.join(skillDir, 'SKILL.md')), 'dry run must not create SKILL.md');

    // runExport with skill: true generates SKILL.md alongside standard docs.
    const withSkill = await runExport(skillDir, { skill: true, interactive: false });
    assert(withSkill.includes(path.join(skillDir, 'SKILL.md')), 'runExport({ skill: true }) returns SKILL.md');
    assert.strictEqual(fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8'), skillText);

    // Existing SKILL.md is preserved without --force and updated only with --force.
    fs.writeFileSync(path.join(skillDir, 'SKILL.md'), 'Custom user skill\n', 'utf8');
    const preservedSkill = await runExport(skillDir, { skill: true, interactive: false });
    assert(!preservedSkill.includes(path.join(skillDir, 'SKILL.md')), 'existing SKILL.md is preserved without --force');
    assert.strictEqual(fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8'), 'Custom user skill\n');

    const forcedSkill = await runExport(skillDir, { skill: true, force: true, interactive: false });
    assert(forcedSkill.includes(path.join(skillDir, 'SKILL.md')), '--force overwrites SKILL.md');
    assert.strictEqual(fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8'), skillText);

    // Custom outDir works for SKILL.md too.
    const outPreview = await runSkillExport(skillDir, { outDir: 'skill-out' });
    assert.deepStrictEqual(outPreview, [path.join(skillDir, 'skill-out', 'SKILL.md')]);
    assert.strictEqual(fs.readFileSync(path.join(skillDir, 'skill-out', 'SKILL.md'), 'utf8'), skillText);

    // Symlinked SKILL.md must be refused even with --force.
    const skillOutside = fs.mkdtempSync(path.join(os.tmpdir(), 'buildwithai-skill-symlink-'));
    try {
      const outsideFile = path.join(skillOutside, 'target.md');
      fs.writeFileSync(outsideFile, 'do-not-overwrite\n', 'utf8');
      fs.rmSync(path.join(skillDir, 'SKILL.md'), { force: true });
      let symlinkCreated = false;
      try {
        fs.symlinkSync(outsideFile, path.join(skillDir, 'SKILL.md'), 'file');
        symlinkCreated = true;
      } catch (error) {
        console.log(`Skipping SKILL.md symlink test: ${error.code || error.message}`);
      }
      if (symlinkCreated) {
        assert.strictEqual(
          await runSkillExport(skillDir, { force: true }),
          false,
          'symlinked SKILL.md must fail even with --force'
        );
        assert.strictEqual(
          fs.readFileSync(outsideFile, 'utf8'),
          'do-not-overwrite\n',
          'symlinked SKILL.md target must not be modified'
        );
        fs.rmSync(path.join(skillDir, 'SKILL.md'), { force: true });
      }
    } finally {
      fs.rmSync(skillOutside, { recursive: true, force: true });
    }

    // CLI integration: `export --rules --skill` syncs AGENTS.md and writes SKILL.md without clobbering user text.
    const cliDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buildwithai-cli-export-skill-'));
    try {
      initState(
        {
          projectName: 'CLI Skill Demo',
          templateId: 'web-app',
          templateTitle: 'Web App',
          experienceLevel: 'Intermediate',
          projectIdea: 'CLI skill test.',
          totalSteps: 6
        },
        cliDir
      );
      saveContext(
        { project: { name: 'CLI Skill Demo', idea: 'CLI skill test.' }, decisions: { database: 'SQLite' } },
        cliDir
      );
      fs.writeFileSync(path.join(cliDir, 'AGENTS.md'), '# Existing AGENTS\n\nCustom instructions.\n', 'utf8');
      const cliRes = spawnSync(
        process.execPath,
        [path.join(__dirname, '..', 'bin', 'cli.js'), 'export', '--rules', '--skill'],
        { cwd: cliDir, encoding: 'utf8' }
      );
      assert.strictEqual(cliRes.status, 0, `export --rules --skill must succeed: ${cliRes.stderr}`);
      assert(fs.existsSync(path.join(cliDir, 'SKILL.md')), 'CLI export --rules --skill writes SKILL.md');
      assert(!fs.existsSync(path.join(cliDir, 'README.md')), 'CLI export --rules --skill does not generate README.md');
      const cliAgents = fs.readFileSync(path.join(cliDir, 'AGENTS.md'), 'utf8');
      assert(cliAgents.includes('Custom instructions.') && cliAgents.includes('SQLite'), 'CLI merges AGENTS.md safely');

      // Re-running `export --rules` after updating a decision updates the managed block in AGENTS.md in place.
      saveContext(
        { project: { name: 'CLI Skill Demo', idea: 'CLI skill test.' }, decisions: { database: 'PostgreSQL' } },
        cliDir
      );
      await runRulesExport(cliDir);
      const updatedAgents = fs.readFileSync(path.join(cliDir, 'AGENTS.md'), 'utf8');
      assert(updatedAgents.includes('Custom instructions.'), 'updated AGENTS.md preserves custom text');
      assert(updatedAgents.includes('PostgreSQL') && !updatedAgents.includes('SQLite'), 'AGENTS.md updates decision');
      assert.strictEqual(updatedAgents.split(RULES_BLOCK_START).length - 1, 1, 'AGENTS.md keeps single managed block');
      await runRulesExport(cliDir);
      assert.strictEqual(
        fs.readFileSync(path.join(cliDir, 'AGENTS.md'), 'utf8'),
        updatedAgents,
        'repeated AGENTS.md sync is idempotent'
      );
    } finally {
      fs.rmSync(cliDir, { recursive: true, force: true });
    }
    console.log('  SKILL.md export preserved existing files and respected overwrite options.');
  } finally {
    fs.rmSync(skillDir, { recursive: true, force: true });
  }

  // Test 11: Reset Project
  console.log('\n▶ Test 11: Reset Project (.buildwithai cleanup)');
  // Create a dummy user source file to make sure it is not touched
  fs.writeFileSync(path.join(tempDir, 'my-source-code.js'), 'console.log("hello")', 'utf8');

  resetProject(tempDir);
  assert.strictEqual(isInitialized(tempDir), false, 'Storage should be wiped');
  assert.strictEqual(fs.existsSync(getStorageDir(tempDir)), false, '.buildwithai dir removed');
  assert.strictEqual(fs.existsSync(path.join(tempDir, 'my-source-code.js')), true, 'User code preserved intact');
  console.log('  ✔ Reset cleaned .buildwithai and preserved user source files.');

  // Test 12: Malformed Template JSON handling and graceful skipping
  console.log('\n Test 12: Malformed Template JSON handling');
  const projectTemplatesDir = path.join(__dirname, '..', 'templates');

  const badTemplatePath = path.join(projectTemplatesDir, 'bad-template.json');

  // Temporarily write a malformed JSON file into the project templates directory
  fs.writeFileSync(badTemplatePath, '{ malformed json content', 'utf8');

  try {
    // Load templates, ensuring loadTemplates encounters the bad JSON and continues safely
    const loadedTemplates = loadTemplates();

    // Check whether the corrupted template was excluded and a valid template still loads
    const hasBad = loadedTemplates.some((t) => t.id === 'bad-template');
    const hasGood = loadedTemplates.some((t) => t.id === 'web-app');

    assert.strictEqual(hasBad, false, 'Malformed template must be ignored');
    assert.strictEqual(hasGood, true, 'Valid templates must still load');
    console.log('  ✔ Malformed templates handled gracefully without crashing.');
  } finally {
    // Ensure the temporary bad template file is always removed, even if assertions fail
    if (fs.existsSync(badTemplatePath)) {
      fs.unlinkSync(badTemplatePath);
    }
  }
  // Test 12: --version CLI Flag
  console.log('\n▶ Test 12: --version CLI Flag');
  const cliPath = path.join(__dirname, '..', 'bin', 'cli.js');
  const pkg = require('../package.json');

  const versionOutput = execSync(`node "${cliPath}" --version`).toString().trim();
  assert.strictEqual(versionOutput, pkg.version, `--version should print ${pkg.version}, got ${versionOutput}`);
  console.log('  ✔ --version flag prints correct version and exits successfully.');

  const uninitializedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buildwithai-uninitialized-'));
  try {
    for (const args of [
      ['next'],
      ['done'],
      ['status'],
      ['back'],
      ['undo'],
      ['export'],
      ['context'],
      ['set', 'key', 'value'],
      ['history'],
      ['jump', '1'],
      ['ui'],
      ['config']
    ]) {
      const result = spawnSync(process.execPath, [cliPath, ...args], { cwd: uninitializedDir, encoding: 'utf8' });
      assert.strictEqual(result.status, 1, `${args[0]} should exit with status 1`);
      assert.match(
        result.stderr,
        /Run `npx build-with-ai init` first\./,
        `${args[0]} should explain how to initialize`
      );
    }
    const initializedDir = fs.mkdtempSync(path.join(uninitializedDir, 'initialized-'));
    initState(
      {
        projectName: 'CLI command test',
        templateId: 'web-app',
        templateTitle: 'Full-Stack Web Application',
        experienceLevel: 'Beginner',
        projectIdea: 'Synthetic CLI test',
        totalSteps: webAppTemplate.stepCount
      },
      initializedDir
    );
    assert.strictEqual(isInitialized(initializedDir), true);
    for (const cwd of [uninitializedDir, initializedDir]) {
      const unknownCommand = spawnSync(process.execPath, [cliPath, 'nxet'], {
        cwd,
        encoding: 'utf8',
        input: 'n\n',
        timeout: 5000
      });
      assert.strictEqual(unknownCommand.status, 1, 'Unknown commands must exit with status 1');
      assert.match(unknownCommand.stderr, /unknown command 'nxet'/);
      assert.doesNotMatch(unknownCommand.stdout, /Would you like to initialize|What would you like to do/);
    }
  } finally {
    fs.rmSync(uninitializedDir, { recursive: true, force: true });
  }

  // Test 13: targetFiles soft validation helpers
  console.log('\n Test 13: targetFiles existence check');
  const targetFilesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buildwithai-targetfiles-'));
  try {
    fs.writeFileSync(path.join(targetFilesDir, 'schema.prisma'), 'model User { id Int }', 'utf8');
    fs.mkdirSync(path.join(targetFilesDir, 'lib'), { recursive: true });

    assert.deepStrictEqual(
      findMissingTargetFiles(['schema.prisma'], targetFilesDir),
      [],
      'Existing files must not be reported as missing'
    );
    assert.deepStrictEqual(
      findMissingTargetFiles(['schema.prisma', 'lib/db.ts', 'scripts/'], targetFilesDir),
      ['lib/db.ts', 'scripts/'],
      'Missing files and directories must be reported in order'
    );
    assert.deepStrictEqual(findMissingTargetFiles([], targetFilesDir), [], 'Empty input returns empty');
    assert.deepStrictEqual(findMissingTargetFiles(undefined, targetFilesDir), [], 'Undefined input returns empty');
    assert.deepStrictEqual(
      findMissingTargetFiles(['schema.prisma', '', null, 42], targetFilesDir),
      [],
      'Non-string and blank entries must be ignored'
    );

    // printTargetFileTips must print the friendly tip and stay non-blocking
    const captured = [];
    const originalLog = console.log;
    console.log = (...args) => captured.push(args.join(' '));
    let missing;
    try {
      missing = printTargetFileTips(['schema.prisma', 'lib/db.ts'], targetFilesDir);
    } finally {
      console.log = originalLog;
    }
    assert.deepStrictEqual(missing, ['lib/db.ts'], 'Only missing files are returned');
    assert.strictEqual(captured.length, 1, 'One tip per missing file');
    assert(
      captured[0].includes('Tip: Target file "lib/db.ts" was not found in the workspace yet.'),
      'Tip message must match the documented format'
    );

    console.log('  ✔ targetFiles existence check reports missing files and prints friendly tips.');
  } finally {
    fs.rmSync(targetFilesDir, { recursive: true, force: true });
  }

  // Test 14: getGitChangedFiles parses `git status --porcelain`
  console.log('\n▶ Test 14: git changed-files helper');
  const gitDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buildwithai-git-'));
  try {
    execSync('git init -q', { cwd: gitDir });
    execSync('git config user.email "test@example.com" && git config user.name "Test"', { cwd: gitDir });
    fs.writeFileSync(path.join(gitDir, 'tracked.txt'), 'v1');
    execSync('git add tracked.txt && git commit -qm init', { cwd: gitDir });
    fs.writeFileSync(path.join(gitDir, 'tracked.txt'), 'v2'); // modified
    fs.writeFileSync(path.join(gitDir, 'new.txt'), 'new'); // untracked

    const changed = getGitChangedFiles(gitDir);
    assert(changed instanceof Set, 'returns a Set inside a git repository');
    assert(changed.has('tracked.txt'), 'modified file is reported');
    assert(changed.has('new.txt'), 'untracked file is reported');
    assert(!changed.has('missing.txt'), 'unchanged paths are not reported');

    // Windows git can emit CRLF line breaks; a trailing carriage return must not end up in the path
    const crlf = parseGitStatusPorcelain(' M src/index.js\r\n?? "odd name.txt"\r\nR  old.js -> new.js\r\n');
    assert(crlf.has('src/index.js'), 'CRLF output: modified path has no trailing carriage return');
    assert(crlf.has('odd name.txt'), 'CRLF output: quoted path is unquoted without carriage return');
    assert(crlf.has('new.js'), 'CRLF output: renamed path keeps the new name without carriage return');
    assert(![...crlf].some((p) => p.includes('\r')), 'no reported path contains a carriage return');

    // Outside a git repository it returns null instead of throwing
    const plainDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buildwithai-nogit-'));
    try {
      assert.strictEqual(getGitChangedFiles(plainDir), null, 'non-git directory returns null');
    } finally {
      fs.rmSync(plainDir, { recursive: true, force: true });
    }

    console.log('  ✔ getGitChangedFiles parses git status and stays silent outside git repos.');
  } finally {
    fs.rmSync(gitDir, { recursive: true, force: true });
  }

  // ── Interactive config editor (`config` command) ──
  {
    // Value parsing mirrors the `set` command: valid JSON is stored as JSON, the rest stays a string.
    assert.strictEqual(parseEditorValue('PostgreSQL'), 'PostgreSQL');
    assert.strictEqual(parseEditorValue('42'), 42);
    assert.strictEqual(parseEditorValue('true'), true);
    assert.strictEqual(parseEditorValue('null'), null);
    assert.deepStrictEqual(parseEditorValue('{"a":1}'), { a: 1 });
    assert.deepStrictEqual(parseEditorValue('["x","y"]'), ['x', 'y']);
    assert.strictEqual(parseEditorValue('  padded  '), '  padded  ');

    // Display helpers.
    assert.strictEqual(formatEditorValue('plain'), 'plain');
    assert.strictEqual(formatEditorValue(7), '7');
    assert.strictEqual(formatEditorValue({ a: 1 }), JSON.stringify({ a: 1 }, null, 2));
    assert(summarizeValue('x'.repeat(200)).endsWith('...'), 'Long values are truncated in the picker');
    assert.strictEqual(summarizeValue('short'), 'short');

    // Empty context: nothing to pick, so no prompt and no save.
    let prompted = false;
    assert.deepStrictEqual(
      await runConfigEditor({
        context: {},
        inquirer: {
          prompt: async () => {
            prompted = true;
          }
        },
        save: () => {
          throw new Error('must not save');
        }
      }),
      { updated: false, reason: 'empty' }
    );
    assert.strictEqual(prompted, false, 'Empty context must not prompt');

    const stubInquirer = (answers) => ({ prompt: async () => answers.shift() });

    // Full edit flow: JSON input is parsed and saved, with before/after reported.
    const context = { decisions: { database: 'SQLite', retries: 3 } };
    let saved = null;
    const edited = await runConfigEditor({
      context,
      inquirer: stubInquirer([{ selectedKey: 'decisions.database' }, { rawValue: '"PostgreSQL"' }]),
      save: (ctx) => {
        saved = ctx;
      }
    });
    assert.strictEqual(edited.updated, true);
    assert.strictEqual(edited.key, 'decisions.database');
    assert.strictEqual(edited.before, 'SQLite');
    assert.strictEqual(edited.after, 'PostgreSQL');
    assert.strictEqual(saved.decisions.database, 'PostgreSQL');
    assert.strictEqual(context.decisions.database, 'PostgreSQL');

    // Blank input cancels the edit; nothing is saved.
    saved = null;
    const cancelled = await runConfigEditor({
      context: { decisions: { a: 1 } },
      inquirer: stubInquirer([{ selectedKey: 'decisions.a' }, { rawValue: '   ' }]),
      save: (ctx) => {
        saved = ctx;
      }
    });
    assert.strictEqual(cancelled.updated, false);
    assert.strictEqual(cancelled.reason, 'cancelled');
    assert.strictEqual(cancelled.key, 'decisions.a');
    assert.strictEqual(saved, null);

    // Identical value: no save needed.
    saved = null;
    const unchanged = await runConfigEditor({
      context: { decisions: { a: 1 } },
      inquirer: stubInquirer([{ selectedKey: 'decisions.a' }, { rawValue: '1' }]),
      save: (ctx) => {
        saved = ctx;
      }
    });
    assert.strictEqual(unchanged.updated, false);
    assert.strictEqual(unchanged.reason, 'unchanged');
    assert.strictEqual(saved, null);

    console.log('  ✔ config editor parses values like `set` and handles cancel/unchanged/empty.');

    // CLI-level: `config` needs an interactive terminal.
    const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buildwithai-config-cli-'));
    try {
      initState(
        {
          projectName: 'Config CLI',
          templateId: 'x',
          templateTitle: 'X',
          experienceLevel: 'y',
          projectIdea: 'z',
          totalSteps: 1
        },
        configDir
      );
      const nonInteractive = spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'cli.js'), 'config'], {
        cwd: configDir,
        encoding: 'utf8',
        stdio: 'pipe',
        timeout: 15000
      });
      assert.strictEqual(nonInteractive.status, 1, 'Non-interactive config must exit non-zero');
      assert(
        (nonInteractive.stderr + nonInteractive.stdout).includes('interactive terminal'),
        'Non-interactive config must explain the fallback'
      );

      // Without an initialized project, `config` refuses before any prompt.
      const noProjectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buildwithai-config-noproj-'));
      try {
        const noProject = spawnSync(process.execPath, [path.join(__dirname, '..', 'bin', 'cli.js'), 'config'], {
          cwd: noProjectDir,
          encoding: 'utf8',
          stdio: 'pipe',
          timeout: 15000
        });
        assert.strictEqual(noProject.status, 1);
        assert((noProject.stderr + noProject.stdout).includes('No project found'));
      } finally {
        fs.rmSync(noProjectDir, { recursive: true, force: true });
      }

      console.log('  ✔ `config` falls back cleanly without a TTY and requires an initialized project.');
    } finally {
      fs.rmSync(configDir, { recursive: true, force: true });
    }
  }

  // ── Branch-scoped storage (BUILD_WITH_AI_BRANCH_SCOPED) ──
  {
    const previousEnv = process.env.BUILD_WITH_AI_BRANCH_SCOPED;
    try {
      // Default behavior stays 100% backward compatible without the env var.
      delete process.env.BUILD_WITH_AI_BRANCH_SCOPED;
      assert.strictEqual(isBranchScopedEnabled(), false, 'Branch scoping must be off by default');
      const plainDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buildwithai-branch-plain-'));
      try {
        assert.strictEqual(
          getStorageDir(plainDir),
          path.join(plainDir, '.buildwithai'),
          'Storage dir must be the shared root when scoping is off'
        );
      } finally {
        fs.rmSync(plainDir, { recursive: true, force: true });
      }

      // Branch names are sanitized into a single safe directory segment.
      assert.strictEqual(sanitizeBranchName('feature/auth'), 'feature-auth');
      assert.strictEqual(sanitizeBranchName('release 1.0'), 'release-1.0');
      assert.strictEqual(sanitizeBranchName('main'), 'main');
      assert.strictEqual(sanitizeBranchName('..'), null, 'Parent references must be rejected');
      assert.strictEqual(sanitizeBranchName(''), null);
      assert.strictEqual(sanitizeBranchName('   '), null);

      // Enabled outside a git repo: fall back to the default shared storage.
      process.env.BUILD_WITH_AI_BRANCH_SCOPED = '1';
      assert.strictEqual(isBranchScopedEnabled(), true);
      const nonGitDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buildwithai-branch-nogit-'));
      try {
        assert.strictEqual(getCurrentGitBranch(nonGitDir), null, 'Non-git dir must report no branch');
        assert.strictEqual(
          getStorageDir(nonGitDir),
          path.join(nonGitDir, '.buildwithai'),
          'Must fall back to shared storage without git'
        );
        initState(
          {
            projectName: 'Fallback project',
            templateId: 'x',
            templateTitle: 'X',
            experienceLevel: 'y',
            projectIdea: 'z',
            totalSteps: 1
          },
          nonGitDir
        );
        assert.strictEqual(loadState(nonGitDir).projectName, 'Fallback project');
        assert(fs.existsSync(path.join(nonGitDir, '.buildwithai', 'state.json')));
      } finally {
        fs.rmSync(nonGitDir, { recursive: true, force: true });
      }

      // Enabled inside a git repo: state is isolated per branch.
      let gitAvailable = true;
      try {
        execSync('git --version', { stdio: 'ignore' });
      } catch {
        gitAvailable = false;
      }
      if (gitAvailable) {
        const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buildwithai-branch-git-'));
        try {
          execSync('git init -b main', { cwd: repoDir, stdio: 'ignore' });
          // Commit first so `main` exists as a real branch before switching.
          execSync('git -c user.email=test@test.com -c user.name=test commit --allow-empty -m init', {
            cwd: repoDir,
            stdio: 'ignore'
          });
          assert.strictEqual(getCurrentGitBranch(repoDir), 'main');
          assert.strictEqual(getStorageDir(repoDir), path.join(repoDir, '.buildwithai', 'branches', 'main'));

          initState(
            {
              projectName: 'Main branch project',
              templateId: 'x',
              templateTitle: 'X',
              experienceLevel: 'y',
              projectIdea: 'z',
              totalSteps: 2
            },
            repoDir
          );
          assert.strictEqual(loadState(repoDir).projectName, 'Main branch project');
          assert(fs.existsSync(path.join(repoDir, '.buildwithai', 'branches', 'main', 'state.json')));
          assert(
            !fs.existsSync(path.join(repoDir, '.buildwithai', 'state.json')),
            'Root state.json must not be created when scoping is enabled'
          );

          execSync('git checkout -b feature/auth', { cwd: repoDir, stdio: 'ignore' });
          assert.strictEqual(
            getStorageDir(repoDir),
            path.join(repoDir, '.buildwithai', 'branches', 'feature-auth'),
            'Slashes in branch names must be sanitized, not nested'
          );
          assert.strictEqual(loadState(repoDir), null, 'A new branch starts with no state');
          initState(
            {
              projectName: 'Feature branch project',
              templateId: 'x',
              templateTitle: 'X',
              experienceLevel: 'y',
              projectIdea: 'z',
              totalSteps: 3
            },
            repoDir
          );
          assert.strictEqual(loadState(repoDir).projectName, 'Feature branch project');

          execSync('git checkout main', { cwd: repoDir, stdio: 'ignore' });
          assert.strictEqual(loadState(repoDir).projectName, 'Main branch project', 'Branch states must stay isolated');
          assert.strictEqual(isInitialized(repoDir), true);

          // Detached HEAD falls back to the default shared storage.
          const headSha = execSync('git rev-parse HEAD', { cwd: repoDir, encoding: 'utf8', stdio: 'pipe' }).trim();
          execSync(`git checkout ${headSha}`, { cwd: repoDir, stdio: 'ignore' });
          assert.strictEqual(getCurrentGitBranch(repoDir), null, 'Detached HEAD must report no branch');
          assert.strictEqual(
            getStorageDir(repoDir),
            path.join(repoDir, '.buildwithai'),
            'Detached HEAD must fall back to shared storage'
          );
          execSync('git checkout main', { cwd: repoDir, stdio: 'ignore' });

          // resetProject clears only the current branch's storage.
          resetProject(repoDir);
          assert.strictEqual(loadState(repoDir), null);
          assert(
            fs.existsSync(path.join(repoDir, '.buildwithai', 'branches', 'feature-auth', 'state.json')),
            'Other branches must survive a reset'
          );
        } finally {
          fs.rmSync(repoDir, { recursive: true, force: true });
        }
      }

      console.log('  ✔ branch-scoped storage isolates state per git branch with safe fallback.');
    } finally {
      if (previousEnv === undefined) {
        delete process.env.BUILD_WITH_AI_BRANCH_SCOPED;
      } else {
        process.env.BUILD_WITH_AI_BRANCH_SCOPED = previousEnv;
      }
    }
  }

  // ── Branch-scoped rules config + AI .env isolation (#257) ──
  // rules.config.json and .buildwithai/.env must resolve through
  // getStorageDir() like state.json does, or two branches silently share
  // one rules filter and one set of API keys.
  {
    const { loadDotEnv, resolveProviderConfig } = require('../lib/aiClient');
    const previousEnv = process.env.BUILD_WITH_AI_BRANCH_SCOPED;
    const previousDeepseekKey = process.env.DEEPSEEK_API_KEY;
    delete process.env.DEEPSEEK_API_KEY;
    const scopedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buildwithai-branch-scoped-config-'));
    try {
      process.env.BUILD_WITH_AI_BRANCH_SCOPED = '1';
      execSync('git init -b main', { cwd: scopedDir, stdio: 'ignore' });
      execSync('git -c user.email=test@test.com -c user.name=test commit --allow-empty -m init', {
        cwd: scopedDir,
        stdio: 'ignore'
      });
      initState(
        {
          projectName: 'Scoped Config Demo',
          templateId: 'web-app',
          templateTitle: 'Web App',
          experienceLevel: 'Intermediate',
          projectIdea: 'A scoped demo project.',
          totalSteps: 6
        },
        scopedDir
      );
      saveContext(
        {
          project: { name: 'Scoped Config Demo', idea: 'A scoped demo project.' },
          decisions: {
            frontendStack: 'Next.js 14',
            database: 'PostgreSQL with Prisma',
            customApi: 'Custom API decision'
          }
        },
        scopedDir
      );

      const branchDir = path.join(scopedDir, '.buildwithai', 'branches', 'main');
      const sharedDir = path.join(scopedDir, '.buildwithai');

      const readFastModel = () => {
        const originalCwd = process.cwd();
        try {
          process.chdir(scopedDir);
          return resolveModel('@fast');
        } finally {
          process.chdir(originalCwd);
        }
      };
      fs.writeFileSync(path.join(branchDir, 'config.json'), JSON.stringify({ models: { '@fast': 'main-model' } }));
      fs.writeFileSync(path.join(sharedDir, 'config.json'), JSON.stringify({ models: { '@fast': 'shared-model' } }));
      assert.strictEqual(readFastModel(), 'main-model');

      // Branch-scoped config + .env win; decoys in the shared root must be ignored.
      fs.writeFileSync(
        path.join(branchDir, 'rules.config.json'),
        JSON.stringify({ includeKeys: ['decisions.database'] }, null, 2),
        'utf8'
      );
      fs.writeFileSync(path.join(branchDir, '.env'), 'DEEPSEEK_API_KEY=branch-key\n', 'utf8');
      fs.writeFileSync(
        path.join(sharedDir, 'rules.config.json'),
        JSON.stringify({ includeKeys: ['decisions.customApi'] }, null, 2),
        'utf8'
      );
      fs.writeFileSync(path.join(sharedDir, '.env'), 'DEEPSEEK_API_KEY=root-key\n', 'utf8');

      assert.strictEqual(
        getRulesConfigPath(scopedDir),
        path.join(branchDir, 'rules.config.json'),
        'rules config path must resolve inside the branch-scoped storage dir'
      );
      assert.strictEqual(
        loadDotEnv(scopedDir).DEEPSEEK_API_KEY,
        'branch-key',
        '.env must be read from the branch-scoped dir, not the shared root'
      );
      assert.strictEqual(
        resolveProviderConfig({ provider: 'deepseek', cwd: scopedDir }).apiKey,
        'branch-key',
        'provider config must use the branch-scoped .env'
      );

      await runRulesExport(scopedDir);
      const claude = fs.readFileSync(path.join(scopedDir, 'CLAUDE.md'), 'utf8');
      assert(claude.includes('PostgreSQL with Prisma'), 'branch-scoped rules config must filter the export');
      assert(!claude.includes('Custom API decision'), 'shared-root rules config must not leak into a scoped export');
      assert(!claude.includes('Next.js 14'), 'decisions outside the branch includeKeys must be omitted');

      // A different branch starts with no rules config or .env of its own.
      execSync('git checkout -b feature/auth', { cwd: scopedDir, stdio: 'ignore' });
      assert.strictEqual(
        getRulesConfigPath(scopedDir),
        path.join(scopedDir, '.buildwithai', 'branches', 'feature-auth', 'rules.config.json'),
        'branch switch must move the rules config path'
      );
      assert.deepStrictEqual(loadDotEnv(scopedDir), {}, 'a new branch must not inherit another branch .env');
      assert.strictEqual(readFastModel(), DEFAULT_MODEL_MAPPINGS['@fast']);
      execSync('git checkout main', { cwd: scopedDir, stdio: 'ignore' });

      // Scoping off: all settings resolve back to the shared root.
      delete process.env.BUILD_WITH_AI_BRANCH_SCOPED;
      assert.strictEqual(readFastModel(), 'shared-model');
      assert.strictEqual(
        getRulesConfigPath(scopedDir),
        path.join(sharedDir, 'rules.config.json'),
        'rules config path must fall back to the shared root when scoping is off'
      );
      assert.strictEqual(
        loadDotEnv(scopedDir).DEEPSEEK_API_KEY,
        'root-key',
        '.env must fall back to the shared root when scoping is off'
      );

      console.log('  ✔ branch-scoped storage isolates rules config and AI .env per branch (#257).');
    } finally {
      if (previousEnv === undefined) {
        delete process.env.BUILD_WITH_AI_BRANCH_SCOPED;
      } else {
        process.env.BUILD_WITH_AI_BRANCH_SCOPED = previousEnv;
      }
      if (previousDeepseekKey === undefined) delete process.env.DEEPSEEK_API_KEY;
      else process.env.DEEPSEEK_API_KEY = previousDeepseekKey;
      fs.rmSync(scopedDir, { recursive: true, force: true });
    }
  }

  // Test 14: safePrompt cancels cleanly with exit status 130 on Ctrl+C
  console.log('\\n Test 14: safePrompt Ctrl+C handling');
  const safePromptDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buildwithai-safeprompt-'));
  try {
    // Spawns a child process so safePrompt's process.exit(130) does not kill
    // this test runner. The child monkey-patches inquirer.prompt to simulate
    // the requested outcome, then calls safePrompt once.
    const runnerScript = path.join(safePromptDir, 'run-safe-prompt.js');
    fs.writeFileSync(
      runnerScript,
      [
        'const { safePrompt } = require(' + JSON.stringify(path.join(__dirname, '..', 'lib', 'ui.js')) + ');',
        'const inquirer = require(' +
          JSON.stringify(require.resolve('inquirer', { paths: [path.join(__dirname, '..')] })) +
          ');',
        'const mode = process.argv[2];',
        "if (mode === 'exit-prompt-error') {",
        "  const err = new Error('User force closed the prompt with 0 null');",
        "  err.name = 'ExitPromptError';",
        '  inquirer.prompt = async () => { throw err; };',
        "} else if (mode === 'force-closed') {",
        "  inquirer.prompt = async () => { throw new Error('User force closed the prompt'); };",
        "} else if (mode === 'other-error') {",
        "  inquirer.prompt = async () => { throw new Error('network exploded'); };",
        '} else {',
        "  inquirer.prompt = async () => ({ answer: 'yes' });",
        '}',
        "safePrompt([{ type: 'input', name: 'answer', message: 'q?' }])",
        "  .then((answers) => { console.log('RESOLVED:' + JSON.stringify(answers)); })",
        "  .catch((err) => { console.error('REJECTED:' + err.message); process.exit(1); });",
        ''
      ].join('\n'),
      'utf8'
    );
    const runMode = (mode) => spawnSync(process.execPath, [runnerScript, mode], { encoding: 'utf8' });

    // Ctrl+C via ExitPromptError (inquirer v9+) -> clean exit 130
    const exitPrompt = runMode('exit-prompt-error');
    assert.strictEqual(exitPrompt.status, 130, 'ExitPromptError must exit with status 130');
    assert(
      exitPrompt.stdout.includes('Operation cancelled.'),
      'Cancellation must print a friendly message instead of a stack trace'
    );

    // Ctrl+C via "force closed" (inquirer v8) -> clean exit 130
    const forceClosed = runMode('force-closed');
    assert.strictEqual(forceClosed.status, 130, '"force closed" cancellation must exit with status 130');

    // Any other error is re-thrown, never swallowed into exit 130
    const otherError = runMode('other-error');
    assert.strictEqual(otherError.status, 1, 'Non-cancellation errors must not exit with 130');
    assert(
      otherError.stderr.includes('REJECTED:network exploded'),
      'Non-cancellation errors must be re-thrown unchanged'
    );

    // Normal answers resolve through unchanged
    const success = runMode('success');
    assert.strictEqual(success.status, 0, 'Successful prompts must resolve normally');
    assert(
      success.stdout.includes('RESOLVED:{"answer":"yes"}'),
      'safePrompt must return the prompt answers on success'
    );
    console.log('  ✔ safePrompt exits 130 on Ctrl+C and passes through other outcomes.');
  } finally {
    fs.rmSync(safePromptDir, { recursive: true, force: true });
  }

  // Registry search: keyword filtering
  console.log('\n▶ Test: Registry keyword filtering');
  const sampleRegistry = [
    { id: 'react-app', title: 'React App', description: 'Build a frontend' },
    { id: 'express-api', title: 'Express API', description: 'REST API with Node' }
  ];
  assert.strictEqual(filterTemplates(sampleRegistry, 'react').length, 1, 'Keyword must match by id or title');
  assert.strictEqual(
    filterTemplates(sampleRegistry, 'REST').length,
    1,
    'Matching must ignore case and use description'
  );
  assert.strictEqual(filterTemplates(sampleRegistry, 'zzzz').length, 0, 'Unknown keyword must return no templates');
  assert.strictEqual(filterTemplates(sampleRegistry).length, 2, 'Missing keyword must return every template');
  console.log('  ✔ Keyword filtering verified.');

  // Registry search: fetch success, 404, offline and timeout (mock fetch, no network needed)
  console.log('\n▶ Test: Registry fetch error handling');
  const okData = await fetchRegistry({
    fetchImpl: async () => ({ ok: true, json: async () => sampleRegistry })
  });
  assert.strictEqual(okData.length, 2, 'Successful fetch must return the registry entries');

  // Malformed/null payloads must resolve to [] instead of throwing (#146)
  for (const payload of [null, 'not-json', 42, {}, { templates: null }, { templates: 'x' }]) {
    const result = await fetchRegistry({
      fetchImpl: async () => ({ ok: true, json: async () => payload })
    });
    assert.deepStrictEqual(result, [], `Payload ${JSON.stringify(payload)} must resolve to []`);
  }
  const wrapped = await fetchRegistry({
    fetchImpl: async () => ({ ok: true, json: async () => ({ templates: sampleRegistry }) })
  });
  assert.strictEqual(wrapped.length, 2, '{ templates: [...] } payload must return the templates');
  console.log('  ✔ Registry fetch tolerates null and malformed payloads.');

  await assert.rejects(
    fetchRegistry({ fetchImpl: async () => ({ ok: false, status: 404 }) }),
    (err) => err.status === 404,
    'A 404 response must reject with err.status 404'
  );

  await assert.rejects(
    fetchRegistry({
      fetchImpl: async () => {
        throw new TypeError('fetch failed');
      }
    }),
    (err) => err.name === 'TypeError' && err.status === undefined,
    'A network failure must reject without a status'
  );

  await assert.rejects(
    fetchRegistry({
      timeoutMs: 20,
      fetchImpl: (url, { signal }) =>
        new Promise((resolve, reject) => {
          signal.addEventListener('abort', () => {
            const abortErr = new Error('aborted');
            abortErr.name = 'AbortError';
            reject(abortErr);
          });
        })
    }),
    (err) => err.name === 'AbortError',
    'A stalled request must abort after the timeout'
  );
  console.log('  ✔ Registry fetch handles success, 404, offline, and timeout.');

  // Test: MCP stdio server (#110)
  console.log('\n▶ Test: MCP stdio server');
  const { runMcpServer, handleRequest, TOOL_DEFINITIONS, PROTOCOL_VERSION } = require('../lib/mcp');
  const { PassThrough } = require('stream');

  assert.strictEqual(TOOL_DEFINITIONS.length, 7, 'MCP server must expose exactly 7 tools');
  assert.deepStrictEqual(TOOL_DEFINITIONS.map((t) => t.name).sort(), [
    'complete_step',
    'export_rules',
    'get_active_prompt',
    'get_context',
    'get_workflow_status',
    'init_project',
    'undo_step'
  ]);
  for (const tool of TOOL_DEFINITIONS) {
    assert.strictEqual(typeof tool.description, 'string');
    assert.strictEqual(tool.inputSchema.type, 'object');
  }

  const mcpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buildwithai-mcp-'));
  try {
    initState(
      {
        projectName: 'MCP Demo',
        templateId: 'web-app',
        templateTitle: 'Full-Stack Web Application',
        experienceLevel: 'Beginner',
        projectIdea: 'A demo project.',
        totalSteps: 6
      },
      mcpDir
    );

    // Unit: initialize handshake
    const initRes = handleRequest(
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: PROTOCOL_VERSION } },
      mcpDir
    );
    assert.strictEqual(initRes.result.protocolVersion, PROTOCOL_VERSION);
    assert.deepStrictEqual(initRes.result.capabilities, { tools: {}, prompts: {}, resources: {} });
    assert.strictEqual(initRes.result.serverInfo.name, 'build-with-ai');

    // Unit: notifications produce no response
    assert.strictEqual(handleRequest({ jsonrpc: '2.0', method: 'notifications/initialized' }, mcpDir), null);

    // Unit: unknown method -> Method not found
    const unknownMethod = handleRequest({ jsonrpc: '2.0', id: 9, method: 'nope' }, mcpDir);
    assert.strictEqual(unknownMethod.error.code, -32601);

    // Unit: invalid request shape
    const invalidReq = handleRequest([1, 2, 3], mcpDir);
    assert.strictEqual(invalidReq.error.code, -32600);

    // Unit: tools/call without an initialized project
    const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buildwithai-mcp-empty-'));
    try {
      const uninit = handleRequest(
        { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_workflow_status', arguments: {} } },
        emptyDir
      );
      assert.strictEqual(uninit.result.isError, true);
      assert(uninit.result.content[0].text.includes('npx build-with-ai init'));

      // Prompts and resources without an initialized project (#198)
      const uninitPrompts = handleRequest({ jsonrpc: '2.0', id: 2, method: 'prompts/list' }, emptyDir);
      assert.deepStrictEqual(uninitPrompts.result.prompts, [], 'No project means no prompts');
      const uninitPromptGet = handleRequest(
        { jsonrpc: '2.0', id: 3, method: 'prompts/get', params: { name: 'build-with-ai' } },
        emptyDir
      );
      assert.strictEqual(uninitPromptGet.error.code, -32602);
      assert(uninitPromptGet.error.message.includes('npx build-with-ai init'));
      const uninitResources = handleRequest({ jsonrpc: '2.0', id: 4, method: 'resources/list' }, emptyDir);
      assert.deepStrictEqual(uninitResources.result.resources, [], 'No project means no resources');
      const uninitRead = handleRequest(
        { jsonrpc: '2.0', id: 5, method: 'resources/read', params: { uri: 'buildwithai://context' } },
        emptyDir
      );
      assert.strictEqual(uninitRead.error.code, -32002);
      assert(uninitRead.error.message.includes('npx build-with-ai init'));
    } finally {
      fs.rmSync(emptyDir, { recursive: true, force: true });
    }

    // Unit: MCP Prompts (#198)
    const mcpTemplateSteps = getTemplate('web-app', mcpDir).steps;
    const promptList = handleRequest({ jsonrpc: '2.0', id: 10, method: 'prompts/list' }, mcpDir);
    const promptNames = promptList.result.prompts.map((p) => p.name);
    assert.strictEqual(promptNames.length, mcpTemplateSteps.length + 1, 'One prompt per step plus build-with-ai');
    assert.strictEqual(promptNames[0], 'build-with-ai');
    assert.strictEqual(promptNames[1], 'step-1');
    assert.strictEqual(promptNames[promptNames.length - 1], `step-${mcpTemplateSteps.length}`);
    for (const prompt of promptList.result.prompts) {
      assert.strictEqual(typeof prompt.description, 'string');
    }
    assert(promptList.result.prompts[1].description.includes(mcpTemplateSteps[0].title));

    const currentPrompt = handleRequest(
      { jsonrpc: '2.0', id: 11, method: 'prompts/get', params: { name: 'build-with-ai' } },
      mcpDir
    );
    assert.strictEqual(currentPrompt.result.messages.length, 1);
    assert.strictEqual(currentPrompt.result.messages[0].role, 'user');
    assert.strictEqual(currentPrompt.result.messages[0].content.type, 'text');
    assert(currentPrompt.result.messages[0].content.text.includes('MCP Demo'), 'Prompt must be interpolated');
    assert(currentPrompt.result.description.startsWith('Step 1:'));

    const stepTwoPrompt = handleRequest(
      { jsonrpc: '2.0', id: 12, method: 'prompts/get', params: { name: 'step-2' } },
      mcpDir
    );
    assert(stepTwoPrompt.result.description.includes(mcpTemplateSteps[1].title));
    assert(stepTwoPrompt.result.messages[0].content.text.length > 0);

    for (const badName of ['step-0', `step-${mcpTemplateSteps.length + 1}`, 'step-1.5', 'step-abc', 'nope']) {
      const bad = handleRequest({ jsonrpc: '2.0', id: 13, method: 'prompts/get', params: { name: badName } }, mcpDir);
      assert.strictEqual(bad.error.code, -32602, `Prompt "${badName}" must be rejected as invalid params`);
    }
    const missingName = handleRequest({ jsonrpc: '2.0', id: 14, method: 'prompts/get', params: {} }, mcpDir);
    assert.strictEqual(missingName.error.code, -32602);

    // Unit: MCP Resources (#198)
    const resourceList = handleRequest({ jsonrpc: '2.0', id: 20, method: 'resources/list' }, mcpDir);
    assert.deepStrictEqual(
      resourceList.result.resources.map((r) => r.uri),
      ['buildwithai://context']
    );
    assert.strictEqual(resourceList.result.resources[0].mimeType, 'application/json');

    const contextBeforeRead = JSON.stringify(loadContext(mcpDir));
    const resourceRead = handleRequest(
      { jsonrpc: '2.0', id: 21, method: 'resources/read', params: { uri: 'buildwithai://context' } },
      mcpDir
    );
    assert.strictEqual(resourceRead.result.contents.length, 1);
    assert.strictEqual(resourceRead.result.contents[0].uri, 'buildwithai://context');
    assert.strictEqual(resourceRead.result.contents[0].mimeType, 'application/json');
    assert.deepStrictEqual(JSON.parse(resourceRead.result.contents[0].text), loadContext(mcpDir));
    assert.strictEqual(JSON.stringify(loadContext(mcpDir)), contextBeforeRead, 'Reading must not modify context');
    assert.strictEqual(loadState(mcpDir).currentStep, 1, 'Reading prompts/resources must not advance the workflow');

    const unknownResource = handleRequest(
      { jsonrpc: '2.0', id: 22, method: 'resources/read', params: { uri: 'buildwithai://nope' } },
      mcpDir
    );
    assert.strictEqual(unknownResource.error.code, -32002);
    const missingUri = handleRequest({ jsonrpc: '2.0', id: 23, method: 'resources/read', params: {} }, mcpDir);
    assert.strictEqual(missingUri.error.code, -32602);
    console.log('  ✔ MCP prompts/list, prompts/get, resources/list and resources/read return spec-shaped results.');

    // End-to-end over stdio streams: full MCP session
    const input = new PassThrough();
    const output = new PassThrough();
    let outBuffer = '';
    output.on('data', (chunk) => {
      outBuffer += chunk.toString();
    });
    const serverDone = runMcpServer({ stdin: input, stdout: output, cwd: mcpDir });

    const session = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: PROTOCOL_VERSION } },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_workflow_status', arguments: {} } },
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'get_active_prompt', arguments: {} } },
      {
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: {
          name: 'complete_step',
          arguments: { decisions: { 'decisions.database': 'PostgreSQL' }, response: '# Step 1 done' }
        }
      },
      { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'get_workflow_status', arguments: {} } },
      {
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: { name: 'get_context', arguments: { key: 'decisions.database' } }
      },
      { jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'unknown_tool', arguments: {} } },
      { jsonrpc: '2.0', id: 9, method: 'prompts/get', params: { name: 'build-with-ai' } },
      { jsonrpc: '2.0', id: 10, method: 'resources/read', params: { uri: 'buildwithai://context' } }
    ];
    for (const message of session) {
      input.write(`${JSON.stringify(message)}\n`);
    }
    input.write('this is not json\n');
    input.end();
    await serverDone;

    const responses = outBuffer
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    // 10 request responses + 1 parse-error response; the notification gets none.
    assert.strictEqual(responses.length, 11, 'Every request except notifications must get exactly one response');
    const byId = Object.fromEntries(responses.filter((r) => r.id !== null).map((r) => [r.id, r]));

    assert.strictEqual(byId[1].result.serverInfo.name, 'build-with-ai');
    assert.strictEqual(byId[2].result.tools.length, 7);

    const statusBefore = JSON.parse(byId[3].result.content[0].text);
    assert.strictEqual(statusBefore.currentStep, 1);
    assert.strictEqual(statusBefore.progressPercent, 0);
    assert.deepStrictEqual(statusBefore.decisions, {});

    const promptRes = JSON.parse(byId[4].result.content[0].text);
    assert.strictEqual(promptRes.step, 1);
    assert(promptRes.prompt.includes('MCP Demo'), 'Active prompt must be interpolated');
    assert(Array.isArray(promptRes.targetFiles));

    const completed = JSON.parse(byId[5].result.content[0].text);
    assert.strictEqual(completed.completedStep, 1);
    assert.strictEqual(completed.advancedToStep, 2);
    assert.deepStrictEqual(completed.recordedDecisions, ['decisions.database']);
    assert(completed.historyPath.includes('step-01.md'));

    const statusAfter = JSON.parse(byId[6].result.content[0].text);
    assert.strictEqual(statusAfter.currentStep, 2, 'complete_step must advance the workflow');
    assert.deepStrictEqual(statusAfter.completedSteps, [1]);
    assert.deepStrictEqual(statusAfter.decisions, { database: 'PostgreSQL' });

    assert.strictEqual(byId[7].result.content[0].text, 'PostgreSQL', 'get_context key lookup works');
    assert.strictEqual(byId[8].result.isError, true, 'Unknown tool must return isError');

    // The current-step prompt follows the workflow, and the context resource
    // reflects decisions recorded through complete_step (#198).
    assert(byId[9].result.description.startsWith('Step 2:'), 'build-with-ai prompt must track the current step');
    assert.strictEqual(
      JSON.parse(byId[10].result.contents[0].text).decisions.database,
      'PostgreSQL',
      'Context resource must include decisions recorded via complete_step'
    );

    const parseError = responses.find((r) => r.id === null);
    assert.strictEqual(parseError.error.code, -32700, 'Malformed JSON must return a Parse error');

    // State on disk reflects the tool-driven progression
    assert.strictEqual(loadState(mcpDir).currentStep, 2);
    assert.strictEqual(loadContext(mcpDir).decisions.database, 'PostgreSQL');
    assert(
      fs.readFileSync(path.join(mcpDir, '.buildwithai', 'history', 'step-01.md'), 'utf8').includes('# Step 1 done')
    );
    console.log('  ✔ MCP stdio server handles a full session: initialize, tools, state progression.');
  } finally {
    fs.rmSync(mcpDir, { recursive: true, force: true });
  }

  // Test: MCP complete_step snapshots the step for undo (#136)
  console.log('\n▶ Test: MCP complete_step creates an undo snapshot');
  const mcpUndoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buildwithai-mcp-undo-'));
  try {
    initState(
      {
        projectName: 'MCP Undo Demo',
        templateId: 'web-app',
        templateTitle: 'Full-Stack Web Application',
        experienceLevel: 'Beginner',
        projectIdea: 'A demo project.',
        totalSteps: 4
      },
      mcpUndoDir
    );
    saveContext({ project: { name: 'MCP Undo Demo' }, decisions: { database: 'SQLite' } }, mcpUndoDir);

    const doneRes = handleRequest(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'complete_step', arguments: { decisions: { 'decisions.auth': 'JWT' } } }
      },
      mcpUndoDir
    );
    const done = JSON.parse(doneRes.result.content[0].text);
    assert.strictEqual(done.completedStep, 1);
    assert.strictEqual(loadState(mcpUndoDir).currentStep, 2);

    assert.strictEqual(
      fs.existsSync(path.join(mcpUndoDir, '.buildwithai', 'snapshots', 'step-01.json')),
      true,
      'MCP complete_step must create a snapshot in .buildwithai/snapshots/'
    );

    const undone = undoLastStep(mcpUndoDir);
    assert.strictEqual(undone.step, 1, 'undo must target the MCP-completed step');
    const restored = loadState(mcpUndoDir);
    assert.strictEqual(restored.currentStep, 1, 'step counter must roll back to 1');
    assert.deepStrictEqual(restored.completedSteps, [], 'completed step must be rolled back');
    assert.strictEqual(
      loadContext(mcpUndoDir).decisions.database,
      'SQLite',
      'pre-step context decisions must be restored'
    );
    console.log('  ✔ MCP complete_step snapshots the step and undoLastStep() rolls it back.');
  } finally {
    fs.rmSync(mcpUndoDir, { recursive: true, force: true });
  }

  // Test: MCP complete_step does not leave a snapshot behind when the step is
  // rejected (#174). A stale snapshot lets a later `undo` roll back a step
  // that never completed.
  console.log('\n▶ Test: MCP complete_step drops the snapshot on validation failure');
  const mcpRejectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buildwithai-mcp-reject-'));
  try {
    initState(
      {
        projectName: 'MCP Reject Demo',
        templateId: 'web-app',
        templateTitle: 'Full-Stack Web Application',
        experienceLevel: 'Beginner',
        projectIdea: 'A demo project.',
        totalSteps: 4
      },
      mcpRejectDir
    );
    const rejectSnapshotPath = path.join(mcpRejectDir, '.buildwithai', 'snapshots', 'step-01.json');

    const emptyKey = handleRequest(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'complete_step', arguments: { decisions: { '   ': 'x' } } }
      },
      mcpRejectDir
    );
    assert.strictEqual(emptyKey.result.isError, true, 'blank decision keys must be rejected');
    assert.strictEqual(
      fs.existsSync(rejectSnapshotPath),
      false,
      'a rejected complete_step must not leave a pending snapshot behind'
    );
    assert.strictEqual(loadState(mcpRejectDir).currentStep, 1, 'a rejected complete_step must not advance');

    const reservedKey = handleRequest(
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'complete_step', arguments: { decisions: { '__proto__.polluted': true } } }
      },
      mcpRejectDir
    );
    assert.strictEqual(reservedKey.result.isError, true, 'reserved path segments must be rejected');
    assert.strictEqual(
      fs.existsSync(rejectSnapshotPath),
      false,
      'no snapshot may survive a second rejected complete_step'
    );

    const accepted = JSON.parse(
      handleRequest(
        {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: { name: 'complete_step', arguments: { decisions: { 'decisions.database': 'SQLite' } } }
        },
        mcpRejectDir
      ).result.content[0].text
    );
    assert.strictEqual(accepted.completedStep, 1, 'a valid retry after rejections must still complete the step');
    assert.strictEqual(
      fs.existsSync(rejectSnapshotPath),
      true,
      'the step that really completes must keep its undo snapshot'
    );
    console.log('  ✔ MCP complete_step removes the pending snapshot when validation rejects the step.');
  } finally {
    fs.rmSync(mcpRejectDir, { recursive: true, force: true });
  }

  // Test: BYOK autonomous engine (#108)
  console.log('\n▶ Test: BYOK autonomous engine');
  const {
    PROVIDERS,
    resolveProviderConfig,
    chatCompletion,
    runArchitectCoderPipeline,
    parseFileBlocks,
    findTruncatedFileBlocks,
    validateBlockContent,
    parseDecisionsBlock: parseAiDecisions,
    extractJson,
    resolveTargetPath,
    writeFileBlocks,
    renderDiff,
    buildRunSystemPrompt,
    loadDotEnv
  } = require('../lib/aiClient');

  console.log('\n▶ Test: Multi-agent pipeline');

  // Parser tests: extractJson markdown code-fence stripping (#253)
  assert.deepStrictEqual(extractJson('{"approved": true}'), { approved: true });
  assert.deepStrictEqual(extractJson('```json\n{"approved": true}\n```'), { approved: true });
  assert.deepStrictEqual(extractJson('```\n{"approved": true}\n```'), { approved: true });
  assert.deepStrictEqual(extractJson('```JSON\n{"approved": true}\n```'), { approved: true });
  assert.deepStrictEqual(extractJson('  \n\t ```json\n{"approved": true}\n``` \n '), { approved: true });
  assert.deepStrictEqual(extractJson('```json\r\n{\r\n  "approved": true\r\n}\r\n```'), { approved: true });
  assert.deepStrictEqual(extractJson('{"plan": "Use ```markdown``` for documentation"}'), {
    plan: 'Use ```markdown``` for documentation'
  });
  assert.deepStrictEqual(extractJson('```json\n{"plan": "Use ```markdown``` for documentation"}\n```'), {
    plan: 'Use ```markdown``` for documentation'
  });
  assert.throws(() => extractJson(''), /Unexpected end of JSON input|Unexpected token/);
  assert.throws(() => extractJson('   \r\n  '), /Unexpected end of JSON input|Unexpected token/);
  assert.throws(
    () => extractJson('```json\n{ invalid json }\n```'),
    (error) => error instanceof SyntaxError
  );
  assert.throws(
    () => extractJson(null),
    (error) => error instanceof TypeError
  );
  assert.throws(
    () => extractJson(undefined),
    (error) => error instanceof TypeError
  );
  assert.throws(
    () => extractJson(123),
    (error) => error instanceof TypeError
  );
  assert.deepStrictEqual(
    extractJson('Here is the architecture plan:\n```json\n{"approved": true}\n```\nHope that helps!'),
    { approved: true }
  );
  assert.throws(
    () => extractJson('Option 1:\n```json\n{"approved": false}\n```\nOption 2:\n```json\n{"approved": true}\n```'),
    /Multiple candidate JSON code blocks/
  );
  assert.throws(() => extractJson('```js\n{"approved": true}\n```'), /Unexpected end of JSON input|Unexpected token/);
  assert.deepStrictEqual(extractJson('Notes:\n```text\nnot json\n```\nResult:\n```\n{"approved": true}\n```'), {
    approved: true
  });
  assert.deepStrictEqual(
    extractJson('Execute command:\n```bash\nnpm test\n```\nResult:\n```json\n{"approved": true}\n```'),
    { approved: true }
  );
  assert.throws(
    () => extractJson('```json\n{"approved": true}\n```\nUnfinished:\n```json\n{"approved": false}'),
    /Unclosed markdown code fence/
  );
  assert.throws(() => extractJson('```json\n{"approved": true}'), /Unclosed markdown code fence/);
  console.log('  ✔ extractJson parses plain, fenced, CRLF and backtick-containing JSON, and rejects invalid inputs.');

  const pipelineProviderConfig = resolveProviderConfig({
    provider: 'openai',
    apiKey: 'test-key'
  });

  const pipelineTarget = `pipeline-test-${process.pid}.js`;
  const architectureResponse = JSON.stringify({
    contextValid: true,
    contextErrors: [],
    dataContracts: [{ name: 'Example', fields: [] }],
    targetFiles: [pipelineTarget],
    implementationPlan: ['Create the example file']
  });

  const coderResponse = [`\`\`\`${pipelineTarget}`, "console.log('pipeline test');", '```'].join('\n');

  const createPipelineFetch = (responses) => {
    let callIndex = 0;

    return async () => {
      const content = responses[callIndex++];

      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            choices: [{ message: { content } }]
          })
      };
    };
  };

  const pipelineArgs = {
    providerConfig: pipelineProviderConfig,
    resolvedPrompt: 'Create a simple example JavaScript file.',
    stepNum: 1,
    totalSteps: 1,
    targetFiles: [pipelineTarget],
    context: {}
  };

  const successfulPipeline = await runArchitectCoderPipeline({
    ...pipelineArgs,
    fetchImpl: createPipelineFetch([
      architectureResponse,
      coderResponse,
      JSON.stringify({ approved: true, issues: [] })
    ])
  });

  assert.strictEqual(successfulPipeline.review.approved, true);
  assert.strictEqual(successfulPipeline.coderResponse, coderResponse);
  assert.strictEqual(fs.existsSync(path.join(process.cwd(), pipelineTarget)), false);
  console.log('  ✔ Architect → Coder → Reviewer succeeds without writing files.');

  const fencedArchitectureResponse = `\`\`\`json\n${architectureResponse}\n\`\`\``;
  const fencedReviewerResponse = `\`\`\`json\n${JSON.stringify({ approved: true, issues: [] })}\n\`\`\``;

  const fencedPipeline = await runArchitectCoderPipeline({
    ...pipelineArgs,
    fetchImpl: createPipelineFetch([fencedArchitectureResponse, coderResponse, fencedReviewerResponse])
  });

  assert.strictEqual(fencedPipeline.review.approved, true);
  assert.strictEqual(fencedPipeline.coderResponse, coderResponse);
  console.log('  ✔ Architect and Reviewer responses with markdown code fences parse cleanly.');

  const plainFencedPipeline = await runArchitectCoderPipeline({
    ...pipelineArgs,
    fetchImpl: createPipelineFetch([
      `\`\`\`\r\n${architectureResponse}\r\n\`\`\``,
      coderResponse,
      `\`\`\`\r\n${JSON.stringify({ approved: true, issues: [] })}\r\n\`\`\``
    ])
  });

  assert.strictEqual(plainFencedPipeline.review.approved, true);
  assert.strictEqual(plainFencedPipeline.coderResponse, coderResponse);

  await assert.rejects(
    runArchitectCoderPipeline({
      ...pipelineArgs,
      fetchImpl: createPipelineFetch([
        architectureResponse,
        coderResponse,
        JSON.stringify({
          approved: false,
          issues: ['Exposed secret detected']
        })
      ])
    }),
    /Reviewer rejected/
  );

  assert.strictEqual(fs.existsSync(path.join(process.cwd(), pipelineTarget)), false);
  console.log('  ✔ Reviewer rejection prevents successful pipeline completion.');

  await assert.rejects(
    runArchitectCoderPipeline({
      ...pipelineArgs,
      fetchImpl: createPipelineFetch(['Invalid JSON'])
    }),
    /Architect output is invalid JSON/
  );

  await assert.rejects(
    runArchitectCoderPipeline({
      ...pipelineArgs,
      fetchImpl: createPipelineFetch([architectureResponse, coderResponse, '```json\n{ not valid reviewer json }\n```'])
    }),
    /Reviewer output is invalid JSON/
  );

  await assert.rejects(
    runArchitectCoderPipeline({
      ...pipelineArgs,
      fetchImpl: createPipelineFetch([
        'Option 1:\n```json\n{"contextValid": true}\n```\nOption 2:\n```json\n{"contextValid": true}\n```'
      ])
    }),
    /Multiple candidate JSON code blocks/
  );

  let invalidContextFetchCalled = false;

  await assert.rejects(
    runArchitectCoderPipeline({
      ...pipelineArgs,
      context: { project: null },
      fetchImpl: async () => {
        invalidContextFetchCalled = true;
        throw new Error('AI provider should not be called');
      }
    }),
    /Invalid context\.json: project must be an object/
  );

  assert.strictEqual(invalidContextFetchCalled, false);
  console.log('  ✔ Invalid context is rejected before AI execution.');
  console.log('  ✔ Invalid Architect output is rejected.');

  let unsafePathFetchCalled = false;

  await assert.rejects(
    runArchitectCoderPipeline({
      ...pipelineArgs,
      targetFiles: ['../outside.js'],
      fetchImpl: async () => {
        unsafePathFetchCalled = true;
        throw new Error('AI provider should not be called');
      }
    }),
    /Unsafe declared target file/
  );

  assert.strictEqual(unsafePathFetchCalled, false);
  console.log('  ✔ Unsafe target paths are rejected before AI execution.');

  assert.deepStrictEqual(
    Object.keys(PROVIDERS).sort(),
    ['anthropic', 'deepseek', 'gemini', 'groq', 'jev', 'ollama', 'openai', 'together'],
    'All eight providers must be registered'
  );

  assert.strictEqual(
    PROVIDERS.groq.defaultBaseUrl,
    'https://api.groq.com/openai/v1',
    'Groq must use the OpenAI-compatible API endpoint'
  );
  assert.strictEqual(PROVIDERS.ollama.needsKey, false, 'Ollama must not require a key');
  assert.strictEqual(PROVIDERS.openai.needsKey, true, 'OpenAI must require a key');

  // Key resolution order: --api-key flag > env var > .buildwithai/.env
  const savedEnv = {};
  for (const key of [
    'OPENAI_API_KEY',
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_MODEL',
    'GEMINI_API_KEY',
    'GEMINI_MODEL',
    'DEEPSEEK_API_KEY',
    'BUILD_WITH_AI_PROVIDER'
  ]) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  try {
    const defaults = resolveProviderConfig({});
    assert.strictEqual(defaults.provider, 'openai', 'Default provider must be openai');
    assert.strictEqual(defaults.baseUrl, 'https://api.openai.com/v1');
    assert.strictEqual(defaults.model, 'gpt-6-luna');
    assert.strictEqual(defaults.apiKey, null, 'No key configured → null');

    process.env.ANTHROPIC_API_KEY = 'env-key';
    const fromFlag = resolveProviderConfig({
      provider: 'anthropic',
      apiKey: 'flag-key',
      model: 'custom-model',
      baseUrl: 'https://custom.example/v1'
    });
    assert.strictEqual(fromFlag.apiKey, 'flag-key', 'Flag must beat env var');
    assert.strictEqual(fromFlag.model, 'custom-model');
    assert.strictEqual(fromFlag.baseUrl, 'https://custom.example/v1');
    assert.strictEqual(fromFlag.kind, 'anthropic');

    const fromEnv = resolveProviderConfig({ provider: 'anthropic' });
    assert.strictEqual(fromEnv.apiKey, 'env-key', 'Env var must be picked up');
    assert.strictEqual(fromEnv.model, 'claude-sonnet-5-5');

    const geminiDefault = resolveProviderConfig({ provider: 'gemini' });
    assert.strictEqual(geminiDefault.model, 'gemini-4-hydrogen', 'Gemini must default to a supported model');
    const geminiFromFlag = resolveProviderConfig({ provider: 'gemini', model: 'custom-gemini-model' });
    assert.strictEqual(geminiFromFlag.model, 'custom-gemini-model', 'Explicit Gemini model must take precedence');

    const dotenvDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buildwithai-dotenv-'));
    try {
      fs.mkdirSync(path.join(dotenvDir, '.buildwithai'), { recursive: true });
      fs.writeFileSync(
        path.join(dotenvDir, '.buildwithai', '.env'),
        '# comment line\nDEEPSEEK_API_KEY="dotenv-key"\n\nMALFORMED\n'
      );
      const fromDotenv = resolveProviderConfig({ provider: 'deepseek', cwd: dotenvDir });
      assert.strictEqual(fromDotenv.apiKey, 'dotenv-key', '.env value must be picked up (quotes stripped)');
      assert.deepStrictEqual(loadDotEnv(dotenvDir).DEEPSEEK_API_KEY, 'dotenv-key');
    } finally {
      fs.rmSync(dotenvDir, { recursive: true, force: true });
    }
    assert.deepStrictEqual(loadDotEnv('/nonexistent-dir-xyz'), {}, 'Missing .env must yield {}');

    assert.throws(() => resolveProviderConfig({ provider: 'nope' }), /Unknown provider/, 'Unknown provider must throw');
    assert.throws(
      () => resolveProviderConfig({ provider: 'jev' }),
      /needs a base URL/,
      'JEV without JEV_BASE_URL must throw'
    );
    process.env.JEV_BASE_URL = 'https://jev.example/api';
    try {
      const jev = resolveProviderConfig({ provider: 'jev', apiKey: 'k' });
      assert.strictEqual(jev.baseUrl, 'https://jev.example/api');
      assert.strictEqual(jev.kind, 'openai', 'JEV uses the OpenAI-compatible protocol');
    } finally {
      delete process.env.JEV_BASE_URL;
    }
  } finally {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  console.log('  ✔ Provider config resolves with flag > env > .env precedence.');

  // Context window override precedence (#215): flag > env > .buildwithai/.env
  const savedWindowEnv = process.env.OLLAMA_CONTEXT_WINDOW;
  delete process.env.OLLAMA_CONTEXT_WINDOW;
  const windowDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buildwithai-context-window-'));
  try {
    assert.strictEqual(resolveProviderConfig({ provider: 'ollama', cwd: windowDir }).contextWindow, null);

    fs.mkdirSync(path.join(windowDir, '.buildwithai'), { recursive: true });
    fs.writeFileSync(path.join(windowDir, '.buildwithai', '.env'), 'OLLAMA_CONTEXT_WINDOW=16384\n');
    assert.strictEqual(resolveProviderConfig({ provider: 'ollama', cwd: windowDir }).contextWindow, 16384);

    process.env.OLLAMA_CONTEXT_WINDOW = '32768';
    assert.strictEqual(
      resolveProviderConfig({ provider: 'ollama', cwd: windowDir }).contextWindow,
      32768,
      'Env var must beat .env'
    );
    assert.strictEqual(
      resolveProviderConfig({ provider: 'ollama', cwd: windowDir, contextWindow: '65536' }).contextWindow,
      65536,
      'Flag must beat env var'
    );
    assert.strictEqual(
      resolveProviderConfig({ provider: 'openai', cwd: windowDir }).contextWindow,
      null,
      'Overrides are scoped to their provider prefix'
    );

    for (const bad of ['0', '-5', '8k', '1.5', 'abc']) {
      assert.throws(
        () => resolveProviderConfig({ provider: 'ollama', cwd: windowDir, contextWindow: bad }),
        /Invalid context window .* from --context-window/,
        `Rejects --context-window ${bad}`
      );
    }
    process.env.OLLAMA_CONTEXT_WINDOW = 'lots';
    assert.throws(
      () => resolveProviderConfig({ provider: 'ollama', cwd: windowDir }),
      /from OLLAMA_CONTEXT_WINDOW/,
      'Invalid env values name the variable'
    );
  } finally {
    if (savedWindowEnv === undefined) delete process.env.OLLAMA_CONTEXT_WINDOW;
    else process.env.OLLAMA_CONTEXT_WINDOW = savedWindowEnv;
    fs.rmSync(windowDir, { recursive: true, force: true });
  }
  console.log('  ✔ Context window overrides resolve with flag > env > .env precedence and reject bad values.');

  // Max output tokens override precedence (#329): option > env > .buildwithai/.env
  const savedMaxTokensEnv = process.env.ANTHROPIC_MAX_TOKENS;
  delete process.env.ANTHROPIC_MAX_TOKENS;
  const maxTokensDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buildwithai-max-tokens-'));
  try {
    assert.strictEqual(resolveProviderConfig({ provider: 'anthropic', cwd: maxTokensDir }).maxTokens, null);

    fs.mkdirSync(path.join(maxTokensDir, '.buildwithai'), { recursive: true });
    fs.writeFileSync(path.join(maxTokensDir, '.buildwithai', '.env'), 'ANTHROPIC_MAX_TOKENS=8192\n');
    assert.strictEqual(resolveProviderConfig({ provider: 'anthropic', cwd: maxTokensDir }).maxTokens, 8192);

    process.env.ANTHROPIC_MAX_TOKENS = '24576';
    assert.strictEqual(
      resolveProviderConfig({ provider: 'anthropic', cwd: maxTokensDir }).maxTokens,
      24576,
      'Env var must beat .env'
    );
    assert.strictEqual(
      resolveProviderConfig({ provider: 'anthropic', cwd: maxTokensDir, maxTokens: '32768' }).maxTokens,
      32768,
      'Explicit maxTokens option must beat env var'
    );
    assert.strictEqual(
      resolveProviderConfig({ provider: 'openai', cwd: maxTokensDir }).maxTokens,
      null,
      'maxTokens overrides are scoped to their provider prefix'
    );

    for (const bad of ['0', '-5', '8k', '1.5', 'abc']) {
      assert.throws(
        () => resolveProviderConfig({ provider: 'anthropic', cwd: maxTokensDir, maxTokens: bad }),
        (err) => err.code === 'INVALID_MAX_TOKENS' && /Invalid max tokens .* from maxTokens/.test(err.message),
        `Rejects maxTokens ${bad}`
      );
    }
    process.env.ANTHROPIC_MAX_TOKENS = 'lots';
    assert.throws(
      () => resolveProviderConfig({ provider: 'anthropic', cwd: maxTokensDir }),
      (err) => err.code === 'INVALID_MAX_TOKENS' && /from ANTHROPIC_MAX_TOKENS/.test(err.message),
      'Invalid env values name ANTHROPIC_MAX_TOKENS'
    );
  } finally {
    if (savedMaxTokensEnv === undefined) delete process.env.ANTHROPIC_MAX_TOKENS;
    else process.env.ANTHROPIC_MAX_TOKENS = savedMaxTokensEnv;
    fs.rmSync(maxTokensDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  }
  console.log('  ✔ Max tokens overrides resolve with option > env > .env precedence and reject bad values.');

  // chatCompletion: mocked network for every protocol (no real calls)
  const calls = [];
  const mockFetch =
    (responseBody, { ok = true, status = 200 } = {}) =>
    async (url, init) => {
      calls.push({ url, init });
      return {
        ok,
        status,
        text: async () => (typeof responseBody === 'string' ? responseBody : JSON.stringify(responseBody))
      };
    };
  const messages = [
    { role: 'system', content: 'Be terse.' },
    { role: 'user', content: 'Hello' }
  ];

  calls.length = 0;
  const openaiText = await chatCompletion(
    { kind: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-6-luna', apiKey: 'k' },
    messages,
    { fetchImpl: mockFetch({ choices: [{ message: { content: 'hi' } }] }) }
  );
  assert.strictEqual(openaiText, 'hi');
  assert.ok(calls[0].url.endsWith('/chat/completions'), 'OpenAI-compatible path');
  assert.strictEqual(calls[0].init.headers.authorization, 'Bearer k');
  assert.strictEqual(JSON.parse(calls[0].init.body).model, 'gpt-6-luna');
  assert.strictEqual(
    JSON.parse(calls[0].init.body).temperature,
    0.2,
    'Standard OpenAI models still send the default temperature'
  );

  for (const model of ['o1', 'o1-mini', 'o1-preview', 'o3-mini']) {
    calls.length = 0;
    await chatCompletion({ kind: 'openai', baseUrl: 'https://api.openai.com/v1', model, apiKey: 'k' }, messages, {
      fetchImpl: mockFetch({ choices: [{ message: { content: 'reasoned' } }] })
    });
    const reasoningBody = JSON.parse(calls[0].init.body);
    assert.strictEqual(reasoningBody.model, model);
    assert.ok(
      !Object.prototype.hasOwnProperty.call(reasoningBody, 'temperature'),
      `Reasoning model ${model} must not send temperature`
    );
  }

  calls.length = 0;
  await chatCompletion(
    { kind: 'openai', baseUrl: 'http://localhost:11434/v1', model: 'llama3.1', apiKey: null },
    messages,
    { fetchImpl: mockFetch({ choices: [{ message: { content: 'local hi' } }] }) }
  );
  assert.strictEqual(calls[0].init.headers.authorization, undefined, 'Ollama sends no auth header without a key');

  calls.length = 0;
  const anthropicText = await chatCompletion(
    { kind: 'anthropic', baseUrl: 'https://api.anthropic.com/v1', model: 'claude-sonnet-5-5', apiKey: 'ak' },
    messages,
    { fetchImpl: mockFetch({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'claude says hi' }] }) }
  );
  assert.strictEqual(anthropicText, 'claude says hi');
  assert.ok(calls[0].url.endsWith('/messages'), 'Anthropic path');
  assert.strictEqual(calls[0].init.headers['x-api-key'], 'ak');
  assert.strictEqual(calls[0].init.headers['anthropic-version'], '2023-06-01');
  const anthropicBody = JSON.parse(calls[0].init.body);
  assert.strictEqual(anthropicBody.system, 'Be terse.', 'System prompt must be extracted');
  assert.strictEqual(anthropicBody.messages.length, 1, 'Only non-system messages are sent');
  assert.strictEqual(anthropicBody.max_tokens, 16384, 'Anthropic default max_tokens must leave room for thinking');

  // Anthropic max_tokens override and stop_reason truncation detection (#329)
  calls.length = 0;
  await chatCompletion(
    {
      kind: 'anthropic',
      baseUrl: 'https://api.anthropic.com/v1',
      model: 'claude-sonnet-5-5',
      apiKey: 'ak',
      maxTokens: 32768
    },
    messages,
    { fetchImpl: mockFetch({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }] }) }
  );
  assert.strictEqual(JSON.parse(calls[0].init.body).max_tokens, 32768, 'Custom maxTokens must be forwarded');

  await assert.rejects(
    chatCompletion(
      { kind: 'anthropic', baseUrl: 'https://api.anthropic.com/v1', model: 'claude-sonnet-5-5', apiKey: 'ak' },
      messages,
      { fetchImpl: mockFetch({ stop_reason: 'max_tokens', content: [{ type: 'thinking', thinking: 'cut off' }] }) }
    ),
    /truncated at max_tokens/,
    'stop_reason: max_tokens with no text must report truncation instead of missing text'
  );

  await assert.rejects(
    chatCompletion(
      { kind: 'anthropic', baseUrl: 'https://api.anthropic.com/v1', model: 'claude-sonnet-5-5', apiKey: 'ak' },
      messages,
      { fetchImpl: mockFetch({ stop_reason: 'max_tokens', content: [{ type: 'text', text: 'partial reply' }] }) }
    ),
    /truncated at max_tokens/,
    'stop_reason: max_tokens with partial text must reject the truncated reply'
  );

  await assert.rejects(
    chatCompletion(
      { kind: 'anthropic', baseUrl: 'https://api.anthropic.com/v1', model: 'claude-sonnet-5-5', apiKey: 'ak' },
      messages,
      {
        fetchImpl: mockFetch({
          stop_reason: 'model_context_window_exceeded',
          content: [{ type: 'text', text: 'partial reply' }]
        })
      }
    ),
    /exceeded the model context window/,
    'stop_reason: model_context_window_exceeded must reject the truncated reply'
  );

  await assert.rejects(
    chatCompletion(
      { kind: 'anthropic', baseUrl: 'https://api.anthropic.com/v1', model: 'claude-sonnet-5-5', apiKey: 'ak' },
      messages,
      { maxTokens: 0, fetchImpl: mockFetch({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }] }) }
    ),
    /Invalid maxTokens/,
    'Invalid explicit maxTokens must throw instead of silently falling back'
  );

  // Anthropic timeout precedence, validation, and genuine timeout error conversion (#329)
  const savedTimeoutEnv = process.env.ANTHROPIC_TIMEOUT_MS;
  delete process.env.ANTHROPIC_TIMEOUT_MS;
  const timeoutDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buildwithai-timeout-'));
  try {
    assert.strictEqual(resolveProviderConfig({ provider: 'anthropic', cwd: timeoutDir }).timeoutMs, null);
    fs.mkdirSync(path.join(timeoutDir, '.buildwithai'), { recursive: true });
    fs.writeFileSync(path.join(timeoutDir, '.buildwithai', '.env'), 'ANTHROPIC_TIMEOUT_MS=180000\n');
    assert.strictEqual(resolveProviderConfig({ provider: 'anthropic', cwd: timeoutDir }).timeoutMs, 180000);
    process.env.ANTHROPIC_TIMEOUT_MS = '210000';
    assert.strictEqual(resolveProviderConfig({ provider: 'anthropic', cwd: timeoutDir }).timeoutMs, 210000);
    assert.strictEqual(
      resolveProviderConfig({ provider: 'anthropic', cwd: timeoutDir, timeoutMs: '300000' }).timeoutMs,
      300000,
      'Explicit timeoutMs must beat env and .env'
    );
    assert.strictEqual(
      resolveProviderConfig({ provider: 'openai', cwd: timeoutDir }).timeoutMs,
      null,
      'ANTHROPIC_TIMEOUT_MS must not affect other providers'
    );
    for (const bad of ['0', '-5', '1.5', '2147483648']) {
      assert.throws(
        () => resolveProviderConfig({ provider: 'anthropic', cwd: timeoutDir, timeoutMs: bad }),
        (err) => err.code === 'INVALID_TIMEOUT_MS' && /milliseconds/.test(err.message),
        `Invalid timeoutMs ${bad} must be rejected`
      );
    }
  } finally {
    if (savedTimeoutEnv === undefined) delete process.env.ANTHROPIC_TIMEOUT_MS;
    else process.env.ANTHROPIC_TIMEOUT_MS = savedTimeoutEnv;
    fs.rmSync(timeoutDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  }

  await assert.rejects(
    chatCompletion(
      { kind: 'anthropic', baseUrl: 'https://api.anthropic.com/v1', model: 'claude-sonnet-5-5', apiKey: 'ak' },
      messages,
      { timeoutMs: 0, fetchImpl: mockFetch({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }] }) }
    ),
    (err) => err.code === 'INVALID_TIMEOUT_MS',
    'Invalid explicit options.timeoutMs must throw'
  );

  await assert.rejects(
    chatCompletion(
      { kind: 'anthropic', baseUrl: 'https://api.anthropic.com/v1', model: 'claude-sonnet-5-5', apiKey: 'ak' },
      messages,
      {
        timeoutMs: 25,
        fetchImpl: (_url, init) =>
          new Promise((_, reject) => {
            init.signal.addEventListener('abort', () => {
              const abortErr = new Error('The operation was aborted.');
              abortErr.name = 'AbortError';
              reject(abortErr);
            });
          })
      }
    ),
    (err) => err.code === 'REQUEST_TIMEOUT' && /Request timed out/.test(err.message),
    'Genuine timeout abort must convert to a clear timeout error'
  );

  await assert.rejects(
    chatCompletion(
      { kind: 'anthropic', baseUrl: 'https://api.anthropic.com/v1', model: 'claude-sonnet-5-5', apiKey: 'ak' },
      messages,
      {
        timeoutMs: 5000,
        fetchImpl: async () => {
          const networkErr = new Error('Caller aborted');
          networkErr.name = 'AbortError';
          throw networkErr;
        }
      }
    ),
    (err) => err.name === 'AbortError' && err.code !== 'REQUEST_TIMEOUT',
    'Unrelated AbortError before timeout must not be masked as a timeout'
  );

  // End-to-end next --run with mocked Anthropic endpoint: truncated reply must not advance state (#329)
  const anthropicRunDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buildwithai-anthropic-trunc-'));
  let mockStopReason = 'max_tokens';
  let mockContent = [{ type: 'text', text: '```src/partial.js\nconsole.log(1);' }];
  const anthropicServer = http.createServer((req, res) => {
    req.on('data', () => {});
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ stop_reason: mockStopReason, content: mockContent }));
    });
  });
  await new Promise((resolve) => anthropicServer.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = anthropicServer.address();
    const tpl = {
      id: 'anthropic-trunc-test',
      title: 'Anthropic Truncation Test',
      steps: [
        { id: 'step-1', title: 'Step 1', prompt: 'Create app', writes: ['decisions.runtime'] },
        { id: 'step-2', title: 'Step 2', prompt: 'Use {{decisions.runtime}}', writes: [] }
      ]
    };
    initState(
      {
        projectName: 'TruncTest',
        templateId: tpl.id,
        templateTitle: tpl.title,
        experienceLevel: 'Beginner',
        projectIdea: 'Test',
        totalSteps: tpl.steps.length,
        customTemplate: tpl
      },
      anthropicRunDir
    );

    const runCliAsync = (args) =>
      new Promise((resolve, reject) => {
        const child = require('child_process').spawn(process.execPath, [cliPath, ...args], {
          cwd: anthropicRunDir,
          env: { ...process.env, BUILD_WITH_AI_BRANCH_SCOPED: '0' },
          stdio: ['ignore', 'pipe', 'pipe']
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (d) => {
          stdout += d.toString();
        });
        child.stderr.on('data', (d) => {
          stderr += d.toString();
        });
        child.on('error', reject);
        child.on('close', (status) => resolve({ status, stdout, stderr }));
      });

    const stateBefore = loadState(anthropicRunDir);
    const contextBefore = loadContext(anthropicRunDir);
    const historyBefore = getAllHistory(anthropicRunDir);
    const snapshotsBefore = listSnapshots(anthropicRunDir);

    const truncatedRun = await runCliAsync([
      'next',
      '--run',
      '--provider',
      'anthropic',
      '--api-key',
      'test-key',
      '--base-url',
      `http://127.0.0.1:${port}/v1`
    ]);
    assert.strictEqual(truncatedRun.status, 1, 'Truncated Anthropic response must fail next --run');
    assert.match(truncatedRun.stderr, /truncated at max_tokens/);
    assert.doesNotMatch(
      truncatedRun.stdout + truncatedRun.stderr,
      /Step 1 complete|Advanced to step|Saved response/i,
      'Truncated response must not emit success messages'
    );
    assert.deepStrictEqual(loadState(anthropicRunDir), stateBefore, 'Truncated response must not mutate state');
    assert.deepStrictEqual(loadContext(anthropicRunDir), contextBefore, 'Truncated response must not mutate decisions');
    assert.deepStrictEqual(getAllHistory(anthropicRunDir), historyBefore, 'Truncated response must not write history');
    assert.deepStrictEqual(
      listSnapshots(anthropicRunDir),
      snapshotsBefore,
      'Truncated response must not create snapshots'
    );
    assert.strictEqual(
      fs.existsSync(path.join(anthropicRunDir, 'src', 'partial.js')),
      false,
      'Truncated response must not write files'
    );

    mockStopReason = 'end_turn';
    mockContent = [{ type: 'text', text: '```decisions\n{"decisions.runtime":"Node.js"}\n```' }];
    const okRun = await runCliAsync([
      'next',
      '--run',
      '--provider',
      'anthropic',
      '--api-key',
      'test-key',
      '--base-url',
      `http://127.0.0.1:${port}/v1`
    ]);
    assert.strictEqual(okRun.status, 0, `Normal end_turn response must succeed: ${okRun.stderr}`);
    const stateAfterOk = loadState(anthropicRunDir);
    assert.strictEqual(stateAfterOk.currentStep, 2, 'Normal end_turn response must advance currentStep');
    assert.deepStrictEqual(stateAfterOk.completedSteps, [1], 'Normal end_turn response must mark step 1 complete');
  } finally {
    await new Promise((resolve) => anthropicServer.close(resolve));
    fs.rmSync(anthropicRunDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  }

  calls.length = 0;
  const geminiText = await chatCompletion(
    {
      kind: 'gemini',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      model: 'gemini-4-hydrogen',
      apiKey: 'gk'
    },
    messages,
    {
      fetchImpl: mockFetch({
        candidates: [{ content: { parts: [{ text: 'gemini says hi' }] } }]
      })
    }
  );
  assert.strictEqual(geminiText, 'gemini says hi');
  assert.ok(calls[0].url.includes(':generateContent'), 'Gemini path');
  assert.ok(calls[0].url.includes('gemini-4-hydrogen'), 'Gemini model in URL');
  assert.strictEqual(calls[0].init.headers['x-goog-api-key'], 'gk');
  const geminiBody = JSON.parse(calls[0].init.body);
  assert.strictEqual(geminiBody.systemInstruction.parts[0].text, 'Be terse.');
  assert.strictEqual(geminiBody.contents[0].role, 'user');

  await assert.rejects(
    chatCompletion({ kind: 'openai', baseUrl: 'https://x', model: 'm', apiKey: 'k' }, messages, {
      fetchImpl: mockFetch({ error: 'nope' }, { ok: false, status: 401 })
    }),
    /HTTP 401/,
    'HTTP errors must reject with the status'
  );
  await assert.rejects(
    chatCompletion({ kind: 'openai', baseUrl: 'https://x', model: 'm', apiKey: 'k' }, messages, {
      fetchImpl: mockFetch('not json{{{')
    }),
    /Invalid JSON/,
    'Non-JSON bodies must reject'
  );
  console.log('  ✔ chatCompletion speaks OpenAI, Anthropic, Gemini and Ollama protocols (mocked).');

  // Token budgets (#215)
  const {
    estimateTokens,
    resolveContextWindow,
    buildTokenBudget,
    formatBudgetWarning,
    WARNING_THRESHOLD
  } = require('../lib/tokenBudget');
  assert.strictEqual(estimateTokens(''), 0);
  assert.strictEqual(estimateTokens(undefined), 0);
  assert.strictEqual(estimateTokens('abcd'), 1);
  assert.strictEqual(estimateTokens('abcde'), 2, 'Partial tokens round up');
  assert.strictEqual(estimateTokens('x'.repeat(4000)), 1000);

  assert.deepStrictEqual(resolveContextWindow({ provider: 'openai', model: 'gpt-4o-mini' }), {
    tokens: 128000,
    source: 'model'
  });
  assert.strictEqual(resolveContextWindow({ provider: 'openai', model: 'o1-preview' }).tokens, 128000);
  assert.strictEqual(resolveContextWindow({ provider: 'openai', model: 'o3-mini' }).tokens, 200000);
  assert.strictEqual(resolveContextWindow({ provider: 'anthropic', model: 'claude-haiku-4-6' }).tokens, 200000);
  assert.strictEqual(
    resolveContextWindow({ provider: 'together', model: 'meta-llama/Llama-3.3-70B-Instruct-Turbo' }).tokens,
    128000,
    'Namespaced hosted model ids match on their last segment'
  );
  assert.deepStrictEqual(resolveContextWindow({ provider: 'openai', model: 'some-future-model' }), {
    tokens: 128000,
    source: 'provider-default'
  });
  assert.deepStrictEqual(
    resolveContextWindow({ provider: 'ollama', model: 'llama3.1' }),
    { tokens: 8192, source: 'provider-default' },
    'Ollama uses its num_ctx-bound default regardless of the model'
  );
  assert.deepStrictEqual(resolveContextWindow({ provider: 'jev', model: 'jev-standard' }), {
    tokens: null,
    source: 'unknown'
  });
  assert.deepStrictEqual(resolveContextWindow({ provider: 'ollama', model: 'llama3.1', override: 32768 }), {
    tokens: 32768,
    source: 'override'
  });
  assert.strictEqual(
    resolveContextWindow({ provider: 'ollama', override: 0 }).source,
    'provider-default',
    'Non-positive overrides are ignored'
  );
  console.log('  ✔ Token estimates and context window lookup (model, provider default, override, unknown).');

  const budgetFor = (totalChars, extra = {}) =>
    buildTokenBudget({ prompt: 'x'.repeat(totalChars), provider: 'ollama', model: 'llama3.1', ...extra });
  const below = budgetFor(4 * Math.floor(8192 * WARNING_THRESHOLD) - 4);
  assert.strictEqual(below.status, 'ok');
  assert.strictEqual(formatBudgetWarning(below), null, 'No warning below the threshold');
  const atThreshold = budgetFor(4 * Math.ceil(8192 * WARNING_THRESHOLD));
  assert.strictEqual(atThreshold.status, 'warning', 'Warns at 75% of the window');
  const overflow = budgetFor(4 * 8192);
  assert.strictEqual(overflow.status, 'overflow');
  assert.strictEqual(overflow.percentOfContext, 100);

  const split = buildTokenBudget({ prompt: 'x'.repeat(400), systemPrompt: 'y'.repeat(40), provider: 'openai' });
  assert.strictEqual(split.promptTokens, 100);
  assert.strictEqual(split.systemTokens, 10);
  assert.strictEqual(split.totalTokens, 110, 'System prompt counts toward the budget');
  assert.strictEqual(split.model, null);
  const unknown = buildTokenBudget({ prompt: 'x'.repeat(10 ** 6), provider: 'jev' });
  assert.strictEqual(unknown.status, 'unknown');
  assert.strictEqual(unknown.percentOfContext, null);
  assert.strictEqual(formatBudgetWarning(unknown), null, 'Unknown windows never warn');

  const warningText = formatBudgetWarning(atThreshold, { envPrefix: 'OLLAMA' });
  assert.match(warningText, /close to the context window/);
  assert.match(warningText, /8,192-token context window of llama3\.1/);
  assert.match(warningText, /num_ctx/, 'Ollama warnings explain num_ctx');
  assert.match(warningText, /OLLAMA_CONTEXT_WINDOW/);
  const overflowText = formatBudgetWarning(budgetFor(4 * 9000, { contextWindow: 8192 }));
  assert.match(overflowText, /likely exceeds the context window/);
  assert.doesNotMatch(overflowText, /--context-window/, 'No override hint when the window was overridden');
  assert.doesNotMatch(
    formatBudgetWarning(buildTokenBudget({ prompt: 'x'.repeat(4 * 120000), provider: 'openai', model: 'gpt-4o' })),
    /num_ctx/,
    'The num_ctx hint is Ollama-only'
  );
  console.log('  ✔ Token budgets flag prompts at 75% and 100% of the window with actionable warnings.');

  // Parsing: file blocks + decisions
  const sample = [
    'Here you go.',
    '```src/app.js',
    "console.log('a');",
    '```',
    '```decisions',
    '{ "decisions.database": "PostgreSQL" }',
    '```',
    '```src/app.js',
    "console.log('b');",
    '```'
  ].join('\n');
  const blocks = parseFileBlocks(sample);
  assert.strictEqual(blocks.length, 1, 'Duplicate paths collapse to one block');
  assert.strictEqual(blocks[0].path, 'src/app.js');
  assert.strictEqual(blocks[0].content, "console.log('b');", 'Last block wins, trailing newline stripped');
  assert.deepStrictEqual(parseAiDecisions(sample), { 'decisions.database': 'PostgreSQL' });
  assert.deepStrictEqual(parseAiDecisions('no blocks here'), {}, 'Missing decisions block → {}');
  assert.throws(() => parseAiDecisions('```decisions\n{bad json}\n```'), /Could not parse/, 'Bad JSON must throw');
  assert.throws(() => parseAiDecisions('```decisions\n[1,2]\n```'), /must be a JSON object/, 'Non-object must throw');

  // Language-tagged explanatory fences are never treated as file paths (#134)
  const mixed = [
    'Some explanation:',
    '```javascript',
    "console.log('snippet');",
    '```',
    '```bash',
    'npm test',
    '```',
    '```json',
    '{ "a": 1 }',
    '```',
    '```diff',
    '- old',
    '+ new',
    '```',
    '```markdown',
    '# heading',
    '```',
    'And the real target:',
    '```src/app.js',
    "console.log('real');",
    '```',
    '```package.json',
    '{ "name": "demo" }',
    '```'
  ].join('\n');
  const mixedBlocks = parseFileBlocks(mixed);
  assert.deepStrictEqual(
    mixedBlocks.map((b) => b.path).sort(),
    ['package.json', 'src/app.js'],
    'language-tagged fences must be ignored; genuine blocks parsed'
  );
  assert.strictEqual(mixedBlocks.find((b) => b.path === 'src/app.js').content, "console.log('real');");

  // Extension-less names are skipped unless declared in targetFiles
  const bare = '```Dockerfile\nFROM node\n```';
  assert.deepStrictEqual(parseFileBlocks(bare), [], 'bare names are skipped by default');
  assert.deepStrictEqual(
    parseFileBlocks(bare, ['Dockerfile']).map((b) => b.path),
    ['Dockerfile'],
    'declared target files are always accepted'
  );
  // Language tag before the path still yields a file block, and CRLF
  // responses are normalized instead of leaving a trailing \r (#184)
  const tagged = '```typescript src/app.ts\nconst x = 1;\n```';
  assert.deepStrictEqual(
    parseFileBlocks(tagged).map((b) => b.path),
    ['src/app.ts'],
    'language tag before the path must not drop the block'
  );
  const taggedCrlf = '```javascript src/app.js\r\nconsole.log(1);\r\n```';
  const taggedCrlfBlocks = parseFileBlocks(taggedCrlf);
  assert.strictEqual(taggedCrlfBlocks.length, 1, 'language-tagged CRLF block parses');
  assert.strictEqual(taggedCrlfBlocks[0].path, 'src/app.js');
  assert.strictEqual(taggedCrlfBlocks[0].content, 'console.log(1);', 'CRLF normalized, no trailing \\r');
  const crlf = '```src/app.js\r\nline1\r\nline2\r\n```';
  assert.strictEqual(parseFileBlocks(crlf)[0].content, 'line1\nline2', 'CRLF line endings normalized to LF');

  // Truncated blocks are dropped, reported, and must not swallow the
  // block that follows them (#213)
  const truncatedEof = '```src/partial.js\nconst x = 1;\n';
  assert.deepStrictEqual(parseFileBlocks(truncatedEof), [], 'truncated block at EOF is never parsed');
  assert.deepStrictEqual(
    findTruncatedFileBlocks(truncatedEof).map((b) => b.path),
    ['src/partial.js'],
    'truncated block at EOF is reported'
  );
  const truncatedThenValid = [
    '```src/broken.js',
    'function broken(',
    '```src/good.js',
    "console.log('good');",
    '```'
  ].join('\n');
  assert.deepStrictEqual(
    parseFileBlocks(truncatedThenValid).map((b) => b.path),
    ['src/good.js'],
    'a truncated block must not swallow the following block'
  );
  assert.deepStrictEqual(
    findTruncatedFileBlocks(truncatedThenValid).map((b) => b.path),
    ['src/broken.js'],
    'truncated block before a valid block is reported'
  );
  assert.deepStrictEqual(findTruncatedFileBlocks(sample), [], 'well-formed blocks report nothing truncated');
  assert.deepStrictEqual(
    findTruncatedFileBlocks('```javascript\nconsole.log(1);\n'),
    [],
    'a truncated explanatory snippet is not a truncated file block'
  );

  // Syntax validation: JSON, JS and Python (#213)
  assert.strictEqual(validateBlockContent({ path: 'data.json', content: '{ "a": 1 }' }).valid, true);
  assert.strictEqual(validateBlockContent({ path: 'data.json', content: '{ bad json' }).valid, false);
  assert.strictEqual(validateBlockContent({ path: 'src/app.js', content: "console.log('ok');" }).valid, true);
  assert.strictEqual(
    validateBlockContent({ path: 'src/app.js', content: 'function broken(' }).valid,
    false,
    'unclosed JS function must fail validation'
  );
  assert.strictEqual(
    validateBlockContent({ path: 'src/app.mjs', content: "import fs from 'node:fs';\nfs.existsSync('.');" }).valid,
    true,
    'ESM import in .mjs must pass'
  );
  assert.strictEqual(
    validateBlockContent({ path: 'src/app.js', content: "import fs from 'node:fs';\nfs.existsSync('.');" }).valid,
    true,
    'ESM import in .js must pass (tried as both module systems)'
  );
  const pyBad = validateBlockContent({ path: 'script.py', content: 'def broken(\n  pass\n' });
  if (pyBad.skipped) {
    console.log('  (python3 not available — Python validation skipped)');
  } else {
    assert.strictEqual(pyBad.valid, false, 'unclosed Python function must fail validation');
    assert.strictEqual(validateBlockContent({ path: 'script.py', content: 'print("ok")\n' }).valid, true);
  }
  assert.strictEqual(
    validateBlockContent({ path: 'src/app.jsx', content: 'function broken(' }).valid,
    true,
    'JSX is not parser-checked (needs a transpiler) and always passes'
  );
  // JSX in .js files is delimiter-checked instead of node --check (#256)
  assert.strictEqual(
    validateBlockContent({
      path: 'src/App.js',
      content: 'export default function Header() {\n  return <header className="navbar"><h1>Title</h1></header>;\n}\n'
    }).valid,
    true,
    'valid React component in .js must pass validation'
  );
  assert.strictEqual(
    validateBlockContent({
      path: 'src/App.js',
      content: 'import React from \'react\';\nconst el = <div className="x">Hello</div>;\nexport default el;\n'
    }).valid,
    true,
    'JSX with a React import in .js must pass validation'
  );
  assert.strictEqual(
    validateBlockContent({
      path: 'src/App.js',
      content: 'export default function Broken() {\n  return <div>oops</div>;\n'
    }).valid,
    false,
    'JSX with an unclosed function body must fail validation'
  );
  assert.strictEqual(
    validateBlockContent({
      path: 'src/App.js',
      content: 'export default function Broken() {\n  return <div><span>oops</div>;\n}\n'
    }).valid,
    true,
    'JSX tag mismatch is out of scope for the delimiter check and must not block the write'
  );
  assert.strictEqual(
    validateBlockContent({ path: 'src/app.js', content: 'const ok = a < b;\nfunction broken(' }).valid,
    false,
    'a < comparison must not be mistaken for JSX (plain JS still goes through node --check)'
  );
  assert.strictEqual(
    validateBlockContent({
      path: 'src/App.js',
      content:
        'export default function Greet({ name }) {\n  const label = `Hello ${name}`;\n  return <p>{label}</p>;\n}\n'
    }).valid,
    true,
    'JSX with a template-literal interpolation and nested braces must pass validation'
  );
  assert.strictEqual(
    validateBlockContent({
      path: 'src/App.js',
      content:
        'export default function List({ items }) {\n  return <ul>{items.map((i) => <li key={i}>{i}</li>)}</ul>;\n}\n'
    }).valid,
    true,
    'JSX with nested braces and an arrow function must pass validation'
  );
  // JSX text: apostrophes and slashes are plain text, not the start of a
  // string or regex literal (review on #266).
  assert.strictEqual(
    validateBlockContent({
      path: 'src/App.js',
      content: "export default function A() {\n  return <p>It's ready</p>;\n}\n"
    }).valid,
    true,
    'an apostrophe in JSX text must not start a string literal'
  );
  assert.strictEqual(
    validateBlockContent({
      path: 'src/App.js',
      content: 'export default function A() {\n  return <p>path: /\nmore text</p>;\n}\n'
    }).valid,
    true,
    'a slash in JSX text must not start a regex literal'
  );
  assert.strictEqual(
    validateBlockContent({
      path: 'src/App.js',
      content: "export default function A({ name }) {\n  return <p>It's {name} — see /docs</p>;\n}\n"
    }).valid,
    true,
    'JSX text with an apostrophe, an expression and a slash must pass validation'
  );
  assert.strictEqual(
    validateBlockContent({
      path: 'src/App.js',
      content: "export default function A() {\n  return <p>It's ready</p>;\n"
    }).valid,
    false,
    'JSX text must not hide an unclosed function body'
  );
  assert.strictEqual(
    validateBlockContent({
      path: 'src/App.js',
      content:
        'export default function List({ items }) {\n  return <p>{items.map((i) => <li key={i}>{i}</li>)} (done)</p>;\n}\n'
    }).valid,
    true,
    'code delimiters after a nested JSX element inside an expression must still balance'
  );
  assert.strictEqual(
    validateBlockContent({
      path: 'src/App.js',
      content: 'export default function A() {\n  return <div title="a > b">It\'s ok</div>;\n}\n'
    }).valid,
    true,
    'JSX attribute strings and text apostrophes must pass validation'
  );
  console.log('  ✔ Truncated-block detection and syntax validation.');

  console.log('  ✔ File-block and decisions parsing.');

  // Alternative auth decision keys surface in export and rules (#195)
  const authCtx = {
    project: { name: 'Auth Demo', idea: 'Demo.' },
    decisions: { frontendStack: 'Next.js', database: 'PostgreSQL', authProvider: 'Clerk' }
  };
  assert(
    generateReadme({ projectName: 'Auth Demo' }, authCtx).includes('- **Authentication:** Clerk'),
    'export must show authProvider as Authentication'
  );
  const authRules = generateRulesContent(authCtx, { projectName: 'Auth Demo' });
  assert(authRules.includes('- Auth: Clerk'), 'rules must show authProvider as Auth');
  assert(!authRules.includes('**AuthProvider:**'), 'auth alias must not duplicate under Decisions');
  const implCtx = { project: {}, decisions: { authImplementation: 'FastAPI OAuth2' } };
  assert(generateReadme({}, implCtx).includes('FastAPI OAuth2'), 'export must show authImplementation');
  assert(generateRulesContent(implCtx).includes('FastAPI OAuth2'), 'rules must show authImplementation');
  const modCtx = { project: {}, decisions: { authModule: 'Firebase Auth' } };
  assert(generateReadme({}, modCtx).includes('Firebase Auth'), 'export must show authModule');
  assert(generateRulesContent(modCtx).includes('Firebase Auth'), 'rules must show authModule');
  const bothCtx = { project: {}, decisions: { authStrategy: 'NextAuth.js', authProvider: 'Clerk' } };
  assert(generateReadme({}, bothCtx).includes('NextAuth.js'), 'authStrategy takes precedence');
  assert(!generateReadme({}, bothCtx).includes('Clerk'), 'fallback alias must not appear when authStrategy present');

  // Regression (#186): autonomous runs save all decisions under context.decisions.
  const autonomousDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buildwithai-autonomous-decisions-'));
  try {
    initState(
      {
        projectName: 'Autonomous Decisions Demo',
        templateId: 'web-app',
        templateTitle: 'Full-Stack Web Application',
        experienceLevel: 'Beginner',
        projectIdea: 'Verify decision namespace',
        totalSteps: webAppTemplate.stepCount
      },
      autonomousDir
    );
    const decisionReply = [
      '```decisions',
      '{"database":"PostgreSQL","decisions.authStrategy":"NextAuth.js","deploymentPlatform":"Vercel"}',
      '```'
    ].join('\n');
    const responseBody = JSON.stringify({ choices: [{ message: { content: decisionReply } }] });
    const preload = path.join(autonomousDir, 'mock-ai.js');
    const mockFetchBody = JSON.stringify(responseBody);
    const mockFetchSource = `globalThis.fetch = async () => ({ ok: true, text: async () => ${mockFetchBody} });\n`;
    fs.writeFileSync(preload, mockFetchSource, 'utf8');
    const execution = require('child_process').spawnSync(
      process.execPath,
      ['--require', preload, path.join(__dirname, '..', 'bin', 'cli.js'), 'next', '--run', '--provider', 'ollama'],
      { cwd: autonomousDir, encoding: 'utf8', timeout: 15000 }
    );
    assert.strictEqual(execution.status, 0, `Autonomous run failed: ${execution.stderr}`);
    const autonomousContext = loadContext(autonomousDir);
    assert.strictEqual(autonomousContext.decisions.database, 'PostgreSQL');
    assert.strictEqual(autonomousContext.decisions.authStrategy, 'NextAuth.js');
    assert.strictEqual(autonomousContext.decisions.deploymentPlatform, 'Vercel');
    assert.strictEqual(autonomousContext.database, undefined, 'No decision should leak to the root');
    assert.strictEqual(autonomousContext['decisions.authStrategy'], undefined, 'No literal dotted root key');
    const autonomousState = loadState(autonomousDir);
    assert.deepStrictEqual(autonomousState.completedSteps, [1]);
    assert.strictEqual(autonomousState.currentStep, 2);
    assert(generateReadme({}, autonomousContext).includes('PostgreSQL'), 'Export recognizes captured database');
    assert(generateRulesContent(autonomousContext).includes('PostgreSQL'), 'Rules recognize captured database');
  } finally {
    fs.rmSync(autonomousDir, { recursive: true, force: true });
  }
  console.log('  ✔ Autonomous decisions use context.decisions for plain and prefixed keys.');

  // Safe paths: traversal and absolute paths are rejected
  const safeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buildwithai-aiclient-'));
  try {
    assert.strictEqual(resolveTargetPath(safeDir, '../evil.js'), null, 'Path traversal rejected');
    assert.strictEqual(resolveTargetPath(safeDir, '/abs/path.js'), null, 'Absolute path rejected');
    assert.strictEqual(resolveTargetPath(safeDir, ''), null, 'Empty path rejected');
    assert.strictEqual(resolveTargetPath(safeDir, 'src/app.js'), path.join(safeDir, 'src', 'app.js'));
    assert.strictEqual(resolveTargetPath(safeDir, '.git/hooks/pre-commit'), null, 'Git hooks directory is reserved');
    assert.strictEqual(
      resolveTargetPath(safeDir, '.buildwithai/state.json'),
      null,
      'Project state directory is reserved'
    );
    assert.strictEqual(resolveTargetPath(safeDir, 'node_modules/foo/bar.js'), null, 'node_modules is reserved');
    assert.strictEqual(resolveTargetPath(safeDir, '.githooks/pre-commit'), null, 'Git hooks directory is reserved');
    assert.strictEqual(
      resolveTargetPath(safeDir, '.github/workflows/ci.yml'),
      null,
      'GitHub workflows directory is reserved'
    );
    assert.strictEqual(resolveTargetPath(safeDir, '.env'), null, 'Root .env file is reserved');
    assert.strictEqual(
      resolveTargetPath(safeDir, '.env.example'),
      path.join(safeDir, '.env.example'),
      'Root dotfiles still resolve'
    );

    const results = writeFileBlocks(safeDir, [
      { path: 'src/app.js', content: "console.log('hi');\n" },
      { path: '../evil.js', content: 'evil' }
    ]);
    assert.strictEqual(results[0].written, true);
    assert.strictEqual(results[0].created, true);
    assert.strictEqual(results[1].written, false, 'Unsafe block is skipped, never written');
    assert.ok(results[1].skipped.includes('unsafe'));
    assert.strictEqual(fs.readFileSync(path.join(safeDir, 'src', 'app.js'), 'utf8'), "console.log('hi');\n");
    assert.ok(!fs.existsSync(path.join(os.tmpdir(), 'evil.js')), 'Traversal file must not exist');

    const reserved = writeFileBlocks(safeDir, [
      { path: '.git/hooks/pre-commit', content: 'evil' },
      { path: '.buildwithai/state.json', content: 'evil' },
      { path: '.githooks/pre-commit', content: 'evil' },
      { path: '.github/workflows/ci.yml', content: 'evil' },
      { path: '.env', content: 'evil' }
    ]);
    assert.strictEqual(reserved[0].written, false, 'Reserved git-hook block is skipped, never written');
    assert.strictEqual(reserved[1].written, false, 'Reserved state block is skipped, never written');
    assert.strictEqual(reserved[2].written, false, 'Reserved githooks block is skipped, never written');
    assert.strictEqual(reserved[3].written, false, 'Reserved workflows block is skipped, never written');
    assert.strictEqual(reserved[4].written, false, 'Reserved .env block is skipped, never written');
    assert.ok(!fs.existsSync(path.join(safeDir, '.git')), 'Reserved .git directory must not be created');

    // Syntactically invalid blocks are never written unless forced (#213)
    const invalid = writeFileBlocks(safeDir, [
      { path: 'bad.json', content: '{ bad json' },
      { path: 'bad.js', content: 'function broken(' },
      { path: 'good.json', content: '{ "a": 1 }' },
      { path: 'good.js', content: "console.log('ok');" }
    ]);
    assert.strictEqual(invalid[0].written, false, 'malformed JSON must not be written');
    assert.ok(invalid[0].skipped.includes('invalid syntax'), 'malformed JSON skip reason names the problem');
    assert.strictEqual(invalid[1].written, false, 'invalid JS must not be written');
    assert.strictEqual(invalid[2].written, true, 'valid JSON is still written');
    assert.strictEqual(invalid[3].written, true, 'valid JS is still written');
    assert.ok(!fs.existsSync(path.join(safeDir, 'bad.json')), 'malformed JSON file must not exist on disk');
    assert.ok(!fs.existsSync(path.join(safeDir, 'bad.js')), 'invalid JS file must not exist on disk');
    const forced = writeFileBlocks(safeDir, [{ path: 'bad.js', content: 'function broken(' }], { force: true });
    assert.strictEqual(forced[0].written, true, '--force writes an invalid block');
    assert.ok(forced[0].validationError, '--force result still reports the validation error');
    assert.ok(fs.existsSync(path.join(safeDir, 'bad.js')), 'forced invalid JS file exists on disk');

    const diff = renderDiff('line1\nline2\nline3\n', 'line1\nCHANGED\nline3\n', { color: false });
    assert.ok(diff.includes('- line2'), 'Removed line marked');
    assert.ok(diff.includes('+ CHANGED'), 'Added line marked');
    assert.ok(diff.includes('  line1'), 'Context lines kept');

    const system = buildRunSystemPrompt({ stepNum: 2, totalSteps: 5, targetFiles: ['src/app.js'] });
    assert.ok(system.includes('step 2 of 5'));
    assert.ok(system.includes('src/app.js'));
  } finally {
    fs.rmSync(safeDir, { recursive: true, force: true });
  }
  console.log('  ✔ Safe file writing and diff rendering.');

  // initState gitignores the BYOK .env file
  const initDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buildwithai-init-'));
  try {
    initState(
      {
        projectName: 'BYOK Demo',
        templateId: 'web-app',
        templateTitle: 'Web App',
        experienceLevel: 'Beginner',
        projectIdea: 'Demo.',
        totalSteps: 3
      },
      initDir
    );
    const gitignore = fs.readFileSync(path.join(initDir, '.buildwithai', '.gitignore'), 'utf8');
    assert.ok(gitignore.includes('.env'), '.buildwithai/.gitignore must ignore .env');
  } finally {
    fs.rmSync(initDir, { recursive: true, force: true });
  }
  console.log('  ✔ initState gitignores .buildwithai/.env.');

  // Shared step runner used by next --run and the MCP execute_step_sampled tool
  const { planStepResponse, applyStepResponse } = require('../lib/stepRunner');
  const runnerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buildwithai-runner-'));
  try {
    initState(
      {
        projectName: 'Runner Demo',
        templateId: 'web-app',
        templateTitle: 'Web App',
        experienceLevel: 'Beginner',
        projectIdea: 'Demo.',
        totalSteps: 3
      },
      runnerDir
    );
    const runnerReply = [
      'Done.',
      '```src/index.js',
      'module.exports = 1;',
      '```',
      '```../outside.js',
      'nope',
      '```',
      '```.git/hooks/pre-commit',
      'nope',
      '```',
      '```decisions',
      '{ "decisions.database": "SQLite", "decisions.__proto__.x": 1 }',
      '```'
    ].join('\n');

    const plan = planStepResponse(runnerDir, runnerReply, []);
    assert.deepStrictEqual(
      plan.applicable.map((entry) => entry.block.path),
      ['src/index.js']
    );
    assert.deepStrictEqual(plan.unsafe, ['../outside.js', '.git/hooks/pre-commit']);
    assert.deepStrictEqual(Object.keys(plan.decisions), ['decisions.database', 'decisions.__proto__.x']);
    assert.strictEqual(plan.decisionsError, null);
    assert.ok(!fs.existsSync(path.join(runnerDir, 'src')), 'Planning never writes files');

    const runnerState = loadState(runnerDir);
    const runnerContext = loadContext(runnerDir);
    const applied = applyStepResponse({
      cwd: runnerDir,
      state: runnerState,
      context: runnerContext,
      stepNum: 1,
      response: runnerReply,
      plan
    });
    assert.deepStrictEqual(applied.files, [{ path: 'src/index.js', created: true, validationError: null }]);
    assert.deepStrictEqual(applied.recorded, ['decisions.database'], 'Reserved decision keys are ignored');
    assert.strictEqual(applied.nextStep, 2);
    assert.strictEqual(fs.readFileSync(path.join(runnerDir, 'src', 'index.js'), 'utf8'), 'module.exports = 1;');
    assert.ok(!fs.existsSync(path.join(runnerDir, '..', 'outside.js')), 'Unsafe paths are never written');
    assert.strictEqual(loadContext(runnerDir).decisions.database, 'SQLite');
    assert.deepStrictEqual(loadState(runnerDir).completedSteps, [1]);
    assert.strictEqual(loadHistory(1, runnerDir), runnerReply);

    const discardPlan = planStepResponse(runnerDir, '```src/other.js\nx\n```\n```decisions\n{ broken\n```', []);
    assert.ok(discardPlan.decisionsError.includes('Could not parse'), 'Broken decisions JSON is reported, not thrown');
    const discarded = applyStepResponse({
      cwd: runnerDir,
      state: loadState(runnerDir),
      context: loadContext(runnerDir),
      stepNum: 2,
      response: 'step two',
      plan: discardPlan,
      writeFiles: false
    });
    assert.deepStrictEqual(discarded.files, [], 'writeFiles=false discards file blocks');
    assert.ok(!fs.existsSync(path.join(runnerDir, 'src', 'other.js')));
    assert.strictEqual(discarded.nextStep, 3, 'A discarded step still advances, like next --run');

    // Upstream write rules now applied by the shared runner (#213, #226)
    const guardedReply = [
      '```src/bad.js',
      'function ( {',
      '```',
      '```src/fine.js',
      'module.exports = 3;',
      '```',
      '```decisions',
      '{ "framework": "Express", "decisions.cache": "Redis" }',
      '```',
      '```src/cut.js',
      'const partial = 1;'
    ].join('\n');
    const guardedPlan = planStepResponse(runnerDir, guardedReply, []);
    assert.deepStrictEqual(guardedPlan.truncated, ['src/cut.js'], 'Unclosed blocks are reported as truncated');
    assert.ok(
      !guardedPlan.applicable.some((entry) => entry.block.path === 'src/cut.js'),
      'Truncated blocks are never applicable'
    );
    const guarded = applyStepResponse({
      cwd: runnerDir,
      state: loadState(runnerDir),
      context: loadContext(runnerDir),
      stepNum: 3,
      response: guardedReply,
      plan: guardedPlan
    });
    assert.deepStrictEqual(
      guarded.files.map((file) => file.path),
      ['src/fine.js']
    );
    assert.strictEqual(guarded.invalid.length, 1);
    assert.strictEqual(guarded.invalid[0].path, 'src/bad.js');
    assert.match(guarded.invalid[0].reason, /invalid syntax.*--force/s);
    assert.ok(!fs.existsSync(path.join(runnerDir, 'src', 'bad.js')), 'Invalid syntax is not written without force');
    assert.ok(!fs.existsSync(path.join(runnerDir, 'src', 'cut.js')), 'Truncated blocks are not written');
    assert.deepStrictEqual(
      guarded.recorded,
      ['decisions.framework', 'decisions.cache'],
      'Decision keys are stored under the decisions namespace'
    );
    assert.strictEqual(loadContext(runnerDir).decisions.framework, 'Express');

    const forced = applyStepResponse({
      cwd: runnerDir,
      state: loadState(runnerDir),
      context: loadContext(runnerDir),
      stepNum: 4,
      response: guardedReply,
      plan: planStepResponse(runnerDir, guardedReply, []),
      force: true
    });
    const forcedBad = forced.files.find((file) => file.path === 'src/bad.js');
    assert.ok(forcedBad, 'force writes blocks that fail the syntax check');
    assert.ok(forcedBad.validationError, 'Forced writes still report the validation error');
    assert.deepStrictEqual(forced.invalid, []);
  } finally {
    fs.rmSync(runnerDir, { recursive: true, force: true });
  }
  console.log('  ✔ Shared step runner plans, applies and advances step responses safely.');

  // Custom template workspace persistence (#133): init --template writes
  // .buildwithai/template.json and later commands resolve it from there.
  console.log('\n▶ Test: custom template persists to the workspace and resolves on later commands');
  const customTplDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buildwithai-custom-tpl-'));
  try {
    const customTemplate = {
      id: 'custom-template',
      type: 'custom-template',
      title: 'Custom Template',
      stepCount: 2,
      steps: [
        {
          id: 'cstep-1',
          title: 'Custom step one',
          phase: 'Custom planning',
          goal: 'Define the custom project goal.',
          prompt: 'Do the first custom thing for {{project.name}}.'
        },
        { id: 'cstep-2', title: 'Custom step two', prompt: 'Do the second custom thing.' }
      ]
    };
    initState(
      {
        projectName: 'Custom Demo',
        templateId: customTemplate.id,
        templateTitle: customTemplate.title,
        experienceLevel: 'Beginner',
        projectIdea: 'Demo.',
        totalSteps: customTemplate.stepCount,
        customTemplate
      },
      customTplDir
    );

    // Acceptance: init writes .buildwithai/template.json
    const persistedPath = path.join(getStorageDir(customTplDir), 'template.json');
    assert.ok(fs.existsSync(persistedPath), 'init persists .buildwithai/template.json for custom templates');
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(persistedPath, 'utf8')), customTemplate);

    // Acceptance: `next` resolves the custom template from the workspace and formats its steps
    const persistedState = loadState(customTplDir);
    const resolved = getTemplate(persistedState.templateId, customTplDir);
    assert.ok(resolved, 'getTemplate resolves the custom template id from the workspace');
    assert.strictEqual(resolved.id, customTemplate.id);
    const nextPrompt = resolveStepPrompt(resolved.steps[persistedState.currentStep - 1], loadContext(customTplDir));
    assert.ok(
      nextPrompt.resolvedPrompt.includes('first custom thing'),
      '`next` formats steps from the persisted custom template'
    );

    // A workspace template that does not match falls back to built-ins
    const builtin = getTemplate('web-app', customTplDir);
    assert.ok(builtin && builtin.id === 'web-app', 'non-matching ids still resolve built-in templates');

    const originalCwd = process.cwd();
    assert.notStrictEqual(path.resolve(customTplDir), originalCwd, 'use a workspace outside process.cwd()');
    const callCustomTool = (name, args = {}) => {
      const result = handleRequest(
        { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
        customTplDir
      );
      assert.ok(result.result && !result.result.isError, `${name} succeeds for the custom workspace`);
      return JSON.parse(result.result.content[0].text);
    };

    // Prefer the persisted template over a stale step count in the state summary.
    persistedState.totalSteps = 99;
    saveState(persistedState, customTplDir);
    assert.strictEqual(callCustomTool('get_workflow_status').totalSteps, 2);
    const active = callCustomTool('get_active_prompt');
    assert.strictEqual(active.completed, false, 'a custom workflow outside process.cwd() is still active');
    assert.strictEqual(active.title, 'Custom step one');
    assert.strictEqual(active.phase, 'Custom planning');

    const { runResume } = require('../lib/resume');
    const resumeOutput = [];
    const originalLog = console.log;
    try {
      console.log = (...args) => resumeOutput.push(args.join(' '));
      runResume(customTplDir);
    } finally {
      console.log = originalLog;
    }
    assert.ok(resumeOutput.join('\n').includes('Custom step one'), 'resume shows the custom current step');
    assert.ok(resumeOutput.join('\n').includes('Define the custom project goal.'), 'resume shows the custom goal');

    await runRulesExport(customTplDir);
    const customRules = fs.readFileSync(path.join(customTplDir, '.cursorrules'), 'utf8');
    assert.ok(customRules.includes('Step 1/2'), 'rules use the custom template step count');
    assert.ok(customRules.includes('Custom step one (Custom planning)'), 'rules include the custom active phase');

    const completed = callCustomTool('complete_step', { response: 'Finished the first custom step.' });
    assert.strictEqual(completed.completedStep, 1);
    assert.strictEqual(completed.advancedToStep, 2);
    assert.strictEqual(completed.totalSteps, 2);
    assert.strictEqual(loadState(customTplDir).currentStep, 2, 'MCP advances the target workspace');
    assert.deepStrictEqual(loadState(customTplDir).completedSteps, [1]);

    await runExport(customTplDir, { interactive: false });
    const customBuildLog = fs.readFileSync(path.join(customTplDir, 'BUILD_LOG.md'), 'utf8');
    assert.ok(customBuildLog.includes('## Step 1: Custom step one (Custom planning)'));
    assert.ok(customBuildLog.includes('Define the custom project goal.'), 'export includes the custom step goal');
    assert.ok(customBuildLog.includes('Finished the first custom step.'), 'export retains the saved response');
    assert.strictEqual(process.cwd(), originalCwd, 'workspace-aware commands do not change process.cwd()');

    // A corrupt workspace template never breaks resolution
    fs.writeFileSync(persistedPath, '{not valid json', 'utf8');
    assert.strictEqual(
      getTemplate('custom-template', customTplDir),
      null,
      'corrupt workspace template falls back to null instead of throwing'
    );

    console.log('  ✔ custom template persists to .buildwithai/template.json and resolves on later commands.');
  } finally {
    fs.rmSync(customTplDir, { recursive: true, force: true });
  }

  // Regression (#170): a failed custom template load must not delete existing state
  console.log('\n▶ Regression: Failed re-init with an invalid custom template preserves state');
  const failedInitDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buildwithai-failed-init-'));
  try {
    initState(
      {
        projectName: 'Valuable',
        templateId: 'web-app',
        templateTitle: 'Web App',
        experienceLevel: 'Beginner',
        projectIdea: 'A valuable project',
        totalSteps: 5
      },
      failedInitDir
    );
    saveHistory(1, '# Step 1 AI Response', failedInitDir);
    const stateBefore = fs.readFileSync(path.join(getStorageDir(failedInitDir), 'state.json'), 'utf8');

    const priorExitCode = process.exitCode;
    process.exitCode = 0;
    await runInit({ force: true, template: path.join(failedInitDir, 'non-existent.json') }, failedInitDir);
    assert.strictEqual(process.exitCode, 1, 'Failed custom template loading must set a failing exit code');

    assert.strictEqual(isInitialized(failedInitDir), true, 'Failed template load must not delete existing state');
    assert.strictEqual(
      fs.readFileSync(path.join(getStorageDir(failedInitDir), 'state.json'), 'utf8'),
      stateBefore,
      'state.json must be unchanged after a failed template load'
    );
    assert.strictEqual(
      loadHistory(1, failedInitDir),
      '# Step 1 AI Response',
      'History must survive a failed template load'
    );
    console.log('  ✔ Existing .buildwithai state preserved when the custom template fails to load.');

    const originalFetch = global.fetch;
    global.fetch = async () => ({ ok: false, status: 404 });
    process.exitCode = 0;
    try {
      await runInit({ force: true, template: 'https://example.test/missing-template.json' }, failedInitDir);
      assert.strictEqual(process.exitCode, 1, 'Failed remote template loading must set a failing exit code');
    } finally {
      global.fetch = originalFetch;
      process.exitCode = priorExitCode;
    }
  } finally {
    fs.rmSync(failedInitDir, { recursive: true, force: true });
  }

  console.log('\n▶ Regression: Successful template initialization preserves a zero exit code');
  const successfulInitDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buildwithai-successful-init-'));
  const validTemplatePath = path.join(successfulInitDir, 'valid-template.json');
  const originalPrompt = require('inquirer').prompt;
  try {
    fs.writeFileSync(
      validTemplatePath,
      JSON.stringify({
        title: 'Valid template',
        steps: [{ id: 'step-1', prompt: 'Build {{project.name}}.' }]
      })
    );
    require('inquirer').prompt = async () => ({
      experienceLevel: 'Beginner',
      projectName: 'Valid project',
      projectIdea: 'A project that initializes successfully.'
    });
    process.exitCode = 0;
    await runInit({ template: validTemplatePath }, successfulInitDir);
    assert.strictEqual(process.exitCode, 0, 'Successful initialization must keep the exit code at zero');
    assert.strictEqual(isInitialized(successfulInitDir), true, 'Valid template should initialize the project');
  } finally {
    require('inquirer').prompt = originalPrompt;
    process.exitCode = undefined;
    fs.rmSync(successfulInitDir, { recursive: true, force: true });
  }

  // Milestone 4: non-interactive re-initialization is explicit and opt-in.
  // `--yes` alone must never destroy existing progress; `--force` must replace
  // it completely, and `--force` on its own must still run the wizard.
  console.log('\n▶ Milestone 4: Non-interactive re-init requires --force (D4)');
  const reinitDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buildwithai-reinit-'));
  const reinitPriorExitCode = process.exitCode;
  try {
    initState(
      {
        projectName: 'Original Project',
        templateId: 'web-app',
        templateTitle: 'Full-Stack Web Application',
        experienceLevel: 'Beginner',
        projectIdea: 'The original idea.',
        totalSteps: 23
      },
      reinitDir
    );
    saveHistory(1, '# Original step 1 response', reinitDir);
    const reinitStatePath = path.join(getStorageDir(reinitDir), 'state.json');
    const reinitContextPath = path.join(getStorageDir(reinitDir), 'context.json');
    const reinitStateBefore = fs.readFileSync(reinitStatePath, 'utf8');
    const reinitContextBefore = fs.readFileSync(reinitContextPath, 'utf8');

    // 1. Without --force: fail, mention --force, change nothing.
    const reinitOriginalConsoleError = console.error;
    const reinitErrors = [];
    console.error = (...args) => reinitErrors.push(args.join(' '));
    try {
      process.exitCode = 0;
      await runInit(
        {
          yes: true,
          nonInteractive: true,
          template: 'saas-mvp',
          name: 'Blocked By Guard',
          level: 'Experienced',
          idea: 'A replacement idea.'
        },
        reinitDir
      );
    } finally {
      console.error = reinitOriginalConsoleError;
    }
    assert.strictEqual(process.exitCode, 1, 'Re-init without --force must fail with exit code 1');
    assert.ok(reinitErrors.join('\n').includes('--force'), 'The guard message must tell the user to pass --force');
    assert.strictEqual(
      fs.readFileSync(reinitStatePath, 'utf8'),
      reinitStateBefore,
      'state.json must be byte-identical after a blocked re-init'
    );
    assert.strictEqual(
      fs.readFileSync(reinitContextPath, 'utf8'),
      reinitContextBefore,
      'context.json must be byte-identical after a blocked re-init'
    );
    assert.strictEqual(
      loadHistory(1, reinitDir),
      '# Original step 1 response',
      'History must survive a blocked re-init'
    );
    assert.strictEqual(loadState(reinitDir).projectName, 'Original Project');
    console.log('  ✔ Re-init without --force exits 1 and leaves state, context, and history untouched.');

    // 2. With --force: replace state, context, and history.
    process.exitCode = 0;
    await runInit(
      {
        yes: true,
        force: true,
        nonInteractive: true,
        template: 'saas-mvp',
        name: 'Replaced Project',
        level: 'Experienced',
        idea: 'A billing engine.'
      },
      reinitDir
    );
    assert.strictEqual(process.exitCode, 0, 'Forced re-init must succeed');
    const replacedState = loadState(reinitDir);
    assert.strictEqual(replacedState.projectName, 'Replaced Project');
    assert.strictEqual(replacedState.templateId, 'saas-mvp');
    assert.strictEqual(replacedState.experienceLevel, 'Experienced');
    assert.strictEqual(replacedState.projectIdea, 'A billing engine.');
    assert.strictEqual(replacedState.currentStep, 1);
    assert.deepStrictEqual(replacedState.completedSteps, []);
    const saasTemplate = loadTemplates().find((template) => template.id === 'saas-mvp');
    assert.ok(saasTemplate, 'saas-mvp must exist in the built-in templates');
    assert.strictEqual(replacedState.totalSteps, saasTemplate.stepCount, 'Step count must follow the new template');
    assert.deepStrictEqual(getAllHistory(reinitDir), [], 'Forced re-init must clear previous history');
    assert.strictEqual(
      loadContext(reinitDir).project.name,
      'Replaced Project',
      'Context must describe the new project'
    );
    console.log('  ✔ Forced re-init replaces state, context, history, and the step count.');

    // 3. --force with a valid custom template persists the new template.
    const reinitCustomPath = path.join(reinitDir, 'reinit-custom.json');
    fs.writeFileSync(
      reinitCustomPath,
      JSON.stringify({
        title: 'Re-init custom template',
        type: 'reinit-custom',
        steps: [{ id: 'only-step', prompt: 'Ship {{project.name}}.' }]
      })
    );
    process.exitCode = 0;
    await runInit(
      {
        yes: true,
        force: true,
        nonInteractive: true,
        template: reinitCustomPath,
        name: 'Custom Project'
      },
      reinitDir
    );
    assert.strictEqual(process.exitCode, 0, 'Forced re-init with a custom template must succeed');
    const persistedTemplatePath = path.join(getStorageDir(reinitDir), 'template.json');
    assert.ok(fs.existsSync(persistedTemplatePath), 'A custom template must be persisted to template.json');
    assert.strictEqual(
      JSON.parse(fs.readFileSync(persistedTemplatePath, 'utf8')).title,
      'Re-init custom template',
      'The persisted template must be the one supplied to the re-init'
    );
    const customReinitState = loadState(reinitDir);
    assert.strictEqual(
      customReinitState.templateId,
      'reinit-custom',
      'Custom template ids come from the file basename'
    );
    assert.strictEqual(customReinitState.totalSteps, 1);
    console.log('  ✔ Forced re-init with a custom template persists the new template.json.');

    // 4. Re-initializing back to a built-in must not leave the custom copy behind.
    process.exitCode = 0;
    await runInit(
      {
        yes: true,
        force: true,
        nonInteractive: true,
        template: 'web-app',
        name: 'Back To Builtin'
      },
      reinitDir
    );
    assert.strictEqual(process.exitCode, 0, 'Forced re-init back to a built-in template must succeed');
    assert.strictEqual(
      fs.existsSync(persistedTemplatePath),
      false,
      'A built-in re-init must delete the stale .buildwithai/template.json'
    );
    assert.strictEqual(loadState(reinitDir).templateId, 'web-app');
    console.log('  ✔ A built-in re-init removes the stale custom template copy.');

    // 4b. The same invariant at the writer itself: initState is the only place
    // template.json is managed, so it must not leave a copy that contradicts
    // state.json even when a caller re-initializes in place (no resetProject).
    const templateInvariantDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buildwithai-template-invariant-'));
    try {
      initState(
        {
          projectName: 'Legacy Custom',
          templateId: 'legacy-custom',
          templateTitle: 'Legacy Custom',
          experienceLevel: 'Beginner',
          projectIdea: 'Legacy idea.',
          totalSteps: 1,
          customTemplate: {
            id: 'legacy-custom',
            type: 'legacy-custom',
            title: 'Legacy Custom',
            stepCount: 1,
            steps: [{ id: 'legacy-step', prompt: 'Do the legacy thing.' }]
          }
        },
        templateInvariantDir
      );
      const invariantTemplatePath = path.join(getStorageDir(templateInvariantDir), 'template.json');
      assert.ok(fs.existsSync(invariantTemplatePath), 'initState persists a custom template');

      initState(
        {
          projectName: 'Builtin Again',
          templateId: 'web-app',
          templateTitle: 'Full-Stack Web Application',
          experienceLevel: 'Intermediate',
          projectIdea: 'Built-in idea.',
          totalSteps: 23
        },
        templateInvariantDir
      );
      assert.strictEqual(
        fs.existsSync(invariantTemplatePath),
        false,
        'initState must remove a stale template.json when no custom template is supplied'
      );
      assert.strictEqual(loadState(templateInvariantDir).templateId, 'web-app');
      console.log('  ✔ initState drops a stale template.json when re-initializing in place.');
    } finally {
      fs.rmSync(templateInvariantDir, { recursive: true, force: true });
    }

    // 5. --force alone is not non-interactive: the wizard still runs.
    const reinitOriginalPrompt = require('inquirer').prompt;
    let reinitPromptCalls = 0;
    require('inquirer').prompt = async () => {
      reinitPromptCalls += 1;
      return {
        templateId: 'web-app',
        experienceLevel: 'Intermediate',
        projectName: 'Prompted Again',
        projectIdea: 'Prompted idea.'
      };
    };
    try {
      process.exitCode = 0;
      await runInit({ force: true }, reinitDir);
    } finally {
      require('inquirer').prompt = reinitOriginalPrompt;
    }
    assert.strictEqual(process.exitCode, 0, 'Interactive re-init with --force must succeed');
    assert.strictEqual(reinitPromptCalls, 1, '--force alone must still run the interactive wizard');
    assert.strictEqual(loadState(reinitDir).projectName, 'Prompted Again');
    console.log('  ✔ --force alone still runs the wizard; it does not imply non-interactive.');
  } finally {
    process.exitCode = reinitPriorExitCode;
    fs.rmSync(reinitDir, { recursive: true, force: true });
  }

  // The same contract through the real CLI, with stdin closed so any prompt
  // would hang or exit 130 instead of quietly succeeding.
  console.log('\n▶ Milestone 4: CLI re-init exit codes with a closed stdin');
  const cliReinitDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buildwithai-cli-reinit-'));
  try {
    const cliReinitBin = path.join(__dirname, '..', 'bin', 'cli.js');
    const runCliInit = (args) =>
      require('child_process').spawnSync(process.execPath, [cliReinitBin, 'init', ...args], {
        cwd: cliReinitDir,
        encoding: 'utf8',
        timeout: 60000,
        stdio: ['ignore', 'pipe', 'pipe']
      });

    const cliFirst = runCliInit(['-y', '--template', 'web-app', '--name', 'Cli Reinit']);
    assert.strictEqual(cliFirst.status, 0, `Headless init must exit 0. stderr: ${cliFirst.stderr}`);
    assert.strictEqual(isInitialized(cliReinitDir), true);

    const cliBlocked = runCliInit(['-y', '--template', 'web-app', '--name', 'Cli Blocked']);
    const cliBlockedOutput = `${cliBlocked.stdout}${cliBlocked.stderr}`;
    assert.strictEqual(cliBlocked.status, 1, 'CLI re-init without --force must exit 1');
    assert.ok(cliBlockedOutput.includes('--force'), 'The CLI must explain that --force is required');
    assert.strictEqual(loadState(cliReinitDir).projectName, 'Cli Reinit', 'The CLI must preserve the original project');

    const cliForced = runCliInit(['-y', '--force', '--template', 'saas-mvp', '--name', 'Cli Forced']);
    assert.strictEqual(cliForced.status, 0, `Forced CLI re-init must exit 0. stderr: ${cliForced.stderr}`);
    const cliForcedState = loadState(cliReinitDir);
    assert.strictEqual(cliForcedState.projectName, 'Cli Forced');
    assert.strictEqual(cliForcedState.templateId, 'saas-mvp');
    console.log('  ✔ CLI exits 1 without --force and 0 with it, without ever reading stdin.');
  } finally {
    fs.rmSync(cliReinitDir, { recursive: true, force: true });
  }

  // Milestone 5: the non-interactive contract through the real CLI. Every spawn
  // closes stdin, so a leaked prompt would hang or exit 130 instead of passing.
  console.log('\n▶ Milestone 5: Non-interactive init CLI integration');
  const { spawn } = require('child_process');
  const initCliBin = path.join(__dirname, '..', 'bin', 'cli.js');
  const initCliEnv = { ...process.env, FORCE_COLOR: '0', NO_COLOR: '1' };
  const runInitCli = (dir, args) =>
    spawnSync(process.execPath, [initCliBin, 'init', ...args], {
      cwd: dir,
      env: initCliEnv,
      encoding: 'utf8',
      timeout: 60000,
      stdio: ['ignore', 'pipe', 'pipe']
    });
  const runInitCliAsync = (dir, args) =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [initCliBin, 'init', ...args], {
        cwd: dir,
        env: initCliEnv,
        stdio: ['ignore', 'pipe', 'pipe']
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => {
        stdout += chunk.toString();
      });
      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString();
      });
      const timer = setTimeout(() => {
        child.kill();
        resolve({ status: null, stdout, stderr, timedOut: true });
      }, 60000);
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve({ status: code, stdout, stderr, timedOut: false });
      });
    });
  const initCliOutput = (result) => `${result.stdout}${result.stderr}`;
  const initStateExists = (dir) => fs.existsSync(path.join(getStorageDir(dir), 'state.json'));
  const withInitTempDir = async (prefix, fn) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    try {
      await fn(dir);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };

  // 5.1 - `-y` alone fills every value from the documented defaults.
  await withInitTempDir('buildwithai-cli-defaults-', (dir) => {
    const result = runInitCli(dir, ['-y']);
    assert.strictEqual(result.status, 0, `-y with no values must succeed. Output: ${initCliOutput(result)}`);
    const state = loadState(dir);
    assert.strictEqual(state.projectName, path.basename(dir), 'The default name is the cwd basename');
    assert.strictEqual(state.templateId, DEFAULT_TEMPLATE_ID, 'The default template id is exported by lib/init');
    assert.strictEqual(state.experienceLevel, DEFAULT_EXPERIENCE_LEVEL, 'The default level is Intermediate');
    assert.strictEqual(state.projectIdea, DEFAULT_PROJECT_IDEA, 'The default idea is the documented sentence');
    assert.strictEqual(
      fs.existsSync(path.join(getStorageDir(dir), 'template.json')),
      false,
      'A built-in default must not persist template.json'
    );
    console.log('  ✔ -y alone applies the documented defaults.');
  });

  // 5.2 - all four flags, no `-y`, with a lower-case level.
  await withInitTempDir('buildwithai-cli-flags-', (dir) => {
    const result = runInitCli(dir, [
      '--template',
      'saas-mvp',
      '--name',
      'Full Flags App',
      '--level',
      'beginner',
      '--idea',
      'Integration idea.'
    ]);
    assert.strictEqual(
      result.status,
      0,
      `Four explicit flags must succeed headlessly. Output: ${initCliOutput(result)}`
    );
    const state = loadState(dir);
    assert.strictEqual(state.projectName, 'Full Flags App');
    assert.strictEqual(state.templateId, 'saas-mvp');
    assert.strictEqual(state.experienceLevel, 'Beginner', 'Levels are canonicalized case-insensitively');
    assert.strictEqual(state.projectIdea, 'Integration idea.');
    const saasTemplate = loadTemplates().find((template) => template.id === 'saas-mvp');
    assert.strictEqual(state.totalSteps, saasTemplate.stepCount, 'Step count follows the chosen template');
    console.log('  ✔ All four flags run headlessly and canonicalize the level.');
  });

  const assertInitRejected = (dir, result, expectedTexts) => {
    const output = initCliOutput(result);
    assert.strictEqual(result.status, 1, `Expected exit 1. Output: ${output}`);
    for (const text of expectedTexts) {
      assert.ok(output.includes(text), `Expected "${text}" in output: ${output}`);
    }
    assert.strictEqual(initStateExists(dir), false, 'A rejected init must not write state.json');
  };

  // 5.3 - some flags, no `--yes`, closed stdin: fail fast and name what is missing.
  await withInitTempDir('buildwithai-cli-partial-', (dir) => {
    assertInitRejected(dir, runInitCli(dir, ['--template', 'web-app', '--name', 'Partial App']), [
      'missing required values',
      '--level',
      '--idea'
    ]);
    console.log('  ✔ Partial flags fail fast and name the missing flags.');
  });

  // 5.4 - unknown built-in template id.
  await withInitTempDir('buildwithai-cli-unknown-template-', (dir) => {
    assertInitRejected(dir, runInitCli(dir, ['-y', '--template', 'not-a-template', '--name', 'Bad App']), [
      'Unknown template "not-a-template"',
      'Available templates:',
      'web-app'
    ]);
    console.log('  ✔ An unknown template id lists the available templates.');
  });

  // 5.5 - invalid experience level.
  await withInitTempDir('buildwithai-cli-bad-level-', (dir) => {
    assertInitRejected(
      dir,
      runInitCli(dir, ['-y', '--template', 'web-app', '--name', 'Bad App', '--level', 'Expert']),
      ['Invalid experience level "Expert"', 'Beginner, Intermediate, or Experienced']
    );
    console.log('  ✔ An invalid level is rejected instead of silently ignored.');
  });

  // 5.6 - explicitly blank project name is not defaulted.
  await withInitTempDir('buildwithai-cli-blank-name-', (dir) => {
    assertInitRejected(dir, runInitCli(dir, ['-y', '--template', 'web-app', '--name', '   ']), [
      'Project name cannot be empty'
    ]);
    console.log('  ✔ A blank --name is rejected, not replaced by the cwd basename.');
  });

  // 5.7 - explicitly empty template is not defaulted either.
  await withInitTempDir('buildwithai-cli-empty-template-', (dir) => {
    assertInitRejected(dir, runInitCli(dir, ['-y', '--template', '', '--name', 'Bad App']), [
      'Template value cannot be empty'
    ]);
    console.log('  ✔ An empty --template is rejected; --yes only fills missing values.');
  });

  // 5.8 - local custom template path, classified as a file.
  await withInitTempDir('buildwithai-cli-custom-', (dir) => {
    const templateDir = path.join(dir, 'templates');
    fs.mkdirSync(templateDir, { recursive: true });
    const customTemplatePath = path.join(templateDir, 'integration-custom.json');
    fs.writeFileSync(
      customTemplatePath,
      JSON.stringify({
        title: 'Integration Custom',
        type: 'integration-custom',
        steps: [{ id: 'only-step', prompt: 'Ship {{project.name}}.' }]
      })
    );
    const result = runInitCli(dir, ['-y', '--template', customTemplatePath, '--name', 'Custom CLI App']);
    assert.strictEqual(result.status, 0, `A custom template path must succeed. Output: ${initCliOutput(result)}`);
    const state = loadState(dir);
    assert.strictEqual(state.templateId, 'integration-custom', 'The id comes from the file basename');
    assert.strictEqual(state.totalSteps, 1);
    const persisted = JSON.parse(fs.readFileSync(path.join(getStorageDir(dir), 'template.json'), 'utf8'));
    assert.strictEqual(persisted.title, 'Integration Custom');
    console.log('  ✔ A custom template path is loaded and persisted.');
  });

  // 5.9 - `--rules` still runs after a headless init.
  await withInitTempDir('buildwithai-cli-rules-', (dir) => {
    const result = runInitCli(dir, ['-y', '--rules', '--template', 'web-app', '--name', 'Rules App']);
    assert.strictEqual(result.status, 0, `--rules must run after init. Output: ${initCliOutput(result)}`);
    assert.ok(fs.existsSync(path.join(dir, '.cursorrules')), '--rules generates .cursorrules');
    assert.ok(fs.existsSync(path.join(dir, 'CLAUDE.md')), '--rules generates CLAUDE.md');
    console.log('  ✔ --rules still runs after a non-interactive init.');
  });

  // 5.10 - a URL is remote even though it also ends in .json and contains slashes.
  const remoteInitServer = http.createServer((req, res) => {
    if (req.url === '/remote-integration.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          title: 'Remote Integration',
          steps: [{ id: 'remote-step', prompt: 'Ship {{project.name}} remotely.' }]
        })
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => remoteInitServer.listen(0, '127.0.0.1', resolve));
  try {
    const remoteUrl = `http://127.0.0.1:${remoteInitServer.address().port}/remote-integration.json`;
    await withInitTempDir('buildwithai-cli-remote-', async (dir) => {
      const result = await runInitCliAsync(dir, ['-y', '--template', remoteUrl, '--name', 'Remote CLI App']);
      assert.strictEqual(
        result.status,
        0,
        `A remote template must succeed. timedOut=${result.timedOut} Output: ${initCliOutput(result)}`
      );
      const state = loadState(dir);
      assert.strictEqual(state.templateId, 'remote-integration', 'Remote ids come from the URL path');
      assert.strictEqual(state.templateTitle, 'Remote Integration');
      assert.ok(
        fs.existsSync(path.join(getStorageDir(dir), 'template.json')),
        'A remote template must be persisted for later commands'
      );
      console.log('  ✔ A URL is classified as remote before the file heuristics.');
    });

    await withInitTempDir('buildwithai-cli-remote-missing-', async (dir) => {
      const missingUrl = `http://127.0.0.1:${remoteInitServer.address().port}/missing-template.json`;
      const result = await runInitCliAsync(dir, ['-y', '--template', missingUrl, '--name', 'Remote Missing']);
      assert.strictEqual(result.status, 1, `A failed remote load must exit 1. Output: ${initCliOutput(result)}`);
      assert.ok(
        initCliOutput(result).includes('Failed to load remote template'),
        'A failed fetch must explain the failure'
      );
      assert.strictEqual(initStateExists(dir), false, 'A failed remote load must not write state.json');
      console.log('  ✔ A failed remote download exits 1 and writes nothing.');
    });
  } finally {
    await new Promise((resolve) => remoteInitServer.close(resolve));
  }

  await withInitTempDir('buildwithai-step-validation-', (dir) => {
    console.log('\n▶ Test: jump and history step number validation (#281)');
    const initRes = runInitCli(dir, ['-y']);
    assert.strictEqual(initRes.status, 0, `init must succeed. Output: ${initCliOutput(initRes)}`);

    const initialState = loadState(dir);
    const totalSteps = initialState.totalSteps;
    assert.ok(Number.isInteger(totalSteps) && totalSteps >= 2, 'default template must have at least 2 steps');

    const runCli = (args) =>
      spawnSync(process.execPath, [initCliBin, ...args], {
        cwd: dir,
        env: initCliEnv,
        encoding: 'utf8',
        timeout: 10000,
        stdio: ['ignore', 'pipe', 'pipe']
      });

    const invalidInputs = ['abc', '0', '-1', '1.5', '1.0', '1e2', '0x1', '', String(totalSteps + 1)];
    for (const invalid of invalidInputs) {
      const jumpRes = runCli(['jump', '--', invalid]);
      assert.strictEqual(jumpRes.status, 1, `jump ${JSON.stringify(invalid)} must exit 1`);
      assert.ok(
        jumpRes.stderr.includes(`Invalid step number. Must be between 1 and ${totalSteps}.`),
        `jump ${JSON.stringify(invalid)} must show valid range. stderr: ${jumpRes.stderr}`
      );
    }
    assert.strictEqual(loadState(dir).currentStep, 1, 'invalid jump calls must not mutate currentStep');

    for (const boundary of [1, totalSteps]) {
      const jumpOk = runCli(['jump', String(boundary)]);
      assert.strictEqual(jumpOk.status, 0, `jump ${boundary} must exit 0. stderr: ${jumpOk.stderr}`);
      assert.strictEqual(loadState(dir).currentStep, boundary, `jump ${boundary} must update currentStep`);
    }

    saveHistory(1, '# Step 1 history\n', dir);
    saveHistory(totalSteps, `# Step ${totalSteps} history\n`, dir);

    for (const invalidFormat of ['abc', '0', '-1', '1.5', '1.0', '1e2', '0x1', '']) {
      const histRes = runCli(['history', '--', invalidFormat]);
      assert.strictEqual(histRes.status, 1, `history ${JSON.stringify(invalidFormat)} must exit 1`);
      assert.ok(
        histRes.stderr.includes('Step number must be a positive integer.'),
        `history ${JSON.stringify(invalidFormat)} must report positive integer error. stderr: ${histRes.stderr}`
      );
    }

    for (const extraArgs of [[], ['--json']]) {
      const outOfRange = String(totalSteps + 1);
      const histRangeRes = runCli(['history', outOfRange, ...extraArgs]);
      assert.strictEqual(histRangeRes.status, 1, `history ${outOfRange} must exit 1`);
      assert.ok(
        histRangeRes.stderr.includes(`Step number must be a positive integer between 1 and ${totalSteps}.`),
        `history ${outOfRange} must report valid range. stderr: ${histRangeRes.stderr}`
      );
    }

    for (const boundary of [1, totalSteps]) {
      const histOk = runCli(['history', String(boundary)]);
      assert.strictEqual(histOk.status, 0, `history ${boundary} must exit 0. stderr: ${histOk.stderr}`);
      assert.ok(histOk.stdout.includes(`# Step ${boundary} history`), `history ${boundary} must print saved content`);
    }
    console.log('  ✔ jump and history validate invalid and boundary step numbers.');
  });

  // Cleanup temp dir
  fs.rmSync(tempDir, { recursive: true, force: true });
  console.log('\n🎉 ALL TESTS PASSED SUCCESSFULLY! ✅\n');
}

runTests().catch((err) => {
  console.error('❌ Test failed:', err);
  process.exit(1);
});
