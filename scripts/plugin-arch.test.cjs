'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const validatePlugins = require('./validate-plugins.cjs');
const checkPluginArch = require('./check-plugin-arch.cjs');
const updateReadme = require('./update-readme.js');

const SCRIPTS_DIR = __dirname;
const REPO_ROOT = path.resolve(__dirname, '..');
const BASE_README =
  '# Fixture\n\nIntro text\n\n## 可用插件列表\nstale\n\n## 技术栈\n\n- TypeScript\n';

const CLASSIC_META = {
  repo: 'TeleBox-Plugins',
  coreRepo: 'TeleBoxOrg/TeleBox',
  edition: 'classic',
  extraUnlistedDirs: ['codeInterceptor'],
};

const NEXT_META = {
  repo: 'TeleBox-Next-Plugins',
  coreRepo: 'TeleBoxOrg/TeleBox-Next',
  edition: 'next',
  extraUnlistedDirs: [],
};

function canonicalUrl(name, repo = CLASSIC_META.repo) {
  return `https://github.com/TeleBoxOrg/${repo}/blob/main/${name}/${name}.ts?raw=true`;
}

function makePlugins(names, repo = CLASSIC_META.repo) {
  const result = {};
  for (const name of names) {
    result[name] = { url: canonicalUrl(name, repo), desc: `desc of ${name}` };
  }
  return result;
}

function writeFixture(
  t,
  {
    meta = CLASSIC_META,
    plugins = makePlugins(['alpha']),
    sources = {},
    omitFiles = [],
    dirs = [],
    files = {},
    readme,
  } = {},
) {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-plugin-guards-'));
  t.after(() => {
    fs.rmSync(rootDir, { recursive: true, force: true });
  });

  fs.mkdirSync(path.join(rootDir, 'scripts'), { recursive: true });
  fs.writeFileSync(
    path.join(rootDir, 'scripts', 'repo-meta.json'),
    JSON.stringify(meta, null, 2),
  );
  fs.writeFileSync(
    path.join(rootDir, 'plugins.json'),
    JSON.stringify(plugins, null, 2),
  );

  const isObjectCatalog =
    plugins !== null && typeof plugins === 'object' && !Array.isArray(plugins);
  if (isObjectCatalog) {
    for (const key of Object.keys(plugins)) {
      if (omitFiles.includes(key)) continue;
      if (!key || key === '.' || key === '..' || key.includes('/') || key.includes('\\')) {
        continue;
      }
      const sourcePath = path.join(rootDir, key, `${key}.ts`);
      fs.mkdirSync(path.dirname(sourcePath), { recursive: true });
      const content =
        Object.hasOwn(sources, key)
          ? sources[key]
          : 'import { Plugin } from "@utils/pluginBase";\nexport default new Plugin();\n';
      fs.writeFileSync(sourcePath, content, 'utf8');
    }
  }

  for (const dir of dirs) {
    fs.mkdirSync(path.join(rootDir, dir), { recursive: true });
  }

  for (const [relPath, content] of Object.entries(files)) {
    const fullPath = path.join(rootDir, relPath);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, content, 'utf8');
  }

  if (readme !== null) {
    const readmeContent =
      readme !== undefined
        ? readme
        : updateReadme.buildReadmeContent(
            BASE_README,
            isObjectCatalog ? plugins : {},
          );
    fs.writeFileSync(path.join(rootDir, 'README.md'), readmeContent, 'utf8');
  }

  return rootDir;
}

function quietConsole(t) {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'error', () => {});
}

test('validate-plugins: valid minimal repository passes and allowlisted dirs are ignored', (t) => {
  const rootDir = writeFixture(t, {
    plugins: { beta: makePlugins(['beta']).beta, alpha: makePlugins(['alpha']).alpha },
    dirs: [
      '.hidden-dir',
      'docs',
      'outdated',
      'sanitizeFileName',
      'scripts',
      'codeInterceptor',
    ],
    files: {
      'outdated/legacy/legacy.ts': 'import "telegram";\n',
      'codeInterceptor/codeInterceptor.ts': 'export default {};\n',
      'sanitizeFileName/helper.ts': 'export {};\n',
    },
  });

  assert.deepEqual(validatePlugins.validateRepo(rootDir).errors, []);
});

