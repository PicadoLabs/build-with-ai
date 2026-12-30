const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { initState, loadState, loadContext, loadSnapshot } = require('../lib/state');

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
  const done = run(
    [
      '-e',
      `require(${JSON.stringify(clipboard)}).readFromClipboard = async () => 'Framework: React';
    process.argv = [process.argv[0], ${JSON.stringify(cli)}, 'done', '--from-clipboard'];
    require(${JSON.stringify(cli)});`
    ],
    root
  );
  expectInputEnded(done);
  assert.match(done.stdout, /not detected/);
  assert.strictEqual(loadState(root).currentStep, 1, 'EOF must not advance the workflow');
  const context = loadContext(root);
  assert.strictEqual(context.decisions.framework, undefined);
  assert.strictEqual(context.decisions.database, undefined);
  assert.strictEqual(loadSnapshot(1, root), null, 'EOF must remove the interrupted snapshot');

  const runDoneWithClipboard = (text, input = '') =>
    run(
      [
        '-e',
        `require(${JSON.stringify(clipboard)}).readFromClipboard = async () => ${JSON.stringify(text)};
    process.argv = [process.argv[0], ${JSON.stringify(cli)}, 'done', '--from-clipboard'];
    require(${JSON.stringify(cli)});`
      ],
      root,
      input
    );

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
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
console.log('Prompt EOF and piped input regression checks passed.');
