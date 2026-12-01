// Brisk Electron — Electron main process.
// Keep the renderer isolated. Filesystem work and recursive project scans stay in Node workers.
const {
  app,
  BrowserWindow,
  ipcMain,
  dialog,
  Menu,
  shell
} = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { fileURLToPath } = require('node:url');
const { runRuff, runRuffProject, resolveTool, resolveTy, pythonEnvironment } = require('./python-tools');
const { TyServer } = require('./ty-lsp');

const SOFTWARE_MODE = process.env.PYLITE_SOFTWARE === '1' || process.env.BRISK_SOFTWARE === '1';
if (SOFTWARE_MODE) {
  // Must run before app.whenReady(). This is the supported Electron software-rendering API.
  app.disableHardwareAcceleration();
}

const APP_ID = 'local.brisk.electron';
if (process.platform === 'win32') app.setAppUserModelId(APP_ID);
Menu.setApplicationMenu(null);

const APP_ROOT = path.resolve(__dirname, '..', '..');
const PORTABLE_DATA = process.env.BRISK_DATA_DIR ||
  (app.isPackaged ? path.join(path.dirname(process.execPath), 'data') : path.join(APP_ROOT, '.dev-data'));

try {
  fs.mkdirSync(PORTABLE_DATA, { recursive: true });
  app.setPath('userData', PORTABLE_DATA);
} catch (error) {
  console.warn('[Brisk] Could not set portable user-data directory:', error.message);
}

const STATE_FILE = path.join(PORTABLE_DATA, 'state.json');
const MAX_TEXT_BYTES = 20 * 1024 * 1024;
const MAX_RECENT_PROJECTS = 10;
const activeWorkers = new Map();
const activeRuffChecks = new Map();

let mainWindow = null;
let forceClose = false;
let tyServer = null;
let tyServerRoot = null;
let state = {
  currentProject: null,
  recentProjects: [],
  theme: 'dark',
  sessions: {}
};

function normalizeDirectory(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  return path.resolve(value);
}

function isDirectory(value) {
  try { return fs.statSync(value).isDirectory(); } catch (_) { return false; }
}

function isInside(parent, candidate) {
  const relative = path.relative(path.resolve(parent), path.resolve(candidate));
  return relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative));
}

async function loadState() {
  try {
    const parsed = JSON.parse(await fs.promises.readFile(STATE_FILE, 'utf8'));
    state = {
      currentProject: typeof parsed.currentProject === 'string' ? parsed.currentProject : null,
      recentProjects: Array.isArray(parsed.recentProjects) ? parsed.recentProjects.filter(v => typeof v === 'string').slice(0, MAX_RECENT_PROJECTS) : [],
      theme: parsed.theme === 'light' ? 'light' : 'dark',
      sessions: parsed.sessions && typeof parsed.sessions === 'object' ? parsed.sessions : {}
    };
  } catch (_) {
    // First launch: use defaults.
  }
}

let stateWrite = Promise.resolve();
function saveState() {
  const snapshot = JSON.stringify(state, null, 2);
  stateWrite = stateWrite.catch(() => {}).then(async () => {
    await fs.promises.mkdir(PORTABLE_DATA, { recursive: true });
    const temp = STATE_FILE + '.tmp';
    await fs.promises.writeFile(temp, snapshot, 'utf8');
    await fs.promises.rename(temp, STATE_FILE);
  });
  return stateWrite;
}

function recentProjects() {
  const seen = new Set();
  const result = [];
  for (const item of state.recentProjects) {
    const resolved = path.resolve(item);
    if (!seen.has(resolved) && isDirectory(resolved)) {
      seen.add(resolved);
      result.push(resolved);
    }
  }
  state.recentProjects = result.slice(0, MAX_RECENT_PROJECTS);
  return state.recentProjects;
}

