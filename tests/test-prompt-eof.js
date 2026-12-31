const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { initState, loadState, loadContext, saveContext, saveSnapshot, loadSnapshot } = require('../lib/state');

const cli = path.resolve(__dirname, '../bin/cli.js');
const ui = path.resolve(__dirname, '../lib/ui.js');
const clipboard = path.resolve(__dirname, '../lib/clipboard.js');

function run(args, cwd, input = '') {
  const result = spawnSync(process.execPath, args, {
    cwd,
    input,
    encoding: 'utf8',
    timeout: 10000,
    env: { ...process.env, BUILD_WITH_AI_BRANCH_SCOPED: '0', FORCE_COLOR: '0', NO_COLOR: '1' }
  });
  assert.ifError(result.error);
  return result;
}

function expectInputEnded(result) {
  assert.strictEqual(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /Input ended before all prompts were answered/);
  assert.match(result.stderr, /interactive terminal or pipe/);
  assert.doesNotMatch(result.stderr, /ERR_USE_AFTER_CLOSE|at Interface\.pause|at PromptUI\./);
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'buildwithai-prompt-eof-'));
try {
  // Neither invoking init nor the default menu with closed stdin may initialize a project.
  for (const args of [['init'], []]) {
    const result = run([cli, ...args], root);
    expectInputEnded(result);
    assert.match(result.stderr, /--yes/);
    assert(!fs.existsSync(path.join(root, '.buildwithai')));
  }

  // Real inquirer calls still accept answers on a pipe, including explicit blank/default answers.
  const question = "{ type: 'input', name: 'answer', message: 'Enter an answer:', default: 'default-answer' }";
  const onePrompt = `require(${JSON.stringify(ui)}).safePrompt([${question}])
    .then(answer => console.log('ANSWER=' + JSON.stringify(answer)))`;
  for (const [input, answer] of [
    ['provided\n', 'provided'],
    ['\n', 'default-answer']
  ]) {
    const result = run(['-e', onePrompt], root, input);
    assert.strictEqual(result.status, 0, result.stdout + result.stderr);
    assert(result.stdout.includes('ANSWER=' + JSON.stringify({ answer })));
    assert.strictEqual(result.stderr, '');
  }

  const prefilled = run(
    [
      '-e',
      `require(${JSON.stringify(ui)}).safePrompt([${question}], { answer: 'prefilled' })
    .then(answer => console.log('ANSWER=' + JSON.stringify(answer)))`
    ],
    root
  );
  assert.strictEqual(prefilled.status, 0, prefilled.stdout + prefilled.stderr);
  assert(prefilled.stdout.includes('ANSWER={"answer":"prefilled"}'));
  assert.strictEqual(prefilled.stderr, '');

  // If stdin is exhausted between calls, the second prompt must fail, not hang or succeed.
  const twoPrompts = `(async () => {
    const { safePrompt } = require(${JSON.stringify(ui)});
    await safePrompt([${question}]);
    console.log('FIRST ANSWER SAVED');
    await safePrompt([${question}]);
    console.log('SECOND ANSWER SAVED');
  })()`;
  const partial = run(['-e', twoPrompts], root, 'one\n');
  expectInputEnded(partial);
  assert.match(partial.stdout, /FIRST ANSWER SAVED/);
  assert.doesNotMatch(partial.stdout, /SECOND ANSWER SAVED/);

  // Full CLI path: one clipboard decision was found, then the input for the remaining one ends.
  const template = {
    id: 'prompt-eof',
    title: 'Prompt EOF',
    steps: [
      {
        id: 'first',
        title: 'First step',
        prompt: 'Choose a framework and database.',
        writes: ['decisions.framework', 'decisions.database']
      }
    ]
  };
  initState(
    {
      projectName: 'EOF test',
      templateId: template.id,
      templateTitle: template.title,
      experienceLevel: 'Beginner',
      projectIdea: 'Test an incomplete clipboard response.',
      totalSteps: 1,
      customTemplate: template
    },
    root
  );
  const preload = path.join(root, 'done-clipboard-preload.js');
  fs.writeFileSync(
    preload,
    `require(process.env.BWA_CLIPBOARD_MODULE).readFromClipboard = async () => process.env.BWA_CLIPBOARD_TEXT;
process.argv = [process.argv[0], process.env.BWA_CLI, 'done', '--from-clipboard'];
require(process.env.BWA_CLI);`
  );
  const runDoneWithClipboard = (text, input = '', env = {}) =>
    spawnSync(process.execPath, [preload], {
      cwd: root,
      input,
      encoding: 'utf8',
      timeout: 10000,
      env: {
        ...process.env,
        BUILD_WITH_AI_BRANCH_SCOPED: '0',
        FORCE_COLOR: '0',
        NO_COLOR: '1',
        BWA_CLIPBOARD_MODULE: clipboard,
        BWA_CLI: cli,
        BWA_CLIPBOARD_TEXT: text,
        ...env
      }
    });

  const done = runDoneWithClipboard('Framework: React');
  expectInputEnded(done);
  assert.match(done.stdout, /not detected/);
  assert.strictEqual(loadState(root).currentStep, 1, 'EOF must not advance the workflow');
  const context = loadContext(root);
  assert.strictEqual(context.decisions.framework, undefined);
  assert.strictEqual(context.decisions.database, undefined);
  assert.strictEqual(loadSnapshot(1, root), null, 'EOF must remove the interrupted snapshot');

  const interrupted = runDoneWithClipboard('Framework: React\nDatabase: PostgreSQL');
  expectInputEnded(interrupted);
  assert.match(interrupted.stdout, /Expected outcomes for this step/);
  assert.strictEqual(loadState(root).currentStep, 1, 'EOF at confirmation must not advance the workflow');
  assert.strictEqual(loadSnapshot(1, root), null, 'EOF at confirmation must remove the snapshot');
  const restored = loadContext(root);
  assert.strictEqual(restored.decisions.framework, undefined);
  assert.strictEqual(restored.decisions.database, undefined);

  const retry = runDoneWithClipboard('Framework: React\nDatabase: PostgreSQL', '\n');
  assert.strictEqual(retry.status, 0, retry.stdout + retry.stderr);
  assert.strictEqual(loadState(root).currentStep, 2);
  const retriedContext = loadContext(root);
  assert.strictEqual(retriedContext.decisions.framework, 'React');
  assert.strictEqual(retriedContext.decisions.database, 'PostgreSQL');

  // If the branch changes during the confirmation prompt, rollback must skip
  // instead of touching the other branch's context or snapshot.
  const branchRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'buildwithai-branch-eof-'));
  try {
    const git = (args) => {
      const result = spawnSync('git', args, { cwd: branchRoot, encoding: 'utf8' });
      assert.strictEqual(result.status, 0, result.stderr);
    };
    git(['init', '-q']);
    git(['config', 'user.email', 'test@example.com']);
    git(['config', 'user.name', 'Test']);
    fs.writeFileSync(path.join(branchRoot, 'README.md'), 'test\n');
    git(['add', 'README.md']);
    git(['commit', '-q', '-m', 'init']);
    git(['checkout', '-q', '-b', 'branch-a']);
    const previousScoped = process.env.BUILD_WITH_AI_BRANCH_SCOPED;
    process.env.BUILD_WITH_AI_BRANCH_SCOPED = '1';
    try {
      initState(
        {
          projectName: 'Branch A EOF test',
          templateId: template.id,
          templateTitle: template.title,
          experienceLevel: 'Beginner',
          projectIdea: 'Test branch scoped rollback.',
          totalSteps: 1,
          customTemplate: template
        },
        branchRoot
      );
      git(['checkout', '-q', '-b', 'branch-b']);
      initState(
        {
          projectName: 'Branch B EOF test',
          templateId: template.id,
          templateTitle: template.title,
          experienceLevel: 'Beginner',
          projectIdea: 'Test branch scoped rollback.',
          totalSteps: 1,
          customTemplate: template
        },
        branchRoot
      );
      saveContext({ decisions: { framework: 'Vue', database: 'SQLite' } }, branchRoot);
      saveSnapshot(1, branchRoot);
      git(['checkout', '-q', 'branch-a']);

      const switchPreload = path.join(root, 'branch-switch-preload.js');
      fs.writeFileSync(
        switchPreload,
        `const { execFileSync } = require('child_process');
require(process.env.BWA_CLIPBOARD_MODULE).readFromClipboard = async () => process.env.BWA_CLIPBOARD_TEXT;
const ui = require(process.env.BWA_UI_MODULE);
ui.safePrompt = async () => {
  execFileSync('git', ['checkout', '-q', process.env.BWA_SWITCH_BRANCH], { cwd: process.cwd() });
  const error = new Error('Input ended before all prompts were answered. Use an interactive terminal or pipe input.');
  error.code = 'PROMPT_INPUT_ENDED';
  throw error;
};
process.argv = [process.argv[0], process.env.BWA_CLI, 'done', '--from-clipboard'];
require(process.env.BWA_CLI);`
      );
      const switched = spawnSync(process.execPath, [switchPreload], {
        cwd: branchRoot,
        input: '',
        encoding: 'utf8',
        timeout: 10000,
        env: {
          ...process.env,
          BUILD_WITH_AI_BRANCH_SCOPED: '1',
          FORCE_COLOR: '0',
          NO_COLOR: '1',
          BWA_CLIPBOARD_MODULE: clipboard,
          BWA_UI_MODULE: ui,
          BWA_CLI: cli,
          BWA_CLIPBOARD_TEXT: 'Framework: React\nDatabase: PostgreSQL',
          BWA_SWITCH_BRANCH: 'branch-b'
        }
      });
      assert.strictEqual(switched.status, 1, switched.stdout + switched.stderr);
      git(['checkout', '-q', 'branch-a']);
      const branchAContext = loadContext(branchRoot);
      assert.strictEqual(branchAContext.decisions.framework, undefined, 'interrupted branch decisions cleared');
      assert.strictEqual(branchAContext.decisions.database, undefined, 'interrupted branch decisions cleared');
      assert.strictEqual(loadSnapshot(1, branchRoot), null, 'interrupted branch snapshot removed');
      git(['checkout', '-q', 'branch-b']);
      assert.strictEqual(loadContext(branchRoot).decisions.framework, 'Vue', 'other branch context preserved');
      assert.notStrictEqual(loadSnapshot(1, branchRoot), null, 'other branch snapshot preserved');
    } finally {
      if (previousScoped === undefined) delete process.env.BUILD_WITH_AI_BRANCH_SCOPED;
      else process.env.BUILD_WITH_AI_BRANCH_SCOPED = previousScoped;
    }
  } finally {
    fs.rmSync(branchRoot, { recursive: true, force: true });
  }

  // EOF at the missing-target prompt must not restore an older context over
  // a decision another terminal saved after the snapshot was taken.
  const concurrentRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'buildwithai-concurrent-eof-'));
  try {
    const missingTemplate = {
      id: 'missing-target',
      title: 'Missing target',
      steps: [
        {
          id: 'first',
          title: 'First step',
          prompt: 'Create the missing file.',
          targetFiles: ['missing.txt'],
          writes: ['decisions.framework']
        }
      ]
    };
    initState(
      {
        projectName: 'Concurrent EOF test',
        templateId: missingTemplate.id,
        templateTitle: missingTemplate.title,
        experienceLevel: 'Beginner',
        projectIdea: 'Test that rollback preserves concurrent context edits.',
        totalSteps: 1,
        customTemplate: missingTemplate
      },
      concurrentRoot
    );
    const concurrentPreload = path.join(root, 'concurrent-eof-preload.js');
    fs.writeFileSync(
      concurrentPreload,
      `const ui = require(process.env.BWA_UI_MODULE);
const state = require(process.env.BWA_STATE_MODULE);
ui.safePrompt = async () => {
  state.saveContext({ decisions: { framework: 'Concurrent' } }, process.cwd());
  const error = new Error('Input ended before all prompts were answered. Use an interactive terminal or pipe input.');
  error.code = 'PROMPT_INPUT_ENDED';
  throw error;
};
process.argv = [process.argv[0], process.env.BWA_CLI, 'done'];
require(process.env.BWA_CLI);`
    );
    const concurrent = spawnSync(process.execPath, [concurrentPreload], {
      cwd: concurrentRoot,
      input: '',
      encoding: 'utf8',
      timeout: 10000,
      env: {
        ...process.env,
        BUILD_WITH_AI_BRANCH_SCOPED: '0',
        FORCE_COLOR: '0',
        NO_COLOR: '1',
        BWA_UI_MODULE: ui,
        BWA_STATE_MODULE: path.resolve(__dirname, '../lib/state.js'),
        BWA_CLI: cli
      }
    });
    expectInputEnded(concurrent);
    assert.strictEqual(loadContext(concurrentRoot).decisions.framework, 'Concurrent');
    assert.strictEqual(loadSnapshot(1, concurrentRoot), null, 'EOF must remove the snapshot');
    assert.strictEqual(loadState(concurrentRoot).currentStep, 1, 'EOF must not advance the workflow');
  } finally {
    fs.rmSync(concurrentRoot, { recursive: true, force: true });
  }

  // Rollback after done wrote context must remove only done's keys and keep a
  // decision another terminal saved in the meantime.
  const rollbackRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'buildwithai-rollback-keys-'));
  try {
    initState(
      {
        projectName: 'Rollback keys test',
        templateId: template.id,
        templateTitle: template.title,
        experienceLevel: 'Beginner',
        projectIdea: 'Test key-level rollback with a concurrent set.',
        totalSteps: 1,
        customTemplate: template
      },
      rollbackRoot
    );
    const rollbackPreload = path.join(root, 'rollback-keys-preload.js');
    fs.writeFileSync(
      rollbackPreload,
      `const state = require(process.env.BWA_STATE_MODULE);
const { setByPath } = require(process.env.BWA_CONTEXT_MODULE);
const ui = require(process.env.BWA_UI_MODULE);
require(process.env.BWA_CLIPBOARD_MODULE).readFromClipboard = async () => process.env.BWA_CLIPBOARD_TEXT;
ui.safePrompt = async () => {
  const context = state.loadContext(process.cwd());
  setByPath(context, 'decisions.note', 'keep me');
  state.saveContext(context, process.cwd());
  const error = new Error('Input ended before all prompts were answered. Use an interactive terminal or pipe input.');
  error.code = 'PROMPT_INPUT_ENDED';
  throw error;
};
process.argv = [process.argv[0], process.env.BWA_CLI, 'done', '--from-clipboard'];
require(process.env.BWA_CLI);`
    );
    const rolledBack = spawnSync(process.execPath, [rollbackPreload], {
      cwd: rollbackRoot,
      input: '',
      encoding: 'utf8',
      timeout: 10000,
      env: {
        ...process.env,
        BUILD_WITH_AI_BRANCH_SCOPED: '0',
        FORCE_COLOR: '0',
        NO_COLOR: '1',
        BWA_STATE_MODULE: path.resolve(__dirname, '../lib/state.js'),
        BWA_CONTEXT_MODULE: path.resolve(__dirname, '../lib/contextBuilder.js'),
        BWA_UI_MODULE: ui,
        BWA_CLI: cli,
        BWA_CLIPBOARD_MODULE: clipboard,
        BWA_CLIPBOARD_TEXT: 'Framework: React\nDatabase: PostgreSQL'
      }
    });
    expectInputEnded(rolledBack);
    const rolledBackContext = loadContext(rollbackRoot);
    assert.strictEqual(rolledBackContext.decisions.framework, undefined, 'done decision must be rolled back');
    assert.strictEqual(rolledBackContext.decisions.database, undefined, 'done decision must be rolled back');
    assert.strictEqual(rolledBackContext.decisions.note, 'keep me', 'concurrent decision must be kept');
    assert.strictEqual(loadSnapshot(1, rollbackRoot), null, 'EOF must remove the snapshot');
    assert.strictEqual(loadState(rollbackRoot).currentStep, 1, 'EOF must not advance the workflow');
  } finally {
    fs.rmSync(rollbackRoot, { recursive: true, force: true });
  }
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
console.log('Prompt EOF and piped input regression checks passed.');
