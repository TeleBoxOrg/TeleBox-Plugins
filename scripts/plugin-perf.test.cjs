'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const STAGE_ROOT = process.env.TB_STAGE_ROOT || process.cwd();
const REPO_ROOT = path.resolve(__dirname, '..');
const TMP_BASE = process.env.TMPDIR || os.tmpdir();
fs.mkdirSync(TMP_BASE, { recursive: true });
const workDir = fs.mkdtempSync(path.join(TMP_BASE, 'plugin-perf-'));

process.on('exit', () => {
  try {
    fs.rmSync(workDir, { recursive: true, force: true });
  } catch {
    // best-effort cleanup
  }
});

const tsconfigPathsRegister = require.resolve('tsconfig-paths/register', {
  paths: [STAGE_ROOT],
});
const esbuildRegister = path.join(STAGE_ROOT, 'scripts/esbuild-register.cjs');

function makeChildEnvDir(name) {
  const dir = path.join(workDir, name);
  fs.mkdirSync(path.join(dir, 'plugins'), { recursive: true });
  fs.symlinkSync(path.join(STAGE_ROOT, 'node_modules'), path.join(dir, 'node_modules'), 'dir');
  fs.writeFileSync(
    path.join(dir, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        target: 'es2022',
        module: 'commonjs',
        baseUrl: '.',
        paths: {
          '@utils/*': [path.join(STAGE_ROOT, 'src/utils/*')],
          'lowdb/node': [path.join(STAGE_ROOT, 'src/utils/lowdbNodeCompat.ts')],
          '*': [path.join(STAGE_ROOT, '*')],
        },
      },
    }),
  );
  return dir;
}

const STUB_PRELUDE = `
const Module = require('node:module');
const origLoad = Module._load;
class FakeStatement {
  run() { return { changes: 0, lastInsertRowid: 0 }; }
  all() { return []; }
  get() { return undefined; }
  iterate() { return [][Symbol.iterator](); }
}
class FakeDatabase {
  constructor() {}
  prepare() { return new FakeStatement(); }
  exec() { return this; }
  pragma() { return []; }
  close() { return this; }
  transaction(fn) { return (...args) => fn(...args); }
}
Module._load = function (request, parent, isMain) {
  if (request === 'better-sqlite3') return FakeDatabase;
  return origLoad.call(this, request, parent, isMain);
};
`;

function runChild(name, body, extraEnv = {}) {
  const cwd = makeChildEnvDir(name);
  const res = spawnSync(
    process.execPath,
    [
      '--expose-gc',
      '-r',
      tsconfigPathsRegister,
      '-r',
      esbuildRegister,
      '-e',
      STUB_PRELUDE + '\n' + body,
    ],
    {
      cwd,
      env: {
        ...process.env,
        TMPDIR: workDir,
        NODE_ENV: 'production',
        NODE_PATH: process.env.NODE_PATH
          ? `${path.join(STAGE_ROOT, 'node_modules')}${path.delimiter}${process.env.NODE_PATH}`
          : path.join(STAGE_ROOT, 'node_modules'),
        ...extraEnv,
      },
      encoding: 'utf8',
      timeout: 60000,
    },
  );
  return res;
}

const LOAD_PLUGINS = [
  { name: 'ai', heavy: ['sharp'] },
  { name: 'bgp', heavy: ['sharp', 'cheerio'] },
  { name: 'cy', heavy: ['canvas'] },
  { name: 'eat', heavy: ['sharp'] },
  { name: 'eatgif', heavy: ['sharp'] },
  { name: 'javdb', heavy: ['cheerio'] },
  { name: 'pic_to_sticker', heavy: ['sharp'] },
  { name: 'speedlink', heavy: ['sharp'] },
  { name: 'speedtest', heavy: ['sharp'] },
  { name: 'subinfo', heavy: ['cheerio'] },
];

