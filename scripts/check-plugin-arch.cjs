'use strict';

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_ROOT_DIR = path.resolve(__dirname, '..');

// Frozen @utils/* allowlists for old-core compatibility. Extending these requires
// a deliberate governance decision (ADR), because TPM updates plugins on old cores.
const ALLOWED_UTILS = Object.freeze({
  classic: Object.freeze([
    'pluginBase',
    'pluginManager',
    'htmlEscape',
    'runtimeManager',
    'pathHelpers',
    'safeGetMessages',
    'lowdbStore',
    'authGuards',
    'cronManager',
    'npm_install',
    'telegramFormatter',
    'entityHelpers',
    'telegraphFormatter',
    'generationContext',
    'banUtils',
    'tlRevive',
    'sudoDB',
    'aliasDB',
    'conversation',
  ]),
  next: Object.freeze([
    'pluginBase',
    'pluginManager',
    'logger',
    'runtimeManager',
    'errorHelpers',
    'htmlEscape',
    'pathHelpers',
    'safeGetMessages',
    'lowdbStore',
    'mtcuteTypes',
    'asyncHelpers',
    'entityTypeGuards',
    'authGuards',
    'clientInternals',
    'cronManager',
    'npm_install',
    'telegramFormatter',
    'entityHelpers',
    'telegraphFormatter',
    'generationContext',
    'banUtils',
    'runtimeAccess',
    'tlRevive',
    'tlTypes',
    'sudoDB',
    'aliasDB',
    'conversation',
  ]),
});

const ALLOWED_UTILS_SETS = Object.freeze({
  classic: new Set(ALLOWED_UTILS.classic),
  next: new Set(ALLOWED_UTILS.next),
});

const REGEX_AFTER_KEYWORDS = new Set([
  'return',
  'throw',
  'case',
  'delete',
  'void',
  'typeof',
  'instanceof',
  'in',
  'of',
  'new',
  'yield',
  'await',
  'else',
  'do',
]);

function isIdentifierStart(ch) {
  return ch !== undefined && /[A-Za-z_$]/.test(ch);
}

function isIdentifierPart(ch) {
  return ch !== undefined && /[A-Za-z0-9_$]/.test(ch);
}

/**
 * Mask comments, string literals, template text and regex literals while keeping
 * character offsets (and newlines) intact. `${...}` template expressions are
 * scanned as code so nested quotes/backticks cannot desynchronize the lexer.
 */
function maskSource(src) {
  const clean = src.split('');
  const strings = [];
  const n = src.length;

  const blank = (from, to) => {
    for (let k = from; k < to && k < n; k++) {
      if (src[k] !== '\n') clean[k] = ' ';
    }
  };

  function scanQuoted(start, quote) {
    let j = start + 1;
    while (j < n) {
      if (src[j] === '\\') {
        j += 2;
        continue;
      }
      // Non-template strings cannot span an unescaped newline; bail out at EOL
      // so an unterminated quote cannot swallow the rest of the file.
      if (src[j] === '\n' || src[j] === '\r') {
        blank(start, j);
        return j;
      }
      if (src[j] === quote) {
        j++;
        strings.push({ start, end: j, value: src.slice(start + 1, j - 1) });
        blank(start, j);
        return j;
      }
      j++;
    }
    blank(start, j);
    return j;
  }

  function scanTemplate(start) {
    blank(start, start + 1);
    let j = start + 1;
    while (j < n) {
      if (src[j] === '\\') {
        blank(j, j + 2);
        j += 2;
        continue;
      }
      if (src[j] === '`') {
        blank(j, j + 1);
        return j + 1;
      }
      if (src[j] === '$' && src[j + 1] === '{') {
        const closeBrace = scanCode(j + 2, true);
        j = closeBrace < n ? closeBrace + 1 : n;
        continue;
      }
      blank(j, j + 1);
      j++;
    }
    return j;
  }

  function scanRegex(start) {
    let j = start + 1;
    let inCharClass = false;
    while (j < n) {
      const ch = src[j];
      if (ch === '\\') {
        j += 2;
        continue;
      }
      if (ch === '\n' || ch === '\r') return start; // not a regex literal
      if (ch === '[') inCharClass = true;
      else if (ch === ']') inCharClass = false;
      else if (ch === '/' && !inCharClass) {
        j++;
        while (j < n && /[A-Za-z]/.test(src[j])) j++;
        blank(start, j);
        return j;
      }
      j++;
    }
    return start;
  }

  function scanCode(start, stopAtBrace) {
    let i = start;
    let depth = 0;
    let prev = null; // { type: 'value' | 'punct' | 'identifier' | 'keyword', value? }

    const regexAllowed = () => {
      if (!prev) return true;
      if (prev.type === 'punct') return prev.value !== ')' && prev.value !== ']';
      if (prev.type === 'keyword') return REGEX_AFTER_KEYWORDS.has(prev.value);
      return false;
    };

    while (i < n) {
      const ch = src[i];

      if (/\s/.test(ch)) {
        i++;
        continue;
      }

      if (ch === '/' && src[i + 1] === '/') {
        let j = i + 2;
        while (j < n && src[j] !== '\n') j++;
        blank(i, j);
        i = j;
        continue;
      }

      if (ch === '/' && src[i + 1] === '*') {
        let j = i + 2;
        while (j < n && !(src[j] === '*' && src[j + 1] === '/')) j++;
        j = Math.min(n, j + 2);
        blank(i, j);
        i = j;
        continue;
      }

      if (ch === "'" || ch === '"') {
        i = scanQuoted(i, ch);
        prev = { type: 'value' };
        continue;
      }

      if (ch === '`') {
        i = scanTemplate(i);
        prev = { type: 'value' };
        continue;
      }

      if (ch === '/' && regexAllowed()) {
        const afterRegex = scanRegex(i);
        if (afterRegex !== i) {
          i = afterRegex;
          prev = { type: 'value' };
          continue;
        }
      }

      if (isIdentifierStart(ch)) {
        let j = i + 1;
        while (j < n && isIdentifierPart(src[j])) j++;
        const word = src.slice(i, j);
        prev = { type: 'keyword', value: word };
        if (!REGEX_AFTER_KEYWORDS.has(word)) {
          // Non-keyword identifiers behave as expression values.
          prev = { type: 'identifier', value: word };
        }
        i = j;
        continue;
      }

      if (/[0-9]/.test(ch)) {
        let j = i + 1;
        while (j < n && /[A-Za-z0-9_.]/.test(src[j])) j++;
        prev = { type: 'value' };
        i = j;
        continue;
      }

      if (ch === '{') {
        depth++;
        prev = { type: 'punct', value: '{' };
        i++;
        continue;
      }

      if (ch === '}') {
        if (stopAtBrace && depth === 0) return i;
        depth = Math.max(0, depth - 1);
        prev = { type: 'value' };
        i++;
        continue;
      }

      if (ch === ')' || ch === ']') {
        prev = { type: 'punct', value: ch };
        i++;
        continue;
      }

      if (ch === '+') {
        const len = src[i + 1] === '+' ? 2 : 1;
        prev = { type: 'punct', value: '+' };
        i += len;
        continue;
      }

      if (ch === '-') {
        const len = src[i + 1] === '-' ? 2 : 1;
        prev = { type: 'punct', value: '-' };
        i += len;
        continue;
      }

      prev = { type: 'punct', value: ch };
      i++;
    }

    return i;
  }

  scanCode(0, false);
  return { clean: clean.join(''), strings };
}

