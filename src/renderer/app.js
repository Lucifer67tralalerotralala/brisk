import { EditorController, languageForPath } from './editor.js';
import { ProjectTree } from './project-tree.js';
import { renderMarkdown } from './markdown.js';
import { PythonIntelligence, isPython, pathToUri, uriToPath } from './python-intelligence.js';

const $ = selector => document.querySelector(selector);
const $$ = selector => [...document.querySelectorAll(selector)];
const state = {
  root: null,
  recentProjects: [],
  theme: 'dark',
  files: new Map(),
  tabs: [],
  activeFile: null,
  sessionTimer: null,
  menuOpen: null,
  dialogCleanup: null,
  treePanelVisible: true,
  bottomPanel: null,
  doubleShiftAt: 0,
  searchTimer: null,
  searchRequestId: 0,
  closeInProgress: false,
  settings: { optimizeImportsOnSave: false, reformatOnSave: false, showInlayHints: true },
  toolInfo: null,
  problemScope: 'file',
  problemRows: [],
  problemList: null,
  problemVirtualSpace: null,
  convertedDiagnostics: [],
  intentionPopup: null,
  signatureTimer: null,
  todoScanTimer: null
};

function basename(value) {
  return String(value || '').replace(/[\\/]+$/, '').split(/[\\/]/).pop() || value || '';
}
function isInside(root, candidate) {
  const normalize = value => String(value).replace(/\\/g, '/').replace(/\/$/, '').toLowerCase();
  const base = normalize(root);
  const target = normalize(candidate);
  return target === base || target.startsWith(`${base}/`);
}
function relativePath(root, file) { return String(file).slice(String(root).length).replace(/^[/\\]+/, '').replace(/\\/g, '/'); }
function extensionOf(file) { return String(file || '').split('.').pop().toLowerCase(); }
function isTextPath(file) { return /\.(pyi?|js|jsx|mjs|cjs|ts|tsx|html?|css|scss|less|jsonc?|md|markdown|txt|toml|ya?ml|sql|xml|svg|sh|ps1|bat|log)$/i.test(file); }
function esc(value) { return String(value ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch])); }

try { state.settings = { ...state.settings, ...JSON.parse(localStorage.getItem('brisk-stage2-settings') || '{}') }; } catch (_) { /* use defaults */ }
function saveSettings() { try { localStorage.setItem('brisk-stage2-settings', JSON.stringify(state.settings)); } catch (_) { /* settings remain in memory */ } }

function toast(message) {
  const host = $('#toast-region');
  const node = document.createElement('div');
  node.className = 'toast';
  node.textContent = message;
  host.appendChild(node);
  window.setTimeout(() => node.remove(), 2600);
}

function setTheme(theme) {
  state.theme = theme === 'light' ? 'light' : 'dark';
  document.documentElement.dataset.theme = state.theme;
  $('#theme-toggle').textContent = state.theme === 'dark' ? '◐' : '◑';
  editor?.setTheme(state.theme);
  window.api.setTheme(state.theme).catch(() => {});
}

function closeMenu() {
  const popup = $('#menu-popup');
  popup.hidden = true;
  popup.replaceChildren();
  if (state.menuOpen) state.menuOpen.classList.remove('active');
  state.menuOpen = null;
}

function showMenu(anchor, items, options = {}) {
  closeMenu();
  const popup = $('#menu-popup');
  const rect = anchor.getBoundingClientRect();
  popup.replaceChildren();
  for (const item of items) {
    if (item.separator) {
      const divider = document.createElement('div'); divider.className = 'menu-divider'; popup.appendChild(divider); continue;
    }
    if (item.heading) {
      const heading = document.createElement('div'); heading.className = 'menu-section-title'; heading.textContent = item.heading; popup.appendChild(heading); continue;
    }
    const button = document.createElement('button');
    button.type = 'button';
    button.disabled = !!item.disabled;
    const label = document.createElement('span'); label.textContent = item.label;
    button.appendChild(label);
    if (item.shortcut) { const shortcut = document.createElement('kbd'); shortcut.textContent = item.shortcut; button.appendChild(shortcut); }
    button.addEventListener('click', async () => { closeMenu(); await item.run?.(); });
    popup.appendChild(button);
  }
  popup.hidden = false;
  popup.style.left = `${Math.max(4, Math.min(rect.left, window.innerWidth - popup.offsetWidth - 5))}px`;
  popup.style.top = `${Math.min(rect.bottom + 2, window.innerHeight - popup.offsetHeight - 28)}px`;
  state.menuOpen = anchor;
  anchor.classList.add('active');
  if (options.right) popup.style.left = `${Math.max(4, rect.right - popup.offsetWidth)}px`;
}

function menuItems(menu) {
  const closeActive = () => state.activeFile ? closeFile(state.activeFile) : undefined;
  const menus = {
    file: [
      { label: 'New Project File…', shortcut: 'Alt+Insert', run: () => createProjectFile() },
      { label: 'New Folder…', run: () => createProjectFolder() },
      { separator: true },
      { label: 'Open Project…', shortcut: 'Ctrl+Shift+O', run: () => openProject() },
      { label: 'Open File…', shortcut: 'Ctrl+O', run: () => openFileDialog() },
      { label: 'Recent Projects', run: () => showRecentProjects() },
      { separator: true },
      { label: 'Save', shortcut: 'Ctrl+S', run: () => saveAll() },
      { label: 'Save As…', shortcut: 'Ctrl+Shift+S', run: () => saveAs() },
      { label: 'Save All', run: () => saveAll() },
      { separator: true },
      { label: 'Close File', shortcut: 'Ctrl+F4', disabled: !state.activeFile, run: closeActive },
      { label: 'Exit', run: () => requestClose() }
    ],
    edit: [
      { label: 'Undo', shortcut: 'Ctrl+Z', run: () => execEditorCommand('undo') },
      { label: 'Redo', shortcut: 'Ctrl+Shift+Z', run: () => execEditorCommand('redo') },
      { separator: true },
      { label: 'Find', shortcut: 'Ctrl+F', run: () => showEditorFind() },
      { label: 'Replace', shortcut: 'Ctrl+R', run: () => showEditorFind(true) },
      { label: 'Find in Files…', shortcut: 'Ctrl+Shift+F', run: () => showFindInFiles() },
      { label: 'Search Everywhere', shortcut: 'Double Shift', run: () => showSearchEverywhere() }
    ],
    view: [
      { label: state.treePanelVisible ? 'Hide Project Panel' : 'Show Project Panel', run: () => toggleProjectPanel() },
      { label: 'Problems', shortcut: 'Alt+6', run: () => toggleBottomPanel('problems') },
      { label: `${state.settings.showInlayHints ? '✓ ' : ''}Show Inlay Hints`, run: () => toggleInlayHints() },
      { label: 'Terminal (Stage 3)', disabled: true },
      { separator: true },
      { label: state.theme === 'dark' ? 'Light Theme' : 'Dark Theme', run: () => setTheme(state.theme === 'dark' ? 'light' : 'dark') }
    ],
    navigate: [
      { label: 'Search Everywhere', shortcut: 'Double Shift', run: () => showSearchEverywhere() },
      { label: 'Go to Line…', shortcut: 'Ctrl+G', run: () => showGoToLine() },
      { label: 'Go to File…', run: () => showSearchEverywhere('files') },
      { label: 'Back', shortcut: 'Alt+Left', run: () => switchTab(-1) },
      { label: 'Forward', shortcut: 'Alt+Right', run: () => switchTab(1) }
    ],
    code: [
      { label: 'Reformat Code', shortcut: 'Ctrl+Alt+L', run: () => reformatCurrentFile() },
      { label: 'Optimize Imports', shortcut: 'Ctrl+Alt+O', run: () => optimizeCurrentImports() },
      { label: 'Code Cleanup', run: () => cleanupCurrentFile() },
      { label: 'Type Information', shortcut: 'Ctrl+Shift+P', run: () => showTypeInfo() },
      { label: 'Quick Documentation', shortcut: 'Ctrl+Q', run: () => showQuickDocumentation() },
      { label: 'Find Usages', shortcut: 'Alt+F7', run: () => showFindUsages() },
      { label: 'Rename…', shortcut: 'Shift+F6', run: () => renameCurrentPath() },
      { label: 'Go to Definition', shortcut: 'Ctrl+B', run: () => goToDefinition() },
      { label: 'Intentions / Quick Fixes', shortcut: 'Alt+Enter', run: () => showIntentions() }
    ],
    run: [
      { label: 'Run… (Stage 3)', disabled: true },
      { label: 'Debug… (Stage 3)', disabled: true },
      { label: 'Test… (Stage 3)', disabled: true }
    ],
    tools: [
      { label: 'Find in Files…', run: () => showFindInFiles() },
      { label: 'Refresh Project', run: async () => { await tree.refresh(); if (state.root) { await intelligence.refreshTools(); toast('Project refreshed.'); } } },
      { label: 'Inspect Project with Ruff', run: () => runProjectInspection() },
      { separator: true },
      { heading: 'Actions on Save' },
      { label: `${state.settings.optimizeImportsOnSave ? '✓ ' : ''}Optimize Imports`, run: () => toggleSaveAction('optimizeImportsOnSave') },
      { label: `${state.settings.reformatOnSave ? '✓ ' : ''}Reformat Code`, run: () => toggleSaveAction('reformatOnSave') },
      { separator: true },
      { label: 'Python Tool Setup…', run: () => showPythonToolSetup() },
      { label: 'Software Rendering Mode', disabled: true }
    ],
    help: [
      { label: 'About Brisk IDE', run: () => toast('Brisk IDE · Electron 0.4.3 · Stage 2') },
      { label: 'Stage 2 Features', run: () => toast('Ruff inspections, ty language server, completions, navigation, quick fixes, inlay hints and Problems.') }
    ]
  };
  if (menu === 'main') {
    return [
      { heading: 'File' }, ...menus.file,
      { heading: 'Edit' }, ...menus.edit,
      { heading: 'Navigate' }, ...menus.navigate,
      { heading: 'Code' }, ...menus.code,
      { heading: 'View' }, ...menus.view,
      { heading: 'Run' }, ...menus.run,
      { heading: 'Tools' }, ...menus.tools,
      { heading: 'Help' }, ...menus.help
    ];
  }
  return menus[menu] || [];
}