test('validate-plugins: wrong canonical URL fails', (t) => {
  const plugins = makePlugins(['alpha']);
  plugins.alpha.url =
    'https://github.com/TeleBoxOrg/TeleBox_Plugins/blob/main/alpha/alpha.ts?raw=true';
  const rootDir = writeFixture(t, { plugins });

  const { errors } = validatePlugins.validateRepo(rootDir);
  assert.ok(errors.some((e) => e.includes('alpha') && e.includes('url')));
});

test('validate-plugins: missing <key>/<key>.ts file fails', (t) => {
  const rootDir = writeFixture(t, {
    plugins: makePlugins(['alpha', 'beta']),
    omitFiles: ['beta'],
    dirs: ['beta'],
  });

  const { errors } = validatePlugins.validateRepo(rootDir);
  assert.ok(errors.some((e) => e.includes('beta/beta.ts')));
});

test('validate-plugins: stray unlisted top-level directory fails', (t) => {
  const rootDir = writeFixture(t, {
    plugins: makePlugins(['alpha']),
    dirs: ['strayPlugin'],
    files: { 'strayPlugin/strayPlugin.ts': 'export default {};\n' },
  });

  const { errors } = validatePlugins.validateRepo(rootDir);
  assert.ok(errors.some((e) => e.includes('strayPlugin')));
});

test('validate-plugins: reserved core names fail except allowlisted exec', (t) => {
  const pingRoot = writeFixture(t, { plugins: makePlugins(['ping']) });
  const pingResult = validatePlugins.validateRepo(pingRoot);
  assert.ok(pingResult.errors.some((e) => e.includes('ping') && e.includes('reserved')));

  const execRoot = writeFixture(t, { plugins: makePlugins(['exec']) });
  assert.deepEqual(validatePlugins.validateRepo(execRoot).errors, []);
  assert.deepEqual(validatePlugins.KNOWN_RESERVED_COLLISIONS, ['exec']);
});

test('validate-plugins: README mismatch and missing markers fail', (t) => {
  const wrongDesc = makePlugins(['alpha']);
  const rootDir = writeFixture(t, { plugins: wrongDesc });
  const readmePath = path.join(rootDir, 'README.md');
  fs.writeFileSync(
    readmePath,
    fs.readFileSync(readmePath, 'utf8').replace('desc of alpha', 'wrong description'),
  );
  assert.ok(
    validatePlugins.validateRepo(rootDir).errors.some((e) => e.includes('README.md')),
  );

  const missingMarkerRoot = writeFixture(t, {
    readme: '# No markers here\n',
  });
  assert.ok(
    validatePlugins
      .validateRepo(missingMarkerRoot)
      .errors.some((e) => e.includes('README.md')),
  );
});

test('validate-plugins: buildExpectedSection format and localeCompare sorting', () => {
  const section = updateReadme.buildExpectedSection({
    beta: { desc: '乙' },
    alpha: { desc: '甲' },
  });
  assert.equal(
    section,
    '## 可用插件列表\n- `alpha` - 甲  \n- `beta` - 乙  \n\n',
  );
});

