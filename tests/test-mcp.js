const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');
const { PassThrough } = require('stream');

const {
  createMcpSession,
  getPrompt,
  isResponseMessage,
  listPrompts,
  parseSamplingResult,
  runMcpServer,
  SAMPLED_TOOL_DEFINITION
} = require('../lib/mcp');
const {
  initState,
  isInitialized,
  loadState,
  saveState,
  loadContext,
  loadHistory,
  getSnapshotsDir
} = require('../lib/state');
const { getTemplate } = require('../lib/promptEngine');

const TOOL = SAMPLED_TOOL_DEFINITION.name;
const GOOD_REPLY = [
  'Implemented the step.',
  '```src/sampled.js',
  'export const ok = true;',
  '```',
  '```../escape.js',
  'nope',
  '```',
  '```decisions',
  '{ "decisions.database": "PostgreSQL" }',
  '```'
].join('\n');

function textResult(text, extra = {}) {
  return {
    result: { role: 'assistant', model: 'host-model', stopReason: 'endTurn', content: { type: 'text', text }, ...extra }
  };
}

function createProject() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'buildwithai-mcp-sampling-'));
  const template = getTemplate('saas-mvp');
  initState(
    {
      projectName: 'Sampling Demo',
      templateId: 'saas-mvp',
      templateTitle: template.title,
      experienceLevel: 'Beginner',
      projectIdea: 'A demo',
      totalSteps: template.steps.length
    },
    dir
  );
  return dir;
}

/**
 * Fake MCP host: drives runMcpServer over in-memory streams and answers the
 * server's sampling/createMessage requests with onSample(request).
 * onSample may return { result }, { error }, or undefined to never answer.
 */
async function startHost(cwd, { sampling = true, onSample = () => textResult(GOOD_REPLY), requestTimeoutMs } = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  const done = runMcpServer({ stdin: input, stdout: output, cwd, requestTimeoutMs });
  const waiters = new Map();
  const samplingRequests = [];
  let nextId = 1;
  const send = (message) => input.write(`${JSON.stringify(message)}\n`);

  readline.createInterface({ input: output }).on('line', async (line) => {
    const message = JSON.parse(line);
    if (message.method === 'sampling/createMessage') {
      samplingRequests.push(message);
      const reply = await onSample(message);
      if (reply) send({ jsonrpc: '2.0', id: message.id, ...reply });
      return;
    }
    const waiter = waiters.get(message.id);
    if (waiter) {
      waiters.delete(message.id);
      waiter(message);
    }
  });

  const request = (method, params) =>
    new Promise((resolve) => {
      const id = nextId++;
      waiters.set(id, resolve);
      send({ jsonrpc: '2.0', id, method, params });
    });

  await request('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: sampling ? { sampling: {} } : {},
    clientInfo: { name: 'fake-host', version: '0.0.0' }
  });
  send({ jsonrpc: '2.0', method: 'notifications/initialized' });

  return {
    samplingRequests,
    request,
    callTool: async (args = {}) => (await request('tools/call', { name: TOOL, arguments: args })).result,
    callNamedTool: async (name, args = {}) => (await request('tools/call', { name, arguments: args })).result,
    listTools: async () => (await request('tools/list', {})).result.tools.map((tool) => tool.name),
    close: async () => {
      input.end();
      await done;
    }
  };
}

function snapshotExists(dir, step) {
  return fs.existsSync(path.join(getSnapshotsDir(dir), `step-${String(step).padStart(2, '0')}.json`));
}