let intelligence = null;
const editor = new EditorController($('#editor-host'), {
  onChange: file => {
    updateTabs(); updateStatusFile(); scheduleSessionSave();
    intelligence?.onChange(file);
    updateInspectionWidget(state.convertedDiagnostics);
  },
  onPosition: (line, col) => { $('#status-position').textContent = `${line}:${col}`; updateCaretStripe(line - 1); },
  onSelection: (file, position) => { intelligence?.onCursorMove(file, position); updateProblemStatus(position); },
  onLanguage: label => { $('#status-language').textContent = label; },
  onSaveAll: () => saveAll(),
  onSaveAs: () => saveAs(),
  onFindInFiles: () => showFindInFiles(),
  onOpenProject: () => openProject(),
  onOpenFile: () => openFileDialog(),
  onGoToLine: () => showGoToLine(),
  onRename: () => renameCurrentPath(),
  onGoToDefinition: word => goToDefinition(word),
  onGoToTypeDefinition: () => goToTypeDefinition(),
  onQuickDocumentation: () => showQuickDocumentation(),
  onTypeInfo: () => showTypeInfo(),
  onQuickDefinition: () => showQuickDefinition(),
  onFindUsages: () => showFindUsages(),
  onProblemNavigation: direction => navigateProblem(direction),
  onParameterInfo: () => intelligence?.showSignatureHelpNow(),
  onReformat: range => reformatCurrentFile(range),
  onOptimizeImports: () => optimizeCurrentImports(),
  onCloseFile: file => file && closeFile(file),
  onPreviousTab: () => switchTab(-1),
  onNextTab: () => switchTab(1),
  onIntention: () => showIntentions(),
  onCompletion: (file, context) => intelligence?.completion(file, context),
  onPostfixCompletion: view => editor.expandPostfix(view),
  onHover: (file, position) => intelligence?.hover(file, position)
}, state.theme);

const tree = new ProjectTree($('#project-tree'), {
  onOpenFile: path => openFile(path),
  onSelect: path => { state.selectedTreePath = path; },
  onOpenProject: () => openProject(),
  onCount: (count, truncated) => {
    $('#tree-count').textContent = `${count} ${count === 1 ? 'item' : 'items'}${truncated ? '+' : ''}`;
  },
  onContextMenu: (item, x, y) => showTreeContextMenu(item, x, y),
  onDelete: item => deleteTreeItem(item)
});

intelligence = new PythonIntelligence(editor, {
  onTools: info => {
    state.toolInfo = info || null;
    const available = [info?.ruff?.available ? 'Ruff ✓' : 'Ruff missing', info?.ty?.available ? 'ty ✓' : 'ty missing'];
    $('#status-python-tools').textContent = available.join(' · ');
    $('#status-python-tools').title = `Python: ${info?.python || 'not detected'}\n${available.join('\n')}\nClick for setup instructions`;
    $('#status-python-tools').classList.toggle('tools-missing', !info?.ruff?.available || !info?.ty?.available);
    if (info?.python) $('#status-interpreter').textContent = basename(info.python).toLowerCase().startsWith('python') ? basename(info.python) : 'Python environment';
  },
  onTyStatus: (status, message) => {
    $('#status-python-tools').dataset.ty = status;
    if (message && status !== 'ready') $('#status-python-tools').title = message;
  },
  onNotice: message => toast(message),
  onTyError: message => { if (message && !/cancel/i.test(message)) toast(message); },
  onLog: message => console.debug('[ty]', message),
  onDiagnostics: () => { if (state.bottomPanel === 'problems') renderProblemsPanel(); },
  onActiveDiagnostics: (_items, converted) => {
    state.convertedDiagnostics = converted || [];
    updateInspectionWidget(state.convertedDiagnostics);
    if (state.bottomPanel === 'problems' && state.problemScope === 'file') renderProblemsPanel();
  },
  onFileChanged: () => { updateTabs(); updateStatusFile(); scheduleSessionSave(); },
  onSignature: (result, position) => renderSignatureHelp(result, position),
  showInlayHints: () => state.settings.showInlayHints !== false
});

function updateWindowTitle() {
  const name = state.activeFile ? `${basename(state.activeFile.path)}${state.activeFile.dirty ? ' •' : ''}` : (state.root ? basename(state.root) : 'No project');
  document.title = `${name} — Brisk IDE`;
}

function updateTabs(autoRevealActive = true) {
  const host = $('#tabs');
  const priorScroll = host.scrollLeft;
  host.replaceChildren();
  if (!state.tabs.length) {
    const placeholder = document.createElement('div'); placeholder.className = 'tabs-placeholder'; placeholder.textContent = 'No files open'; host.appendChild(placeholder);
    host.scrollLeft = 0;
    updateWindowTitle();
    return;
  }

  // Fixed tab geometry makes horizontal virtualization predictable and cheap.
  const tabWidth = 128;
  const viewportWidth = host.clientWidth || 800;
  const totalWidth = state.tabs.length * tabWidth;
  const activeIndex = state.tabs.indexOf(state.activeFile);
  let scrollLeft = Math.min(priorScroll, Math.max(0, totalWidth - viewportWidth));
  if (autoRevealActive && activeIndex >= 0) {
    const activeLeft = activeIndex * tabWidth;
    const activeRight = activeLeft + tabWidth;
    if (activeLeft < scrollLeft) scrollLeft = activeLeft;
    else if (activeRight > scrollLeft + viewportWidth) scrollLeft = activeRight - viewportWidth;
  }

  const start = Math.max(0, Math.floor(scrollLeft / tabWidth) - 2);
  const visibleCount = Math.ceil(viewportWidth / tabWidth) + 4;
  const end = Math.min(state.tabs.length, start + visibleCount);
  const addSpacer = width => {
    if (width <= 0) return;
    const spacer = document.createElement('div');
    spacer.className = 'tab-spacer';
    spacer.setAttribute('aria-hidden', 'true');
    spacer.style.flex = `0 0 ${width}px`;
    host.appendChild(spacer);
  };
  addSpacer(start * tabWidth);

  for (let index = start; index < end; index += 1) {
    const file = state.tabs[index];
    const tab = document.createElement('div');
    tab.className = `tab${file === state.activeFile ? ' active' : ''}`;
    tab.setAttribute('role', 'tab');
    tab.setAttribute('aria-selected', String(file === state.activeFile));
    tab.title = file.path;
    tab.dataset.index = String(index);
    tab.addEventListener('click', event => { if (!event.target.closest('.tab-close')) openTabPlaceholder(file); });
    const icon = document.createElement('span'); icon.className = 'tab-icon';
    const iconName = iconFor(file.path);
    if (iconName === 'ft-py') {
      const top = document.createElement('img'); top.src = './icons/ft-py-a.svg'; top.alt = ''; top.className = 'tab-python-a';
      const bottom = document.createElement('img'); bottom.src = './icons/ft-py-b.svg'; bottom.alt = ''; bottom.className = 'tab-python-b';
      icon.append(top, bottom);
    } else {
      const image = document.createElement('img'); image.src = `./icons/${iconName}.svg`; image.alt = ''; icon.appendChild(image);
    }
    tab.appendChild(icon);
    const label = document.createElement('span'); label.className = 'tab-name'; label.textContent = basename(file.path); tab.appendChild(label);
    if (file.dirty) { const dirty = document.createElement('span'); dirty.className = 'tab-dirty'; dirty.textContent = '•'; tab.appendChild(dirty); }
    const close = document.createElement('button'); close.className = 'tab-close'; close.type = 'button'; close.title = 'Close'; close.textContent = '×';
    close.addEventListener('click', event => { event.stopPropagation(); closeFile(file); });
    tab.appendChild(close); host.appendChild(tab);
  }
  addSpacer((state.tabs.length - end) * tabWidth);
  host.scrollLeft = scrollLeft;
  updateWindowTitle();
}

function iconFor(path) {
  const ext = extensionOf(path);
  if (['py', 'pyi'].includes(ext)) return 'ft-py';
  if (['js', 'jsx', 'mjs', 'cjs'].includes(ext)) return 'ft-js';
  if (['ts', 'tsx'].includes(ext)) return 'ft-ts';
  if (['html', 'htm', 'xml', 'svg'].includes(ext)) return 'ft-html';
  if (['css', 'scss', 'less'].includes(ext)) return 'ft-css';
  if (['json', 'jsonc'].includes(ext)) return 'ft-json';
  if (['md', 'markdown'].includes(ext)) return 'ft-md';
  if (['txt', 'log'].includes(ext)) return 'ft-text';
  return 'ft-file';
}

function updateStatusFile() {
  $('#status-project').textContent = state.root ? basename(state.root) : 'No project';
  $('#status-file').textContent = state.activeFile ? (state.root && isInside(state.root, state.activeFile.path) ? relativePath(state.root, state.activeFile.path) : state.activeFile.path) : 'No file';
  $('#status-language').textContent = state.activeFile ? languageForPath(state.activeFile.path).label : 'Plain Text';
  $('#status-eol').textContent = state.activeFile ? (state.activeFile.lineSeparator === '\r\n' ? 'CRLF' : 'LF') : 'CRLF';
  updateWindowTitle();
}

