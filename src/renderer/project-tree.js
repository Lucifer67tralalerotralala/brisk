function baseName(filePath) {
  const parts = String(filePath || '').split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || String(filePath || '');
}

function fileKind(name) {
  const extension = String(name).split('.').pop().toLowerCase();
  if (['py', 'pyi'].includes(extension)) return 'file-python';
  if (['js', 'mjs', 'cjs', 'ts', 'tsx'].includes(extension)) return 'file-js';
  if (['html', 'htm', 'xml'].includes(extension)) return 'file-html';
  if (['css', 'scss', 'less'].includes(extension)) return 'file-css';
  if (['json', 'jsonc'].includes(extension)) return 'file-json';
  return 'file-text';
}

export class ProjectTree {
  constructor(container, options = {}) {
    this.container = container;
    this.options = options;
    this.root = null;
    this.cache = new Map();
    this.expanded = new Set();
    this.rows = [];
    this.selectedPath = null;
    this.rowHeight = 24;
    this.overscan = 8;
    this.renderToken = 0;
    this.virtualSpace = null;
    this.container.addEventListener('scroll', () => this.renderWindow(), { passive: true });
    this.container.addEventListener('click', event => this.handleClick(event));
    this.container.addEventListener('dblclick', event => this.handleDoubleClick(event));
    this.container.addEventListener('contextmenu', event => this.handleContextMenu(event));
    this.container.addEventListener('keydown', event => this.handleKeyDown(event));
  }

  setRoot(root) {
    this.root = root || null;
    this.cache.clear();
    this.expanded.clear();
    this.selectedPath = root || null;
    if (root) this.expanded.add(root);
    this.container.scrollTop = 0;
    this.render();
    if (root) this.loadDirectory(root);
  }

  async loadDirectory(directory) {
    const existing = this.cache.get(directory);
    if (existing?.loading || existing?.loaded || !this.root) return;
    const entry = existing || { entries: [], loading: false, loaded: false, error: null };
    entry.loading = true;
    entry.error = null;
    this.cache.set(directory, entry);
    this.render();
    const root = this.root;
    const result = await window.api.readDirectory(root, directory);
    if (root !== this.root || this.cache.get(directory) !== entry) return;
    entry.loading = false;
    if (result?.ok) {
      entry.entries = result.entries || [];
      entry.loaded = true;
      entry.truncated = !!result.truncated;
    } else {
      entry.error = result?.error || 'Could not read this folder.';
      entry.loaded = true;
    }
    this.cache.set(directory, entry);
    this.rebuildRows();
    this.renderWindow();
    this.options.onCount?.(this.rows.length, entry.truncated);
  }

  async toggleDirectory(directory) {
    const item = this.cache.get(directory);
    if (this.expanded.has(directory)) {
      this.expanded.delete(directory);
    } else {
      this.expanded.add(directory);
      if (!item?.loaded) await this.loadDirectory(directory);
    }
    this.render();
  }

  async refresh() {
    if (!this.root) return;
    const folders = [...this.expanded];
    this.cache.clear();
    this.render();
    await this.loadDirectory(this.root);
    for (const folder of folders) {
      if (folder !== this.root && this.expanded.has(folder)) await this.loadDirectory(folder);
    }
  }

  collapseAll() {
    this.expanded.clear();
    if (this.root) this.expanded.add(this.root);
    this.render();
  }

  rebuildRows() {
    const rows = [];
    const visited = new Set();
    const walk = (directory, depth) => {
      if (visited.has(directory)) return;
      visited.add(directory);
      const cached = this.cache.get(directory);
      if (!cached) return;
      if (cached.error) {
        rows.push({ path: `${directory}::error`, name: cached.error, depth: depth + 1, error: true, dir: false });
        return;
      }
      if (cached.loading && !cached.loaded) {
        rows.push({ path: `${directory}::loading`, name: 'Loading…', depth: depth + 1, loading: true, dir: false });
        return;
      }
      for (const entry of cached.entries || []) {
        rows.push({ ...entry, depth: depth + 1 });
        if (entry.dir && this.expanded.has(entry.path) && !entry.symlink) walk(entry.path, depth + 1);
      }
    };
    if (this.root && this.cache.has(this.root)) {
      rows.push({ path: this.root, name: baseName(this.root), dir: true, depth: 0, root: true });
      if (this.expanded.has(this.root)) walk(this.root, 0);
    }
    this.rows = rows;
    if (this.virtualSpace) this.virtualSpace.style.height = `${rows.length * this.rowHeight}px`;
  }

  render() {
    if (!this.root) {
      this.container.innerHTML = '<div class="tree-empty"><div class="empty-symbol">▱</div><div>No project opened</div><button class="text-button" data-action="open-project">Open Folder</button></div>';
      this.virtualSpace = null;
      this.rows = [];
      this.options.onCount?.(0, false);
      return;
    }
    this.container.innerHTML = '';
    this.virtualSpace = document.createElement('div');
    this.virtualSpace.className = 'tree-virtual-space';
    this.container.appendChild(this.virtualSpace);
    this.rebuildRows();
    this.renderWindow();
  }