async function setCurrentProject(candidate) {
  const root = normalizeDirectory(candidate);
  if (!root || !isDirectory(root)) return { ok: false, error: 'The selected project folder no longer exists.' };
  if (state.currentProject && state.currentProject !== root) {
    for (const controller of activeRuffChecks.values()) controller.abort();
    activeRuffChecks.clear();
  }
  if (tyServer && tyServerRoot !== root) {
    const previous = tyServer; tyServer = null; tyServerRoot = null;
    await previous.stop().catch(() => {});
  }
  state.currentProject = root;
  state.recentProjects = [root, ...recentProjects().filter(item => item !== root)].slice(0, MAX_RECENT_PROJECTS);
  await saveState();
  return { ok: true, root, recentProjects: recentProjects(), theme: state.theme };
}

function workerRequest(action, data, key) {
  if (key && activeWorkers.has(key)) {
    const previous = activeWorkers.get(key);
    previous.cancel(new Error('Superseded by a newer request.'));
  }

  return new Promise((resolve, reject) => {
    const worker = new Worker(path.join(__dirname, 'project-worker.js'), {
      workerData: { action, ...data }
    });
    let settled = false;
    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      if (key && activeWorkers.get(key)?.worker === worker) activeWorkers.delete(key);
      worker.terminate().catch(() => {});
      if (error) reject(error);
      else resolve(result);
    };
    if (key) activeWorkers.set(key, { worker, cancel: error => finish(error) });

    worker.once('message', result => finish(null, result));
    worker.once('error', error => finish(error));
    worker.once('exit', code => {
      if (!settled && code !== 0) finish(new Error(`Project worker exited with code ${code}.`));
      else if (!settled) finish(new Error('Project worker stopped before returning a result.'));
    });
  });
}

function requireProjectPath(projectRoot, requestedPath) {
  const root = normalizeDirectory(projectRoot);
  if (!root || !isDirectory(root)) throw new Error('Open a project folder first.');
  if (typeof requestedPath !== 'string' || !requestedPath.trim()) throw new Error('A file path is required.');
  const fullPath = path.resolve(requestedPath);
  if (!isInside(root, fullPath)) throw new Error('This path is outside the open project.');
  return { root, fullPath };
}

async function readTextFile(filePath) {
  const stat = await fs.promises.stat(filePath);
  if (!stat.isFile()) return { ok: false, error: 'This is not a regular file.' };
  if (stat.size > MAX_TEXT_BYTES) return { ok: false, error: 'Files larger than 20 MB are not opened as text.' };
  const buffer = await fs.promises.readFile(filePath);
  if (buffer.subarray(0, Math.min(buffer.length, 8192)).includes(0)) {
    return { ok: false, error: 'This looks like a binary file, so it was not opened as text.' };
  }
  return { ok: true, path: filePath, content: buffer.toString('utf8').replace(/^\uFEFF/, '') };
}

function appIconPath() {
  const candidates = [
    app.isPackaged && process.resourcesPath ? path.join(process.resourcesPath, 'icon.ico') : null,
    path.join(APP_ROOT, 'icon.ico')
  ].filter(Boolean);
  return candidates.find(file => {
    try { return fs.existsSync(file) && fs.statSync(file).isFile(); } catch (_) { return false; }
  }) || undefined;
}