test('validate-plugins: bad catalog schema and invalid keys fail', async (t) => {
  const badPluginsCases = [
    ['non-object top level array', []],
    ['null entry', { alpha: null }],
    ['array entry', { alpha: [] }],
    ['extra property', { alpha: { ...makePlugins(['alpha']).alpha, extra: true } }],
    ['missing desc', { alpha: { url: canonicalUrl('alpha') } }],
    ['empty desc', { alpha: { url: canonicalUrl('alpha'), desc: '' } }],
    ['non-string desc', { alpha: { url: canonicalUrl('alpha'), desc: 123 } }],
    ['empty key', { '': { url: canonicalUrl(''), desc: 'x' } }],
    ['key with slash', { 'a/b': { url: canonicalUrl('a/b'), desc: 'x' } }],
    ['key with whitespace', { 'a b': { url: canonicalUrl('a b'), desc: 'x' } }],
  ];

  for (const [name, plugins] of badPluginsCases) {
    await t.test(name, (t) => {
      const rootDir = writeFixture(t, { plugins });
      assert.ok(validatePlugins.validateRepo(rootDir).errors.length > 0);
    });
  }
});

test('validate-plugins: CLI prints all errors and exits non-zero on failure', (t) => {
  const plugins = makePlugins(['alpha', 'ping']);
  plugins.alpha.url = 'https://example.com/wrong.ts';
  const rootDir = writeFixture(t, {
    plugins,
    dirs: ['rogueDir'],
  });

  const failed = spawnSync(
    process.execPath,
    [path.join(SCRIPTS_DIR, 'validate-plugins.cjs'), rootDir],
    { encoding: 'utf8', cwd: rootDir },
  );
  assert.equal(failed.status, 1);
  const output = failed.stdout + failed.stderr;
  assert.match(output, /url/);
  assert.match(output, /ping/);
  assert.match(output, /rogueDir/);

  const validRoot = writeFixture(t, {});
  const passed = spawnSync(
    process.execPath,
    [path.join(SCRIPTS_DIR, 'validate-plugins.cjs'), validRoot],
    { encoding: 'utf8', cwd: validRoot },
  );
  assert.equal(passed.status, 0, passed.stderr);
});

test('check-plugin-arch: allowlisted @utils and literal module forms pass', (t) => {
  const rootDir = writeFixture(t, {
    sources: {
      alpha: [
        'import { Plugin } from "@utils/pluginBase";',
        'import "@utils/htmlEscape";',
        'import type { T } from "@utils/lowdbStore";',
        'export { x } from "@utils/pluginManager";',
        'const p = require("path");',
        'async function lazy() {',
        '  const mod = await import("@utils/conversation");',
        '  const dyn = await import(process.env.PKG_NAME);',
        '  return [mod, dyn, require("@utils/lowdbStore")];',
        '}',
        'export default new Plugin();',
        'void lazy; void p;',
      ].join('\n'),
    },
  });

  assert.deepEqual(checkPluginArch.validateRepo(rootDir).errors, []);
});

test('check-plugin-arch: unknown @utils fails across import/export/require/dynamic forms', async (t) => {
  const snippets = [
    'import { x } from "@utils/brandNewUtil";\nexport default {};',
    'import "@utils/brandNewUtil";\nexport default {};',
    'export { x } from "@utils/brandNewUtil";\nexport default {};',
    'import type { X } from "@utils/brandNewUtil";\nexport default {};',
    'const x = require("@utils/brandNewUtil");\nexport default {};',
    'const p = import("@utils/brandNewUtil");\nexport default {};',
  ];

  for (let i = 0; i < snippets.length; i++) {
    await t.test(`form ${i + 1}`, (t) => {
      const rootDir = writeFixture(t, {
        sources: { alpha: snippets[i] },
      });
      const { errors } = checkPluginArch.validateRepo(rootDir);
      assert.ok(errors.some((e) => e.includes('@utils/brandNewUtil')));
    });
  }
});

