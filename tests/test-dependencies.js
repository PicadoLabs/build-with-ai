const assert = require('assert');
const fs = require('fs');
const path = require('path');
const yaml = require('js-yaml');

// cross-spawn must stay outside GHSA-ghv9-86vm-4v8m, GHSA-m6qr-m48x-3xhh and GHSA-w3gc-668g-rf8f (Windows only).
function isAffected(version) {
  const [major, minor, patch] = version.split('.').map((part) => parseInt(part, 10));
  if (major < 6) return true;
  if (major === 6) return minor === 0 && patch < 8;
  if (major === 7) return minor < 1 || (minor === 1 && patch < 1);
  return false;
}

// 1. Range boundaries, compared numerically.
['6.0.7', '7.0.6', '7.1.0'].forEach((v) => assert.strictEqual(isAffected(v), true, v));
['6.0.8', '7.1.1', '7.10.0', '8.0.0'].forEach((v) => assert.strictEqual(isAffected(v), false, v));

// 2. Every locked copy, nested ones included, is a fixed release.
const lockPath = path.join(__dirname, '..', 'package-lock.json');
const { packages } = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
const copies = Object.keys(packages).filter(
  (key) => key === 'node_modules/cross-spawn' || key.endsWith('/node_modules/cross-spawn')
);
assert.ok(copies.length > 0, `No cross-spawn entry found in ${lockPath}`);
copies.forEach((key) => {
  const { version } = packages[key];
  assert.ok(
    !isAffected(version),
    `${lockPath}: ${key} is cross-spawn ${version}, which has known advisories. Run: npm update cross-spawn`
  );
});

// 3. The CodeQL workflow keeps its triggers, least-privilege permissions and pinned actions.
const codeqlPath = path.join(__dirname, '..', '.github', 'workflows', 'codeql.yml');
assert.ok(fs.existsSync(codeqlPath), `${codeqlPath} is missing: add the CodeQL workflow`);
const source = fs.readFileSync(codeqlPath, 'utf8');
const workflow = yaml.load(source);
const { on: triggers, permissions, jobs } = workflow;
assert.ok(!('pull_request_target' in triggers), `${codeqlPath}: remove pull_request_target, use pull_request`);
assert.deepStrictEqual(triggers.push?.branches, ['main'], `${codeqlPath}: set on.push.branches to [main]`);
assert.deepStrictEqual(
  triggers.pull_request?.branches,
  ['main'],
  `${codeqlPath}: set on.pull_request.branches to [main]`
);
assert.ok(triggers.schedule?.[0]?.cron, `${codeqlPath}: add an on.schedule cron entry`);
const allowed = { contents: 'read', 'security-events': 'write' };
assert.deepStrictEqual(permissions, allowed, `${codeqlPath}: set permissions to ${JSON.stringify(allowed)}`);
Object.entries(jobs).forEach(([name, job]) => {
  assert.strictEqual(job.permissions, undefined, `${codeqlPath}: remove the permissions block from job ${name}`);
});
const steps = Object.values(jobs).flatMap((job) => job.steps);
const init = steps.find((step) => step.uses?.startsWith('github/codeql-action/init@'));
assert.strictEqual(init?.with?.languages, 'javascript-typescript', `${codeqlPath}: scan javascript-typescript`);
const refs = steps.map((step) => step.uses).filter(Boolean);
refs.forEach((ref) => {
  assert.match(ref, /@[0-9a-f]{40}$/, `${codeqlPath}: pin ${ref} to a full 40-character commit SHA`);
  const lines = source.split(/\r?\n/).filter((line) => line.includes(`uses: ${ref}`));
  const commented = lines.length > 0 && lines.every((line) => /[0-9a-f]{40} # v\d+\.\d+\.\d+$/.test(line));
  assert.ok(commented, `${codeqlPath}: write "uses: ${ref} # vX.Y.Z", with one space before the comment`);
});
const codeqlShas = new Set(
  refs.filter((ref) => ref.startsWith('github/codeql-action/')).map((ref) => ref.split('@')[1])
);
assert.strictEqual(codeqlShas.size, 1, `${codeqlPath}: use one commit SHA for all github/codeql-action steps`);

console.log('test-dependencies: PASSED');