function createWindow() {
  const icon = appIconPath();
  const options = {
    width: 1400,
    height: 900,
    minWidth: 900,
    minHeight: 600,
    show: false,
    backgroundColor: '#1e1f22',
    title: 'Brisk IDE',
    autoHideMenuBar: true,
    titleBarStyle: process.platform === 'win32' ? 'hidden' : 'default',
    ...(process.platform === 'win32' ? {
      titleBarOverlay: {
        color: '#2b2d30',
        symbolColor: '#8c8f96',
        height: 40
      }
    } : {}),
    ...(icon ? { icon } : {}),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      devTools: !app.isPackaged
    }
  };

  mainWindow = new BrowserWindow(options);
  mainWindow.maximize();
  mainWindow.loadFile(path.join(APP_ROOT, 'src', 'renderer', 'index.html'));
  mainWindow.once('ready-to-show', () => mainWindow.show());

  if (icon && process.platform === 'win32') {
    try { mainWindow.setIcon(icon); } catch (_) {}
    try {
      mainWindow.setAppDetails({ appId: APP_ID, appIconPath: icon, appIconIndex: 0 });
    } catch (error) {
      console.warn('[Brisk] Could not set taskbar icon:', error.message);
    }
  }

  if (!app.isPackaged) {
    mainWindow.webContents.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown') return;
      const key = String(input.key || '').toLowerCase();
      if (key === 'f12' || (input.control && input.shift && key === 'i')) {
        mainWindow.webContents.toggleDevTools();
        event.preventDefault();
      }
    });
  }

  mainWindow.on('close', event => {
    if (!forceClose) {
      event.preventDefault();
      mainWindow.webContents.send('app:close-request');
    }
  });
  mainWindow.on('closed', () => { mainWindow = null; });
}


function validPythonFile(root, requestedPath) {
  const { fullPath } = requireProjectPath(root, requestedPath);
  if (!/\.(py|pyi)$/i.test(fullPath)) throw new Error('Python intelligence is available only in .py and .pyi files.');
  return fullPath;
}

async function ensureTyServer(root) {
  const normalized = normalizeDirectory(root);
  if (!normalized || !isDirectory(normalized)) throw new Error('Open a project folder first.');
  if (tyServer && tyServerRoot === normalized && tyServer.ready) return tyServer;
  if (tyServer && tyServerRoot !== normalized) {
    const previous = tyServer; tyServer = null; tyServerRoot = null;
    await previous.stop().catch(() => {});
  }
  if (!tyServer) {
    const tool = resolveTy(normalized);
    if (!tool) throw new Error('ty was not found. Install it in the project environment with: python -m pip install ty');
    tyServerRoot = normalized;
    tyServer = new TyServer({
      root: normalized,
      tool,
      onEvent: event => {
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('ty:event', event);
      }
    });
  }
  await tyServer.start();
  return tyServer;
}

function uriBelongsToRoot(root, uri) {
  if (typeof uri !== 'string' || !uri.startsWith('file:')) return false;
  try { return isInside(root, fileURLToPath(uri)); } catch (_) { return false; }
}

app.whenReady().then(async () => {
  await loadState();

  // A folder passed on the command line wins. In development, skip Electron's app path.
  const args = app.isPackaged ? process.argv.slice(1) : process.argv.slice(2);
  const commandProject = args.map(normalizeDirectory).find(value => value && isDirectory(value));
  if (commandProject) await setCurrentProject(commandProject);
  else if (state.currentProject && !isDirectory(state.currentProject)) state.currentProject = null;

  createWindow();
});

app.on('window-all-closed', () => app.quit());
app.on('before-quit', () => {
  for (const entry of activeWorkers.values()) entry.worker.terminate().catch(() => {});
  activeWorkers.clear();
  for (const controller of activeRuffChecks.values()) controller.abort();
  activeRuffChecks.clear();
  if (tyServer) { const current = tyServer; tyServer = null; tyServerRoot = null; current.stop().catch(() => {}); }
});

// ---- renderer IPC ------------------------------------------------------------
ipcMain.handle('app:open-external', async (_event, requestedUrl) => {
  try {
    const url = new URL(String(requestedUrl || ''));
    if (!['https:', 'http:'].includes(url.protocol) || !url.hostname) throw new Error('Only HTTP and HTTPS documentation links can be opened.');
    await shell.openExternal(url.href);
    return { ok: true };
  } catch (error) { return { ok: false, error: error.message }; }
});

