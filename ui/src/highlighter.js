/**
 * Single-pass syntax highlighter (zero HTML-attribute corruption!)
 * Supports Vue/WXML/HTML/XML, JS/TS/JSX/TSX, Python, CSS/SCSS, JSON, Shell, Go/Java/Rust.
 */

export function esc(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function langOf(filename = "") {
  const ext = filename.includes(".") ? filename.split(".").pop().toLowerCase() : "";
  if (["html", "htm", "wxml", "xml", "svg", "vue"].includes(ext)) return "markup";
  if (["css", "scss", "sass", "less", "wxss"].includes(ext)) return "css";
  if (["json", "jsonc"].includes(ext)) return "json";
  if (["py", "pyi"].includes(ext)) return "python";
  if (["sh", "bash", "zsh", "ps1"].includes(ext)) return "shell";
  if (["js", "mjs", "cjs", "jsx", "ts", "mts", "cts", "tsx", "java", "go", "rs", "c", "cpp", "cs", "php", "kt", "swift"].includes(ext)) {
    return "clike";
  }
  return "plain";
}

function wrap(cls, raw) {
  return `<span class="tok-${cls}">${esc(raw)}</span>`;
}

/** Single-pass regex tokenizer: each token is emitted once, never re-matched */
function tokenize(line, pattern, classify) {
  let out = "";
  let last = 0;
  pattern.lastIndex = 0;
  let m;
  while ((m = pattern.exec(line)) !== null) {
    if (m.index > last) out += esc(line.slice(last, m.index));
    const cls = classify(m);
    out += cls ? wrap(cls, m[0]) : esc(m[0]);
    last = m.index + m[0].length;
    if (m[0].length === 0) pattern.lastIndex++;
  }
  if (last < line.length) out += esc(line.slice(last));
  return out;
}

// Highlight inside a markup tag: <view class="foo" @tap="bar">
function highlightTag(tagText) {
  const re = /(<\/?)([A-Za-z_][\w:-]*)|(\/?>)|([@:#]?[A-Za-z_][\w:.-]*)(?=\s*=)|("[^"]*"|'[^']*')/g;
  let out = "";
  let last = 0;
  let m;
  while ((m = re.exec(tagText)) !== null) {
    if (m.index > last) out += esc(tagText.slice(last, m.index));
    if (m[1] && m[2]) {
      out += wrap("punc", m[1]) + wrap("tag", m[2]);
    } else if (m[3]) {
      out += wrap("punc", m[3]);
    } else if (m[4]) {
      out += wrap("attr", m[4]);
    } else if (m[5]) {
      out += wrap("str", m[5]);
    }
    last = m.index + m[0].length;
  }
  if (last < tagText.length) out += esc(tagText.slice(last));
  return out;
}

function highlightMarkupLine(line) {
  const trimmed = line.trim();
  // Inside <script> or <style> lines of .vue files, detect JS/CSS heuristically when no tags present
  if (!trimmed.includes("<") && !trimmed.includes("{{")) {
    if (/^\s*(import|export|const|let|var|function|return|if|else|for|while|async|await|\/\/)/.test(line)) {
      return highlightClikeLine(line);
    }
    if (/^\s*[\w-]+\s*:[^:]+;?/.test(line) && !trimmed.startsWith("//")) {
      return highlightCssLine(line);
    }
  }
  const re = /(<!--[\s\S]*?-->)|(\{\{[\s\S]*?\}\})|(<\/?[A-Za-z_][^>]*>)/g;
  let out = "";
  let last = 0;
  let m;
  while ((m = re.exec(line)) !== null) {
    if (m.index > last) out += esc(line.slice(last, m.index));
    if (m[1]) out += wrap("com", m[1]);
    else if (m[2]) out += wrap("fn", m[2]);
    else if (m[3]) out += highlightTag(m[3]);
    last = m.index + m[0].length;
  }
  if (last < line.length) out += esc(line.slice(last));
  return out;
}

const CLIKE_KW = new Set([
  "import", "export", "from", "default", "as", "const", "let", "var", "function", "return",
  "if", "else", "for", "while", "do", "switch", "case", "break", "continue", "try", "catch", "finally", "throw",
  "async", "await", "new", "class", "extends", "implements", "interface", "type", "enum", "public", "private", "protected",
  "static", "readonly", "typeof", "instanceof", "in", "of", "void", "this", "super",
  "package", "func", "struct", "defer", "go", "chan", "select", "range", "fn", "pub", "use", "mod", "impl", "trait", "mut", "match"
]);
const CLIKE_LIT = new Set(["true", "false", "null", "undefined", "NaN", "Infinity", "nil", "None", "True", "False"]);

function highlightClikeLine(line) {
  const re = /(\/\/.*$|\/\*[\s\S]*?\*\/)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|(\b\d+(?:\.\d+)?\b)|(\b[A-Za-z_$][\w$]*\b)(?=\s*\()|(\b[A-Za-z_$][\w$]*\b)/g;
  return tokenize(line, re, (m) => {
    if (m[1]) return "com";
    if (m[2]) return "str";
    if (m[3]) return "num";
    if (m[4]) return CLIKE_KW.has(m[4]) ? "kw" : "fn";
    if (m[5]) {
      if (CLIKE_KW.has(m[5])) return "kw";
      if (CLIKE_LIT.has(m[5])) return "num";
      if (/^[A-Z]/.test(m[5])) return "type";
    }
    return null;
  });
}

const PY_KW = new Set([
  "import", "from", "as", "def", "class", "return", "yield", "if", "elif", "else", "for", "while",
  "break", "continue", "pass", "try", "except", "finally", "raise", "with", "async", "await",
  "lambda", "and", "or", "not", "in", "is", "global", "nonlocal", "assert", "del"
]);

function highlightPythonLine(line) {
  const re = /(#.*$)|("""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|(@[A-Za-z_]\w*)|(\b\d+(?:\.\d+)?\b)|(\b[A-Za-z_]\w*\b)(?=\s*\()|(\b[A-Za-z_]\w*\b)/g;
  return tokenize(line, re, (m) => {
    if (m[1]) return "com";
    if (m[2]) return "str";
    if (m[3]) return "attr";
    if (m[4]) return "num";
    if (m[5]) return PY_KW.has(m[5]) ? "kw" : "fn";
    if (m[6]) {
      if (PY_KW.has(m[6])) return "kw";
      if (CLIKE_LIT.has(m[6])) return "num";
      if (m[6] === "self") return "attr";
    }
    return null;
  });
}

function highlightJsonLine(line) {
  const re = /("(?:\\.|[^"\\])*")(\s*:)?|(\b(?:true|false|null)\b)|(-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b)/g;
  let out = "";
  let last = 0;
  let m;
  while ((m = re.exec(line)) !== null) {
    if (m.index > last) out += esc(line.slice(last, m.index));
    if (m[1] && m[2]) out += wrap("attr", m[1]) + esc(m[2]);
    else if (m[1]) out += wrap("str", m[1]);
    else if (m[3]) out += wrap("kw", m[3]);
    else if (m[4]) out += wrap("num", m[4]);
    last = m.index + m[0].length;
  }
  if (last < line.length) out += esc(line.slice(last));
  return out;
}

function highlightCssLine(line) {
  const re = /(\/\*[\s\S]*?\*\/|\/\/.*$)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|(@[a-z-]+)|([a-z-]+)(?=\s*:)|(#[0-9a-fA-F]{3,8}\b|\b\d+(?:\.\d+)?(?:px|rpx|rem|em|vh|vw|%|s|ms)?\b)|([.#][A-Za-z_-][\w-]*)/g;
  return tokenize(line, re, (m) => {
    if (m[1]) return "com";
    if (m[2]) return "str";
    if (m[3]) return "kw";
    if (m[4]) return "attr";
    if (m[5]) return "num";
    if (m[6]) return "tag";
    return null;
  });
}

function highlightShellLine(line) {
  const re = /(#.*$)|("(?:\\.|[^"\\])*"|'[^']*')|(\$[A-Za-z_]\w*|\$\{[^}]+\})|(\s--?[A-Za-z0-9_-]+)/g;
  return tokenize(line, re, (m) => {
    if (m[1]) return "com";
    if (m[2]) return "str";
    if (m[3]) return "attr";
    if (m[4]) return "kw";
    return null;
  });
}

export function highlightLine(line, lang, findQ = "", isCurrentFindLine = false) {
  if (findQ) {
    const lower = line.toLowerCase();
    const q = findQ.toLowerCase();
    let out = "";
    let pos = 0;
    let idx;
    while ((idx = lower.indexOf(q, pos)) !== -1) {
      out += esc(line.slice(pos, idx));
      out += `<mark class="${isCurrentFindLine ? "active-hit" : ""}">${esc(line.slice(idx, idx + q.length))}</mark>`;
      pos = idx + q.length;
    }
    out += esc(line.slice(pos));
    return out;
  }
  switch (lang) {
    case "markup": return highlightMarkupLine(line);
    case "clike":  return highlightClikeLine(line);
    case "python": return highlightPythonLine(line);
    case "json":   return highlightJsonLine(line);
    case "css":    return highlightCssLine(line);
    case "shell":  return highlightShellLine(line);
    default:       return esc(line);
  }
}