function skipSpaces(str, index) {
  let i = index;
  while (i < str.length && /\s/.test(str[i])) i++;
  return i;
}

function isKeywordAt(code, pos, length) {
  const prevChar = pos > 0 ? code[pos - 1] : '';
  if (/[A-Za-z0-9_$]/.test(prevChar)) return false;
  const nextChar = code[pos + length];
  if (nextChar !== undefined && /[A-Za-z0-9_$]/.test(nextChar)) return false;

  let p = pos - 1;
  while (p >= 0 && /\s/.test(code[p])) p--;
  return p < 0 || code[p] !== '.';
}

function collectModuleSpecifiers(clean, strings) {
  const codeArr = clean.split('');
  const stringByStart = new Map();
  for (const span of strings) {
    // Restore only delimiters in `code` so regexes can match string positions while
    // inner contents remain blank (and escaped quotes cannot terminate early).
    codeArr[span.start] = '"';
    codeArr[span.end - 1] = '"';
    stringByStart.set(span.start, span);
  }
  const code = codeArr.join('');
  const specifiers = [];
  const seen = new Set();
  const add = (value) => {
    if (!seen.has(value)) {
      seen.add(value);
      specifiers.push(value);
    }
  };

  let match;

  // Static `import ... from "spec"` / `export ... from "spec"` (including type imports).
  const fromRe = /\b(import|export)\s+[^;"]*?\bfrom\s*("[^"]*")/dg;
  while ((match = fromRe.exec(code)) !== null) {
    if (!isKeywordAt(code, match.index, match[1].length)) continue;
    const span = stringByStart.get(match.indices[2][0]);
    if (span) add(span.value);
  }

  // Side-effect `import "spec"`.
  const sideEffectRe = /\bimport\s+("[^"]*")/dg;
  while ((match = sideEffectRe.exec(code)) !== null) {
    if (!isKeywordAt(code, match.index, 6)) continue;
    const span = stringByStart.get(match.indices[1][0]);
    if (span) add(span.value);
  }

  // Literal `require("spec")` (top-level or nested) and dynamic `import("spec")`.
  // Non-literal arguments (identifiers, templates, concatenation) are ignored.
  const callRe = /\b(require|import)\s*\(/dg;
  while ((match = callRe.exec(code)) !== null) {
    if (!isKeywordAt(code, match.index, match[1].length)) continue;
    const openParen = code.indexOf('(', match.index + match[1].length);
    const argStart = skipSpaces(code, openParen + 1);
    const span = stringByStart.get(argStart);
    if (!span) continue;
    const closeParen = skipSpaces(code, span.end);
    if (code[closeParen] !== ')') continue;
    add(span.value);
  }

  return specifiers;
}

function extractModuleSpecifiers(src) {
  const { clean, strings } = maskSource(src);
  return collectModuleSpecifiers(clean, strings);
}

function isInsideRelativeOrAbsolute(specifier) {
  return (
    specifier.startsWith('./') ||
    specifier.startsWith('../') ||
    specifier.startsWith('/')
  );
}

function isClassicForbiddenPlatform(specifier) {
  return (
    specifier === '@mtcute' ||
    specifier.startsWith('@mtcute/') ||
    specifier === 'telegram' ||
    specifier.startsWith('telegram/')
  );
}

function isNextForbiddenPlatform(specifier) {
  return specifier === 'teleproto' || specifier.startsWith('teleproto/');
}

function validatePluginSource(source, { pluginName, edition } = {}) {
  const errors = [];
  const allowlist = ALLOWED_UTILS_SETS[edition];
  const label = pluginName || '<plugin>';

  if (!allowlist) {
    return [`${label}: unsupported edition "${edition}" in repo-meta.json`];
  }

  const { clean, strings } = maskSource(source);
  const specifiers = collectModuleSpecifiers(clean, strings);

  for (const specifier of specifiers) {
    if (specifier.startsWith('@utils/')) {
      const utilName = specifier.slice('@utils/'.length);
      if (!allowlist.has(utilName)) {
        errors.push(
          `${label}: @utils module "${specifier}" is not in the ${edition} allowlist`,
        );
      }
    }

    if (edition === 'classic' && isClassicForbiddenPlatform(specifier)) {
      errors.push(
        `${label}: platform import "${specifier}" is forbidden in classic edition`,
      );
    }

    if (edition === 'next' && isNextForbiddenPlatform(specifier)) {
      errors.push(
        `${label}: platform import "${specifier}" is forbidden in next edition`,
      );
    }

    // quote.ts writes and self-extracts plugins/quote/generate.js at runtime, so
    // its lazy require('./quote/generate') is the sole single-file exception.
    const isQuoteGeneratedAsset =
      pluginName === 'quote' && specifier === './quote/generate';
    if (isInsideRelativeOrAbsolute(specifier) && !isQuoteGeneratedAsset) {
      errors.push(
        `${label}: single-file rule forbids relative/absolute import "${specifier}"`,
      );
    }
  }

  if (!/\bexport\s+default\b/.test(clean)) {
    errors.push(`${label}: source must contain an export default`);
  }

  return errors;
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function validateRepo(rootDir = DEFAULT_ROOT_DIR) {
  const errors = [];
  const resolvedRoot = path.resolve(rootDir || DEFAULT_ROOT_DIR);

  let meta;
  try {
    meta = JSON.parse(
      fs.readFileSync(path.join(resolvedRoot, 'scripts', 'repo-meta.json'), 'utf8'),
    );
  } catch (error) {
    errors.push(`Failed to read scripts/repo-meta.json: ${error.message}`);
    return { errors };
  }

  if (!isPlainObject(meta) || !Object.hasOwn(ALLOWED_UTILS_SETS, meta.edition)) {
    errors.push(
      `scripts/repo-meta.json has unsupported edition "${meta && meta.edition}"`,
    );
    return { errors };
  }

  let pluginsData;
  try {
    pluginsData = JSON.parse(
      fs.readFileSync(path.join(resolvedRoot, 'plugins.json'), 'utf8'),
    );
  } catch (error) {
    errors.push(`Failed to read plugins.json: ${error.message}`);
    return { errors };
  }

  if (!isPlainObject(pluginsData)) {
    errors.push('plugins.json must be a plain object');
    return { errors };
  }

  for (const key of Object.keys(pluginsData)) {
    const filePath = path.resolve(resolvedRoot, key, `${key}.ts`);
    if (!filePath.startsWith(`${resolvedRoot}${path.sep}`)) {
      errors.push(`Catalog key "${key}" resolves outside the repository root`);
      continue;
    }

    let source;
    try {
      source = fs.readFileSync(filePath, 'utf8');
    } catch (error) {
      errors.push(`Unable to read catalog plugin file ${key}/${key}.ts: ${error.message}`);
      continue;
    }

    errors.push(
      ...validatePluginSource(source, { pluginName: key, edition: meta.edition }),
    );
  }

  return { errors };
}

function main(argv = process.argv.slice(2)) {
  const rootDir = argv[0] ? path.resolve(argv[0]) : DEFAULT_ROOT_DIR;
  const { errors } = validateRepo(rootDir);

  if (errors.length > 0) {
    for (const error of errors) {
      console.error(error);
    }
    console.error(`Plugin architecture check failed with ${errors.length} error(s).`);
    return 1;
  }

  console.log('Plugin architecture check passed.');
  return 0;
}

if (require.main === module) {
  process.exitCode = main();
}

module.exports = {
  DEFAULT_ROOT_DIR,
  ALLOWED_UTILS,
  maskSource,
  extractModuleSpecifiers,
  validatePluginSource,
  validateRepo,
  main,
};