ipcMain.handle('app:bootstrap', async () => ({
  currentProject: state.currentProject && isDirectory(state.currentProject) ? state.currentProject : null,
  recentProjects: recentProjects(),
  theme: state.theme,
  session: state.currentProject ? (state.sessions[state.currentProject] || null) : null,
  softwareMode: SOFTWARE_MODE,
  python: state.currentProject ? pythonEnvironment(state.currentProject) : null
}));

ipcMain.handle('project:open-dialog', async (_event, startPath) => {
  const dialogOptions = { properties: ['openDirectory'] };
  if (typeof startPath === 'string' && isDirectory(startPath)) dialogOptions.defaultPath = startPath;
  const result = await dialog.showOpenDialog(mainWindow, dialogOptions);
  if (result.canceled || !result.filePaths[0]) return null;
  return setCurrentProject(result.filePaths[0]);
});

ipcMain.handle('project:open-recent', async (_event, folder) => setCurrentProject(folder));

ipcMain.handle('project:remove-recent', async (_event, folder) => {
  const target = path.resolve(String(folder || ''));
  state.recentProjects = recentProjects().filter(item => item !== target);
  await saveState();
  return recentProjects();
});

ipcMain.handle('project:save-session', async (_event, projectRoot, session) => {
  const root = normalizeDirectory(projectRoot);
  if (!root || !isDirectory(root)) return { ok: false };
  const safeSession = {
    tabs: Array.isArray(session && session.tabs) ? session.tabs.filter(p => typeof p === 'string' && isInside(root, p)).slice(0, 30) : [],
    activePath: typeof (session && session.activePath) === 'string' && isInside(root, session.activePath) ? session.activePath : null
  };
  state.sessions[root] = safeSession;
  await saveState();
  return { ok: true };
});

ipcMain.handle('theme:set', async (_event, theme) => {
  state.theme = theme === 'light' ? 'light' : 'dark';
  await saveState();
  return state.theme;
});

ipcMain.handle('project:read-directory', async (_event, projectRoot, folderPath) => {
  try {
    const { fullPath } = requireProjectPath(projectRoot, folderPath);
    if (!isDirectory(fullPath)) return { ok: false, error: 'Folder not found.' };
    return await workerRequest('read-directory', { directory: fullPath }, `directory:${mainWindow ? mainWindow.webContents.id : 0}:${fullPath}`);
  } catch (error) {
    return { ok: false, error: error.message };
  }
});

ipcMain.handle('project:search-files', async (event, projectRoot, query) => {
  try {
    const root = normalizeDirectory(projectRoot);
    if (!root || !isDirectory(root)) return { ok: false, error: 'Open a project folder first.', results: [] };
    return await workerRequest('search-files', { root, query: String(query || '').slice(0, 160) }, `search:${event.sender.id}`);
  } catch (error) {
    return { ok: false, error: error.message, results: [] };
  }
});

ipcMain.handle('project:search-contents', async (event, projectRoot, query, options) => {
  try {
    const root = normalizeDirectory(projectRoot);
    if (!root || !isDirectory(root)) return { ok: false, error: 'Open a project folder first.', results: [] };
    return await workerRequest('search-contents', {
      root,
      query: String(query || '').slice(0, 300),
      matchCase: !!(options && options.matchCase),
      regex: !!(options && options.regex)
    }, `contents:${event.sender.id}`);
  } catch (error) {
    return { ok: false, error: error.message, results: [] };
  }
});

ipcMain.on('project:cancel-search', (event, type) => {
  const prefix = type === 'contents' ? 'contents' : type === 'files' ? 'search' : null;
  if (!prefix) return;
  const key = `${prefix}:${event.sender.id}`;
  activeWorkers.get(key)?.cancel(new Error('Search cancelled.'));
});


ipcMain.handle('python:tool-info', async (_event, projectRoot) => {
  const root = normalizeDirectory(projectRoot);
  if (!root || !isDirectory(root)) return { python: null, ruff: null, ty: null };
  const python = pythonEnvironment(root);
  const ruff = resolveTool(root, 'ruff');
  const ty = resolveTy(root);
  return {
    python,
    ruff: ruff ? { available: true, source: ruff.source, command: ruff.command } : { available: false },
    ty: ty ? { available: true, source: ty.source, command: ty.command } : { available: false }
  };
});

