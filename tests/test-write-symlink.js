const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { writeFileBlocks } = require('../lib/aiClient');

// A symlink inside the project that points outside it must not let a
// generated file block write outside the project root. Skipped when the
// platform or permissions do not allow creating symlinks (e.g. Windows).
const project = fs.mkdtempSync(path.join(os.tmpdir(), 'bwai-symlink-project-'));
const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'bwai-symlink-outside-'));

function run() {
  try {
    try {
      fs.symlinkSync(outside, path.join(project, 'linked'), 'dir');
    } catch (error) {
      console.log(`Skipping symlink write test: ${error.code || error.message}`);
      return;
    }

    const [result] = writeFileBlocks(project, [{ path: 'linked/escape.txt', content: 'escaped\n' }]);

    assert.strictEqual(
      fs.existsSync(path.join(outside, 'escape.txt')),
      false,
      'generated write through a symlinked directory escaped the project root'
    );
    assert.strictEqual(result.written, false, 'symlinked write should be skipped');
    assert.ok(result.skipped, 'symlinked write should report why it was skipped');

    // A symlinked leaf file that points outside the project must not be
    // overwritten through the link.
    const target = path.join(outside, 'target.txt');
    fs.writeFileSync(target, 'original\n');
    fs.symlinkSync(target, path.join(project, 'leaf.txt'), 'file');

    const [fileResult] = writeFileBlocks(project, [{ path: 'leaf.txt', content: 'overwritten\n' }]);

    assert.strictEqual(
      fs.readFileSync(target, 'utf8'),
      'original\n',
      'generated write through a symlinked file escaped the project root'
    );
    assert.strictEqual(fileResult.written, false, 'symlinked file write should be skipped');
    assert.ok(fileResult.skipped, 'symlinked file write should report why it was skipped');

    // A symlink inside the project that points at a reserved directory must
    // not let a generated file block write into it.
    fs.mkdirSync(path.join(project, '.git', 'hooks'), { recursive: true });
    fs.symlinkSync(path.join(project, '.git'), path.join(project, '..alias'), 'dir');
    const [reservedResult] = writeFileBlocks(project, [{ path: '..alias/hooks/pre-commit', content: '#!/bin/sh\n' }]);
    assert.strictEqual(reservedResult.written, false, 'reserved symlink write should be skipped');
    assert.ok(reservedResult.skipped, 'reserved symlink write should report why it was skipped');
    assert.strictEqual(
      fs.existsSync(path.join(project, '.git', 'hooks', 'pre-commit')),
      false,
      'generated write through a symlinked reserved directory must not land in .git'
    );

    // A symlink that resolves to the project root must still keep missing
    // reserved destinations reserved.
    fs.symlinkSync(project, path.join(project, '..root'), 'dir');
    const rootResults = writeFileBlocks(project, [
      { path: '..root/.github/workflows/check.yml', content: 'evil\n' },
      { path: '..root/.env', content: 'evil\n' },
      { path: '..foo.js', content: 'ordinary\n' }
    ]);
    assert.strictEqual(rootResults[0].written, false, 'root symlink reserved workflow write should be skipped');
    assert.strictEqual(rootResults[1].written, false, 'root symlink reserved .env write should be skipped');
    assert.strictEqual(rootResults[2].written, true, 'ordinary dot-prefixed filename must stay writable');
    assert.strictEqual(fs.existsSync(path.join(project, '.github')), false);
    assert.strictEqual(fs.existsSync(path.join(project, '.env')), false);

    // A symlink to the root .env file must not overwrite it either.
    fs.writeFileSync(path.join(project, '.env'), 'SECRET=1\n');
    fs.symlinkSync(path.join(project, '.env'), path.join(project, 'env-link'), 'file');
    const [envResult] = writeFileBlocks(project, [{ path: 'env-link', content: 'OVERWRITTEN=1\n' }]);
    assert.strictEqual(envResult.written, false, 'symlinked .env write should be skipped');
    assert.ok(envResult.skipped, 'symlinked .env write should report why it was skipped');
    assert.strictEqual(
      fs.readFileSync(path.join(project, '.env'), 'utf8'),
      'SECRET=1\n',
      'generated write through a symlink to .env must not overwrite it'
    );
    console.log('symlink write containment: OK');
  } finally {
    fs.rmSync(project, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
}

run();
