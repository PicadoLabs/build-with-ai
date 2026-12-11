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
    console.log('symlink write containment: OK');
  } finally {
    fs.rmSync(project, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }
}

run();
