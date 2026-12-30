const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { resolveStepPrompt } = require('../lib/promptEngine');
const { parseDecisions } = require('../lib/decisionParser');
const { setByPath } = require('../lib/contextBuilder');

const CLI = path.join(__dirname, '..', 'bin', 'cli.js');
const TEMPLATES_DIR = path.join(__dirname, '..', 'templates');
const PLACEHOLDER_RE = /\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g;

function cliEnv() {
  return {
    ...process.env,
    BUILD_WITH_AI_BRANCH_SCOPED: '0',
    BUILD_WITH_AI_NO_COPY: '1',
    FORCE_COLOR: '0',
    NO_COLOR: '1'
  };
}

function runCli(cwd, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd, env: cliEnv() });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk.toString()));
    child.stderr.on('data', (chunk) => (stderr += chunk.toString()));
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

function auditShippedTemplates() {
  const files = fs
    .readdirSync(TEMPLATES_DIR)
    .filter((file) => file.endsWith('.json') && file !== 'index.json')
    .sort();
  assert.ok(files.length >= 11, `Expected at least 11 shipped templates, found ${files.length}`);

  for (const file of files) {
    const template = JSON.parse(fs.readFileSync(path.join(TEMPLATES_DIR, file), 'utf8'));
    const context = {
      project: {
        name: 'Dogfood Demo',
        type: template.type || path.basename(file, '.json'),
        templateId: path.basename(file, '.json'),
        templateTitle: template.title,
        experienceLevel: 'Intermediate',
        idea: 'A shared notes application'
      },
      decisions: {}
    };
    for (const step of template.steps) {
      const { resolvedPrompt, warnings } = resolveStepPrompt(step, context);
      const label = `${file} (${step.id})`;
      assert.deepStrictEqual(warnings, [], `${label} must resolve without warnings`);
      assert.ok(!resolvedPrompt.includes('[MISSING'), `${label} has an unresolved placeholder`);
      for (const [, key] of (step.prompt || '').matchAll(PLACEHOLDER_RE)) {
        assert.ok((step.requires || []).includes(key), `${label} uses {{${key}}} without listing it in requires`);
      }
      assert.deepStrictEqual(
        parseDecisions(resolvedPrompt, step.writes || []).found,
        {},
        `${label} prompt must not parse as its own answer`
      );
      for (const key of step.writes || []) {
        setByPath(context, key, `decision from ${step.id}`);
      }
    }
  }
  console.log(`  Audited prompt resolution and context contracts for all ${files.length} shipped templates.`);
}