test('check-plugin-arch: lazy require inside functions is scanned, comments/strings are ignored', (t) => {
  const badLazy = writeFixture(t, {
    sources: {
      alpha: [
        'function loadLazy() {',
        '  return require( /* comment */ "./siblingLazy" );',
        '}',
        'export default { loadLazy };',
      ].join('\n'),
    },
  });
  const lazyResult = checkPluginArch.validateRepo(badLazy);
  assert.ok(lazyResult.errors.some((e) => e.includes('./siblingLazy')));

  const ignoredText = writeFixture(t, {
    sources: {
      alpha: [
        '// require("@utils/fakeFromComment");',
        '/* import bad from "@mtcute/core"; export default {}; */',
        'const s = "require(\'./notReal\')" + \'import("@utils/fake")\';',
        'const pkg = "@utils/notStaticallyNamed";',
        'const load = (name) => import(name);',
        'const loadConcat = () => require("./" + "concatenated");',
        'export default { s, load, loadConcat };',
      ].join('\n'),
    },
  });
  assert.deepEqual(checkPluginArch.validateRepo(ignoredText).errors, []);

  const badLazyUtils = writeFixture(t, {
    sources: {
      alpha:
        'async function load() { return require("@utils/lazyUnknownUtil"); }\nexport default { load };\n',
    },
  });
  assert.ok(
    checkPluginArch
      .validateRepo(badLazyUtils)
      .errors.some((e) => e.includes('@utils/lazyUnknownUtil')),
  );
});

test('check-plugin-arch: quotes/backticks inside regexes and nested templates do not hide later imports', (t) => {
  const rootDir = writeFixture(t, {
    sources: {
      alpha: [
        "const re = /(https?:\\/\\/[^\\s\"'>]+\\.(?:mp4|webm))/i;",
        "const tpl = `outer \"quoted\" ${`inner \\`tick\\` ${re.test('x')}`} tail`;",
        'void tpl;',
        'const lazy = () => require("./afterTrickyLiterals");',
        'export default { lazy };',
      ].join('\n'),
    },
  });

  const { errors } = checkPluginArch.validateRepo(rootDir);
  assert.ok(errors.some((e) => e.includes('./afterTrickyLiterals')));
  assert.ok(!errors.some((e) => e.includes('export default')));
});

test('check-plugin-arch: relative/absolute imports fail except quote runtime asset', async (t) => {
  await t.test('quote relative require allowed for quote', (t) => {
    const rootDir = writeFixture(t, {
      plugins: makePlugins(['quote']),
      sources: {
        quote: 'const gen = require("./quote/generate");\nexport default { gen };\n',
      },
    });
    assert.deepEqual(checkPluginArch.validateRepo(rootDir).errors, []);
  });

  await t.test('quote exception does not apply to other plugins', (t) => {
    const rootDir = writeFixture(t, {
      sources: { alpha: 'require("./quote/generate");\nexport default {};\n' },
    });
    assert.ok(
      checkPluginArch.validateRepo(rootDir).errors.some((e) =>
        e.includes('./quote/generate'),
      ),
    );
  });

  for (const specifier of ['./helper', '../shared/helper', '/abs/module']) {
    await t.test(`forbidden specifier ${specifier}`, (t) => {
      const rootDir = writeFixture(t, {
        sources: { alpha: `import "./side";\nrequire("${specifier}");\nexport default {};\n` },
      });
      const { errors } = checkPluginArch.validateRepo(rootDir);
      assert.ok(errors.some((e) => e.includes(specifier)));
      assert.ok(errors.some((e) => e.includes('./side')));
    });
  }
});

test('check-plugin-arch: classic rejects @mtcute/*, telegram and telegram/*', async (t) => {
  for (const specifier of ['@mtcute/core', '@mtcute/dispatcher', 'telegram', 'telegram/tl']) {
    await t.test(specifier, (t) => {
      const rootDir = writeFixture(t, {
        sources: { alpha: `import type { T } from "${specifier}";\nexport default {};\n` },
      });
      const { errors } = checkPluginArch.validateRepo(rootDir);
      assert.ok(errors.some((e) => e.includes(specifier)));
    });
  }

  const classicOk = writeFixture(t, {
    sources: {
      alpha: 'import { Api } from "teleproto";\nimport x from "telegramify-markdown";\nexport default {};\n',
    },
  });
  assert.deepEqual(checkPluginArch.validateRepo(classicOk).errors, []);
});

