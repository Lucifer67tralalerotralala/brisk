import { basicSetup } from 'codemirror';
import { EditorState, Compartment, StateEffect, StateField } from '@codemirror/state';
import { EditorView, Decoration, ViewPlugin, WidgetType, keymap, hoverTooltip } from '@codemirror/view';
import { syntaxTree, indentUnit, HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { tags } from '@lezer/highlight';
import { undo, redo } from '@codemirror/commands';
import { autocompletion } from '@codemirror/autocomplete';
import { renderMarkdown } from './markdown.js';
import { lintGutter, setDiagnostics, nextDiagnostic, previousDiagnostic } from '@codemirror/lint';

const languageCompartment = new Compartment();
const themeCompartment = new Compartment();
const highlightCompartment = new Compartment();
const MAX_GUIDES_PER_LINE = 24;
const inlayHintsEffect = StateEffect.define();
const diagnosticStyleEffect = StateEffect.define();

const diagnosticStyleField = StateField.define({
  create() { return Decoration.none; },
  update(decorations, transaction) {
    decorations = decorations.map(transaction.changes);
    for (const effect of transaction.effects) if (effect.is(diagnosticStyleEffect)) decorations = effect.value;
    return decorations;
  },
  provide: field => EditorView.decorations.from(field)
});

class InlayHintWidget extends WidgetType {
  constructor(label, tooltip = '', kind = 2) { super(); this.label = label; this.tooltip = tooltip; this.kind = kind; }
  eq(other) { return other.label === this.label && other.tooltip === this.tooltip && other.kind === this.kind; }
  toDOM(view) {
    const span = document.createElement('span');
    span.className = `cm-brisk-inlay-hint${this.kind === 1 ? ' cm-brisk-type-hint' : ''}`;
    span.textContent = this.label;
    if (this.tooltip) span.title = this.tooltip;
    span.setAttribute('aria-label', `Inlay hint: ${this.label}`);
    if (this.kind === 1 && /^\s*:/.test(this.label)) {
      span.title = `${this.tooltip ? `${this.tooltip} · ` : ''}Double-click to insert this type annotation`;
      span.addEventListener('dblclick', event => {
        event.preventDefault(); event.stopPropagation();
        const position = view.posAtDOM(span);
        if (position != null) view.dispatch({ changes: { from: position, insert: this.label }, userEvent: 'input.inlayHint' });
      });
    }
    return span;
  }
  ignoreEvent() { return true; }
}

const inlayHintsField = StateField.define({
  create() { return Decoration.none; },
  update(decorations, transaction) {
    decorations = decorations.map(transaction.changes);
    for (const effect of transaction.effects) {
      if (effect.is(inlayHintsEffect)) {
        const ranges = (effect.value || []).map(item => Decoration.widget({
          widget: new InlayHintWidget(item.label, item.tooltip, item.kind), side: 1, block: false
        }).range(Math.max(0, Math.min(transaction.newDoc.length, item.position))));
        ranges.sort((a, b) => a.from - b.from);
        decorations = Decoration.set(ranges, true);
      }
    }
    return decorations;
  },
  provide: field => EditorView.decorations.from(field)
});

function languageForPath(filePath) {
  const extension = String(filePath || '').split('.').pop().toLowerCase();
  if (['py', 'pyi'].includes(extension)) return { label: 'Python', load: () => import('./languages/python.js').then(module => module.default()) };
  if (['js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx'].includes(extension)) {
    return { label: ['ts', 'tsx'].includes(extension) ? 'TypeScript' : 'JavaScript', load: () => import('./languages/javascript.js').then(module => module.default({ jsx: ['jsx', 'tsx'].includes(extension), typescript: ['ts', 'tsx'].includes(extension) })) };
  }
  if (['html', 'htm', 'xml', 'svg'].includes(extension)) return { label: 'HTML', load: () => import('./languages/html.js').then(module => module.default()) };
  if (['css', 'scss', 'less'].includes(extension)) return { label: 'CSS', load: () => import('./languages/css.js').then(module => module.default()) };
  if (['json', 'jsonc'].includes(extension)) return { label: 'JSON', load: () => import('./languages/json.js').then(module => module.default()) };
  if (['md', 'markdown'].includes(extension)) return { label: 'Markdown', load: () => import('./languages/markdown.js').then(module => module.default()) };
  if (['txt', 'log'].includes(extension)) return { label: 'Text', load: null };
  return { label: 'Plain Text', load: null };
}


function syntaxStyle(theme) {
  const dark = theme !== 'light';
  const color = dark ? {
    keyword: '#cc7832', name: '#a9b7c6', function: '#ffc66d', type: '#e8bf6a',
    string: '#6a8759', comment: '#629755', number: '#6897bb', property: '#9876aa',
    operator: '#a9b7c6', meta: '#bbb529', invalid: '#ff6b68'
  } : {
    keyword: '#0033b3', name: '#202124', function: '#00627a', type: '#7a3e9d',
    string: '#067d17', comment: '#8c8c8c', number: '#1750eb', property: '#871094',
    operator: '#202124', meta: '#9a6700', invalid: '#c5221f'
  };
  return syntaxHighlighting(HighlightStyle.define([
    { tag: [tags.keyword, tags.controlKeyword, tags.operatorKeyword, tags.definitionKeyword, tags.modifier], color: color.keyword },
    { tag: tags.function(tags.variableName), color: color.function },
    { tag: tags.definition(tags.variableName), color: color.function },
    { tag: [tags.className, tags.typeName, tags.namespace], color: color.type },
    { tag: [tags.variableName, tags.name], color: color.name },
    { tag: [tags.propertyName, tags.definition(tags.propertyName)], color: color.property },
    { tag: [tags.string, tags.special(tags.string), tags.character, tags.escape], color: color.string },
    { tag: [tags.comment, tags.lineComment, tags.blockComment], color: color.comment, fontStyle: 'italic' },
    { tag: [tags.number, tags.bool, tags.atom, tags.null, tags.literal], color: color.number },
    { tag: [tags.operator, tags.punctuation, tags.bracket, tags.separator], color: color.operator },
    { tag: [tags.meta, tags.annotation, tags.macroName], color: color.meta },
    { tag: tags.invalid, color: color.invalid, textDecoration: 'underline wavy' }
  ]));
}

function themeExtension(theme) {
  const dark = theme !== 'light';
  return EditorView.theme({
    '&': { color: dark ? '#dfe1e5' : '#1e1f22', backgroundColor: dark ? '#1e1f22' : '#ffffff' },
    '.cm-content': { caretColor: dark ? '#6aa9e9' : '#2878c7' },
    '.cm-cursor, .cm-dropCursor': { borderLeftColor: dark ? '#6aa9e9' : '#2878c7' },
    '&.cm-focused .cm-selectionBackground, .cm-selectionBackground': { backgroundColor: dark ? '#214283' : '#a6d2ff' },
    '.cm-gutters': { backgroundColor: dark ? '#1e1f22' : '#ffffff', color: dark ? '#758091' : '#9098a4' },
    '.cm-activeLineGutter': { backgroundColor: dark ? '#1e1f22' : '#f5f8fe', color: dark ? '#dfe1e5' : '#1e1f22' },
    '.cm-activeLine': { backgroundColor: dark ? 'transparent' : 'transparent' },
    '.cm-foldPlaceholder': { backgroundColor: dark ? '#35373b' : '#eceef2', border: '0', color: dark ? '#8c8f96' : '#5e6370' },
    '.cm-tooltip': { backgroundColor: dark ? '#2b2d30' : '#f7f8fa', border: `1px solid ${dark ? '#393b40' : '#dfe1e5'}`, color: dark ? '#dfe1e5' : '#1e1f22' }
  }, { dark });
}

const indentGuides = ViewPlugin.fromClass(class {
  constructor(view) { this.decorations = this.build(view); }
  update(update) {
    if (update.docChanged || update.viewportChanged || update.geometryChanged) this.decorations = this.build(update.view);
  }
  build(view) {
    const ranges = [];
    for (const visible of view.visibleRanges) {
      let line = view.state.doc.lineAt(visible.from);
      const lastLine = view.state.doc.lineAt(visible.to).number;
      while (line.number <= lastLine) {
        const text = line.text;
        let spaces = 0;
        while (spaces < text.length && (text[spaces] === ' ' || text[spaces] === '\t')) spaces += 1;
        const indentationColumns = text.slice(0, spaces).replace(/\t/g, '    ').length;
        const guideCount = Math.min(Math.floor(indentationColumns / 4), MAX_GUIDES_PER_LINE);
        for (let i = 0; i < guideCount; i += 1) {
          const from = line.from + i * 4;
          const to = Math.min(line.from + (i + 1) * 4, line.from + spaces);
          if (to > from) ranges.push(Decoration.mark({ class: 'cm-indent-guide' }).range(from, to));
        }
        if (line.number === lastLine) break;
        line = view.state.doc.line(line.number + 1);
      }
    }
    return Decoration.set(ranges, true);
  }
}, { decorations: value => value.decorations });

function extendSelection(view) {
  const selection = view.state.selection.main;
  const head = selection.head;
  if (selection.empty) {
    const line = view.state.doc.lineAt(head);
    const local = head - line.from;
    const left = line.text.slice(0, local);
    const right = line.text.slice(local);
    const before = left.match(/[\p{L}\p{N}_$]+$/u);
    const after = right.match(/^[\p{L}\p{N}_$]+/u);
    const from = line.from + (before ? local - before[0].length : local);
    const to = line.from + local + (after ? after[0].length : 0);
    if (to > from) {
      view.dispatch({ selection: { anchor: from, head: to }, scrollIntoView: true });
      return true;
    }
  }
  const node = syntaxTree(view.state).resolveInner(head, -1);
  const parent = node.parent;
  if (parent && (parent.from < selection.from || parent.to > selection.to) && parent.to - parent.from < 2000) {
    view.dispatch({ selection: { anchor: parent.from, head: parent.to }, scrollIntoView: true });
    return true;
  }
  const line = view.state.doc.lineAt(head);
  view.dispatch({ selection: { anchor: line.from, head: line.to }, scrollIntoView: true });
  return true;
}

export class EditorController {
  constructor(host, callbacks = {}, theme = 'dark') {
    this.host = host;
    this.callbacks = callbacks;
    this.theme = theme;
    this.currentFile = null;
    this.languageRequestId = 0;
    this.knownFiles = new Set();
    this.currentDiagnostics = [];
    this.view = new EditorView({
      parent: host,
      state: this.createState('', '', null)
    });
  }

  createState(content, filePath, file) {
    const changeListener = EditorView.updateListener.of(update => {
      if (update.docChanged && this.currentFile === file) {
        const next = update.state.doc.toString();
        file.content = next;
        file.dirty = next !== file.savedContent;
        this.callbacks.onChange?.(file, update);
      }
      if (update.selectionSet || update.docChanged) this.reportPosition();
    });
    const customKeys = keymap.of([
      { key: 'Mod-s', run: () => { this.callbacks.onSaveAll?.(); return true; } },
      { key: 'Mod-Shift-s', run: () => { this.callbacks.onSaveAs?.(); return true; } },
      { key: 'Mod-Shift-f', run: () => { this.callbacks.onFindInFiles?.(); return true; } },
      { key: 'Mod-Shift-o', run: () => { this.callbacks.onOpenProject?.(); return true; } },
      { key: 'Mod-o', run: () => { this.callbacks.onOpenFile?.(); return true; } },
      { key: 'Mod-g', run: () => { this.callbacks.onGoToLine?.(); return true; } },
      { key: 'Shift-F6', run: () => { this.callbacks.onRename?.(); return true; } },
      { key: 'Mod-b', run: () => { this.callbacks.onGoToDefinition?.(this.getWordAtCursor()); return true; } },
      { key: 'Tab', run: view => this.expandPostfix(view) },
      { key: 'Mod-Shift-b', run: () => { this.callbacks.onGoToTypeDefinition?.(); return true; } },
      { key: 'Mod-q', run: () => { this.callbacks.onQuickDocumentation?.(); return true; } },
      { key: 'Mod-Shift-p', run: () => { this.callbacks.onTypeInfo?.(); return true; } },
      { key: 'Mod-Shift-i', run: () => { this.callbacks.onQuickDefinition?.(); return true; } },
      { key: 'Mod-p', run: () => { this.callbacks.onParameterInfo?.(); return true; } },
      { key: 'Alt-F7', run: () => { this.callbacks.onFindUsages?.(); return true; } },
      { key: 'F2', run: () => { this.callbacks.onProblemNavigation?.(1); return true; } },
      { key: 'Shift-F2', run: () => { this.callbacks.onProblemNavigation?.(-1); return true; } },
      { key: 'Mod-Alt-l', run: view => { const range = view.state.selection.main; this.callbacks.onReformat?.(range.empty ? null : { from: range.from, to: range.to }); return true; } },
      { key: 'Mod-Alt-o', run: () => { this.callbacks.onOptimizeImports?.(); return true; } },
      { key: 'Mod-w', run: view => extendSelection(view) },
      { key: 'Ctrl-F4', run: () => { this.callbacks.onCloseFile?.(this.currentFile); return true; } },
      { key: 'Alt-ArrowLeft', run: () => { this.callbacks.onPreviousTab?.(); return true; } },
      { key: 'Alt-ArrowRight', run: () => { this.callbacks.onNextTab?.(); return true; } },
      { key: 'Alt-Enter', run: () => { this.callbacks.onIntention?.(); return true; } }
    ]);
    const completion = autocompletion({
      activateOnTyping: true,
      closeOnBlur: true,
      maxRenderedOptions: 22,
      defaultKeymap: true,
      override: [context => {
        const active = this.currentFile;
        if (!active || !/\.pyi?$/i.test(active.path)) return null;
        return this.callbacks.onCompletion?.(active, context) || null;
      }]
    });
    const hover = hoverTooltip((view, position) => {
      const active = this.currentFile;
      if (!active || !/\.pyi?$/i.test(active.path) || !this.callbacks.onHover) return null;
      return Promise.resolve(this.callbacks.onHover(active, position)).then(result => {
        if (!result?.text) return null;
        return {
          pos: position,
          above: true,
          create: () => {
            const dom = document.createElement('div');
            dom.className = 'brisk-hover-documentation';
            dom.appendChild(renderMarkdown(result.text.slice(0, 5000)));
            return { dom };
          }
        };
      }).catch(() => null);
    }, { hoverTime: 500 });
    const navigationClick = EditorView.domEventHandlers({
      mousedown: (event, view) => {
        if (!((event.ctrlKey || event.metaKey) && event.button === 0) && event.button !== 1) return false;
        const position = view.posAtCoords({ x: event.clientX, y: event.clientY });
        if (position == null) return false;
        this.callbacks.onGoToDefinition?.(this.getWordAtPosition(position));
        return true;
      }
    });

    return EditorState.create({
      doc: content,
      extensions: [
        customKeys,
        basicSetup,
        completion,
        hover,
        navigationClick,
        lintGutter(),
        inlayHintsField,
        diagnosticStyleField,
        EditorState.allowMultipleSelections.of(true),
        EditorState.tabSize.of(4),
        EditorState.lineSeparator.of(file?.lineSeparator || '\n'),
        indentUnit.of('    '),
        EditorView.clickAddsSelectionRange.of(true),
        indentGuides,
        languageCompartment.of([]),
        themeCompartment.of(themeExtension(this.theme)),
        highlightCompartment.of(syntaxStyle(this.theme)),
        changeListener
      ]
    });
  }

  openFile(file) {
    if (!file || this.currentFile === file) return;
    if (this.currentFile) this.currentFile.cmState = this.view.state;
    this.currentFile = file;
    this.knownFiles.add(file);
    const restoredState = !!file.cmState;
    const state = file.cmState || this.createState(file.content || '', file.path || '', file);
    file.cmState = null;
    this.view.setState(state);
    this.view.focus();
    this.reportPosition();
    if (restoredState && file.languageReady && file.languageKey === languageForPath(file.path).label) {
      this.languageRequestId += 1;
      this.callbacks.onLanguage?.(languageForPath(file.path).label);
    } else this.applyLanguage(file.path, file);
  }

  setTheme(theme) {
    this.theme = theme === 'light' ? 'light' : 'dark';
    const effect = themeCompartment.reconfigure(themeExtension(this.theme));
    const highlightEffect = highlightCompartment.reconfigure(syntaxStyle(this.theme));
    if (this.currentFile) {
      this.view.dispatch({ effects: [effect, highlightEffect] });
      this.currentFile.cmState = null;
    }
    for (const file of this.knownFiles) {
      if (file !== this.currentFile && file.cmState) {
        file.cmState = file.cmState.update({ effects: [effect, highlightEffect] }).state;
      }
    }
  }

  getContent() { return this.view.state.doc.toString(); }
  setCurrentFilePath(filePath) {
    if (!this.currentFile) return;
    this.applyLanguage(filePath, this.currentFile);
  }

  async applyLanguage(filePath, file) {
    const info = languageForPath(filePath);
    const requestId = ++this.languageRequestId;
    file.languageKey = info.label;
    file.languageReady = false;
    this.callbacks.onLanguage?.(info.label);
    try {
      const extension = info.load ? await info.load() : [];
      if (requestId !== this.languageRequestId || this.currentFile !== file) return;
      this.view.dispatch({ effects: languageCompartment.reconfigure(extension) });
      file.languageReady = true;
      if (file.cmState) file.cmState = null;
    } catch (error) {
      if (requestId === this.languageRequestId) this.callbacks.onLanguageError?.(info.label, error);
    }
  }
  expandPostfix(view) {
    const selection = view.state.selection.main;
    if (!selection.empty) return false;
    const line = view.state.doc.lineAt(selection.head);
    const before = line.text.slice(0, selection.head - line.from);
    const match = before.match(/^(\s*)(.*?)([A-Za-z_][A-Za-z0-9_]*)\.(if|not|for|print|return|par)$/);
    if (!match) return false;
    const indent = match[1];
    const expression = `${match[2]}${match[3]}`.trim();
    const kind = match[4];
    let replacement = expression;
    let cursorOffset;
    if (kind === 'if') {
      replacement = `if ${expression}:\n${indent}    `;
      cursorOffset = replacement.length;
    } else if (kind === 'for') {
      replacement = `for item in ${expression}:\n${indent}    `;
      cursorOffset = replacement.length;
    } else if (kind === 'not') { replacement = `not ${expression}`; cursorOffset = replacement.length; }
    else if (kind === 'print') { replacement = `print(${expression})`; cursorOffset = replacement.length; }
    else if (kind === 'return') { replacement = `return ${expression}`; cursorOffset = replacement.length; }
    else { replacement = `(${expression})`; cursorOffset = replacement.length; }
    view.dispatch({ changes: { from: line.from + indent.length, to: selection.head, insert: replacement }, selection: { anchor: line.from + indent.length + cursorOffset }, userEvent: 'input.complete.postfix' });
    return true;
  }

  runCommand(name) { return name === 'redo' ? redo(this.view) : undo(this.view); }
  focus() { this.view.focus(); }

  setDiagnostics(diagnostics) {
    this.currentDiagnostics = diagnostics || [];
    const normalized = this.currentDiagnostics.map(item => ({
      from: Math.max(0, Math.min(this.view.state.doc.length, item.from)),
      to: Math.max(0, Math.min(this.view.state.doc.length, Math.max(item.from, item.to))),
      severity: item.severity || 'warning',
      message: item.message || 'Python issue',
      source: item.source || 'ty'
    }));
    this.view.dispatch(setDiagnostics(this.view.state, normalized));
    const styled = normalized.filter(item => item.to > item.from && (item.unused || item.deprecated)).map(item => Decoration.mark({
      class: item.unused ? 'cm-brisk-unused' : 'cm-brisk-deprecated'
    }).range(item.from, item.to));
    this.view.dispatch({ effects: diagnosticStyleEffect.of(Decoration.set(styled, true)) });
  }

  setInlayHints(hints) {
    this.view.dispatch({ effects: inlayHintsEffect.of((hints || []).slice(0, 500)) });
  }

  applyChanges(changes) {
    const normalized = (changes || []).map(change => ({
      from: Math.max(0, Math.min(this.view.state.doc.length, change.from)),
      to: Math.max(0, Math.min(this.view.state.doc.length, change.to)),
      insert: String(change.insert ?? '')
    })).sort((a, b) => a.from - b.from || a.to - b.to);
    this.view.dispatch({ changes: normalized, userEvent: 'input.quickfix' });
    this.view.focus();
  }

  replaceDocument(content, userEvent = 'input.format') {
    const next = String(content ?? '');
    if (next === this.getContent()) return;
    this.view.dispatch({ changes: { from: 0, to: this.view.state.doc.length, insert: next }, userEvent });
    this.view.focus();
  }

  gotoOffset(offset) {
    const position = Math.max(0, Math.min(this.view.state.doc.length, Number(offset) || 0));
    this.view.dispatch({ selection: { anchor: position }, scrollIntoView: true });
    this.view.focus();
  }

  getPosition(offset = this.view.state.selection.main.head) {
    const line = this.view.state.doc.lineAt(Math.max(0, Math.min(this.view.state.doc.length, offset)));
    return { line: line.number - 1, character: offset - line.from };
  }

  getWordAtPosition(position) {
    const line = this.view.state.doc.lineAt(position);
    const local = position - line.from;
    const left = line.text.slice(0, local);
    const right = line.text.slice(local);
    const before = left.match(/[\p{L}\p{N}_$]+$/u);
    const after = right.match(/^[\p{L}\p{N}_$]+/u);
    return (before?.[0] || '') + (after?.[0] || '');
  }

  coordsAtPos(position = this.view.state.selection.main.head) {
    return this.view.coordsAtPos(Math.max(0, Math.min(this.view.state.doc.length, position)));
  }

  nextDiagnostic(direction = 1) {
    return direction > 0 ? nextDiagnostic(this.view) : previousDiagnostic(this.view);
  }

  gotoLine(lineNumber, column = 1) {
    const number = Math.max(1, Math.min(this.view.state.doc.lines, Number(lineNumber) || 1));
    const line = this.view.state.doc.line(number);
    const position = line.from + Math.max(0, Math.min(line.length, (Number(column) || 1) - 1));
    this.view.dispatch({ selection: { anchor: position }, scrollIntoView: true });
    this.view.focus();
  }

  getWordAtCursor() {
    const cursor = this.view.state.selection.main.head;
    const line = this.view.state.doc.lineAt(cursor);
    const local = cursor - line.from;
    const match = line.text.slice(0, local).match(/[\p{L}\p{N}_$]+$/u);
    return match ? match[0] : '';
  }

  findNextOccurrence(word) {
    const needle = String(word || '').trim();
    if (!needle) return false;
    const state = this.view.state;
    const from = state.selection.main.to;
    const text = state.doc.toString();
    let index = text.indexOf(needle, from);
    if (index < 0) index = text.indexOf(needle, 0);
    if (index < 0) return false;
    this.view.dispatch({ selection: { anchor: index, head: index + needle.length }, scrollIntoView: true });
    this.view.focus();
    return true;
  }

  reportPosition() {
    if (!this.currentFile) return;
    const cursor = this.view.state.selection.main.head;
    const line = this.view.state.doc.lineAt(cursor);
    this.callbacks.onPosition?.(line.number, cursor - line.from + 1);
    this.callbacks.onSelection?.(this.currentFile, cursor);
  }

  destroy() { this.view.destroy(); }
}

export { languageForPath };
