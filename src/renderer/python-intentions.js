// Safe, syntax-only Python intentions. Each transformation is deliberately
// conservative: when the source is ambiguous, no action is offered.
function splitArguments(source) {
  const values = [];
  let start = 0;
  let depth = 0;
  let quote = '';
  let escaped = false;
  for (let i = 0; i < source.length; i += 1) {
    const char = source[i];
    if (quote) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === quote) quote = '';
      continue;
    }
    if (char === '"' || char === "'") quote = char;
    else if ('([{'.includes(char)) depth += 1;
    else if (')]}'.includes(char)) depth = Math.max(0, depth - 1);
    else if (char === ',' && depth === 0) {
      values.push(source.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = source.slice(start).trim();
  if (tail) values.push(tail);
  return values;
}

function simpleExpression(value) {
  return /^(?:[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*|\d+(?:\.\d+)?|True|False|None)$/.test(value.trim());
}

function chooseQuote(body, preferred) {
  if (preferred === "'" && body.includes("'") && !body.includes('"')) return '"';
  if (preferred === '"' && body.includes('"') && !body.includes("'")) return "'";
  return preferred;
}

function convertFormatCall(line) {
  const match = /^(\s*(?:(?:[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)\s*=\s*|return\s+)?)([rR]?)(["'])((?:\\.|(?!\3)[\s\S])*)\3\.format\((.*)\)(\s*(?:#.*)?)$/.exec(line);
  if (!match) return null;
  const [, indent, rawPrefix, originalQuote, body, rawArgs, tail] = match;
  const argsText = rawArgs.trim();
  const args = argsText ? splitArguments(argsText) : [];
  if (args.some(arg => !/^(?:[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*|\d+(?:\.\d+)?|True|False|None|[A-Za-z_]\w*\s*=\s*(?:[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*|\d+(?:\.\d+)?|True|False|None))$/.test(arg))) return null;
  const positional = args.filter(arg => !arg.includes('=')).map(arg => arg.trim());
  const named = new Map(args.filter(arg => arg.includes('=')).map(arg => {
    const split = arg.indexOf('='); return [arg.slice(0, split).trim(), arg.slice(split + 1).trim()];
  }));
  let positionalIndex = 0;
  let output = '';
  for (let i = 0; i < body.length;) {
    if (body.startsWith('{{', i)) { output += '{{'; i += 2; continue; }
    if (body.startsWith('}}', i)) { output += '}}'; i += 2; continue; }
    if (body[i] === '{') {
      const end = body.indexOf('}', i + 1);
      if (end < 0) return null;
      const key = body.slice(i + 1, end);
      let expression;
      if (!key) expression = positional[positionalIndex++];
      else if (/^[A-Za-z_]\w*$/.test(key)) expression = named.get(key);
      else return null;
      if (!expression || !simpleExpression(expression)) return null;
      output += `{${expression}}`;
      i = end + 1;
      continue;
    }
    if (body[i] === '}') return null;
    output += body[i]; i += 1;
  }
  if (positionalIndex !== positional.length) return null;
  const quote = chooseQuote(output, originalQuote);
  return `${indent}${rawPrefix}f${quote}${output}${quote}${tail}`;
}

function convertPercentCall(line) {
  const match = /^(\s*(?:(?:[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)\s*=\s*|return\s+)?)([rR]?)(["'])((?:\\.|(?!\3)[\s\S])*)\3\s*%\s*(.+?)(\s*(?:#.*)?)$/.exec(line);
  if (!match) return null;
  const [, indent, rawPrefix, originalQuote, body, rawValues, tail] = match;
  let valueText = rawValues.trim();
  if (valueText.startsWith('(') && valueText.endsWith(')')) valueText = valueText.slice(1, -1);
  const values = splitArguments(valueText);
  if (!values.length || values.some(value => !simpleExpression(value))) return null;
  let index = 0; let output = '';
  for (let i = 0; i < body.length;) {
    if (body.startsWith('%%', i)) { output += '%'; i += 2; continue; }
    if (body[i] === '%') {
      const conversion = /^%[sdriuf]/.exec(body.slice(i));
      if (!conversion || !values[index]) return null;
      output += `{${values[index++]}}`; i += conversion[0].length; continue;
    }
    if (body[i] === '{') output += '{{';
    else if (body[i] === '}') output += '}}';
    else output += body[i];
    i += 1;
  }
  if (index !== values.length) return null;
  const quote = chooseQuote(output, originalQuote);
  return `${indent}${rawPrefix}f${quote}${output}${quote}${tail}`;
}

export function convertToFString(line) {
  return convertFormatCall(line) || convertPercentCall(line);
}

export function invertIfLine(line, hasElse) {
  if (!hasElse) return null;
  const match = /^(\s*)if\s+(.+):([ \t]*(?:#.*)?)$/.exec(line);
  if (!match) return null;
  const [, indent, condition, tail] = match;
  let inverted = null;
  if (/\s==\s/.test(condition)) inverted = condition.replace(/\s==\s/, ' != ');
  else if (/\s!=\s/.test(condition)) inverted = condition.replace(/\s!=\s/, ' == ');
  else if (/\snot\s+in\s/.test(condition)) inverted = condition.replace(/\snot\s+in\s/, ' in ');
  else if (/\sin\s/.test(condition)) inverted = condition.replace(/\sin\s/, ' not in ');
  else if (/^not\s+/.test(condition)) inverted = condition.replace(/^not\s+/, '');
  else return null;
  return `${indent}if ${inverted}:${tail}`;
}

function findTopLevelAnd(condition) {
  let depth = 0; let quote = ''; let escaped = false;
  for (let i = 0; i < condition.length; i += 1) {
    const char = condition[i];
    if (quote) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === quote) quote = '';
      continue;
    }
    if (char === '"' || char === "'") quote = char;
    else if ('([{'.includes(char)) depth += 1;
    else if (')]}'.includes(char)) depth = Math.max(0, depth - 1);
    else if (depth === 0 && condition.slice(i, i + 5) === ' and ' && i > 0) return i;
  }
  return -1;
}

function indentation(line) { return (line.match(/^[ \t]*/) || [''])[0].length; }

export function splitIfBlock(lines, index, newline = '\n') {
  const match = /^(\s*)if\s+(.+):([ \t]*(?:#.*)?)$/.exec(lines[index] || '');
  if (!match) return null;
  const [, indent, condition] = match;
  const splitAt = findTopLevelAnd(condition);
  if (splitAt < 0) return null;
  const left = condition.slice(0, splitAt).trim();
  const right = condition.slice(splitAt + 5).trim();
  if (!left || !right) return null;
  let end = index + 1;
  while (end < lines.length) {
    const text = lines[end];
    if (!text.trim()) { end += 1; continue; }
    if (indentation(text) <= indent.length) break;
    end += 1;
  }
  if (end === index + 1) return null;
  if (end < lines.length && indentation(lines[end]) === indent.length && /^\s*(?:else|elif)\b/.test(lines[end])) return null;
  const body = lines.slice(index + 1, end).map(text => text.trim() ? `    ${text}` : text);
  const replacement = [`${indent}if ${left}:`, `${indent}    if ${right}:`, ...body].join(newline);
  return { startLine: index, endLine: end - 1, replacement };
}

export function mergeNestedIfBlock(lines, index, newline = '\n') {
  const outer = /^(\s*)if\s+(.+):\s*$/.exec(lines[index] || '');
  if (!outer) return null;
  const indent = outer[1];
  let innerIndex = index + 1;
  while (innerIndex < lines.length && !lines[innerIndex].trim()) innerIndex += 1;
  if (innerIndex >= lines.length || indentation(lines[innerIndex]) !== indent.length + 4) return null;
  const inner = /^\s{4}if\s+(.+):\s*$/.exec(lines[innerIndex].slice(indent.length));
  if (!inner) return null;
  let end = innerIndex + 1;
  while (end < lines.length) {
    const text = lines[end];
    if (!text.trim()) { end += 1; continue; }
    if (indentation(text) <= indent.length + 4) break;
    end += 1;
  }
  if (end === innerIndex + 1) return null;
  if (end < lines.length && indentation(lines[end]) === indent.length + 4 && /^\s*(?:else|elif)\b/.test(lines[end])) return null;
  if (end < lines.length && indentation(lines[end]) === indent.length && /^\s*(?:else|elif)\b/.test(lines[end])) return null;
  const body = lines.slice(innerIndex + 1, end).map(text => text.trim() ? text.slice(4) : text);
  const replacement = [`${indent}if ${outer[2]} and ${inner[1]}:`, ...body].join(newline);
  return { startLine: index, endLine: end - 1, replacement };
}

export function createFunctionStub(line, name) {
  const escaped = String(name || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const call = new RegExp(`\\b${escaped}\\s*\\(([^()]*)\\)`).exec(line);
  if (!call) return null;
  const args = call[1].trim() ? splitArguments(call[1]) : [];
  if (args.length > 8) return null;
  const parameters = args.map((argument, index) => {
    const keyword = /^([A-Za-z_]\w*)\s*=/.exec(argument);
    if (keyword) return keyword[1];
    const simple = /^([A-Za-z_]\w*)$/.exec(argument);
    return simple ? simple[1] : `arg${index + 1}`;
  });
  const unique = [...new Set(parameters)];
  const indent = (line.match(/^[ \t]*/) || [''])[0];
  return `${indent}def ${name}(${unique.join(', ')}):\n${indent}    pass\n\n`;
}
