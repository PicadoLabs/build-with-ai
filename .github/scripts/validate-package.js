const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const cliSource = fs.readFileSync(path.join(__dirname, '..', '..', 'bin', 'cli.js'), 'utf8');
const cliLibModules = [
  ...new Set(
    [...cliSource.matchAll(/require\(['"]\.\.\/lib\/([^'"]+)['"]\)/g)].map(
      (m) => `lib/${m[1].endsWith('.js') ? m[1] : `${m[1]}.js`}`
    )
  )
];

const required = [
  'bin/cli.js',
  'templates/web-app.json',
  ...cliLibModules,
  'package.json',
  'README.md',
  'LICENSE',
  'CHANGELOG.md',
  'CONTRIBUTING.md'
];
const allowedFiles = new Set(['package.json', 'README.md', 'LICENSE', 'CHANGELOG.md', 'CONTRIBUTING.md']);
const allowedDirs = new Set(['bin', 'lib', 'templates']);

const npmCommand = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const report = JSON.parse(
  execFileSync(npmCommand, ['pack', '--dry-run', '--ignore-scripts', '--json'], {
    encoding: 'utf8',
    shell: process.platform === 'win32'
  })
);
const entry = Array.isArray(report) ? report[0] : report && Object.values(report)[0];
if (!entry || !Array.isArray(entry.files)) {
  console.error('Unexpected npm pack --json output format.');
  process.exit(1);
}
const paths = new Set(entry.files.map(({ path }) => path));
const missing = required.filter((path) => !paths.has(path));
if (![...paths].some((p) => p.startsWith('templates/') && p.endsWith('.json') && p !== 'templates/index.json')) {
  missing.push('templates/*.json (excluding index.json)');
}

const unexpected = [...paths].filter((path) => {
  const [dir, ...rest] = path.split('/');
  if (rest.length === 0) return !allowedFiles.has(path);
  return !allowedDirs.has(dir) || rest.some((part) => part.startsWith('.'));
});

if (missing.length || unexpected.length) {
  if (missing.length) console.error('Missing package files:', missing.join(', '));
  if (unexpected.length) console.error('Unexpected package files:', unexpected.join(', '));
  process.exitCode = 1;
} else {
  console.log(`Verified ${paths.size} files in the npm tarball dry run.`);
}
