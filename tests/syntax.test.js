const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const root = path.join(__dirname, '..');

function collect(directory, extension) {
  const files = [];
  for (const item of fs.readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, item.name);
    if (item.isDirectory()) files.push(...collect(full, extension));
    else if (item.isFile() && item.name.endsWith(extension)) files.push(full);
  }
  return files;
}

test('all main-process CommonJS files parse', () => {
  for (const file of collect(path.join(root, 'src', 'main'), '.js')) {
    const result = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
    assert.equal(result.status, 0, `${path.relative(root, file)}: ${result.stderr}`);
  }
});

test('all renderer ES modules parse', () => {
  for (const file of collect(path.join(root, 'src', 'renderer'), '.js')) {
    const result = spawnSync(process.execPath, ['--experimental-default-type=module', '--check', file], { encoding: 'utf8' });
    assert.equal(result.status, 0, `${path.relative(root, file)}: ${result.stderr}`);
  }
});
