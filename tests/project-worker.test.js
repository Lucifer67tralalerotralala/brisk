const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { Worker } = require('node:worker_threads');

const workerFile = path.join(__dirname, '..', 'src', 'main', 'project-worker.js');
let root;

test.beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'brisk-stage1-'));
  await fs.mkdir(path.join(root, 'src'));
  await fs.mkdir(path.join(root, '.git'));
  await fs.mkdir(path.join(root, 'node_modules'));
  await fs.mkdir(path.join(root, '.venv'));
  await fs.writeFile(path.join(root, 'src', 'alpha.py'), 'def greet(name):\n    return "hello " + name\n');
  await fs.writeFile(path.join(root, 'readme.md'), '# Brisk test\nSearch token here.\n');
  await fs.writeFile(path.join(root, 'node_modules', 'ignored.js'), 'Search token here.\n');
  await fs.writeFile(path.join(root, '.git', 'config'), 'secret\n');
});

test.afterEach(async () => {
  if (root) await fs.rm(root, { recursive: true, force: true });
});

function runWorker(action, data = {}) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(workerFile, { workerData: { action, ...data } });
    worker.once('message', result => { resolve(result); worker.terminate().catch(() => {}); });
    worker.once('error', reject);
    worker.once('exit', code => { if (code !== 0) reject(new Error(`Worker exited with ${code}`)); });
  });
}

test('directory reads hide repository metadata and sort folders first', async () => {
  const result = await runWorker('read-directory', { directory: root });
  assert.equal(result.ok, true);
  const names = result.entries.map(entry => entry.name);
  assert.deepEqual(names, ['.venv', 'node_modules', 'src', 'readme.md']);
  assert.equal(result.entries[0].excluded, true);
  assert.equal(result.entries.some(entry => entry.name === '.git'), false);
});

test('filename search finds files and excludes dependency/cache folders', async () => {
  const result = await runWorker('search-files', { root, query: 'alpha.py' });
  assert.equal(result.ok, true);
  assert.equal(result.results.length, 1);
  assert.equal(path.basename(result.results[0].path), 'alpha.py');
  assert.equal(result.results[0].relative, 'src/alpha.py');
});

test('content search returns matching line and skips node_modules', async () => {
  const result = await runWorker('search-contents', { root, query: 'Search token', matchCase: false, regex: false });
  assert.equal(result.ok, true);
  assert.equal(result.results.length, 1);
  assert.equal(path.basename(result.results[0].path), 'readme.md');
  assert.equal(result.results[0].line, 2);
  assert.equal(result.results[0].column, 1);
});

test('invalid regular expressions return a readable error instead of crashing', async () => {
  const result = await runWorker('search-contents', { root, query: '[', matchCase: false, regex: true });
  assert.equal(result.ok, false);
  assert.match(result.error, /Invalid regular expression/);
});

test('filename search returns no unrelated files for a nonmatching query', async () => {
  const result = await runWorker('search-files', { root, query: 'zzq-not-a-real-file' });
  assert.equal(result.ok, true);
  assert.equal(result.results.length, 0);
});