ipcMain.handle('ruff:check', async (event, projectRoot, filePath, content, requestKey) => {
  const key = `${event.sender.id}:${String(requestKey || filePath)}`;
  activeRuffChecks.get(key)?.abort();
  const controller = new AbortController();
  activeRuffChecks.set(key, controller);
  try {
    const { root, fullPath } = requireProjectPath(projectRoot, filePath);
    if (!/\.(py|pyi)$/i.test(fullPath)) throw new Error('Ruff checks Python files only.');
    if (typeof content !== 'string' || Buffer.byteLength(content, 'utf8') > MAX_TEXT_BYTES) throw new Error('The editor buffer is too large to lint.');
    return await runRuff({ root, filePath: fullPath, content, action: 'check', signal: controller.signal });
  } catch (error) { return { ok: false, error: error.message }; }
  finally { if (activeRuffChecks.get(key) === controller) activeRuffChecks.delete(key); }
});

ipcMain.on('ruff:cancel', (event, requestKey) => {
  const key = `${event.sender.id}:${String(requestKey || '')}`;
  activeRuffChecks.get(key)?.abort();
});

ipcMain.handle('ruff:transform', async (_event, projectRoot, filePath, content, action, rule, unsafe, range) => {
  try {
    const { root, fullPath } = requireProjectPath(projectRoot, filePath);
    if (!/\.(py|pyi)$/i.test(fullPath)) throw new Error('Ruff actions are available only for Python files.');
    if (typeof content !== 'string' || Buffer.byteLength(content, 'utf8') > MAX_TEXT_BYTES) throw new Error('The editor buffer is too large to transform.');
    return await runRuff({ root, filePath: fullPath, content, action: String(action || ''), rule, unsafe: !!unsafe, range });
  } catch (error) { return { ok: false, error: error.message }; }
});

ipcMain.handle('ruff:project-check', async (event, projectRoot, requestKey) => {
  const root = normalizeDirectory(projectRoot);
  if (!root || !isDirectory(root)) return { ok: false, error: 'Open a project folder first.' };
  const key = `${event.sender.id}:project:${String(requestKey || root)}`;
  activeRuffChecks.get(key)?.abort();
  const controller = new AbortController(); activeRuffChecks.set(key, controller);
  try { return await runRuffProject({ root, signal: controller.signal }); }
  finally { if (activeRuffChecks.get(key) === controller) activeRuffChecks.delete(key); }
});

ipcMain.on('ruff:project-cancel', (event, requestKey) => {
  const key = `${event.sender.id}:project:${String(requestKey || '')}`;
  activeRuffChecks.get(key)?.abort();
});

ipcMain.handle('ty:open', async (_event, projectRoot, filePath, content, version) => {
  try {
    const fullPath = validPythonFile(projectRoot, filePath);
    if (typeof content !== 'string' || Buffer.byteLength(content, 'utf8') > MAX_TEXT_BYTES) throw new Error('The editor buffer is too large for ty.');
    const server = await ensureTyServer(projectRoot);
    const uri = server.openDocument(fullPath, content, version);
    return { ok: true, uri };
  } catch (error) { return { ok: false, error: error.message }; }
});

ipcMain.handle('ty:change', async (_event, projectRoot, filePath, content, version) => {
  try {
    const fullPath = validPythonFile(projectRoot, filePath);
    if (typeof content !== 'string' || Buffer.byteLength(content, 'utf8') > MAX_TEXT_BYTES) throw new Error('The editor buffer is too large for ty.');
    const server = await ensureTyServer(projectRoot);
    server.changeDocument(fullPath, content, version);
    return { ok: true };
  } catch (error) { return { ok: false, error: error.message }; }
});

