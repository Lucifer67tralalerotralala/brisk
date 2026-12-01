// Small, dependency-free Markdown renderer for ty hover and documentation popups.
// It builds DOM nodes with textContent only; documentation can never inject HTML.
const PYTHON_WORDS = new Set([
  'and', 'as', 'assert', 'async', 'await', 'break', 'class', 'continue', 'def', 'del',
  'elif', 'else', 'except', 'False', 'finally', 'for', 'from', 'global', 'if', 'import',
  'in', 'is', 'lambda', 'None', 'nonlocal', 'not', 'or', 'pass', 'raise', 'return',
  'True', 'try', 'while', 'with', 'yield'
]);

function appendInline(parent, source) {
  const pattern = /(`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*|\[[^\]]+\]\((?:https?:\/\/)[^)]+\))/g;
  let previous = 0;
  let match;
  while ((match = pattern.exec(source))) {
    if (match.index > previous) parent.appendChild(document.createTextNode(source.slice(previous, match.index)));
    const token = match[0];
    if (token.startsWith('`')) {
      const code = document.createElement('code'); code.textContent = token.slice(1, -1); parent.appendChild(code);
    } else if (token.startsWith('**')) {
      const strong = document.createElement('strong'); strong.textContent = token.slice(2, -2); parent.appendChild(strong);
    } else if (token.startsWith('*')) {
      const italic = document.createElement('em'); italic.textContent = token.slice(1, -1); parent.appendChild(italic);
    } else {
      const link = /^\[([^\]]+)\]\((https?:\/\/[^)]+)\)$/.exec(token);
      if (link) {
        const button = document.createElement('button'); button.type = 'button'; button.className = 'markdown-link';
        button.textContent = link[1]; button.title = link[2];
        button.addEventListener('click', () => window.api.openExternal(link[2]));
        parent.appendChild(button);
      } else parent.appendChild(document.createTextNode(token));
    }
    previous = pattern.lastIndex;
  }
  if (previous < source.length) parent.appendChild(document.createTextNode(source.slice(previous)));
}

function appendPythonCode(parent, source) {
  const fragment = document.createDocumentFragment();
  const pattern = /(#[^\n]*|(?:'''[\s\S]*?'''|"""[\s\S]*?"""|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"))|\b[A-Za-z_]\w*\b|\b\d+(?:\.\d+)?\b/g;
  let previous = 0; let match;
  while ((match = pattern.exec(source))) {
    if (match.index > previous) fragment.appendChild(document.createTextNode(source.slice(previous, match.index)));
    const token = match[0];
    const span = document.createElement('span');
    if (token.startsWith('#')) span.className = 'md-code-comment';
    else if (/^["']/.test(token)) span.className = 'md-code-string';
    else if (/^\d/.test(token)) span.className = 'md-code-number';
    else if (PYTHON_WORDS.has(token)) span.className = 'md-code-keyword';
    else span.textContent = token;
    if (!span.textContent) span.textContent = token;
    fragment.appendChild(span);
    previous = pattern.lastIndex;
  }
  if (previous < source.length) fragment.appendChild(document.createTextNode(source.slice(previous)));
  parent.appendChild(fragment);
}

export function renderMarkdown(source) {
  const host = document.createElement('div');
  host.className = 'brisk-markdown';
  const lines = String(source || '').replace(/\r\n?/g, '\n').split('\n');
  let paragraph = [];
  let list = null;
  const flushParagraph = () => {
    if (!paragraph.length) return;
    const element = document.createElement('p');
    appendInline(element, paragraph.join(' '));
    host.appendChild(element); paragraph = [];
  };
  const closeList = () => { list = null; };
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (/^```/.test(line.trim())) {
      flushParagraph(); closeList();
      const language = line.trim().slice(3).trim().toLowerCase();
      const codeLines = []; index += 1;
      while (index < lines.length && !/^```/.test(lines[index].trim())) codeLines.push(lines[index++]);
      const pre = document.createElement('pre'); const code = document.createElement('code');
      if (language === 'python' || language === 'py') appendPythonCode(code, codeLines.join('\n'));
      else code.textContent = codeLines.join('\n');
      pre.appendChild(code); host.appendChild(pre); continue;
    }
    if (!line.trim()) { flushParagraph(); closeList(); continue; }
    const heading = /^(#{1,4})\s+(.+)$/.exec(line);
    if (heading) {
      flushParagraph(); closeList();
      const element = document.createElement(`h${heading[1].length}`); appendInline(element, heading[2]); host.appendChild(element); continue;
    }
    const bullet = /^\s*[-*+]\s+(.+)$/.exec(line);
    const numbered = /^\s*\d+[.)]\s+(.+)$/.exec(line);
    if (bullet || numbered) {
      flushParagraph();
      const type = bullet ? 'ul' : 'ol';
      if (!list || list.tagName.toLowerCase() !== type) {
        closeList(); list = document.createElement(type); host.appendChild(list);
      }
      const item = document.createElement('li'); appendInline(item, (bullet || numbered)[1]); list.appendChild(item); continue;
    }
    closeList(); paragraph.push(line.trim());
  }
  flushParagraph();
  return host;
}
