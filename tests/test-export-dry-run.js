const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { isDeepStrictEqual } = require('util');
const { initState } = require('../lib/state');

// `export --dry-run` must change nothing on disk and list exactly what the real run then writes.
const cli = path.join(__dirname, '..', 'bin', 'cli.js');
const USER_TEXT = 'User-authored content, keep me.\n';
const SEEDED = ['README.md', 'ARCHITECTURE.md', 'AGENTS.md', 'SKILL.md'];

const CONTEXT = path.join('.buildwithai', 'CONTEXT.md');
const DOCS = ['README.md', 'BUILD_LOG.md', CONTEXT, 'ARCHITECTURE.md', 'AGENTS.md'];
const RULES = [
  '.cursorrules',
  path.join('.cursor', 'rules', 'project-decisions.mdc'),
  '.windsurfrules',
  'CLAUDE.md',
  path.join('.github', 'copilot-instructions.md'),
  'AGENTS.md'
];
const OUT_DIR = ['README.md', 'BUILD_LOG.md', 'CONTEXT.md', 'ARCHITECTURE.md', 'AGENTS.md', 'SKILL.md'].map((file) =>
  path.join('docs', 'out', file)
);
const UPDATED = ['README.ai.md', 'BUILD_LOG.md', CONTEXT];

// [args, written in a fresh project, written over user files, preserved there]
const CASES = [
  [[], DOCS, UPDATED, ['ARCHITECTURE.md', 'AGENTS.md']],
  [['--skill'], [...DOCS, 'SKILL.md'], UPDATED, ['ARCHITECTURE.md', 'AGENTS.md', 'SKILL.md']],
  [['--skill', '--force'], [...DOCS, 'SKILL.md'], [...DOCS, 'SKILL.md'], []],
  [['--rules'], RULES, RULES, []],
  [['--rules', '--skill'], [...RULES, 'SKILL.md'], RULES, ['SKILL.md']],
  [['--rules', '--skill', '--force'], [...RULES, 'SKILL.md'], [...RULES, 'SKILL.md'], []],
  [['--skill', '--out-dir', 'docs/out'], OUT_DIR, OUT_DIR, []]
];

function runExport(cwd, args) {
  const result = spawnSync(process.execPath, [cli, 'export', ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 30000,
    env: { ...process.env, NO_COLOR: '1' }
  });
  assert.ifError(result.error);
  assert.strictEqual(result.status, 0, `export ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout;
}

// Directory mtimes reveal a file that was created and removed again.
function snapshot(root, relative = '.', entries = {}) {
  const fullPath = path.join(root, relative);
  const stat = fs.statSync(fullPath);
  const isDirectory = stat.isDirectory();
  entries[relative] = { mtimeMs: stat.mtimeMs, content: isDirectory ? null : fs.readFileSync(fullPath, 'utf8') };
  if (isDirectory) {
    for (const name of fs.readdirSync(fullPath)) snapshot(root, path.join(relative, name), entries);
  }
  return entries;
}

function check([args, fresh, written, preserved], seeded) {
  const label = `${['export', ...args].join(' ')} (${seeded ? 'existing' : 'fresh'} project)`;
  const expected = seeded ? written : fresh;
  const kept = seeded ? preserved : [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'buildwithai-export-dry-run-'));
  try {
    initState({ projectName: 'Dry Run Demo', templateId: 'web-app', totalSteps: 6 }, dir);
    if (seeded) {
      for (const file of SEEDED) fs.writeFileSync(path.join(dir, file), USER_TEXT);
    }
    const before = snapshot(dir);

    const output = runExport(dir, [...args, '--dry-run']);
    assert.deepStrictEqual(snapshot(dir), before, `${label}: dry run changed the project`);
    assert(output.includes('No files were created or changed.'), `${label}: missing dry-run notice`);
    const listed = output
      .split('\n')
      .filter((line) => line.startsWith('  • '))
      .map((line) => line.slice(4).trimEnd());
    const planned = [...expected, ...kept.map((file) => `${file} (exists; will be preserved)`)];
    assert.deepStrictEqual(listed.sort(), planned.sort(), `${label}: dry-run list`);

    runExport(dir, args);
    const after = snapshot(dir);
    const changed = Object.keys(after).filter(
      (file) => after[file].content !== null && !isDeepStrictEqual(after[file], before[file])
    );
    assert.deepStrictEqual(changed.sort(), [...expected].sort(), `${label}: files written`);

    for (const file of seeded ? SEEDED : []) {
      const content = after[file]?.content;
      if (!expected.includes(file)) {
        assert.strictEqual(content, USER_TEXT, `${label}: ${file} must be preserved`);
      } else if (args.includes('--rules') && file === 'AGENTS.md') {
        assert(content.startsWith(USER_TEXT), `${label}: ${file} lost the user text`);
      } else {
        assert(!content.includes(USER_TEXT), `${label}: ${file} still has the user text`);
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

for (const row of CASES) {
  check(row, false);
  check(row, true);
}
console.log('  ✔ export --dry-run changes nothing and lists exactly what export writes.');
