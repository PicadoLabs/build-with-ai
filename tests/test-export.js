const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { initState } = require('../lib/state');

const CLI = path.join(__dirname, '..', 'bin', 'cli.js');
const GUIDANCE_FILES = ['AGENTS.md', 'ARCHITECTURE.md', 'SKILL.md'];
const PLANNED_FILES = ['README.md', 'BUILD_LOG.md', 'CONTEXT.md', ...GUIDANCE_FILES];
const USER_CONTENT = 'Written by the user\n';

const project = fs.mkdtempSync(path.join(os.tmpdir(), 'bwai-export-'));

function runExport(...args) {
  const result = spawnSync(process.execPath, [CLI, 'export', '--skill', ...args], {
    cwd: project,
    encoding: 'utf8',
    timeout: 10000
  });
  assert.ifError(result.error);
  assert.strictEqual(result.status, 0, result.stderr);
  return result.stdout;
}

/** Maps every file below the project to its content, so any write shows up as a difference. */
function snapshot() {
  const files = {};
  for (const entry of fs.readdirSync(project, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath, entry.name);
    files[path.relative(project, file)] = fs.readFileSync(file, 'utf8');
  }
  return files;
}

const read = (file) => fs.readFileSync(path.join(project, file), 'utf8');
const lineFor = (output, file) => output.split('\n').find((line) => line.includes(file));

function run() {
  try {
    initState(
      {
        projectName: 'Export Test',
        templateId: 'web-app',
        templateTitle: 'Web App',
        experienceLevel: 'Beginner',
        projectIdea: 'A small web app',
        totalSteps: 1
      },
      project
    );

    // --dry-run lists every planned file and writes none of them.
    const before = snapshot();
    const preview = runExport('--dry-run');
    for (const file of PLANNED_FILES) assert(lineFor(preview, file), `dry run should list ${file}`);
    assert.deepStrictEqual(snapshot(), before, 'dry run must not create or change any file');

    // Existing guidance files belong to the user: the dry run says so and the export keeps them.
    for (const file of GUIDANCE_FILES) fs.writeFileSync(path.join(project, file), USER_CONTENT);
    const previewWithFiles = runExport('--dry-run');
    for (const file of GUIDANCE_FILES) {
      assert(lineFor(previewWithFiles, file).includes('will be preserved'), `dry run should mark ${file} as preserved`);
    }
    runExport();
    assert(fs.existsSync(path.join(project, 'BUILD_LOG.md')), 'export should still write the other files');
    for (const file of GUIDANCE_FILES) assert.strictEqual(read(file), USER_CONTENT, `${file} must be preserved`);

    // --force replaces them, but not during a dry run.
    const beforeForce = snapshot();
    const forcedPreview = runExport('--dry-run', '--force');
    assert(!forcedPreview.includes('will be preserved'), 'a forced dry run preserves nothing');
    assert.deepStrictEqual(snapshot(), beforeForce, 'a forced dry run must not create or change any file');
    runExport('--force');
    for (const file of GUIDANCE_FILES)
      assert.notStrictEqual(read(file), USER_CONTENT, `--force should replace ${file}`);

    console.log('export dry run and overwrite protection: OK');
  } finally {
    fs.rmSync(project, { recursive: true, force: true });
  }
}

run();
