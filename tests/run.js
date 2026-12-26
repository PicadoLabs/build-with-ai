const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const files = fs
  .readdirSync(__dirname, { withFileTypes: true })
  .filter((entry) => entry.isFile() && /^test-.*\.js$/.test(entry.name))
  .map((entry) => entry.name)
  .sort();

if (files.length === 0) {
  console.error('No test files found.');
  process.exit(1);
}

for (const file of files) {
  const result = spawnSync(process.execPath, [path.join(__dirname, file)], {
    stdio: 'inherit'
  });

  if (result.error) {
    console.error(result.error);
    process.exit(1);
  }

  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}