function scheduleSessionSave() {
  if (!state.root) return;
  clearTimeout(state.sessionTimer);
  state.sessionTimer = window.setTimeout(() => {
    window.api.saveSession(state.root, {
      tabs: state.tabs.filter(file => !file.external && isInside(state.root, file.path)).map(file => file.path),
      activePath: state.activeFile && !state.activeFile.external && isInside(state.root, state.activeFile.path) ? state.activeFile.path : null
    }).catch(() => {});
  }, 450);
}

async function canDiscardChanges(file) {
  if (!file?.dirty) return true;
  const choice = await window.api.askSave(basename(file.path));
  if (choice === 2) return false;
  if (choice === 0) return saveFile(file);
  return true;
}

async function saveFile(file) {
  if (!file) return true;
  if (isPython(file) && state.root) {
    if (state.settings.optimizeImportsOnSave) {
      const optimized = await intelligence.optimizeImports(file);
      if (!optimized?.ok) toast(optimized?.error || 'Optimize Imports could not run.');
    }
    if (state.settings.reformatOnSave) {
      const formatted = await intelligence.reformat(file, 'format');
      if (!formatted?.ok) toast(formatted?.error || 'Reformat on Save failed.');
    }
  }
  let result;
  if (file.external || !state.root || !isInside(state.root, file.path)) {
    result = await window.api.writeExternalFile(file.path, file.content);
  } else {
    result = await window.api.writeFile(state.root, file.path, file.content);
  }
  if (!result?.ok) { toast(result?.error || 'Could not save this file.'); return false; }
  file.savedContent = file.content;
  file.dirty = false;
  updateTabs(); updateStatusFile();
  intelligence?.onSaved(file);
  return true;
}

async function saveAll() {
  let saved = 0;
  for (const file of state.tabs) {
    if (file.dirty) {
      if (!await saveFile(file)) return false;
      saved += 1;
    }
  }
  if (saved) toast(`Saved ${saved} file${saved === 1 ? '' : 's'}.`);
  else toast('All files are up to date.');
  return true;
}

async function saveAs() {
  const file = state.activeFile;
  if (!file) return toast('Open a file first.');
  const target = await window.api.saveAsDialog(state.root, basename(file.path));
  if (!target) return;
  const result = await window.api.writeExternalFile(target, file.content);
  if (!result?.ok) return toast(result?.error || 'Save As failed.');
  const oldPath = file.path;
  intelligence?.closeFile(file);
  state.files.delete(oldPath);
  file.path = target; file.external = !state.root || !isInside(state.root, target);
  if (state.activeFile === file) editor.setCurrentFilePath(target);
  file.savedContent = file.content; file.dirty = false;
  state.files.set(target, file);
  if (isPython(file)) intelligence?.openFile(file).catch(error => toast(error.message));
  updateTabs(); updateStatusFile(); scheduleSessionSave();
  toast(`Saved as ${basename(target)}.`);
}

async function closeFile(file) {
  const index = state.tabs.indexOf(file);
  if (index < 0) return;
  if (!await canDiscardChanges(file)) return;
  intelligence?.closeFile(file);
  state.tabs.splice(index, 1);
  state.files.delete(file.path);
  if (state.activeFile === file) {
    state.activeFile = null;
    const next = state.tabs[Math.min(index, state.tabs.length - 1)] || null;
    if (next) openTabPlaceholder(next);
    else { $('#editor-host').classList.add('hidden'); $('#welcome').classList.remove('hidden'); $('#status-position').textContent = '1:1'; }
  }
  updateTabs(); updateStatusFile(); scheduleSessionSave();
}

async function activateFile(file) {
  if (!file) return;
  state.activeFile = file;
  $('#welcome').classList.add('hidden');
  $('#editor-host').classList.remove('hidden');
  editor.openFile(file);
  intelligence?.applyCurrentDiagnostics();
  if (isPython(file)) intelligence?.openFile(file).catch(error => toast(error.message));
  else { state.convertedDiagnostics = []; updateInspectionWidget([]); }
  updateTabs(); updateStatusFile();
}

async function openFile(filePath, options = {}) {
  const existing = state.files.get(filePath);
  if (existing) { await activateFile(existing); if (options.line) gotoLocation(options.line, options.column || 1, !!options.utf32); return existing; }
  const internal = !!state.root && isInside(state.root, filePath);
  const result = internal ? await window.api.readFile(state.root, filePath) : await window.api.readExternalFile(filePath);
  if (!result?.ok) { toast(result?.error || 'Could not open this file.'); return null; }
  const file = {
    path: filePath,
    lineSeparator: result.content.includes('\r\n') ? '\r\n' : '\n',
    content: result.content,
    savedContent: result.content,
    dirty: false,
    external: !internal,
    cmState: null
  };
  state.files.set(filePath, file);
  state.tabs.push(file);
  await activateFile(file);
  if (options.line) gotoLocation(options.line, options.column || 1, !!options.utf32);
  scheduleSessionSave();
  return file;
}

async function openFileDialog() {
  const selected = await window.api.openFileDialog(state.root || undefined);
  if (selected) await openFile(selected);
}

async function openProject() {
  if (!await confirmAllDirty()) return;
  const result = await window.api.openProject(state.root || undefined);
  if (!result?.ok) { if (result?.error) toast(result.error); return; }
  await setProject(result.root, result.recentProjects || []);
}

async function confirmAllDirty() {
  for (const file of [...state.tabs]) if (!await canDiscardChanges(file)) return false;
  return true;
}

async function setProject(root, recentProjects = state.recentProjects, restore = true) {
  await intelligence?.setProject(root);
  state.root = root;
  state.recentProjects = recentProjects;
  state.tabs = [];
  state.files.clear();
  state.activeFile = null;
  $('#project-title').textContent = basename(root);
  $('#project-avatar').textContent = basename(root).slice(0, 2).toUpperCase();
  $('#project-root-label').textContent = root;
  $('#project-title').title = root;
  $('#welcome').classList.remove('hidden');
  $('#editor-host').classList.add('hidden');
  tree.setRoot(root);
  updateStatusFile(); updateTabs();
  if (restore) {
    const boot = await window.api.bootstrap();
    const session = boot.session;
    if (session?.tabs?.length) {
      // Restore the active document first; other tabs are restored lazily when selected.
      const paths = session.tabs.slice(0, 30).filter(savedPath => isInside(root, savedPath));
      const activePath = paths.includes(session.activePath) ? session.activePath : paths[0];
      const placeholders = paths.filter(savedPath => savedPath !== activePath).map(savedPath => ({
        path: savedPath, content: '', savedContent: '', dirty: false, external: false, unloaded: true, cmState: null
      }));
      if (activePath) {
        const active = await openFile(activePath);
        if (active) {
          state.tabs = [...placeholders, active];
          state.activeFile = active;
          updateTabs();
        } else {
          state.tabs = placeholders;
          updateTabs();
        }
      }
    }
  }
  scheduleSessionSave();
}

async function openTabPlaceholder(file) {
  if (file.unloaded) {
    const loaded = await openFile(file.path);
    if (!loaded) {
      state.tabs = state.tabs.filter(item => item !== file);
      updateTabs();
      return;
    }
    const position = state.tabs.indexOf(file);
    if (position >= 0) state.tabs.splice(position, 1);
    const actualIndex = state.tabs.indexOf(loaded);
    if (actualIndex >= 0) state.tabs.splice(actualIndex, 1);
    state.tabs.splice(Math.max(0, position), 0, loaded);
    await activateFile(loaded);
  } else await activateFile(file);
}

async function showRecentProjects() {
  const anchor = $('#project-switcher');
  const list = state.recentProjects.map(path => ({ label: basename(path), shortcut: path, run: async () => {
    if (!await confirmAllDirty()) return;
    const result = await window.api.openRecentProject(path);
    if (result?.ok) await setProject(result.root, result.recentProjects || []); else toast(result?.error || 'Project folder not found.');
  } }));
  showMenu(anchor, [
    { label: 'Open Project…', shortcut: 'Ctrl+Shift+O', run: () => openProject() },
    { separator: true },
    ...(list.length ? list : [{ label: 'No recent projects', disabled: true }])
  ]);
}

function showTreeContextMenu(item, x, y) {
  const fakeAnchor = document.createElement('button');
  fakeAnchor.style.position = 'fixed'; fakeAnchor.style.left = `${x}px`; fakeAnchor.style.top = `${y}px`;
  document.body.appendChild(fakeAnchor);
  showMenu(fakeAnchor, [
    { label: item.dir ? 'New File…' : 'New File Here…', run: () => createProjectFile(item.dir ? item.path : parentPath(item.path)) },
    { label: 'New Folder…', run: () => createProjectFolder(item.dir ? item.path : parentPath(item.path)) },
    { separator: true },
    { label: 'Rename…', shortcut: 'Shift+F6', run: () => renamePath(item.path) },
    { label: 'Delete', run: () => deleteTreeItem(item) },
    { label: 'Show in Explorer', run: () => window.api.revealPath(state.root, item.path) }
  ]);
  const popup = $('#menu-popup'); popup.style.left = `${Math.min(x, innerWidth - popup.offsetWidth - 5)}px`; popup.style.top = `${Math.min(y, innerHeight - popup.offsetHeight - 25)}px`;
  fakeAnchor.remove();
}

function parentPath(filePath) { return String(filePath).replace(/[\\/][^\\/]*$/, '') || state.root; }

