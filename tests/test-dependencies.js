const assert = require('assert');
const fs = require('fs');
const path = require('path');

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

console.log('test-dependencies: PASSED');