test('check-plugin-arch: next meta rejects teleproto/* and allows @mtcute/* and next @utils', async (t) => {
  await t.test('teleproto exact and subpath rejected in next', async (t) => {
    for (const specifier of ['teleproto', 'teleproto/client']) {
      const rootDir = writeFixture(t, {
        meta: NEXT_META,
        plugins: makePlugins(['alpha'], NEXT_META.repo),
        sources: { alpha: `require("${specifier}");\nexport default {};\n` },
      });
      assert.ok(
        checkPluginArch.validateRepo(rootDir).errors.some((e) =>
          e.includes(specifier),
        ),
      );
    }
  });

  const nextOk = writeFixture(t, {
    meta: NEXT_META,
    plugins: makePlugins(['alpha'], NEXT_META.repo),
    sources: {
      alpha: [
        'import { MessageContext } from "@mtcute/dispatcher";',
        'import { logger } from "@utils/logger";',
        'import { getErrorMessage } from "@utils/errorHelpers";',
        'export default function p(ctx: MessageContext) { logger.info(getErrorMessage(ctx)); }',
      ].join('\n'),
    },
  });
  assert.deepEqual(checkPluginArch.validateRepo(nextOk).errors, []);

  const nextOnlyUtilsInClassic = writeFixture(t, {
    sources: { alpha: 'import { logger } from "@utils/logger";\nexport default {};\n' },
  });
  assert.ok(
    checkPluginArch.validateRepo(nextOnlyUtilsInClassic).errors.some((e) =>
      e.includes('@utils/logger'),
    ),
  );
});

test('check-plugin-arch: missing export default fails, masked text does not count', async (t) => {
  await t.test('no export default', (t) => {
    const rootDir = writeFixture(t, {
      sources: { alpha: 'const value = 1;\nexport const named = value;\n' },
    });
    assert.ok(
      checkPluginArch.validateRepo(rootDir).errors.some((e) =>
        e.includes('export default'),
      ),
    );
  });

  await t.test('export default only in comment or string', (t) => {
    const rootDir = writeFixture(t, {
      sources: {
        alpha: '// export default {}\nconst s = "export default {}";\nvoid s;\n',
      },
    });
    assert.ok(
      checkPluginArch.validateRepo(rootDir).errors.some((e) =>
        e.includes('export default'),
      ),
    );
  });

  await t.test('comment between export and default still matches', (t) => {
    const rootDir = writeFixture(t, {
      sources: { alpha: 'export /* inline */ default class Demo {}\n' },
    });
    assert.deepEqual(checkPluginArch.validateRepo(rootDir).errors, []);
  });
});

test('check-plugin-arch: scans only <key>/<key>.ts catalog files, never sibling or unlisted files', (t) => {
  const violatingSource = [
    'import "@mtcute/core";',
    'require("../outside");',
    'require("@utils/notAllowedAnywhere");',
  ].join('\n');
  const rootDir = writeFixture(t, {
    plugins: makePlugins(['alpha']),
    files: {
      'outdated/legacy/legacy.ts': violatingSource,
      'sanitizeFileName/helper.ts': violatingSource,
      'codeInterceptor/codeInterceptor.ts': violatingSource,
      'scripts/tool.ts': violatingSource,
      'rogue/rogue.ts': violatingSource,
      'alpha/sibling.ts': violatingSource,
    },
  });

  assert.deepEqual(checkPluginArch.validateRepo(rootDir).errors, []);
});

test('check-plugin-arch: CLI exits 0 for clean fixture and 1 for violations', (t) => {
  const cleanRoot = writeFixture(t, {});
  const cleanRun = spawnSync(
    process.execPath,
    [path.join(SCRIPTS_DIR, 'check-plugin-arch.cjs'), cleanRoot],
    { encoding: 'utf8', cwd: cleanRoot },
  );
  assert.equal(cleanRun.status, 0, cleanRun.stderr);

  const badRoot = writeFixture(t, {
    sources: { alpha: 'import "./other";\n' },
  });
  const badRun = spawnSync(
    process.execPath,
    [path.join(SCRIPTS_DIR, 'check-plugin-arch.cjs'), badRoot],
    { encoding: 'utf8', cwd: badRoot },
  );
  assert.equal(badRun.status, 1);
  assert.match(badRun.stdout + badRun.stderr, /single-file/);
});