async function inputDialog(title, label, defaultValue = '') {
  return new Promise(resolve => {
    const overlay = $('#overlay'); const body = $('#dialog-body');
    $('#dialog-title').textContent = title;
    body.replaceChildren();
    const text = document.createElement('div'); text.textContent = label; text.style.color = 'var(--muted)'; text.style.marginBottom = '8px';
    const input = document.createElement('input'); input.className = 'dialog-input'; input.value = defaultValue; input.type = 'text';
    const row = document.createElement('div'); row.className = 'dialog-input-row'; row.appendChild(input); body.append(text, row);
    const footer = document.createElement('div'); footer.className = 'dialog-footer'; footer.textContent = 'Enter to confirm · Escape to cancel'; body.appendChild(footer);
    overlay.hidden = false; input.focus(); input.select();
    const done = value => { overlay.hidden = true; body.replaceChildren(); document.removeEventListener('keydown', keyHandler, true); $('#dialog-close').removeEventListener('click', cancel); resolve(value); };
    const cancel = () => done(null);
    const keyHandler = event => { if (event.key === 'Escape') { event.preventDefault(); cancel(); } else if (event.key === 'Enter' && document.activeElement === input) { event.preventDefault(); done(input.value.trim() || null); } };
    document.addEventListener('keydown', keyHandler, true); $('#dialog-close').addEventListener('click', cancel);
  });
}

async function createProjectFile(folder = state.root) {
  if (!state.root) return toast('Open a project first.');
  const name = await inputDialog('New File', 'File name', 'untitled.py');
  if (!name) return;
  const result = await window.api.createFile(state.root, folder, name);
  if (!result?.ok) return toast(result?.error || 'Could not create file.');
  await tree.refresh(); await openFile(result.path);
}

async function createProjectFolder(folder = state.root) {
  if (!state.root) return toast('Open a project first.');
  const name = await inputDialog('New Folder', 'Folder name', 'new_folder');
  if (!name) return;
  const result = await window.api.createFolder(state.root, folder, name);
  if (!result?.ok) return toast(result?.error || 'Could not create folder.');
  await tree.refresh();
  toast(`Created folder ${name}.`);
}

async function renamePath(oldPath) {
  if (!state.root || !oldPath) return;
  const name = await inputDialog('Rename', 'New name', basename(oldPath));
  if (!name || name === basename(oldPath)) return;
  const result = await window.api.renamePath(state.root, oldPath, name);
  if (!result?.ok) return toast(result?.error || 'Rename failed.');
  const affected = state.tabs.filter(file => isInside(oldPath, file.path));
  for (const file of affected) {
    const wasLoaded = state.files.has(file.path);
    state.files.delete(file.path);
    file.path = file.path === oldPath ? result.path : result.path + file.path.slice(oldPath.length);
    if (wasLoaded) state.files.set(file.path, file);
    if (state.activeFile === file) editor.setCurrentFilePath(file.path);
  }
  updateTabs(); updateStatusFile();
  await tree.refresh(); scheduleSessionSave();
}

async function deleteTreeItem(item) {
  if (!item || !state.root) return;
  const affected = state.tabs.filter(file => isInside(item.path, file.path));
  for (const file of affected) if (!await canDiscardChanges(file)) return;
  const result = await window.api.deletePath(state.root, item.path);
  if (!result?.ok) return toast(result?.error || 'Delete failed.');
  const activeWasDeleted = affected.includes(state.activeFile);
  for (const file of affected) { state.tabs = state.tabs.filter(tab => tab !== file); state.files.delete(file.path); }
  if (activeWasDeleted) {
    state.activeFile = null;
    const next = state.tabs[state.tabs.length - 1];
    if (next) await openTabPlaceholder(next);
    else { $('#editor-host').classList.add('hidden'); $('#welcome').classList.remove('hidden'); }
  }
  updateTabs(); updateStatusFile(); scheduleSessionSave();
  await tree.refresh();
}

async function goToDefinition(word = editor.getWordAtCursor()) {
  const file = state.activeFile;
  if (!file || !word) return toast('Place the caret on a Python symbol first.');
  if (isPython(file)) {
    const locations = await intelligence.definition(file);
    if (locations?.length) return openFile(locations[0].path, { line: locations[0].line, column: locations[0].column, utf32: !!locations[0].utf32 });
  }
  if (editor.findNextOccurrence(word)) toast(`Moved to the next “${word}” occurrence in this file.`);
  else toast(`No definition or other “${word}” occurrence was found.`);
}

async function goToTypeDefinition() {
  const file = state.activeFile;
  if (!file || !isPython(file)) return toast('Type navigation is available in Python files.');
  const locations = await intelligence.typeDefinition(file);
  if (locations?.length) await openFile(locations[0].path, { line: locations[0].line, column: locations[0].column, utf32: !!locations[0].utf32 });
  else toast('No type definition was found.');
}

function closeIntentions() { state.intentionPopup?.remove(); state.intentionPopup = null; }
async function showIntentions() {
  const file = state.activeFile;
  if (!file || !isPython(file)) return toast('Open a Python file first.');
  closeIntentions();
  const actions = await intelligence.intentionAtCaret();
  if (!actions.length) return;
  const popup = document.createElement('div'); popup.className = 'intentions-popup';
  for (const action of actions) {
    const button = document.createElement('button'); button.type = 'button';
    button.className = action.unsafe ? 'intention-unsafe' : '';
    button.textContent = `${action.unsafe ? '⚠ ' : ''}${action.title}`;
    button.addEventListener('click', async () => {
      closeIntentions();
      if (action.unsafe && !confirm('This fix is marked unsafe and may change program behavior. Apply it anyway?')) return;
      const result = await intelligence.applyIntention(file, action);
      if (!result?.ok && result?.error) toast(result.error);
      else toast(action.title.startsWith('No quick') ? action.title : 'Quick fix applied.');
    });
    popup.appendChild(button);
  }
  document.body.appendChild(popup); state.intentionPopup = popup;
  const coords = editor.coordsAtPos();
  popup.style.left = `${Math.max(6, Math.min(window.innerWidth - popup.offsetWidth - 8, (coords?.left || 240)))}px`;
  popup.style.top = `${Math.max(6, Math.min(window.innerHeight - popup.offsetHeight - 32, (coords?.bottom || 80) + 3))}px`;
  const dismiss = event => { if (!popup.contains(event.target)) { closeIntentions(); document.removeEventListener('mousedown', dismiss, true); } };
  setTimeout(() => document.addEventListener('mousedown', dismiss, true), 0);
}

async function showQuickDocumentation() {
  const file = state.activeFile;
  if (!file || !isPython(file)) return toast('Quick Documentation is available in Python files.');
  const pos = editor.view.state.selection.main.head;
  const result = await intelligence.hover(file, pos);
  showInfoDialog('Quick Documentation', result?.text || 'No documentation is available for this symbol.');
}

async function showTypeInfo() {
  const file = state.activeFile;
  if (!file || !isPython(file)) return toast('Type Information is available in Python files.');
  const pos = editor.view.state.selection.main.head;
  const result = await intelligence.hover(file, pos);
  const diagnostics = (intelligence.diagnostics.get(file.path) || []).filter(item => {
    const line = item.source === 'ruff' ? item.row : (item.range?.start?.line || 0) + 1;
    return line === editor.view.state.doc.lineAt(pos).number;
  }).map(item => `${item.code || item.source}: ${item.message}`);
  showInfoDialog('Type Information', [result?.text || 'No type information is available.', ...diagnostics].filter(Boolean).join('\n\n'));
}

async function showQuickDefinition() {
  const file = state.activeFile;
  if (!file || !isPython(file)) return toast('Quick Definition is available in Python files.');
  const locations = await intelligence.definition(file);
  if (!locations?.length) return toast('No definition was found.');
  const target = locations[0];
  const read = state.files.get(target.path) || null;
  let content = read?.content;
  if (content == null) {
    const loaded = isInside(state.root, target.path) ? await window.api.readFile(state.root, target.path) : await window.api.readExternalFile(target.path);
    if (!loaded?.ok) return toast(loaded?.error || 'Could not read the definition file.');
    content = loaded.content;
  }
  const lines = content.split(/\r?\n/);
  const declarationLine = Math.max(0, Math.min(lines.length - 1, Number(target.line || 1) - 1));
  const declaration = lines[declarationLine] || '';
  const indentation = (declaration.match(/^[ \t]*/) || [''])[0].length;
  const isCallable = /^\s*(?:(?:async)\s+)?(?:def|class)\s+/.test(declaration);
  let from = declarationLine;
  if (isCallable) {
    while (from > 0 && /^\s*@/.test(lines[from - 1]) && (lines[from - 1].match(/^[ \t]*/) || [''])[0].length >= indentation) from -= 1;
  }
  let to = Math.min(lines.length, declarationLine + 1);
  if (isCallable) {
    let includedBody = false;
    while (to < lines.length && to - from < 50) {
      const line = lines[to];
      if (line.trim()) {
        const currentIndent = (line.match(/^[ \t]*/) || [''])[0].length;
        if (currentIndent <= indentation) break;
        includedBody = true;
      } else if (!includedBody && to - declarationLine > 12) break;
      to += 1;
    }
  }
  const source = lines.slice(from, Math.min(to, from + 50)).join('\n');
  showInfoDialog(`Definition · ${basename(target.path)}:${target.line}`, `**${target.path}** · line ${target.line}\n\n\`\`\`python\n${source}\n\`\`\``, {
    actionLabel: 'Open Definition', action: () => openFile(target.path, { line: target.line, column: target.column, utf32: !!target.utf32 })
  });
}

async function showFindUsages() {
  const file = state.activeFile;
  if (!file || !isPython(file)) return toast('Find Usages is available in Python files.');
  const refs = await intelligence.findReferences(file);
  showLocationDialog(`Find Usages${state.toolInfo?.ty?.available ? '' : ' · current file only, without ty'}`, refs || []);
}

async function renamePythonSymbol() {
  const file = state.activeFile;
  const word = editor.getWordAtCursor();
  if (!file || !isPython(file) || !word) return false;
  if (!state.toolInfo?.ty?.available) { toast('Safe project-wide rename requires ty. Install ty in the project environment first.'); return true; }
  const newName = await inputDialog('Rename Symbol', 'New Python name', word);
  if (!newName || newName === word) return true;
  if (!/^[A-Za-z_]\w*$/.test(newName)) return toast('Enter a valid Python identifier.'), true;
  const result = await intelligence.renameSymbol(file, newName);
  if (!result?.ok) { toast(result?.error || 'Rename could not be completed.'); return true; }
  const applied = await applyWorkspaceRename(result.entries);
  if (!applied.ok) toast(applied.error || 'Rename failed.');
  else { toast(`Renamed ${word} to ${newName}.`); await tree.refresh(); }
  return true;
}