async function dogfoodTemplate(templateId) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'buildwithai-dogfood-'));
  const projectDir = path.join(root, 'project');
  fs.mkdirSync(projectDir);
  const template = JSON.parse(fs.readFileSync(path.join(TEMPLATES_DIR, `${templateId}.json`), 'utf8'));
  const prompts = [];
  let currentStep = 1;

  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      const payload = JSON.parse(body);
      const prompt = payload.messages.map((message) => message.content).join('\n');
      prompts.push({ step: currentStep, prompt });
      const step = template.steps[currentStep - 1];
      const decisions = {};
      for (const key of step.writes || []) {
        decisions[key] = `chosen at step ${currentStep}`;
      }
      const reply =
        '```decisions\n' +
        JSON.stringify(decisions) +
        '\n```\n\n' +
        '```md dogfood/step-' +
        currentStep +
        '.md\n# Step ' +
        currentStep +
        ': ' +
        step.title +
        '\n```\n';
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: reply } }] }));
    });
  });

  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const { port } = server.address();
    const init = await runCli(projectDir, [
      'init',
      '-y',
      '-t',
      templateId,
      '--name',
      'Notes Hub',
      '--level',
      'Intermediate',
      '--idea',
      'A shared notes application'
    ]);
    assert.strictEqual(init.status, 0, `init failed:\n${init.stdout}\n${init.stderr}`);

    for (let i = 1; i <= template.steps.length; i++) {
      currentStep = i;
      const step = template.steps[i - 1];
      const nextJson = await runCli(projectDir, ['next', '--json']);
      assert.strictEqual(nextJson.status, 0, `next --json failed at step ${i}:\n${nextJson.stderr}`);
      const data = JSON.parse(nextJson.stdout);
      assert.strictEqual(data.step, i);
      assert.deepStrictEqual(data.warnings, [], `Step ${i} (${step.id}) reported warnings`);
      assert.ok(!data.prompt.includes('[MISSING'), `Step ${i} (${step.id}) has unresolved placeholders`);
      assert.deepStrictEqual(
        parseDecisions(data.prompt, step.writes || []).found,
        {},
        `Step ${i} (${step.id}) prompt parses as its own answer`
      );
      const context = JSON.parse(fs.readFileSync(path.join(projectDir, '.buildwithai', 'context.json'), 'utf8'));
      const contract = require('../lib/promptEngine').buildArchitecturalContract(context);
      if (contract) {
        assert.ok(data.prompt.startsWith(contract), `Step ${i} (${step.id}) is missing the architectural contract`);
      }

      const run = await runCli(projectDir, [
        'next',
        '--run',
        '--provider',
        'ollama',
        '--model',
        'dogfood',
        '--base-url',
        `http://127.0.0.1:${port}/v1`,
        '--context-window',
        '32768'
      ]);
      assert.strictEqual(run.status, 0, `next --run failed at step ${i} (${step.id}):\n${run.stdout}\n${run.stderr}`);
      assert.match(run.stdout, new RegExp(`Advanced to step ${i + 1}/${template.steps.length}`));
      assert.ok(fs.existsSync(path.join(projectDir, 'dogfood', `step-${i}.md`)));

      const updated = JSON.parse(fs.readFileSync(path.join(projectDir, '.buildwithai', 'context.json'), 'utf8'));
      for (const key of step.writes || []) {
        assert.strictEqual(
          require('../lib/contextBuilder').getByPath(updated, key),
          `chosen at step ${i}`,
          `Decision ${key} was not recorded at step ${i}`
        );
      }
    }

    assert.strictEqual(prompts.length, template.steps.length);
    assert.ok(
      prompts.some(({ prompt }) => prompt.includes('chosen at step 1')),
      'Earlier decisions must be injected into later prompts'
    );

    const state = JSON.parse(fs.readFileSync(path.join(projectDir, '.buildwithai', 'state.json'), 'utf8'));
    assert.strictEqual(state.currentStep, template.steps.length + 1);

    const validate = await runCli(projectDir, ['validate']);
    assert.strictEqual(validate.status, 0, `validate failed:\n${validate.stdout}\n${validate.stderr}`);

    const exported = await runCli(projectDir, ['export']);
    assert.strictEqual(exported.status, 0, `export failed:\n${exported.stdout}\n${exported.stderr}`);
    for (const file of ['README.md', 'BUILD_LOG.md', 'ARCHITECTURE.md', 'AGENTS.md']) {
      assert.ok(fs.existsSync(path.join(projectDir, file)), `export must generate ${file}`);
    }

    const rules = await runCli(projectDir, ['export', '--rules', '--skill']);
    assert.strictEqual(rules.status, 0, `export --rules --skill failed:\n${rules.stdout}\n${rules.stderr}`);
    for (const file of ['.cursorrules', 'CLAUDE.md', 'SKILL.md']) {
      assert.ok(fs.existsSync(path.join(projectDir, file)), `export --rules --skill must generate ${file}`);
    }
    console.log(`  Dogfooded ${templateId} end-to-end: ${template.steps.length} steps, export, rules, and skill.`);
  } finally {
    if (server.listening) {
      await new Promise((resolve) => server.close(resolve));
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function runTests() {
  console.log('▶ Test: prompt effectiveness audit across all shipped templates');
  auditShippedTemplates();
  console.log('\n▶ Test: end-to-end dogfooding workflow on web-app');
  await dogfoodTemplate('web-app');
}

runTests()
  .then(() => console.log('\ntest-dogfood: PASSED'))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