test('update-readme: buildReadmeContent updates only marked section and is idempotent', () => {
  const pluginsData = {
    beta: { desc: 'B' },
    alpha: { desc: 'A' },
    gamma: null,
  };
  const expectedSection = updateReadme.buildExpectedSection(pluginsData);
  const updated = updateReadme.buildReadmeContent(BASE_README, pluginsData);

  assert.ok(updated.startsWith('# Fixture\n\nIntro text\n\n'));
  assert.ok(updated.endsWith('## 技术栈\n\n- TypeScript\n'));
  assert.ok(updated.includes(expectedSection));
  assert.equal(updateReadme.buildReadmeContent(updated, pluginsData), updated);
  assert.throws(
    () => updateReadme.buildReadmeContent('# Missing markers\n', pluginsData),
    /标记|marker/i,
  );
});

test('update-readme: exported main implements read-only --check and write modes', (t) => {
  quietConsole(t);
  const rootDir = writeFixture(t, {
    plugins: makePlugins(['alpha', 'beta']),
    readme: BASE_README,
  });
  const readmePath = path.join(rootDir, 'README.md');

  assert.equal(updateReadme.main(['--check'], rootDir), 1);
  assert.equal(fs.readFileSync(readmePath, 'utf8'), BASE_README);

  assert.equal(updateReadme.main([], rootDir), 0);
  const written = fs.readFileSync(readmePath, 'utf8');
  const pluginsData = JSON.parse(
    fs.readFileSync(path.join(rootDir, 'plugins.json'), 'utf8'),
  );
  assert.equal(written, updateReadme.buildReadmeContent(BASE_README, pluginsData));

  assert.equal(updateReadme.main(['--check'], rootDir), 0);
  assert.equal(updateReadme.main([], rootDir), 0);
  assert.equal(fs.readFileSync(readmePath, 'utf8'), written);
});

test('update-readme: CLI --check never writes and real mode syncs temp README', (t) => {
  const rootDir = writeFixture(t, {
    plugins: makePlugins(['alpha', 'beta']),
    readme: BASE_README,
  });
  const scriptPath = path.join(SCRIPTS_DIR, 'update-readme.js');
  const readmePath = path.join(rootDir, 'README.md');

  const checkBefore = spawnSync(process.execPath, [scriptPath, '--check', rootDir], {
    encoding: 'utf8',
    cwd: rootDir,
  });
  assert.equal(checkBefore.status, 1);
  assert.equal(fs.readFileSync(readmePath, 'utf8'), BASE_README);

  const writeRun = spawnSync(process.execPath, [scriptPath, rootDir], {
    encoding: 'utf8',
    cwd: rootDir,
  });
  assert.equal(writeRun.status, 0, writeRun.stderr);
  assert.match(writeRun.stdout, /2/);
  const synced = fs.readFileSync(readmePath, 'utf8');

  const checkAfter = spawnSync(process.execPath, [scriptPath, '--check', rootDir], {
    encoding: 'utf8',
    cwd: rootDir,
  });
  assert.equal(checkAfter.status, 0, checkAfter.stderr);
  assert.equal(fs.readFileSync(readmePath, 'utf8'), synced);
});

test('current repository passes both validators and README sync check read-only', () => {
  assert.deepEqual(validatePlugins.validateRepo(REPO_ROOT).errors, []);
  assert.deepEqual(checkPluginArch.validateRepo(REPO_ROOT).errors, []);

  const readme = fs.readFileSync(path.join(REPO_ROOT, 'README.md'), 'utf8');
  const pluginsData = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, 'plugins.json'), 'utf8'),
  );
  assert.equal(updateReadme.buildReadmeContent(readme, pluginsData), readme);
});
