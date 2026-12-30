const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// GitHub reports the license as "Other" when extra wording is mixed into the official text.
const OFFICIAL_URL = 'https://www.apache.org/licenses/LICENSE-2.0.txt';
const OFFICIAL_SHA256 = 'cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30';
const APPENDIX = /^ {3}Copyright \d{4} \S.*$/m;

const root = path.join(__dirname, '..');
// Windows checkouts may use CRLF, which would change the hash.
const license = fs.readFileSync(path.join(root, 'LICENSE'), 'utf8').replace(/\r\n/g, '\n');
assert.match(
  license,
  APPENDIX,
  `LICENSE: the appendix needs a filled-in "   Copyright <year> <owner>" line. See ${OFFICIAL_URL}`
);

// Undo the two permitted differences: the filled-in appendix line and the leading blank line.
const restored = '\n' + license.replace(APPENDIX, '   Copyright [yyyy] [name of copyright owner]');
assert.strictEqual(
  crypto.createHash('sha256').update(restored).digest('hex'),
  OFFICIAL_SHA256,
  `LICENSE differs from the official Apache-2.0 text beyond the appendix copyright line. Compare with ${OFFICIAL_URL}`
);

const { license: declared } = require(path.join(root, 'package.json'));
assert.strictEqual(declared, 'Apache-2.0', 'package.json "license" must be Apache-2.0, as in LICENSE');

console.log('test-license: PASSED');
