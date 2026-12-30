const assert = require('node:assert/strict');
const { run, score } = require('./benchmark');

const results = run();
assert.deepEqual(run(), results);
assert.deepEqual(
  results.map(({ name }) => name),
  ['orders', 'notes']
);
for (const result of results) {
  assert.deepEqual(result.baseline, { retained: 2, checks: 6, retentionPercent: 100 / 3, markers: 4 });
  assert.deepEqual(result.guided, { retained: 6, checks: 6, retentionPercent: 100, markers: 0 });
  assert.equal(result.markerReductionPercent, 100);
  assert.equal(result.retentionGainPoints, 100 - 100 / 3);
}

// Mentions in comments and assignments to the wrong key must not count.
assert.deepEqual(
  score([{ path: 'a.js', content: "// Redis\nexports.database = 'Redis';\n// TODO: implement retry" }], {
    cache: 'Redis'
  }),
  {
    retained: 0,
    checks: 1,
    retentionPercent: 0,
    markers: 1
  }
);
console.log('Local benchmark tests passed.');
