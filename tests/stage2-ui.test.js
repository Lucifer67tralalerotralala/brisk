const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const read = relative => fs.readFileSync(path.join(__dirname, '..', relative), 'utf8');

test('Python intelligence uses unsaved buffers, a 360 ms Ruff debounce and a 140 ms ty sync debounce', () => {
  const intelligence = read('src/renderer/python-intelligence.js');
  const tools = read('src/main/python-tools.js');
  assert.match(intelligence, /scheduleRuff\(file, file\.content, 360\)/);
  assert.match(intelligence, /}, 140\)/);
  assert.match(intelligence, /window\.api\.ruffCheck\(this\.root, file\.path, content, requestKey\)/);
  assert.match(tools, /--stdin-filename/);
  assert.match(tools, /input: String\(content \|\| ''\)/);
});

test('ty starts lazily as one per-project LSP process with workspace diagnostics', () => {
  const main = read('src/main/main.js');
  const server = read('src/main/ty-lsp.js');
  const intelligence = read('src/renderer/python-intelligence.js');
  assert.match(main, /async function ensureTyServer/);
  assert.match(main, /new TyServer\(/);
  assert.match(server, /, 'server'\]/);
  assert.match(server, /workspace\/didChangeConfiguration/);
  assert.match(server, /diagnosticMode: 'workspace'/);
  assert.match(intelligence, /workspace\/diagnostic/);
});

test('Stage 2 editor actions are connected to real commands and panels', () => {
  const editor = read('src/renderer/editor.js');
  const app = read('src/renderer/app.js');
  const html = read('src/renderer/index.html');
  assert.match(editor, /Mod-Alt-l/);
  assert.match(editor, /Mod-Alt-o/);
  assert.match(editor, /Alt-Enter/);
  assert.match(editor, /Shift-F2/);
  assert.match(editor, /Mod-Shift-p/);
  assert.match(editor, /Mod-Shift-i/);
  assert.match(editor, /Mod-p/);
  assert.match(editor, /Alt-F7/);
  assert.match(read('src/renderer/python-intelligence.js'), /textDocument\/completion/);
  assert.match(editor, /expandPostfix/);
  assert.match(app, /function showIntentions/);
  assert.match(app, /function runProjectInspection/);
  assert.match(html, /id="inspection-widget"/);
  assert.match(html, /id="editor-error-stripe"/);
  assert.match(app, /Current File/);
  assert.match(app, /Project/);
});

test('Stage 2 settings expose inlay hints and both on-save actions (off by default)', () => {
  const app = read('src/renderer/app.js');
  assert.match(app, /optimizeImportsOnSave: false/);
  assert.match(app, /reformatOnSave: false/);
  assert.match(app, /showInlayHints: true/);
  assert.match(app, /toggleInlayHints/);
  assert.match(app, /toggleSaveAction/);
});

test('Python process APIs expose cancellation for file and project inspections', () => {
  const preload = read('src/main/preload.js');
  const main = read('src/main/main.js');
  assert.match(preload, /ruffCancel:/);
  assert.match(preload, /ruffProjectCancel:/);
  assert.match(main, /ipcMain\.on\('ruff:project-cancel'/);
  assert.match(main, /activeRuffChecks\.get\(key\)\?\.abort\(\)/);
});

test('TODO stripe scanning is deferred rather than repeated synchronously on every edit', () => {
  const app = read('src/renderer/app.js');
  assert.match(app, /setTimeout\(updateTodoStripe, 450\)/);
  assert.match(app, /const source = editor\.getContent\(\)\.slice\(0, 600000\)/);
  assert.doesNotMatch(app, /source\.slice\(0, offset\)\.split\('\\n'\)/);
});


test('Reformat Code forwards a selected CodeMirror range to Ruff instead of forcing full-file formatting', () => {
  const editor = read('src/renderer/editor.js');
  const app = read('src/renderer/app.js');
  const intelligence = read('src/renderer/python-intelligence.js');
  const tools = read('src/main/python-tools.js');
  assert.match(editor, /range\.empty \? null : \{ from: range\.from, to: range\.to \}/);
  assert.match(app, /reformatCurrentFile\(range = null\)/);
  assert.match(intelligence, /start: \{ line: start\.number, column: selection\.from - start\.from \+ 1 \}/);
  assert.match(tools, /args\.push\('--range', formattedRange\)/);
});

test('Quick Definition renders a bounded declaration block through the safe Markdown renderer', () => {
  const app = read('src/renderer/app.js');
  const markdown = read('src/renderer/markdown.js');
  assert.match(app, /const isCallable = .*def\|class/);
  assert.match(app, /lines\.slice\(from, Math\.min\(to, from \+ 50\)\)/);
  assert.match(app, /python\\n\$\{source\}/);
  assert.match(markdown, /textContent = token/);
  assert.match(markdown, /window\.api\.openExternal/);
});


test('ty positions negotiate UTF-32 and renderer conversions account for astral Unicode', () => {
  const server = read('src/main/ty-lsp.js');
  const intelligence = read('src/renderer/python-intelligence.js');
  const app = read('src/renderer/app.js');
  assert.match(server, /positionEncodings: \['utf-32'\]/);
  assert.match(intelligence, /Array\.from\(doc\.sliceString\(line\.from, offset\)\)\.length/);
  assert.match(app, /function codePointColumnToOffset/);
  assert.match(app, /sourceKey: item\.source, utf32: item\.source === 'ty'/);
  assert.match(app, /utf32: !!item\.utf32/);
  assert.match(app, /utf32: !!locations\[0\]\.utf32/);
});


test('portable Windows build copies Stage 2 tool installer and docs', () => {
  const build = read('build.ps1');
  assert.match(build, /Join-Path \$ProjectRoot 'scripts'/);
  assert.match(build, /Join-Path \$OutputPath 'scripts'/);
  assert.match(build, /Join-Path \$ProjectRoot 'docs'/);
  assert.match(build, /Join-Path \$OutputPath 'docs'/);
});


test('tool installer requires and targets the selected project folder', () => {
  const script = read('scripts/install-python-tools.ps1');
  const readme = read('README.md');
  assert.match(script, /Parameter\(Mandatory = \$true\)/);
  assert.match(script, /Resolve-Path -LiteralPath \$ProjectRoot/);
  assert.match(readme, /install-python-tools\.ps1 -ProjectRoot/);
});
