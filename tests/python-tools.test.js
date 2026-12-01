const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseRuffJson, processEnv, resolveTool, runChild, normalizeFormatRange } = require('../src/main/python-tools');

test('Ruff JSON diagnostics preserve location, rule and fix metadata', () => {
  const [item] = parseRuffJson(JSON.stringify([{
    code: 'F401', message: 'unused import', filename: 'main.py',
    location: { row: 3, column: 1 }, end_location: { row: 3, column: 11 },
    fix: { applicability: 'safe', message: 'Remove unused import' }, noqa_row: 3
  }]));
  assert.equal(item.source, 'ruff');
  assert.equal(item.code, 'F401');
  assert.equal(item.row, 3);
  assert.equal(item.endColumn, 11);
  assert.equal(item.fix.applicability, 'safe');
  assert.equal(item.noqaRow, 3);
});

test('empty Ruff output is an empty diagnostic list and malformed JSON fails clearly', () => {
  assert.deepEqual(parseRuffJson(''), []);
  assert.throws(() => parseRuffJson('not-json'), /unexpected diagnostics/);
});

test('project venv tool has precedence over PATH', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'brisk-tool-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, '.venv', 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const toolPath = path.join(bin, process.platform === 'win32' ? 'ruff.exe' : 'ruff');
  const pythonPath = path.join(bin, process.platform === 'win32' ? 'python.exe' : 'python');
  fs.writeFileSync(toolPath, '');
  fs.writeFileSync(pythonPath, '');
  const resolved = resolveTool(root, 'ruff');
  assert.equal(resolved.command, toolPath);
  assert.equal(resolved.source, 'project');
});

test('selected project interpreter is prepended to the helper PATH', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'brisk-env-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, '.venv', 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const pythonPath = path.join(bin, process.platform === 'win32' ? 'python.exe' : 'python');
  fs.writeFileSync(pythonPath, '');
  const env = processEnv(root, pythonPath);
  assert.equal(env.PATH.split(path.delimiter)[0], bin);
  assert.equal(env.VIRTUAL_ENV, path.dirname(bin));
  assert.equal(env.BRISK_PROJECT_ROOT, root);
});

test('child runner captures output without a shell', async () => {
  const result = await runChild(process.execPath, ['-e', "process.stdout.write('worker-ok')"], { timeout: 3000 });
  assert.equal(result.ok, true);
  assert.equal(result.stdout, 'worker-ok');
});

test('child runner cancels a superseded process', async () => {
  const controller = new AbortController();
  const pending = runChild(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { timeout: 7000, signal: controller.signal });
  setTimeout(() => controller.abort(), 50);
  const result = await pending;
  assert.equal(result.cancelled, true);
});


test('Ruff selected-line formatting range is validated and serialized in the documented form', () => {
  assert.equal(normalizeFormatRange({ start: { line: 2, column: 1 }, end: { line: 5, column: 8 } }), '2:1-5:8');
  assert.equal(normalizeFormatRange(null), null);
  assert.throws(() => normalizeFormatRange({ start: { line: 0, column: 1 }, end: { line: 2, column: 1 } }), /Invalid Ruff formatting range/);
  assert.throws(() => normalizeFormatRange({ start: { line: 3, column: 1 }, end: { line: 2, column: 1 } }), /ends before it starts/);
});


test('helper priority uses Node native API without spawning a shell process', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'python-tools.js'), 'utf8');
  const start = source.indexOf('function lowerPriority');
  const end = source.indexOf('function runChild', start);
  const implementation = source.slice(start, end);
  assert.match(implementation, /os\.setPriority\(pid, belowNormal\)/);
  assert.doesNotMatch(implementation, /powershell|renice|spawn\(/i);
});