test('plugins lazy-load heavy native/parser modules (sharp, canvas, cheerio)', () => {
  const failures = [];
  for (const item of LOAD_PLUGINS) {
    const file = path.join(REPO_ROOT, item.name, `${item.name}.ts`);
    const child = `
const t0 = performance.now();
let error = null;
try {
  require(${JSON.stringify(file)});
} catch (e) {
  error = (e && e.stack) ? e.stack : String(e);
}
const loadMs = performance.now() - t0;
if (global.gc) global.gc();
const cacheKeys = Object.keys(require.cache);
const loadedHeavy = {
  sharp: cacheKeys.some((p) => p.includes('node_modules/sharp')),
  canvas: cacheKeys.some((p) => p.includes('node_modules/canvas')),
  cheerio: cacheKeys.some((p) => p.includes('node_modules/cheerio')),
};
const payload = {
  plugin: ${JSON.stringify(item.name)},
  ok: !error,
  error,
  loadMs: Math.round(loadMs * 100) / 100,
  rssMb: Math.round((process.memoryUsage().rss / 1024 / 1024) * 100) / 100,
  loadedHeavy,
};
console.log('__PLUGIN_PERF__' + JSON.stringify(payload));
`;
    const res = runChild(`load-${item.name}`, child);
    const line = (res.stdout || '')
      .split('\n')
      .find((l) => l.includes('__PLUGIN_PERF__'));
    const jsonLine = line ? line.slice(line.indexOf('__PLUGIN_PERF__')) : undefined;
    assert.ok(line, `${item.name}: child produced no result (exit=${res.status})\n${res.stderr}\n${res.stdout}`);
    const info = jsonLine && JSON.parse(jsonLine.slice('__PLUGIN_PERF__'.length));
    console.log(
      `[plugin-load] ${item.name} ok=${info.ok} loadMs=${info.loadMs} rssMb=${info.rssMb} heavy=${JSON.stringify(info.loadedHeavy)}`,
    );
    if (!info.ok) {
      failures.push(`${item.name} failed to load offline: ${info.error}`);
      continue;
    }
    for (const heavy of item.heavy) {
      if (info.loadedHeavy[heavy]) {
        failures.push(`${item.name} eagerly loaded ${heavy} at module load`);
      }
    }
  }
  assert.deepEqual(failures, []);
});

