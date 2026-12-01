const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const main = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'main.js'), 'utf8');
const preload = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'preload.js'), 'utf8');
const worker = fs.readFileSync(path.join(__dirname, '..', 'src', 'main', 'project-worker.js'), 'utf8');
const renderer = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'app.js'), 'utf8');

test('software rendering is enabled before Electron becomes ready', () => {
  const disableAt = main.indexOf('app.disableHardwareAcceleration()');
  const readyAt = main.indexOf('app.whenReady().then');
  assert.ok(disableAt >= 0 && readyAt > disableAt);
  assert.match(main, /process\.env\.PYLITE_SOFTWARE\s*===\s*'1'/);
});

test('renderer window has context isolation and no Node integration', () => {
  assert.match(main, /contextIsolation:\s*true/);
  assert.match(main, /nodeIntegration:\s*false/);
  assert.match(main, /sandbox:\s*true/);
  assert.match(preload, /contextBridge\.exposeInMainWorld\('api'/);
  assert.match(preload, /cancelSearch: type => ipcRenderer\.send\('project:cancel-search'/);
  assert.doesNotMatch(preload, /exposeInMainWorld\(['"]require['"]/);
});

test('project scans have explicit bounds and skip heavy generated folders', () => {
  assert.match(worker, /MAX_SEARCH_FILES\s*=\s*12000/);
  assert.match(worker, /MAX_TREE_ROWS_PER_DIRECTORY\s*=\s*12000/);
  assert.match(worker, /MAX_CONTENT_BYTES_PER_FILE\s*=\s*384\s*\*\s*1024/);
  assert.match(worker, /MAX_TOTAL_CONTENT_BYTES\s*=\s*64\s*\*\s*1024\s*\*\s*1024/);
  assert.match(worker, /node_modules/);
  assert.match(worker, /\.venv/);
});


test('Find in Files preserves the virtual results host while searching', () => {
  assert.doesNotMatch(renderer, /resultList\.innerHTML\s*=/);
  assert.match(renderer, /resultSpace\.className = 'dialog-virtual-space'/);
  assert.match(renderer, /resultSpace\.replaceChildren\(fragment\)/);
  assert.match(renderer, /cancelSearch\('contents'\)/);
  assert.match(renderer, /cancelSearch\('files'\)/);
});

test('session restore selects a valid saved tab when the active tab is stale', () => {
  assert.match(renderer, /const activePath = paths\.includes\(session\.activePath\) \? session\.activePath : paths\[0\]/);
  assert.match(renderer, /const paths = session\.tabs\.slice\(0, 30\)\.filter\(savedPath => isInside\(root, savedPath\)\)/);
});


test('open tabs render only a viewport-sized horizontal slice', () => {
  assert.match(renderer, /const visibleCount = Math\.ceil\(viewportWidth \/ tabWidth\) \+ 4/);
  assert.match(renderer, /addSpacer\(start \* tabWidth\)/);
  assert.match(renderer, /addSpacer\(\(state\.tabs\.length - end\) \* tabWidth\)/);
});

test('renderer shell matches Brisk compact workspace proportions', () => {
  const rendererDir = path.join(__dirname, '..', 'src', 'renderer');
  const html = fs.readFileSync(path.join(rendererDir, 'index.html'), 'utf8');
  const css = fs.readFileSync(path.join(rendererDir, 'styles.css'), 'utf8');
  assert.match(html, /class="titlebar"/);
  assert.match(html, /class="tool-stripe tool-stripe-left"/);
  assert.match(html, /class="tool-stripe tool-stripe-right"/);
  assert.match(css, /grid-template-rows:\s*40px minmax\(0, 1fr\) 26px/);
  assert.match(css, /flex: 0 0 40px/);
  assert.match(css, /flex: 0 0 298px/);
  assert.match(css, /cm-content \{[^}]*padding: 4px 0 22px 0;/);
  assert.match(css, /titlebar-window-spacer \{ width: 138px/);
  assert.match(html, /id="project-root-label"/);
  assert.doesNotMatch(html, /class="menu-bar"/);
});

test('syntax highlight import is declared as a direct dependency', () => {
  const packageJson = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
  const editor = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'editor.js'), 'utf8');
  assert.match(editor, /from ['"]@lezer\/highlight['"]/);
  assert.equal(packageJson.dependencies['@lezer/highlight'], '1.2.1');
});