async function renameCurrentPath() {
  if (state.activeFile && isPython(state.activeFile) && await renamePythonSymbol()) return;
  const selected = state.selectedTreePath || state.activeFile?.path;
  if (!selected || !state.root) return toast('Select a project file or folder first.');
  await renamePath(selected);
}

function codePointColumnToOffset(lineText, column) {
  let offset = 0;
  let count = 0;
  for (const character of String(lineText || '').replace(/\r$/, '')) {
    if (count >= Math.max(0, Number(column) || 0)) break;
    offset += character.length;
    count += 1;
  }
  return offset;
}

function positionToOffset(text, position) {
  const lines = String(text).split('\n');
  const line = Math.max(0, Math.min(lines.length - 1, Number(position?.line) || 0));
  let offset = 0;
  for (let index = 0; index < line; index += 1) offset += lines[index].length + 1;
  return offset + codePointColumnToOffset(lines[line], position?.character);
}

function gotoLocation(lineNumber, column, utf32 = false) {
  if (!utf32) return editor.gotoLine(lineNumber, column || 1);
  const line = editor.view.state.doc.line(Math.max(1, Math.min(editor.view.state.doc.lines, Number(lineNumber) || 1)));
  const codeUnitColumn = codePointColumnToOffset(line.text, Math.max(0, (Number(column) || 1) - 1)) + 1;
  editor.gotoLine(lineNumber, codeUnitColumn);
}

async function applyWorkspaceRename(entries) {
  for (const entry of entries || []) {
    const openFile = state.files.get(entry.path) || [...state.files.values()].find(item => item.path.toLowerCase() === entry.path.toLowerCase());
    let original;
    if (openFile) original = openFile.content;
    else {
      const read = isInside(state.root, entry.path) ? await window.api.readFile(state.root, entry.path) : await window.api.readExternalFile(entry.path);
      if (!read?.ok) return { ok: false, error: read?.error || `Cannot read ${entry.path}` };
      original = read.content;
    }
    const edits = entry.edits.slice().map(edit => ({
      from: positionToOffset(original, edit.range.start), to: positionToOffset(original, edit.range.end), insert: edit.newText
    })).sort((a, b) => b.from - a.from || b.to - a.to);
    let updated = original;
    for (const edit of edits) updated = updated.slice(0, edit.from) + edit.insert + updated.slice(edit.to);
    if (openFile) {
      if (editor.currentFile === openFile) editor.replaceDocument(updated, 'input.rename');
      else if (openFile.cmState) openFile.cmState = openFile.cmState.update({ changes: { from: 0, to: openFile.cmState.doc.length, insert: updated } }).state;
      openFile.content = updated; openFile.dirty = updated !== openFile.savedContent;
      if (!openFile.dirty) openFile.savedContent = updated;
    } else {
      const write = isInside(state.root, entry.path) ? await window.api.writeFile(state.root, entry.path, updated) : await window.api.writeExternalFile(entry.path, updated);
      if (!write?.ok) return { ok: false, error: write?.error || `Could not write ${entry.path}` };
    }
  }
  updateTabs(); updateStatusFile(); scheduleSessionSave();
  return { ok: true };
}

function showGoToLine() {
  if (!state.activeFile) return toast('Open a file first.');
  inputDialog('Go to Line', 'Enter line number (optionally line:column)', '1').then(value => {
    if (!value) return;
    const [line, col] = value.split(':').map(Number);
    editor.gotoLine(line, col || 1);
  });
}

function showEditorFind(replace = false) {
  editor.focus();
  // CodeMirror basicSetup installs its in-editor search panel on Ctrl+F.
  const event = new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true });
  $('.cm-content')?.dispatchEvent(event);
  if (replace) toast('Use the Replace field in the CodeMirror search panel.');
}

function setBottomPanel(name) {
  state.bottomPanel = name;
  $('#bottom-panel').hidden = false;
  $$('.bottom-tab').forEach(button => button.classList.toggle('active', button.dataset.bottom === name));
  $$('.bottom-tool-button').forEach(button => button.classList.toggle('active', button.dataset.bottom === name));
  if (name === 'terminal') {
    state.problemList = null;
    $('#bottom-panel-content').innerHTML = '<div class="stage-placeholder"><span class="stage-dot"></span><strong>Terminal</strong><span>Integrated terminal support arrives in Stage 3.</span></div>';
  } else {
    createProblemsPanel();
    renderProblemsPanel();
  }
}

function createProblemsPanel() {
  const host = $('#bottom-panel-content'); host.replaceChildren();
  const toolbar = document.createElement('div'); toolbar.className = 'problems-toolbar';
  const scopes = document.createElement('div'); scopes.className = 'problem-scopes';
  for (const [value, label] of [['file', 'Current File'], ['project', 'Project']]) {
    const button = document.createElement('button'); button.className = 'problem-scope'; button.dataset.scope = value; button.textContent = label;
    button.addEventListener('click', async () => {
      state.problemScope = value; renderProblemsPanel();
      if (value === 'project') await runProjectInspection();
    });
    scopes.appendChild(button);
  }
  const refresh = document.createElement('button'); refresh.className = 'problem-refresh'; refresh.textContent = '↻ Refresh';
  refresh.addEventListener('click', () => state.problemScope === 'project' ? runProjectInspection() : state.activeFile && isPython(state.activeFile) ? intelligence.runRuff(state.activeFile, state.activeFile.content) : null);
  const count = document.createElement('span'); count.className = 'problems-count'; count.id = 'problems-count';
  toolbar.append(scopes, refresh, count);
  const list = document.createElement('div'); list.className = 'problems-list'; list.id = 'problems-list';
  const space = document.createElement('div'); space.className = 'problems-virtual-space'; list.appendChild(space);
  list.addEventListener('scroll', renderProblemRows, { passive: true });
  host.append(toolbar, list);
  state.problemList = list; state.problemVirtualSpace = space;
}

function ruffProblemSeverity(code) {
  const value = String(code || '').toUpperCase();
  if (['E999', 'F821', 'F822', 'F823'].includes(value)) return 'error';
  if (['F401', 'F841'].includes(value)) return 'info';
  return 'warning';
}

function problemPath(item) {
  let filePath = item.filename || item.path || '';
  if (!filePath) return state.activeFile?.path || '';
  if (!/^(?:[A-Za-z]:[\\/]|\\\\|\/)/.test(filePath)) filePath = `${state.root}${state.root.includes('\\') ? '\\' : '/'}${filePath}`;
  return filePath;
}

function rowsForProblems() {
  if (state.problemScope === 'project') {
    return (intelligence.projectDiagnostics || []).map(item => ({
      path: problemPath(item), line: item.row || 1, column: item.column || 1,
      severity: item.source === 'ty' ? ({ 1: 'error', 2: 'warning', 3: 'info', 4: 'hint' }[item.severity] || 'warning') : ruffProblemSeverity(item.code),
      code: typeof item.code === 'string' ? item.code : item.code?.value || item.source?.toUpperCase() || 'RUFF',
      message: item.message || 'Python issue', source: item.source === 'ty' ? 'ty' : 'Ruff', sourceKey: item.source, utf32: item.source === 'ty'
    }));
  }
  const file = state.activeFile;
  return (file ? intelligence.diagnostics.get(file.path) || [] : []).map(item => ({
    path: file.path,
    line: item.source === 'ruff' ? item.row : (item.range?.start?.line || 0) + 1,
    column: item.source === 'ruff' ? item.column : (item.range?.start?.character || 0) + 1,
    severity: item.source === 'ruff' ? ruffProblemSeverity(item.code) : ({ 1: 'error', 2: 'warning', 3: 'info', 4: 'hint' }[item.severity] || 'warning'),
    code: typeof item.code === 'string' ? item.code : item.code?.value || '',
    message: item.message || 'Python issue', source: item.source === 'ruff' ? 'Ruff' : 'ty', sourceKey: item.source, utf32: item.source === 'ty'
  }));
}

function renderProblemsPanel() {
  if (state.bottomPanel !== 'problems') return;
  if (!state.problemList) createProblemsPanel();
  $$('.problem-scope').forEach(button => button.classList.toggle('active', button.dataset.scope === state.problemScope));
  state.problemRows = rowsForProblems();
  const errors = state.problemRows.filter(item => item.severity === 'error').length;
  const warnings = state.problemRows.filter(item => item.severity === 'warning').length;
  const info = $('#problems-count'); if (info) info.textContent = `${errors} errors · ${warnings} warnings · ${state.problemRows.length} total`;
  renderProblemRows();
}