  renderWindow() {
    if (!this.virtualSpace) return;
    const total = this.rows.length;
    const first = Math.max(0, Math.floor(this.container.scrollTop / this.rowHeight) - this.overscan);
    const visibleCount = Math.ceil((this.container.clientHeight || 400) / this.rowHeight) + this.overscan * 2;
    const last = Math.min(total, first + visibleCount);
    const fragment = document.createDocumentFragment();
    for (let index = first; index < last; index += 1) {
      const item = this.rows[index];
      const row = document.createElement('div');
      row.className = `tree-row${item.dir ? ' folder' : ''}${item.root ? ' root' : ''}${item.path === this.selectedPath ? ' selected' : ''}${item.error ? ' tree-error' : ''}${item.loading ? ' tree-loading' : ''}${item.dir ? '' : ` ${fileKind(item.name)}`}`;
      row.setAttribute('role', 'treeitem');
      row.setAttribute('aria-level', String(item.depth + 1));
      row.dataset.path = item.path;
      row.dataset.index = String(index);
      row.style.top = `${index * this.rowHeight}px`;
      row.style.paddingLeft = `${6 + item.depth * 15}px`;
      if (item.dir) row.setAttribute('aria-expanded', this.expanded.has(item.path) ? 'true' : 'false');
      const chevron = document.createElement('span');
      chevron.className = 'tree-chevron';
      chevron.textContent = item.dir ? (this.expanded.has(item.path) ? '▾' : '▸') : '';
      row.appendChild(chevron);
      const icon = document.createElement('span');
      icon.className = `tree-icon${item.dir ? ' folder-icon' : ''}`;
      const iconName = item.dir ? 'ft-folder' : this.iconFor(item.name);
      if (iconName === 'ft-py') {
        const top = document.createElement('img');
        top.src = './icons/ft-py-a.svg'; top.alt = ''; top.className = 'python-icon-a';
        const bottom = document.createElement('img');
        bottom.src = './icons/ft-py-b.svg'; bottom.alt = ''; bottom.className = 'python-icon-b';
        icon.append(top, bottom);
      } else {
        const image = document.createElement('img');
        image.src = `./icons/${iconName}.svg`;
        image.alt = '';
        icon.appendChild(image);
      }
      row.appendChild(icon);
      const label = document.createElement('span');
      label.className = 'tree-name';
      label.textContent = item.name;
      row.appendChild(label);
      if (item.root) {
        const rootPath = document.createElement('span');
        rootPath.className = 'tree-root-path';
        rootPath.textContent = item.path;
        rootPath.title = item.path;
        row.appendChild(rootPath);
      }
      if (item.excluded) {
        const excluded = document.createElement('span');
        excluded.className = 'excluded-label';
        excluded.textContent = 'excluded';
        row.appendChild(excluded);
      }
      fragment.appendChild(row);
    }
    this.virtualSpace.style.height = `${total * this.rowHeight}px`;
    this.virtualSpace.replaceChildren(fragment);
  }

  iconFor(name) {
    const extension = String(name).split('.').pop().toLowerCase();
    if (['py', 'pyi'].includes(extension)) return 'ft-py';
    if (['js', 'mjs', 'cjs', 'jsx'].includes(extension)) return 'ft-js';
    if (['ts', 'tsx'].includes(extension)) return 'ft-ts';
    if (['html', 'htm', 'xml', 'svg'].includes(extension)) return 'ft-html';
    if (['css', 'scss', 'less'].includes(extension)) return 'ft-css';
    if (['json', 'jsonc'].includes(extension)) return 'ft-json';
    if (['md', 'markdown'].includes(extension)) return 'ft-md';
    if (['txt', 'log'].includes(extension)) return 'ft-text';
    return 'ft-file';
  }

  select(path) {
    this.selectedPath = path;
    this.renderWindow();
    this.options.onSelect?.(path);
  }

  handleClick(event) {
    const action = event.target.closest('[data-action]')?.dataset.action;
    if (action === 'open-project') { this.options.onOpenProject?.(); return; }
    const row = event.target.closest('.tree-row');
    if (!row) return;
    const item = this.rows[Number(row.dataset.index)];
    if (!item || item.error || item.loading) return;
    this.select(item.path);
    if (item.dir) {
      if (!item.symlink) this.toggleDirectory(item.path);
    } else {
      this.options.onOpenFile?.(item.path);
    }
    this.container.focus({ preventScroll: true });
  }

  handleDoubleClick(event) {
    const row = event.target.closest('.tree-row');
    if (!row) return;
    const item = this.rows[Number(row.dataset.index)];
    if (item?.dir && !this.expanded.has(item.path)) this.toggleDirectory(item.path);
  }

  handleContextMenu(event) {
    const row = event.target.closest('.tree-row');
    if (!row) return;
    event.preventDefault();
    const item = this.rows[Number(row.dataset.index)];
    if (!item || item.error || item.loading) return;
    this.select(item.path);
    this.options.onContextMenu?.(item, event.clientX, event.clientY);
  }

  handleKeyDown(event) {
    if (!['ArrowDown', 'ArrowUp', 'ArrowRight', 'ArrowLeft', 'Enter', 'F4', 'Delete'].includes(event.key)) return;
    if (!this.rows.length) return;
    const index = Math.max(0, this.rows.findIndex(item => item.path === this.selectedPath));
    const item = this.rows[index];
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const next = Math.min(this.rows.length - 1, Math.max(0, index + (event.key === 'ArrowDown' ? 1 : -1)));
      this.select(this.rows[next].path);
      this.container.scrollTop = Math.max(0, next * this.rowHeight - this.container.clientHeight / 2);
    } else if (event.key === 'ArrowRight' && item?.dir && !this.expanded.has(item.path)) {
      event.preventDefault(); this.toggleDirectory(item.path);
    } else if (event.key === 'ArrowLeft' && item?.dir && this.expanded.has(item.path)) {
      event.preventDefault(); this.toggleDirectory(item.path);
    } else if ((event.key === 'Enter' || event.key === 'F4') && item) {
      event.preventDefault();
      if (item.dir) this.toggleDirectory(item.path);
      else this.options.onOpenFile?.(item.path);
    } else if (event.key === 'Delete' && item && !item.root) {
      event.preventDefault(); this.options.onDelete?.(item);
    }
  }
}