test('keyword checkNeedReply correctness, regex cache, and throughput', () => {
  const body = `
const assert = require('node:assert/strict');
const { KeywordTask } = require(${JSON.stringify(path.join(REPO_ROOT, 'keyword/keyword.ts'))});

const base = {
  cid: 1,
  key: '^hello (world|there)',
  msg: 'ok',
  include: true,
  regexp: true,
  exact: false,
  case: false,
  ignore_forward: false,
  reply: true,
  delete: false,
  ban: 0,
  restrict: 0,
  delay_delete: 0,
  source_delay_delete: 0,
};
const msg = (text, extra = {}) => ({ message: text, fwdFrom: undefined, media: undefined, ...extra });

const t = new KeywordTask(base);
assert.equal(t.checkNeedReply(msg('HELLO WORLD')), true);
assert.equal(t.checkNeedReply(msg('hello there friend')), true);
assert.equal(t.checkNeedReply(msg('hello WORLD!')), true);
assert.equal(t.checkNeedReply(msg('goodbye world')), false);
assert.equal(t.checkNeedReply(msg('')), false);

const caseSensitive = new KeywordTask({ ...base, case: true });
assert.equal(caseSensitive.checkNeedReply(msg('hello world')), true);
assert.equal(caseSensitive.checkNeedReply(msg('HELLO WORLD')), false);

const invalid = new KeywordTask({ ...base, key: '[' });
assert.equal(invalid.checkNeedReply(msg('anything')), false);
assert.equal(invalid.checkNeedReply(msg('[')), false);

const fwd = new KeywordTask({ ...base, ignore_forward: true });
assert.equal(fwd.checkNeedReply(msg('hello world', { fwdFrom: { fromId: 1 } })), false);
assert.equal(fwd.checkNeedReply(msg('hello world')), true);

const incl = new KeywordTask({ ...base, regexp: false, key: 'HeLLo', include: true, exact: false });
assert.equal(incl.checkNeedReply(msg('well hello there')), true);
assert.equal(incl.checkNeedReply(msg('well hello there', { media: { caption: 'HELLO cap' } })), true);
assert.equal(incl.checkNeedReply(msg('nothing here')), false);

const exact = new KeywordTask({ ...base, regexp: false, key: 'Hello', include: false, exact: true });
assert.equal(exact.checkNeedReply(msg('HELLO')), true);
assert.equal(exact.checkNeedReply(msg('hello!')), false);

const ciExact = new KeywordTask({ ...base, regexp: false, key: 'Hello', include: true, exact: true, case: true });
assert.equal(ciExact.checkNeedReply(msg('say hello')), false);
assert.equal(ciExact.checkNeedReply(msg('Hello')), true);

t.key = 'other';
assert.equal(t.checkNeedReply(msg('hello world')), false);
assert.equal(t.checkNeedReply(msg('OTHER thing')), true);
t.case = true;
assert.equal(t.checkNeedReply(msg('OTHER thing')), false);
assert.equal(t.checkNeedReply(msg('other thing')), true);

// Count RegExp constructions: 500 checks with unchanged key must reuse one regex.
const cached = new KeywordTask({ ...base, key: 'abc|def' });
const OriginalRegExp = globalThis.RegExp;
let count = 0;
globalThis.RegExp = new Proxy(OriginalRegExp, {
  construct(target, args) {
    count++;
    return new target(...args);
  },
  apply(target, thisArg, args) {
    count++;
    return Reflect.apply(target, thisArg, args);
  },
});
try {
  let hits = 0;
  for (let i = 0; i < 500; i++) {
    if (cached.checkNeedReply(msg('xx abc yy'))) hits++;
  }
  assert.equal(hits, 500);
  cached.key = 'zzz';
  cached.checkNeedReply(msg('zzz'));
  assert.equal(count <= 2 ? count : -1, 2, 'regex cache invalidated by key change should build exactly 2 regexes');
} finally {
  globalThis.RegExp = OriginalRegExp;
}

count = 0;
globalThis.RegExp = new Proxy(OriginalRegExp, {
  construct(target, args) {
    count++;
    return new target(...args);
  },
});
try {
  const single = new KeywordTask({ ...base, key: '^hello (world|there)' });
  for (let i = 0; i < 500; i++) single.checkNeedReply(msg('hello world'));
  assert.ok(count <= 1, 'expected <= 1 RegExp constructions for 500 checks, got ' + count);
} finally {
  globalThis.RegExp = OriginalRegExp;
}

// Micro-throughput: 50 mixed keyword rules over 10,000 messages.
const rules = Array.from({ length: 50 }, (_, i) =>
  new KeywordTask({
    ...base,
    key: i % 3 === 0 ? ('rule-' + i + ' (foo|bar)') : ('keyword_' + i + '_phrase'),
    regexp: i % 3 === 0,
    case: i % 2 === 0,
    include: true,
    exact: false,
  }),
);
const messages = Array.from({ length: 10000 }, (_, i) => msg('some message ' + i + ' keyword_3_phrase keyword_17_phrase rule-6 foo'));
const t0 = performance.now();
let matches = 0;
for (const m of messages) {
  for (const rule of rules) {
    if (rule.checkNeedReply(m)) matches++;
  }
}
const elapsedSec = (performance.now() - t0) / 1000;
const checks = rules.length * messages.length;
console.log('keywordCheckOpsPerSec=' + Math.round(checks / elapsedSec) + ' matches=' + matches);
`;
  const res = runChild('keyword', body);
  assert.equal(res.status, 0, `keyword test child failed:\n${res.stdout}\n${res.stderr}`);
  process.stdout.write(res.stdout);
});