ipcMain.on('ty:close-document', (_event, projectRoot, filePath) => {
  try {
    const fullPath = validPythonFile(projectRoot, filePath);
    if (tyServer && tyServerRoot === path.resolve(projectRoot)) tyServer.closeDocument(fullPath);
  } catch (_) { /* ignore invalid/closed documents */ }
});

const ALLOWED_TY_METHODS = new Set([
  'textDocument/completion', 'completionItem/resolve', 'textDocument/hover',
  'textDocument/definition', 'textDocument/declaration', 'textDocument/typeDefinition',
  'textDocument/references', 'textDocument/signatureHelp', 'textDocument/codeAction',
  'textDocument/inlayHint', 'textDocument/documentSymbol', 'workspace/symbol',
  'textDocument/prepareRename', 'textDocument/rename', 'workspace/diagnostic'
]);

ipcMain.handle('ty:request', async (_event, projectRoot, method, params, requestKey) => {
  try {
    if (!ALLOWED_TY_METHODS.has(method)) throw new Error('This ty request is not enabled.');
    const root = normalizeDirectory(projectRoot);
    if (!root || !isDirectory(root)) throw new Error('Open a project folder first.');
    const uri = params?.textDocument?.uri;
    if (uri && !uriBelongsToRoot(root, uri)) throw new Error('The requested document is outside the project.');
    const server = await ensureTyServer(root);
    const timeout = method === 'textDocument/completion' ? 4500 : method === 'workspace/diagnostic' ? 30000 : 10000;
    const result = await server.request(method, params || {}, typeof requestKey === 'string' ? requestKey : null, timeout);
    return { ok: true, result };
  } catch (error) { return { ok: false, error: error.message }; }
});

ipcMain.on('ty:cancel-request', (_event, requestKey) => {
  if (tyServer && typeof requestKey === 'string') tyServer.cancelRequest(requestKey);
});

ipcMain.handle('file:open-dialog', async (_event, startPath) => {
  const dialogOptions = {
    properties: ['openFile'],
    filters: [{
      name: 'Code and text files',
      extensions: ['py', 'pyi', 'js', 'jsx', 'mjs', 'cjs', 'ts', 'tsx', 'html', 'htm', 'css', 'scss', 'json', 'jsonc', 'md', 'txt', 'toml', 'yaml', 'yml', 'sql', 'xml', 'sh', 'ps1', 'bat']
    }, { name: 'All files', extensions: ['*'] }]
  };
  if (typeof startPath === 'string' && isDirectory(startPath)) dialogOptions.defaultPath = startPath;
  const result = await dialog.showOpenDialog(mainWindow, dialogOptions);
  return result.canceled || !result.filePaths[0] ? null : result.filePaths[0];
});

ipcMain.handle('file:read', async (_event, projectRoot, filePath) => {
  try {
    const { fullPath } = requireProjectPath(projectRoot, filePath);
    return await readTextFile(fullPath);
  } catch (error) {
    return { ok: false, error: error.message };
  }
});

ipcMain.handle('file:read-external', async (_event, filePath) => {
  try {
    const fullPath = path.resolve(String(filePath || ''));
    return await readTextFile(fullPath);
  } catch (error) {
    return { ok: false, error: error.message };
  }
});

ipcMain.handle('file:write', async (_event, projectRoot, filePath, content) => {
  try {
    const { fullPath } = requireProjectPath(projectRoot, filePath);
    const data = String(content == null ? '' : content);
    await fs.promises.writeFile(fullPath, data, 'utf8');
    return { ok: true, path: fullPath };
  } catch (error) {
    return { ok: false, error: error.message };
  }
});

ipcMain.handle('file:save-as-dialog', async (_event, projectRoot, suggestedName) => {
  const root = normalizeDirectory(projectRoot);
  const result = await dialog.showSaveDialog(mainWindow, {
    defaultPath: root ? path.join(root, path.basename(String(suggestedName || 'untitled.py'))) : undefined,
    filters: [{ name: 'All files', extensions: ['*'] }]
  });
  return result.canceled || !result.filePath ? null : result.filePath;
});