async function testSessionRouting() {
  console.log('▶ Test: MCP session request routing');

  assert.strictEqual(isResponseMessage({ jsonrpc: '2.0', id: 1, result: {} }), true);
  assert.strictEqual(isResponseMessage({ jsonrpc: '2.0', id: 'a', error: { code: 1, message: 'x' } }), true);
  assert.strictEqual(isResponseMessage({ jsonrpc: '2.0', id: 1, method: 'ping' }), false);
  assert.strictEqual(isResponseMessage({ jsonrpc: '2.0', id: null, error: {} }), false);
  assert.strictEqual(isResponseMessage({ jsonrpc: '2.0', id: 1 }), false);
  assert.strictEqual(isResponseMessage([1]), false);
  console.log('  ✔ Responses are told apart from requests and notifications.');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'buildwithai-mcp-session-'));
  const sent = [];
  const session = createMcpSession({ cwd: dir, write: (message) => sent.push(message) });
  try {
    const ping = await session.handleMessage({ jsonrpc: '2.0', id: 7, method: 'ping' });
    assert.deepStrictEqual(ping, { jsonrpc: '2.0', id: 7, result: {} }, 'Client requests are still answered');
    assert.strictEqual(await session.handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);

    const first = session.sendRequest('test/one', { a: 1 });
    const second = session.sendRequest('test/two', {});
    assert.strictEqual(sent.length, 2);
    assert.strictEqual(sent[0].method, 'test/one');
    assert.deepStrictEqual(sent[0].params, { a: 1 });
    assert.notStrictEqual(sent[0].id, sent[1].id, 'Each outgoing request gets a unique id');
    assert.strictEqual(session.pendingCount(), 2);

    // Answer out of order: responses are matched by id, not position.
    assert.strictEqual(
      await session.handleMessage({ jsonrpc: '2.0', id: sent[1].id, error: { code: -1, message: 'User denied' } }),
      null
    );
    await assert.rejects(second, /client rejected test\/two: User denied/);
    await session.handleMessage({ jsonrpc: '2.0', id: sent[0].id, result: { ok: true } });
    assert.deepStrictEqual(await first, { ok: true });
    assert.strictEqual(session.pendingCount(), 0);

    assert.strictEqual(await session.handleMessage({ jsonrpc: '2.0', id: 'unknown', result: {} }), null);
    console.log('  ✔ Outgoing requests resolve or reject from matching responses, in any order.');

    await assert.rejects(session.sendRequest('test/slow', {}, { timeoutMs: 20 }), /did not answer test\/slow/);
    assert.strictEqual(session.pendingCount(), 0, 'Timed out requests are removed');
    console.log('  ✔ Unanswered requests time out.');

    const orphan = session.sendRequest('test/orphan', {});
    session.close();
    await assert.rejects(orphan, /closed before the client answered test\/orphan/);
    await assert.rejects(session.sendRequest('test/late', {}), /connection is closed/);
    assert.strictEqual(session.pendingCount(), 0);
    console.log('  ✔ Closing the session rejects outstanding and new requests.');
  } finally {
    session.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function testUnavailablePromptState() {
  const dir = createProject();
  try {
    // A JSON null reproduces a failed state load without relying on file permissions.
    const statePath = path.join(dir, '.buildwithai', 'state.json');
    fs.writeFileSync(statePath, 'null');
    assert.strictEqual(isInitialized(dir), true);
    assert.deepStrictEqual(listPrompts(dir), []);
    for (const name of ['build-with-ai', 'step-1']) {
      const { error } = getPrompt(dir, { name });
      assert.strictEqual(error.code, -32602);
      assert.match(error.message, /project state/i);
    }
    assert.strictEqual(fs.readFileSync(statePath, 'utf8'), 'null');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function testParseSamplingResult() {
  console.log('\n▶ Test: Sampling result parsing');
  assert.deepStrictEqual(parseSamplingResult(textResult('hi').result), {
    text: 'hi',
    model: 'host-model',
    stopReason: 'endTurn'
  });
  assert.strictEqual(
    parseSamplingResult({
      content: [
        { type: 'text', text: 'a' },
        { type: 'image', data: 'x' },
        { type: 'text', text: 'b' }
      ]
    }).text,
    'a\nb',
    'Arrays of content blocks join their text blocks'
  );
  assert.throws(() => parseSamplingResult({ content: { type: 'image', data: 'x' } }), /without text content/);
  assert.throws(() => parseSamplingResult(null), /empty sampling result/);
  console.log('  ✔ Text replies are extracted and non-text replies are rejected.');
}

async function testCapabilityNegotiation() {
  console.log('\n▶ Test: Sampling capability negotiation');
  const dir = createProject();
  try {
    const plain = await startHost(dir, { sampling: false });
    assert.ok(!(await plain.listTools()).includes(TOOL), 'Tool is hidden from clients without sampling');
    const refused = await plain.callTool();
    assert.strictEqual(refused.isError, true);
    assert.match(refused.content[0].text, /does not support sampling.*get_active_prompt/s);
    assert.strictEqual(plain.samplingRequests.length, 0, 'No sampling request is sent');
    await plain.close();

    const capable = await startHost(dir);
    assert.ok((await capable.listTools()).includes(TOOL), 'Tool is listed for clients with sampling');
    await capable.close();
    console.log('  ✔ execute_step_sampled is offered only to clients that declare sampling.');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'buildwithai-mcp-sampling-empty-'));
  try {
    const host = await startHost(emptyDir);
    const result = await host.callTool();
    assert.strictEqual(result.isError, true);
    assert.match(result.content[0].text, /No project found/);
    await host.close();
    console.log('  ✔ An uninitialized directory returns a helpful error.');
  } finally {
    fs.rmSync(emptyDir, { recursive: true, force: true });
  }
}

async function testSampledStep() {
  console.log('\n▶ Test: execute_step_sampled applies the host reply');
  const dir = createProject();
  try {
    const host = await startHost(dir);
    const result = await host.callTool({ maxTokens: 1234 });
    assert.ok(!result.isError, result.content[0].text);
    const summary = JSON.parse(result.content[0].text);

    const [sampleRequest] = host.samplingRequests;
    assert.strictEqual(host.samplingRequests.length, 1);
    assert.strictEqual(sampleRequest.params.maxTokens, 1234);
    assert.strictEqual(sampleRequest.params.includeContext, 'none');
    assert.match(sampleRequest.params.systemPrompt, /step 1 of \d+/);
    assert.match(sampleRequest.params.messages[0].content.text, /Sampling Demo/);
    assert.deepStrictEqual(
      sampleRequest.params.modelPreferences.hints.map((hint) => hint.name),
      ['Claude Opus 5.6', 'GPT-6.3 Astra', 'JEV'],
      'recommendedAI is split into model hints'
    );
    console.log('  ✔ The sampling request carries the step prompt, system prompt, maxTokens and model hints.');

    assert.strictEqual(summary.completedStep, 1);
    assert.strictEqual(summary.advancedToStep, 2);
    assert.strictEqual(summary.model, 'host-model');
    assert.deepStrictEqual(summary.filesWritten, [{ path: 'src/sampled.js', created: true, validationError: null }]);
    assert.deepStrictEqual(summary.skippedUnsafePaths, ['../escape.js']);
    assert.deepStrictEqual(summary.recordedDecisions, ['decisions.database']);
    assert.strictEqual(fs.readFileSync(path.join(dir, 'src', 'sampled.js'), 'utf8'), 'export const ok = true;');
    assert.ok(!fs.existsSync(path.join(dir, '..', 'escape.js')), 'Unsafe paths are never written');
    assert.strictEqual(loadContext(dir).decisions.database, 'PostgreSQL');
    assert.strictEqual(loadState(dir).currentStep, 2);
    assert.strictEqual(loadHistory(1, dir), GOOD_REPLY);
    assert.ok(snapshotExists(dir, 1), 'An undo snapshot is saved');
    await host.close();
    console.log('  ✔ Files, decisions, history, snapshot and step advancement are applied.');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function testWriteGuards() {
  console.log('\n▶ Test: execute_step_sampled applies the next --run write guards');
  const guardedReply = [
    '```src/bad.js',
    'function ( {',
    '```',
    '```src/fine.js',
    'module.exports = 1;',
    '```',
    '```decisions',
    '{ "framework": "Express" }',
    '```',
    '```src/cut.js',
    'const partial = 1;'
  ].join('\n');
  const dir = createProject();
  try {
    const host = await startHost(dir, { onSample: () => textResult(guardedReply) });
    const preview = JSON.parse((await host.callTool({ dryRun: true })).content[0].text);
    assert.deepStrictEqual(preview.skippedTruncatedPaths, ['src/cut.js'], 'Dry runs report truncated blocks');

    const result = await host.callTool();
    assert.ok(!result.isError, result.content[0].text);
    const summary = JSON.parse(result.content[0].text);
    assert.deepStrictEqual(
      summary.filesWritten.map((file) => file.path),
      ['src/fine.js']
    );
    assert.deepStrictEqual(summary.skippedTruncatedPaths, ['src/cut.js']);
    assert.strictEqual(summary.skippedInvalidFiles.length, 1);
    assert.strictEqual(summary.skippedInvalidFiles[0].path, 'src/bad.js');
    assert.match(summary.skippedInvalidFiles[0].reason, /invalid syntax/);
    assert.ok(!fs.existsSync(path.join(dir, 'src', 'bad.js')), 'Invalid syntax is never written over MCP');
    assert.ok(!fs.existsSync(path.join(dir, 'src', 'cut.js')), 'Truncated blocks are never written over MCP');
    assert.deepStrictEqual(summary.recordedDecisions, ['decisions.framework'], 'Decisions are namespaced');
    assert.strictEqual(loadContext(dir).decisions.framework, 'Express');
    await host.close();
    console.log('  ✔ Truncated blocks, invalid syntax and decision namespacing match next --run.');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function testDryRunAndValidation() {
  console.log('\n▶ Test: execute_step_sampled dry run and argument validation');
  const dir = createProject();
  try {
    const host = await startHost(dir);
    for (const args of [{ maxTokens: 0 }, { maxTokens: 1.5 }, { maxTokens: 999999 }, { dryRun: 'yes' }]) {
      const invalid = await host.callTool(args);
      assert.strictEqual(invalid.isError, true, `Rejects ${JSON.stringify(args)}`);
    }
    assert.strictEqual(host.samplingRequests.length, 0, 'Invalid arguments never reach the client');

    const preview = await host.callTool({ dryRun: true });
    const body = JSON.parse(preview.content[0].text);
    assert.strictEqual(body.dryRun, true);
    assert.deepStrictEqual(body.files, ['src/sampled.js']);
    assert.deepStrictEqual(body.decisions, { 'decisions.database': 'PostgreSQL' });
    assert.strictEqual(body.response, GOOD_REPLY);
    assert.ok(!fs.existsSync(path.join(dir, 'src')), 'Dry run writes no files');
    assert.strictEqual(loadState(dir).currentStep, 1, 'Dry run does not advance');
    assert.strictEqual(loadContext(dir).decisions.database, undefined, 'Dry run records no decisions');
    assert.ok(!snapshotExists(dir, 1), 'Dry run takes no snapshot');
    await host.close();
    console.log('  ✔ Invalid arguments are rejected and dry runs change nothing.');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function testFailures() {
  console.log('\n▶ Test: execute_step_sampled failure handling');
  const cases = [
    {
      name: 'client error',
      options: { onSample: () => ({ error: { code: -1, message: 'User rejected sampling request' } }) },
      expected: /Sampling failed: The client rejected sampling\/createMessage: User rejected/
    },
    {
      name: 'non-text reply',
      options: { onSample: () => ({ result: { role: 'assistant', content: { type: 'image', data: 'x' } } }) },
      expected: /without text content/
    },
    {
      name: 'timeout',
      options: { onSample: () => undefined, requestTimeoutMs: 50 },
      expected: /did not answer sampling\/createMessage/
    },
    {
      name: 'workflow moved while generating',
      options: {
        onSample: (request) => {
          const cwd = request.__cwd;
          const state = loadState(cwd);
          state.currentStep = 2;
          state.completedSteps = [1];
          saveState(state, cwd);
          return textResult(GOOD_REPLY);
        }
      },
      expected: /moved off step 1/
    }
  ];

  for (const testCase of cases) {
    const dir = createProject();
    try {
      const onSample = testCase.options.onSample;
      const host = await startHost(dir, {
        ...testCase.options,
        onSample: (request) => onSample(Object.assign(request, { __cwd: dir }))
      });
      const result = await host.callTool();
      assert.strictEqual(result.isError, true, `${testCase.name} is an error`);
      assert.match(result.content[0].text, testCase.expected);
      assert.ok(!fs.existsSync(path.join(dir, 'src')), `${testCase.name} writes no files`);
      assert.ok(!snapshotExists(dir, 1), `${testCase.name} leaves no snapshot`);
      assert.strictEqual(loadContext(dir).decisions.database, undefined, `${testCase.name} records nothing`);
      await host.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  console.log('  ✔ Client errors, non-text replies, timeouts and stale steps change nothing.');

  const dir = createProject();
  try {
    let release;
    const host = await startHost(dir, {
      onSample: () =>
        new Promise((resolve) => {
          release = () => resolve(textResult(GOOD_REPLY));
        })
    });
    const first = host.callTool();
    while (host.samplingRequests.length === 0) await new Promise((resolve) => setImmediate(resolve));
    const second = await host.callTool();
    assert.strictEqual(second.isError, true);
    assert.match(second.content[0].text, /still running/);
    release();
    assert.ok(!(await first).isError, 'The first call completes');
    assert.strictEqual(host.samplingRequests.length, 1, 'Only one sampling request is sent');
    assert.strictEqual(loadState(dir).currentStep, 2, 'The step advances exactly once');
    await host.close();
    console.log('  ✔ Concurrent calls are refused while a sampled step is running.');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  const closeDir = createProject();
  try {
    const host = await startHost(closeDir, { onSample: () => undefined });
    const pendingCall = host.callTool();
    while (host.samplingRequests.length === 0) await new Promise((resolve) => setImmediate(resolve));
    await host.close();
    const result = await Promise.race([pendingCall, new Promise((resolve) => setTimeout(() => resolve('hung'), 1000))]);
    assert.notStrictEqual(result, 'hung', 'Closing stdin settles the pending tool call');
    assert.strictEqual(loadState(closeDir).currentStep, 1);
    console.log('  ✔ Closing the connection mid-sampling shuts down cleanly without changes.');
  } finally {
    fs.rmSync(closeDir, { recursive: true, force: true });
  }
}

async function testUndoStep() {
  console.log('\n▶ Test: undo_step rolls back the latest completed step');
  const dir = createProject();
  try {
    const host = await startHost(dir);
    const empty = await host.callNamedTool('undo_step');
    assert.strictEqual(empty.isError, true);
    assert.match(empty.content[0].text, /Nothing to undo/);

    const done = await host.callNamedTool('complete_step', {
      decisions: { 'decisions.database': 'PostgreSQL' },
      response: '# Step 1 done\n\nPicked PostgreSQL.'
    });
    assert.ok(!done.isError, done.content[0].text);
    assert.strictEqual(loadState(dir).currentStep, 2);
    assert.ok(snapshotExists(dir, 1), 'complete_step saves an undo snapshot');
    assert.strictEqual(loadHistory(1, dir), '# Step 1 done\n\nPicked PostgreSQL.');

    const undone = await host.callNamedTool('undo_step');
    assert.ok(!undone.isError, undone.content[0].text);
    const summary = JSON.parse(undone.content[0].text);
    assert.strictEqual(summary.undoneStep, 1);
    assert.strictEqual(summary.currentStep, 1);
    assert.deepStrictEqual(summary.completedSteps, []);
    assert.strictEqual(loadState(dir).currentStep, 1);
    assert.strictEqual(loadContext(dir).decisions.database, undefined, 'Decisions roll back with the step');
    assert.strictEqual(loadHistory(1, dir), null, 'The history log is removed');
    assert.ok(!snapshotExists(dir, 1), 'The snapshot is consumed');

    const again = await host.callNamedTool('undo_step');
    assert.strictEqual(again.isError, true, 'A second undo has nothing left to roll back');
    await host.close();
    console.log('  ✔ undo_step restores state/context, removes history, and consumes the snapshot.');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function testCompleteStepDecisionNamespace() {
  console.log('\n▶ Test: complete_step stores unprefixed decisions under decisions.* (#255)');
  const dir = createProject();
  try {
    const host = await startHost(dir);
    const result = await host.callNamedTool('complete_step', {
      decisions: { database: 'PostgreSQL', auth: 'JWT', 'decisions.cache': 'Redis' },
      response: '# Step 1 done\n\nPicked the stack.'
    });
    assert.ok(!result.isError, result.content[0].text);
    const summary = JSON.parse(result.content[0].text);
    assert.deepStrictEqual(summary.recordedDecisions, ['decisions.database', 'decisions.auth', 'decisions.cache']);
    const context = loadContext(dir);
    assert.strictEqual(context.decisions.database, 'PostgreSQL');
    assert.strictEqual(context.decisions.auth, 'JWT');
    assert.strictEqual(context.decisions.cache, 'Redis');
    assert.strictEqual(context.database, undefined, 'Unprefixed keys are not written at the top level');
    assert.strictEqual(context.auth, undefined, 'Unprefixed keys are not written at the top level');
    assert.strictEqual(context.decisions.decisions, undefined, 'Pre-prefixed keys are not double-prefixed');
    await host.close();
    console.log('  ✔ complete_step namespaces decisions like the CLI runner.');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function testCompleteStepRejectsArrayDecisions() {
  console.log('\n▶ Test: complete_step rejects array decisions (#352)');
  const dir = createProject();
  try {
    const host = await startHost(dir);
    const result = await host.callNamedTool('complete_step', {
      decisions: ['PostgreSQL'],
      response: '# Step 1 done'
    });
    assert.strictEqual(result.isError, true);
    assert.match(result.content[0].text, /"decisions" must be an object/);
    assert.strictEqual(loadState(dir).currentStep, 1, 'Step is not advanced');
    assert.ok(!snapshotExists(dir, 1), 'Rejected array decision leaves no snapshot');
    assert.deepStrictEqual(loadContext(dir).decisions, {}, 'Context is not modified');
    await host.close();
    console.log('  ✔ Array decisions are rejected without touching state or context.');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function testExportRules() {
  console.log('\n▶ Test: export_rules syncs decisions into editor rule files');
  const dir = createProject();
  try {
    const host = await startHost(dir);
    const invalid = await host.callNamedTool('export_rules', { dryRun: 'yes' });
    assert.strictEqual(invalid.isError, true);
    assert.match(invalid.content[0].text, /"dryRun" must be a boolean/);

    const preview = await host.callNamedTool('export_rules', { dryRun: true });
    assert.ok(!preview.isError, preview.content[0].text);
    const listed = JSON.parse(preview.content[0].text);
    assert.strictEqual(listed.dryRun, true);
    assert.ok(listed.files.includes('.cursorrules'));
    assert.ok(listed.files.includes('CLAUDE.md'));
    assert.ok(listed.files.includes('AGENTS.md'));
    assert.ok(!fs.existsSync(path.join(dir, '.cursorrules')), 'Dry run writes no files');
    assert.ok(!fs.existsSync(path.join(dir, 'AGENTS.md')), 'Dry run writes no AGENTS.md');

    await host.callNamedTool('complete_step', { decisions: { 'decisions.database': 'PostgreSQL' } });
    const synced = await host.callNamedTool('export_rules');
    assert.ok(!synced.isError, synced.content[0].text);
    const summary = JSON.parse(synced.content[0].text);
    assert.strictEqual(summary.dryRun, false);
    for (const file of ['.cursorrules', '.windsurfrules', 'CLAUDE.md', 'AGENTS.md']) {
      const filePath = path.join(dir, file);
      assert.ok(fs.existsSync(filePath), `${file} is written`);
      assert.match(fs.readFileSync(filePath, 'utf8'), /PostgreSQL/, `${file} carries the recorded decision`);
    }
    assert.match(
      fs.readFileSync(path.join(dir, '.cursor', 'rules', 'project-decisions.mdc'), 'utf8'),
      /PostgreSQL/,
      'The Cursor .mdc rule file is synced too'
    );
    await host.close();
    console.log('  ✔ export_rules lists files on dry run and syncs decisions into every rule file.');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function testInitProject() {
  console.log('\n▶ Test: init_project bootstraps an uninitialized directory');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'buildwithai-mcp-init-'));
  try {
    const host = await startHost(dir);
    assert.ok((await host.listTools()).includes('init_project'), 'init_project is listed before init');

    const missing = await host.callNamedTool('init_project', { projectIdea: 'A demo' });
    assert.strictEqual(missing.isError, true);
    assert.match(missing.content[0].text, /"projectName" is required/);

    const unknown = await host.callNamedTool('init_project', {
      templateId: 'no-such-template',
      projectName: 'Demo',
      projectIdea: 'A demo'
    });
    assert.strictEqual(unknown.isError, true);
    assert.match(unknown.content[0].text, /Unknown template/);

    const badLevel = await host.callNamedTool('init_project', {
      projectName: 'Demo',
      projectIdea: 'A demo',
      experienceLevel: 'Expert'
    });
    assert.strictEqual(badLevel.isError, true);
    assert.match(badLevel.content[0].text, /experienceLevel/);

    const created = await host.callNamedTool('init_project', {
      templateId: 'saas-mvp',
      projectName: 'MCP Init Demo',
      projectIdea: 'A demo project',
      experienceLevel: 'Beginner'
    });
    assert.ok(!created.isError, created.content[0].text);
    const summary = JSON.parse(created.content[0].text);
    assert.strictEqual(summary.projectName, 'MCP Init Demo');
    assert.strictEqual(summary.templateId, 'saas-mvp');
    assert.strictEqual(summary.currentStep, 1);
    assert.ok(summary.totalSteps > 0);
    assert.strictEqual(isInitialized(dir), true);
    assert.strictEqual(loadState(dir).projectName, 'MCP Init Demo');

    const status = await host.callNamedTool('get_workflow_status');
    assert.ok(!status.isError, status.content[0].text);
    assert.strictEqual(JSON.parse(status.content[0].text).projectName, 'MCP Init Demo');

    const again = await host.callNamedTool('init_project', { projectName: 'Demo', projectIdea: 'A demo' });
    assert.strictEqual(again.isError, true);
    assert.match(again.content[0].text, /already initialized/);
    await host.close();
    console.log('  ✔ init_project validates arguments, bootstraps the project, and refuses a second init.');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

let completed = false;
// A pending promise with nothing keeping the event loop alive would end the
// process early with exit code 0; treat that as a failure.
process.on('exit', (code) => {
  if (!completed && code === 0) {
    console.error('MCP tests exited before finishing.');
    process.exitCode = 1;
  }
});

async function runTests() {
  await testSessionRouting();
  testUnavailablePromptState();
  await testParseSamplingResult();
  await testCapabilityNegotiation();
  await testSampledStep();
  await testWriteGuards();
  await testDryRunAndValidation();
  await testFailures();
  await testUndoStep();
  await testCompleteStepDecisionNamespace();
  await testCompleteStepRejectsArrayDecisions();
  await testExportRules();
  await testInitProject();
  completed = true;
  console.log('\nAll MCP tests passed.');
}

runTests().catch((err) => {
  console.error('MCP test failed:', err);
  process.exit(1);
});