function renderProblemRows() {
  const list = state.problemList; const space = state.problemVirtualSpace;
  if (!list || !space) return;
  const rows = state.problemRows || []; const rowHeight = 34; const overscan = 8;
  const first = Math.max(0, Math.floor(list.scrollTop / rowHeight) - overscan);
  const visible = Math.ceil((list.clientHeight || 160) / rowHeight) + overscan * 2;
  const last = Math.min(rows.length, first + visible);
  space.style.height = `${Math.max(1, rows.length) * rowHeight}px`;
  const fragment = document.createDocumentFragment();
  if (!rows.length) {
    const empty = document.createElement('div'); empty.className = 'problems-empty';
    empty.textContent = state.problemScope === 'project' ? 'No Ruff problems found, or run Project inspection.' : (state.activeFile && isPython(state.activeFile) ? 'No problems in the current Python file.' : 'Open a Python file to see inspections.');
    space.appendChild(empty); space.replaceChildren(empty); return;
  }
  for (let index = first; index < last; index += 1) {
    const item = rows[index]; const row = document.createElement('button'); row.type = 'button'; row.className = `problem-row problem-${item.severity}`; row.style.top = `${index * rowHeight}px`;
    const glyph = document.createElement('span'); glyph.className = 'problem-glyph'; glyph.textContent = item.severity === 'error' ? '●' : item.severity === 'warning' ? '▲' : 'ℹ';
    const code = document.createElement('span'); code.className = 'problem-code'; code.textContent = item.code || item.source;
    const message = document.createElement('span'); message.className = 'problem-message'; message.textContent = item.message;
    const location = document.createElement('span'); location.className = 'problem-location'; location.textContent = `${basename(item.path)}:${item.line}:${item.column}`;
    row.append(glyph, code, message, location);
    row.addEventListener('click', () => openFile(item.path, { line: item.line, column: item.column, utf32: !!item.utf32 }));
    fragment.appendChild(row);
  }
  space.replaceChildren(fragment);
}

function updateInspectionWidget(converted = []) {
  const widget = $('#inspection-widget');
  const diagnostics = converted || [];
  const errors = diagnostics.filter(item => item.severity === 'error').length;
  const warnings = diagnostics.filter(item => ['warning', 'info', 'hint'].includes(item.severity)).length;
  widget.hidden = !state.activeFile || !isPython(state.activeFile);
  widget.textContent = errors || warnings ? `● ${errors}  ▲ ${warnings}` : '✓ 0';
  widget.title = `${errors} errors, ${warnings} warnings — Open Problems (Alt+6)`;
  widget.classList.toggle('has-errors', errors > 0);
  widget.classList.toggle('has-warnings', !errors && warnings > 0);
  const stripe = $('#editor-error-stripe'); stripe.replaceChildren();
  const totalLines = Math.max(1, editor.view.state.doc.lines);
  diagnostics.slice(0, 400).forEach(item => {
    const marker = document.createElement('button'); marker.type = 'button'; marker.className = `editor-error-marker marker-${item.severity}`;
    marker.style.top = `${Math.min(100, Math.max(0, ((editor.getPosition(item.from).line) / totalLines) * 100))}%`;
    marker.title = `${item.code || item.source}: ${item.message}`;
    marker.addEventListener('click', () => editor.gotoOffset(item.from)); stripe.appendChild(marker);
  });
  clearTimeout(state.todoScanTimer);
  state.todoScanTimer = setTimeout(updateTodoStripe, 450);
  updateCaretStripe();
}