ipcMain.handle('file:write-external', async (_event, filePath, content) => {
  try {
    const fullPath = path.resolve(String(filePath || ''));
    if (!fullPath || fullPath === path.parse(fullPath).root) return { ok: false, error: 'Invalid file path.' };
    await fs.promises.writeFile(fullPath, String(content == null ? '' : content), 'utf8');
    return { ok: true, path: fullPath };
  } catch (error) {
    return { ok: false, error: error.message };
  }
});

ipcMain.handle('project:create-file', async (_event, projectRoot, folderPath, fileName) => {
  try {
    const { fullPath } = requireProjectPath(projectRoot, folderPath);
    if (!isDirectory(fullPath)) throw new Error('The target folder does not exist.');
    const name = path.basename(String(fileName || '').trim());
    if (!name || name === '.' || name === '..') throw new Error('Enter a valid file name.');
    const target = path.join(fullPath, name);
    if (!isInside(projectRoot, target)) throw new Error('The new file must stay inside the project.');
    await fs.promises.writeFile(target, '', { encoding: 'utf8', flag: 'wx' });
    return { ok: true, path: target };
  } catch (error) {
    return { ok: false, error: error.message };
  }
});

ipcMain.handle('project:create-folder', async (_event, projectRoot, folderPath, folderName) => {
  try {
    const { fullPath } = requireProjectPath(projectRoot, folderPath);
    if (!isDirectory(fullPath)) throw new Error('The target folder does not exist.');
    const name = path.basename(String(folderName || '').trim());
    if (!name || name === '.' || name === '..') throw new Error('Enter a valid folder name.');
    const target = path.join(fullPath, name);
    if (!isInside(projectRoot, target)) throw new Error('The new folder must stay inside the project.');
    await fs.promises.mkdir(target);
    return { ok: true, path: target };
  } catch (error) {
    return { ok: false, error: error.message };
  }
});

ipcMain.handle('project:rename', async (_event, projectRoot, oldPath, newName) => {
  try {
    const { root, fullPath } = requireProjectPath(projectRoot, oldPath);
    const name = path.basename(String(newName || '').trim());
    if (!name || name === '.' || name === '..') throw new Error('Enter a valid new name.');
    const target = path.join(path.dirname(fullPath), name);
    if (!isInside(root, target)) throw new Error('The new name must stay inside the project.');
    await fs.promises.rename(fullPath, target);
    return { ok: true, path: target };
  } catch (error) {
    return { ok: false, error: error.message };
  }
});

ipcMain.handle('project:delete', async (_event, projectRoot, targetPath) => {
  try {
    const { root, fullPath } = requireProjectPath(projectRoot, targetPath);
    if (fullPath === root) throw new Error('The project root cannot be deleted from the IDE.');
    await shell.trashItem(fullPath);
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error.message };
  }
});

ipcMain.handle('project:reveal', async (_event, projectRoot, targetPath) => {
  try {
    const { fullPath } = requireProjectPath(projectRoot, targetPath);
    shell.showItemInFolder(fullPath);
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error.message };
  }
});

ipcMain.handle('dialog:ask-save', async (_event, fileName) => {
  const result = await dialog.showMessageBox(mainWindow, {
    type: 'question',
    title: 'Brisk IDE',
    message: `Save changes to ${String(fileName || 'this file')}?`,
    buttons: ['Save', "Don't Save", 'Cancel'],
    defaultId: 0,
    cancelId: 2,
    noLink: true
  });
  return result.response; // 0=Save, 1=Don't Save, 2=Cancel
});

ipcMain.on('app:close-now', () => {
  forceClose = true;
  if (mainWindow) mainWindow.close();
});

ipcMain.on('app:quit', () => {
  if (mainWindow) mainWindow.webContents.send('app:close-request');
});
