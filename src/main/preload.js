// Narrow, context-isolated bridge. No renderer access to Node.js or arbitrary IPC.
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  bootstrap: () => ipcRenderer.invoke('app:bootstrap'),
  openExternal: url => ipcRenderer.invoke('app:open-external', url),
  openProject: start => ipcRenderer.invoke('project:open-dialog', start),
  openRecentProject: folder => ipcRenderer.invoke('project:open-recent', folder),
  removeRecentProject: folder => ipcRenderer.invoke('project:remove-recent', folder),
  saveSession: (root, session) => ipcRenderer.invoke('project:save-session', root, session),
  setTheme: theme => ipcRenderer.invoke('theme:set', theme),
  getPythonToolInfo: root => ipcRenderer.invoke('python:tool-info', root),
  ruffCheck: (root, file, content, requestKey) => ipcRenderer.invoke('ruff:check', root, file, content, requestKey),
  ruffCancel: requestKey => ipcRenderer.send('ruff:cancel', requestKey),
  ruffTransform: (root, file, content, action, rule, unsafe, range) => ipcRenderer.invoke('ruff:transform', root, file, content, action, rule, unsafe, range),
  ruffProjectCheck: (root, requestKey) => ipcRenderer.invoke('ruff:project-check', root, requestKey),
  ruffProjectCancel: requestKey => ipcRenderer.send('ruff:project-cancel', requestKey),
  tyOpen: (root, file, content, version) => ipcRenderer.invoke('ty:open', root, file, content, version),
  tyChange: (root, file, content, version) => ipcRenderer.invoke('ty:change', root, file, content, version),
  tyCloseDocument: (root, file) => ipcRenderer.send('ty:close-document', root, file),
  tyRequest: (root, method, params, requestKey) => ipcRenderer.invoke('ty:request', root, method, params, requestKey),
  tyCancelRequest: requestKey => ipcRenderer.send('ty:cancel-request', requestKey),
  onTyEvent: callback => {
    if (typeof callback === 'function') ipcRenderer.on('ty:event', (_event, message) => callback(message));
  },

  readDirectory: (root, folder) => ipcRenderer.invoke('project:read-directory', root, folder),
  searchFiles: (root, query) => ipcRenderer.invoke('project:search-files', root, query),
  searchContents: (root, query, options) => ipcRenderer.invoke('project:search-contents', root, query, options),
  cancelSearch: type => ipcRenderer.send('project:cancel-search', type),

  openFileDialog: start => ipcRenderer.invoke('file:open-dialog', start),
  readFile: (root, file) => ipcRenderer.invoke('file:read', root, file),
  readExternalFile: file => ipcRenderer.invoke('file:read-external', file),
  writeFile: (root, file, content) => ipcRenderer.invoke('file:write', root, file, content),
  saveAsDialog: (root, suggested) => ipcRenderer.invoke('file:save-as-dialog', root, suggested),
  writeExternalFile: (file, content) => ipcRenderer.invoke('file:write-external', file, content),

  createFile: (root, folder, name) => ipcRenderer.invoke('project:create-file', root, folder, name),
  createFolder: (root, folder, name) => ipcRenderer.invoke('project:create-folder', root, folder, name),
  renamePath: (root, oldPath, name) => ipcRenderer.invoke('project:rename', root, oldPath, name),
  deletePath: (root, target) => ipcRenderer.invoke('project:delete', root, target),
  revealPath: (root, target) => ipcRenderer.invoke('project:reveal', root, target),
  askSave: name => ipcRenderer.invoke('dialog:ask-save', name),

  closeNow: () => ipcRenderer.send('app:close-now'),
  quit: () => ipcRenderer.send('app:quit'),
  onCloseRequest: callback => {
    if (typeof callback === 'function') ipcRenderer.on('app:close-request', () => callback());
  }
});