function updateTodoStripe() {
  const stripe = $('#editor-error-stripe');
  if (!stripe || !state.activeFile) return;
  stripe.querySelectorAll('.marker-todo').forEach(marker => marker.remove());
  const source = editor.getContent().slice(0, 600000);
  const totalLines = Math.max(1, editor.view.state.doc.lines);
  const todo = /\b(TODO|FIXME)\b/gi;
  let match; let count = 0; let line = 0; let lastNewline = -1;
  while ((match = todo.exec(source)) && count < 160) {
    while (true) {
      const nextNewline = source.indexOf('\n', lastNewline + 1);
      if (nextNewline < 0 || nextNewline >= match.index) break;
      lastNewline = nextNewline; line += 1;
    }
    const lineStart = lastNewline + 1;
    const prefix = source.slice(lineStart, match.index).trimStart();
    if (!/^(?:#|\/\/|\/\*|\*|--)/.test(prefix)) continue;
    const offset = match.index;
    const marker = document.createElement('button'); marker.type = 'button'; marker.className = 'editor-error-marker marker-todo';
    marker.style.top = `${Math.min(100, Math.max(0, (line / totalLines) * 100))}%`;
    marker.title = `${match[1].toUpperCase()} · line ${line + 1}`;
    marker.addEventListener('click', () => editor.gotoOffset(offset)); stripe.appendChild(marker); count += 1;
  }
}

function updateCaretStripe(line = editor.getPosition().line) {
  const stripe = $('#editor-error-stripe');
  if (!stripe || !state.activeFile) return;
  let marker = stripe.querySelector('.editor-caret-marker');
  if (!marker) { marker = document.createElement('span'); marker.className = 'editor-caret-marker'; stripe.appendChild(marker); }
  const totalLines = Math.max(1, editor.view.state.doc.lines);
  marker.style.top = `${Math.min(100, Math.max(0, (line / totalLines) * 100))}%`;
}

function updateProblemStatus(position = editor.view.state.selection.main.head) {
  const file = state.activeFile;
  if (!file || !isPython(file)) { $('#status-index').textContent = 'Ready'; return; }
  const items = intelligence.diagnostics.get(file.path) || [];
  const line = editor.view.state.doc.lineAt(position);
  const local = position - line.from;
  const current = items.find(item => item.source === 'ruff'
    ? item.row === line.number && item.column <= local + 1 && (item.endRow > line.number || item.endColumn >= local + 1)
    : item.range?.start?.line === line.number - 1 && item.range?.start?.character <= local && (item.range?.end?.line > line.number - 1 || (item.range?.end?.character || local + 1) >= local));
  const status = $('#status-index');
  status.textContent = current ? `${current.code?.value || current.code || current.source}: ${current.message}` : 'Ready';
  status.title = current?.message || 'Ready';
}

async function navigateProblem(direction = 1) {
  const moved = await intelligence.nextProblem(direction);
  if (!moved) toast(direction > 0 ? 'No next problem in this file.' : 'No previous problem in this file.');
}

async function runProjectInspection() {
  if (!state.root) return toast('Open a project first.');
  if (state.bottomPanel !== 'problems') setBottomPanel('problems');
  state.problemScope = 'project'; renderProblemsPanel();
  const result = await intelligence.checkProject();
  if (!result?.ok) toast(result?.error || 'Project inspection failed.');
  else { renderProblemsPanel(); toast(`Project inspection complete: ${(result.diagnostics || []).length} issue(s).`); }
}

function toggleInlayHints() {
  state.settings.showInlayHints = state.settings.showInlayHints === false;
  saveSettings();
  if (!state.settings.showInlayHints) editor.setInlayHints([]);
  else if (state.activeFile && isPython(state.activeFile)) intelligence.scheduleInlayHints(state.activeFile);
  toast(`Inlay hints ${state.settings.showInlayHints ? 'enabled' : 'disabled'}.`);
}

function toggleSaveAction(key) {
  state.settings[key] = !state.settings[key]; saveSettings();
  toast(`${key === 'optimizeImportsOnSave' ? 'Optimize Imports' : 'Reformat Code'} on Save ${state.settings[key] ? 'enabled' : 'disabled'}.`);
}

async function reformatCurrentFile(range = null) {
  const file = state.activeFile; if (!file || !isPython(file)) return toast('Reformat Code is available in Python files.');
  if (!range) {
    const selection = editor.view.state.selection.main;
    if (!selection.empty) range = { from: selection.from, to: selection.to };
  }
  const result = await intelligence.reformat(file, 'format', null, false, range);
  if (!result?.ok) toast(result?.error || 'Ruff format failed.');
  else toast(result.changed ? 'Code reformatted.' : 'Code is already formatted.');
}

async function optimizeCurrentImports() {
  const file = state.activeFile; if (!file || !isPython(file)) return toast('Optimize Imports is available in Python files.');
  const result = await intelligence.optimizeImports(file);
  if (!result?.ok) toast(result?.error || 'Optimize Imports failed.');
  else toast(result.changed ? 'Imports optimized.' : 'Imports are already optimized.');
}

async function cleanupCurrentFile() {
  const file = state.activeFile; if (!file || !isPython(file)) return toast('Code Cleanup is available in Python files.');
  const result = await intelligence.reformat(file, 'fix');
  if (!result?.ok) toast(result?.error || 'Code Cleanup failed.');
  else toast(result.changed ? 'Safe Ruff fixes applied.' : 'No safe auto-fixes found.');
}

function showInfoDialog(title, content, options = {}) {
  const overlay = $('#overlay'); const body = $('#dialog-body');
  $('#dialog-title').textContent = title; body.replaceChildren();
  const markdown = renderMarkdown(String(content || 'No information available.'));
  markdown.classList.add('python-info-content'); body.appendChild(markdown);
  if (options.action) {
    const button = document.createElement('button'); button.className = 'text-button'; button.textContent = options.actionLabel || 'Open';
    button.addEventListener('click', () => { overlay.hidden = true; options.action(); }); body.appendChild(button);
  }
  overlay.hidden = false;
}

function showLocationDialog(title, locations) {
  const overlay = $('#overlay'); const body = $('#dialog-body');
  $('#dialog-title').textContent = title; body.replaceChildren();
  if (!locations.length) { const empty = document.createElement('div'); empty.className = 'dialog-empty'; empty.textContent = 'No usages found.'; body.appendChild(empty); }
  for (const item of locations.slice(0, 500)) {
    const row = document.createElement('button'); row.className = 'usage-result'; row.type = 'button';
    row.textContent = `${basename(item.path)}:${item.line}:${item.column}`;
    row.addEventListener('click', () => { overlay.hidden = true; openFile(item.path, { line: item.line, column: item.column, utf32: !!item.utf32 }); }); body.appendChild(row);
  }
  overlay.hidden = false;
}

function renderSignatureHelp(result, cursor) {
  const host = $('#parameter-info'); host.replaceChildren();
  const signatures = result?.signatures || [];
  const active = signatures[result?.activeSignature || 0];
  if (!active?.label || !state.activeFile) { host.hidden = true; return; }
  const title = document.createElement('div'); title.className = 'signature-label';
  const parameterIndex = result?.activeParameter ?? active.activeParameter ?? 0;
  const parameter = active.parameters?.[parameterIndex];
  const label = active.label;
  let start = -1; let finish = -1;
  if (Array.isArray(parameter?.label)) [start, finish] = parameter.label;
  else if (typeof parameter?.label === 'string') { start = label.indexOf(parameter.label); finish = start < 0 ? -1 : start + parameter.label.length; }
  if (start >= 0 && finish > start) {
    title.append(document.createTextNode(label.slice(0, start)));
    const strong = document.createElement('strong'); strong.textContent = label.slice(start, finish);
    title.append(strong, document.createTextNode(label.slice(finish)));
  } else title.textContent = label;
  const documentation = document.createElement('div'); documentation.className = 'signature-doc';
  const doc = active.documentation;
  documentation.textContent = typeof doc === 'string' ? doc : doc?.value || '';
  host.append(title); if (documentation.textContent) host.append(documentation);
  host.hidden = false;
  const coords = editor.coordsAtPos(cursor);
  host.style.left = `${Math.max(6, Math.min(window.innerWidth - 370, (coords?.left || 240)))}px`;
  host.style.top = `${Math.max(6, Math.min(window.innerHeight - host.offsetHeight - 8, (coords?.bottom || 80) + 4))}px`;
}

function showPythonToolSetup() {
  const python = state.toolInfo?.python || 'python';
  const project = String(state.root || 'C:\\path\\to\\your\\project').replace(/'/g, "''");
  showInfoDialog('Python Tool Setup', `The detected project interpreter is: ${python}\n\nTo install the tools once, open PowerShell in the Brisk Electron application folder and run:\n\n\`\`\`powershell\n.\\scripts\\install-python-tools.ps1 -ProjectRoot '${project}'\n\`\`\`\n\nThis installs Ruff and ty into the project's .venv, venv, or env when present; otherwise it uses Python on PATH or the py -3 launcher. The install needs an internet connection once. Brisk itself does not install tools automatically.\n\nAfter installation, choose Tools → Refresh Project and reopen a .py file. Ruff checks then use the unsaved editor buffer; ty starts lazily for the project.`);
}

function toggleBottomPanel(name) {
  if (!$('#bottom-panel').hidden && state.bottomPanel === name) { $('#bottom-panel').hidden = true; state.bottomPanel = null; }
  else setBottomPanel(name);
}

function toggleProjectPanel() {
  state.treePanelVisible = !state.treePanelVisible;
  $('#project-panel').hidden = !state.treePanelVisible;
  $('#project-splitter').hidden = !state.treePanelVisible;
  $$('.stripe-button[data-tool="project"]').forEach(button => button.classList.toggle('active', state.treePanelVisible));
}

function showSearchEverywhere(initialMode = 'all') {
  openSearchDialog({ title: 'Search Everywhere', placeholder: 'Search files and actions…', mode: initialMode, footer: 'Type to search · ↑ ↓ to navigate · Enter to open · Esc to close' });
}
function showFindInFiles() {
  openFindDialog();
}

function openSearchDialog(config) {
  const overlay = $('#overlay'); const body = $('#dialog-body');
  $('#dialog-title').textContent = config.title;
  body.replaceChildren();
  const input = document.createElement('input'); input.className = 'dialog-input'; input.placeholder = config.placeholder; input.autocomplete = 'off'; input.spellcheck = false;
  const results = document.createElement('div'); results.className = 'dialog-results';
  const footer = document.createElement('div'); footer.className = 'dialog-footer'; footer.textContent = config.footer;
  body.append(input, results, footer);
  overlay.hidden = false; input.focus();
  let entries = []; let activeIndex = 0; let disposed = false;
  const actions = [
    { title: 'Open Project…', subtitle: 'File · Open project folder', icon: '▰', run: () => openProject() },
    { title: 'Open File…', subtitle: 'File · Open an individual file', icon: '▧', run: () => openFileDialog() },
    { title: 'Find in Files…', subtitle: 'Edit · Search project contents', icon: '⌕', run: () => showFindInFiles() },
    { title: 'Go to Line…', subtitle: 'Navigate · Jump to a line in the current editor', icon: '↳', run: () => showGoToLine() },
    { title: 'New File…', subtitle: 'File · Create a file in the project', icon: '+', run: () => createProjectFile() },
    { title: 'Toggle Light/Dark Theme', subtitle: 'View · Change editor theme', icon: '◐', run: () => setTheme(state.theme === 'dark' ? 'light' : 'dark') },
    { title: 'Problems', subtitle: 'View · Show the Problems panel', icon: '!', run: () => toggleBottomPanel('problems') }
  ];
  const render = () => {
    results.replaceChildren();
    if (!entries.length) { const empty = document.createElement('div'); empty.className = 'dialog-empty'; empty.textContent = input.value ? 'No matching results.' : 'Start typing to search.'; results.appendChild(empty); return; }
    entries.slice(0, 60).forEach((entry, index) => {
      const row = document.createElement('div'); row.className = `dialog-result${index === activeIndex ? ' active' : ''}`;
      const icon = document.createElement('span'); icon.className = 'dialog-result-icon'; icon.textContent = entry.icon || '·';
      const main = document.createElement('span'); main.className = 'dialog-result-main';
      const title = document.createElement('span'); title.className = 'dialog-result-title'; title.textContent = entry.title;
      const subtitle = document.createElement('span'); subtitle.className = 'dialog-result-subtitle'; subtitle.textContent = entry.subtitle || '';
      main.append(title, subtitle); row.append(icon, main);
      row.addEventListener('mousedown', event => { event.preventDefault(); choose(index); });
      results.appendChild(row);
    });
  };
  const choose = async index => {
    const entry = entries[index]; if (!entry) return;
    close(); await entry.run?.();
  };
  const performSearch = async () => {
    const query = input.value.trim();
    const requestId = ++state.searchRequestId;
    if (!query) { entries = config.mode === 'all' ? actions.map(item => ({ ...item })) : []; activeIndex = 0; render(); return; }
    const normalized = query.toLowerCase();
    const actionMatches = actions.filter(item => `${item.title} ${item.subtitle}`.toLowerCase().includes(normalized));
    if (config.mode === 'actions') { entries = actionMatches.map(item => ({ ...item })); activeIndex = 0; render(); return; }
    const fileResults = state.root ? await window.api.searchFiles(state.root, query) : { results: [] };
    if (disposed || requestId !== state.searchRequestId) return;
    entries = [
      ...(fileResults.results || []).map(item => ({ title: basename(item.path), subtitle: item.relative, icon: iconFor(item.path), run: () => openFile(item.path) })),
      ...(config.mode === 'files' ? [] : actionMatches.map(item => ({ ...item })))
    ];
    activeIndex = 0; render();
  };
  const onInput = () => { clearTimeout(state.searchTimer); state.searchTimer = window.setTimeout(performSearch, 350); };
  const keyHandler = event => {
    if (event.key === 'Escape') { event.preventDefault(); close(); }
    else if (event.key === 'ArrowDown') { event.preventDefault(); activeIndex = Math.min(entries.length - 1, activeIndex + 1); render(); }
    else if (event.key === 'ArrowUp') { event.preventDefault(); activeIndex = Math.max(0, activeIndex - 1); render(); }
    else if (event.key === 'Enter') { event.preventDefault(); choose(activeIndex); }
    else if (event.key === 'Tab' && config.mode === 'all') { event.preventDefault(); config.mode = 'actions'; performSearch(); }
  };
  const close = () => {
    if (disposed) return; disposed = true; clearTimeout(state.searchTimer);
    window.api.cancelSearch('files');
    overlay.hidden = true; document.removeEventListener('keydown', keyHandler, true); $('#dialog-close').removeEventListener('click', close);
  };
  input.addEventListener('input', onInput); document.addEventListener('keydown', keyHandler, true); $('#dialog-close').addEventListener('click', close);
  state.dialogCleanup = close;
  if (!state.root && config.mode !== 'actions') { entries = actions.map(item => ({ ...item })); render(); }
}

function openFindDialog() {
  const overlay = $('#overlay'); const body = $('#dialog-body');
  $('#dialog-title').textContent = 'Find in Files'; body.replaceChildren();
  const query = document.createElement('input'); query.className = 'dialog-input'; query.placeholder = 'Text to find'; query.autocomplete = 'off';
  const options = document.createElement('div'); options.className = 'dialog-options';
  const caseLabel = document.createElement('label'); const matchCase = document.createElement('input'); matchCase.type = 'checkbox'; caseLabel.append(matchCase, document.createTextNode('Match case'));
  const regexLabel = document.createElement('label'); const regex = document.createElement('input'); regex.type = 'checkbox'; regexLabel.append(regex, document.createTextNode('Regex'));
  options.append(caseLabel, regexLabel);
  const resultList = document.createElement('div'); resultList.className = 'dialog-results';
  const resultSpace = document.createElement('div'); resultSpace.className = 'dialog-virtual-space'; resultList.appendChild(resultSpace);
  let currentResults = [];
  const renderResultWindow = () => {
    const rowHeight = 36;
    const overscan = 7;
    const first = Math.max(0, Math.floor(resultList.scrollTop / rowHeight) - overscan);
    const last = Math.min(currentResults.length, first + Math.ceil((resultList.clientHeight || 300) / rowHeight) + overscan * 2);
    resultSpace.style.height = `${currentResults.length * rowHeight}px`;
    const fragment = document.createDocumentFragment();
    for (let index = first; index < last; index += 1) {
      const item = currentResults[index];
      const entry = document.createElement('div'); entry.className = 'dialog-result virtual-row'; entry.style.top = `${index * rowHeight}px`;
      const icon = document.createElement('span'); icon.className = 'dialog-result-icon'; icon.textContent = '⌕';
      const main = document.createElement('span'); main.className = 'dialog-result-main';
      const title = document.createElement('span'); title.className = 'dialog-result-title'; title.textContent = `${basename(item.path)}:${item.line}:${item.column}`;
      const subtitle = document.createElement('span'); subtitle.className = 'dialog-result-subtitle'; subtitle.textContent = item.preview;
      main.append(title, subtitle); entry.append(icon, main);
      entry.addEventListener('click', async () => { close(); await openFile(item.path, { line: item.line, column: item.column }); });
      fragment.appendChild(entry);
    }
    resultSpace.replaceChildren(fragment);
  };
  resultList.addEventListener('scroll', renderResultWindow, { passive: true });
  const footer = document.createElement('div'); footer.className = 'dialog-footer'; footer.textContent = 'Searches project files in a worker · Enter to search';
  const row = document.createElement('div'); row.className = 'dialog-input-row';
  const button = document.createElement('button'); button.className = 'text-button'; button.textContent = 'Find'; button.style.height = '34px';
  row.append(query, button); body.append(row, options, resultList, footer); overlay.hidden = false; query.focus();
  let latest = 0; let disposed = false;
  const close = () => { if (disposed) return; disposed = true; window.api.cancelSearch('contents'); overlay.hidden = true; document.removeEventListener('keydown', keyHandler, true); $('#dialog-close').removeEventListener('click', close); };
  const keyHandler = event => { if (event.key === 'Escape') { event.preventDefault(); close(); } else if (event.key === 'Enter' && document.activeElement === query) { event.preventDefault(); runSearch(); } };
  const runSearch = async () => {
    if (!state.root) { resultSpace.className = 'dialog-empty'; resultSpace.style.height = 'auto'; resultSpace.textContent = 'Open a project before searching its files.'; return; }
    const value = query.value.trim(); if (!value) return;
    const request = ++latest;
    currentResults = [];
    resultSpace.className = 'dialog-empty';
    resultSpace.style.height = 'auto';
    resultSpace.textContent = 'Searching project files…';
    const result = await window.api.searchContents(state.root, value, { matchCase: matchCase.checked, regex: regex.checked });
    if (disposed || request !== latest) return;
    if (!result?.ok) { resultSpace.textContent = result?.error || 'Search failed.'; return; }
    if (!result.results?.length) { resultSpace.textContent = 'No matches found.'; return; }
    resultSpace.className = 'dialog-virtual-space';
    resultSpace.textContent = '';
    currentResults = result.results;
    resultList.scrollTop = 0;
    renderResultWindow();
    footer.textContent = `Found ${result.results.length} matches in ${result.searchedFiles} files${result.truncated ? ' (results limited)' : ''}.`;
  };
  button.addEventListener('click', runSearch); document.addEventListener('keydown', keyHandler, true); $('#dialog-close').addEventListener('click', close);
  state.dialogCleanup = close;
}

function execEditorCommand(name) {
  const commands = window.CodeMirrorCommands;
  editor.runCommand(name);
  editor.focus();
}

function switchTab(direction) {
  if (!state.tabs.length) return;
  const current = state.tabs.indexOf(state.activeFile);
  const next = (current + direction + state.tabs.length) % state.tabs.length;
  openTabPlaceholder(state.tabs[next]);
}

async function requestClose() {
  if (state.closeInProgress) return;
  state.closeInProgress = true;
  try {
    if (!await confirmAllDirty()) return;
    if (state.root) await window.api.saveSession(state.root, {
      tabs: state.tabs.filter(file => !file.external && isInside(state.root, file.path)).map(file => file.path),
      activePath: state.activeFile && isInside(state.root, state.activeFile.path) ? state.activeFile.path : null
    });
    window.api.closeNow();
  } finally { state.closeInProgress = false; }
}

function initGlobalEvents() {
  $$('.menu-trigger').forEach(button => button.addEventListener('click', () => {
    if (state.menuOpen === button) closeMenu();
    else showMenu(button, menuItems(button.dataset.menu));
  }));
  $('#theme-toggle').addEventListener('click', () => setTheme(state.theme === 'dark' ? 'light' : 'dark'));
  $('#project-switcher').addEventListener('click', showRecentProjects);
  $('#search-everywhere').addEventListener('click', () => showSearchEverywhere());
  $('#toolbar-run').addEventListener('click', () => toast('Run configurations are implemented in Stage 3.'));
  $('#toolbar-debug').addEventListener('click', () => toast('Debugging is implemented in Stage 3.'));
  $('#run-configuration').addEventListener('click', () => toast('Run configurations are implemented in Stage 3.'));
  $('#branch-switcher').addEventListener('click', () => toast('Git branches are implemented in Stage 4.'));
  $('#welcome-open-project').addEventListener('click', openProject);
  $('#welcome-open-file').addEventListener('click', openFileDialog);
  $('#welcome-recent').addEventListener('click', showRecentProjects);
  $('#tree-open-project').addEventListener('click', openProject);
  $('#tree-new-file').addEventListener('click', () => createProjectFile());
  $('#tree-refresh').addEventListener('click', () => tree.refresh());
  $('#tree-collapse').addEventListener('click', () => tree.collapseAll());
  $('#project-panel-close').addEventListener('click', toggleProjectPanel);
  $('#editor-find').addEventListener('click', () => showEditorFind());
  $('#tabs').addEventListener('scroll', () => updateTabs(false), { passive: true });
  window.addEventListener('resize', () => updateTabs(false), { passive: true });
  $('#bottom-panel-close').addEventListener('click', () => { $('#bottom-panel').hidden = true; state.bottomPanel = null; });
  $('#inspection-widget').addEventListener('click', () => setBottomPanel('problems'));
  $('#status-python-tools').addEventListener('click', showPythonToolSetup);
  $$('.bottom-tab, .bottom-tool-button').forEach(button => button.addEventListener('click', () => toggleBottomPanel(button.dataset.bottom)));
  $$('.stripe-button').forEach(button => button.addEventListener('click', () => {
    const tool = button.dataset.tool;
    if (tool === 'project') toggleProjectPanel();
    else if (tool === 'search') showFindInFiles();
    else toast(`${button.title} is scheduled for a later stage.`);
  }));
  $('#dialog-close').addEventListener('click', () => state.dialogCleanup?.());
  document.addEventListener('mousedown', event => { if (!event.target.closest('.menu-popup') && !event.target.closest('.menu-trigger') && !event.target.closest('#project-switcher')) closeMenu(); });
  document.addEventListener('keydown', event => {
    if (event.defaultPrevented) return;
    if (event.key === 'Shift' && !event.repeat && $('#overlay').hidden) {
      const now = performance.now();
      if (now - state.doubleShiftAt < 450) { event.preventDefault(); showSearchEverywhere(); state.doubleShiftAt = 0; }
      else state.doubleShiftAt = now;
    }
    const mod = event.ctrlKey || event.metaKey;
    const key = event.key.toLowerCase();
    if (mod && key === 's' && !event.shiftKey) { event.preventDefault(); saveAll(); }
    else if (mod && event.shiftKey && key === 's') { event.preventDefault(); saveAs(); }
    else if (mod && event.shiftKey && key === 'o') { event.preventDefault(); openProject(); }
    else if (mod && key === 'o') { event.preventDefault(); openFileDialog(); }
    else if (mod && event.shiftKey && key === 'f') { event.preventDefault(); showFindInFiles(); }
    else if (mod && key === 'g' && !event.shiftKey) { event.preventDefault(); showGoToLine(); }
    else if (mod && key === 'f') { event.preventDefault(); showEditorFind(); }
    else if (mod && event.altKey && key === 'l') { event.preventDefault(); reformatCurrentFile(); }
    else if (mod && event.altKey && key === 'o') { event.preventDefault(); optimizeCurrentImports(); }
    else if (mod && event.key === '6') { event.preventDefault(); toggleBottomPanel('problems'); }
    else if (mod && key === 'r') { event.preventDefault(); showEditorFind(true); }
    else if (event.key === 'F2' && !event.shiftKey) { event.preventDefault(); navigateProblem(1); }
    else if (event.key === 'F2' && event.shiftKey) { event.preventDefault(); navigateProblem(-1); }
    else if (event.key === 'Escape') { closeIntentions(); closeMenu(); }
  });
  window.api.onCloseRequest(requestClose);
  window.addEventListener('beforeunload', () => { clearTimeout(state.sessionTimer); intelligence?.destroy(); closeIntentions(); });
  const splitter = $('#project-splitter');
  splitter.addEventListener('mousedown', event => {
    event.preventDefault(); splitter.classList.add('dragging');
    const move = moveEvent => { const width = Math.max(180, Math.min(520, moveEvent.clientX - 42)); $('#project-panel').style.flexBasis = `${width}px`; };
    const up = () => { splitter.classList.remove('dragging'); document.removeEventListener('mousemove', move); document.removeEventListener('mouseup', up); };
    document.addEventListener('mousemove', move); document.addEventListener('mouseup', up);
  });
  splitter.addEventListener('keydown', event => {
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      const current = parseInt(getComputedStyle($('#project-panel')).flexBasis, 10) || 258;
      $('#project-panel').style.flexBasis = `${Math.max(180, Math.min(520, current + (event.key === 'ArrowRight' ? 16 : -16)))}px`;
      event.preventDefault();
    }
  });
}

async function init() {
  initGlobalEvents();
  const boot = await window.api.bootstrap();
  setTheme(boot.theme || 'dark');
  state.recentProjects = boot.recentProjects || [];
  $('#software-mode').hidden = !boot.softwareMode;
  if (boot.currentProject) await setProject(boot.currentProject, state.recentProjects, true);
  else {
    $('#project-title').textContent = 'No project';
    $('#project-avatar').textContent = 'BR';
    $('#project-root-label').textContent = 'Open a project to get started';
    tree.setRoot(null);
    updateStatusFile();
    $('#status-python-tools').textContent = 'Ruff · ty (idle)';
  }
}

init().catch(error => { console.error(error); toast(`Startup error: ${error.message}`); });
