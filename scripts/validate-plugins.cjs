'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  START_MARKER,
  END_MARKER,
  buildExpectedSection,
} = require('./update-readme.js');

const DEFAULT_ROOT_DIR = path.resolve(__dirname, '..');

const RESERVED_CORE_PLUGINS = Object.freeze([
  'agent',
  'alias',
  'bf',
  'debug',
  'exec',
  'help',
  'kitt',
  'leech',
  'loglevel',
  'memory',
  'panel',
  'ping',
  'prefix',
  're',
  'reload',
  'sendLog',
  'sudo',
  'sure',
  'switch',
  'tpm',
  'update',
]);

// Pending product decision: `exec` collides with a core built-in plugin in both
// editions. Remove `exec` from plugins.json and from this allowlist together.
const KNOWN_RESERVED_COLLISIONS = Object.freeze(['exec']);

const BASE_UNLISTED_DIRS = Object.freeze([
  'scripts',
  'docs',
  'outdated',
  'sanitizeFileName',
]);

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isFile(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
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

  if (!isPlainObject(meta) || typeof meta.repo !== 'string' || meta.repo === '') {
    errors.push('scripts/repo-meta.json must be an object with a non-empty repo string');
    return { errors };
  }

  const extraUnlistedDirs = Array.isArray(meta.extraUnlistedDirs)
    ? meta.extraUnlistedDirs.filter((name) => typeof name === 'string')
    : [];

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

  const keys = Object.keys(pluginsData);
  const catalogKeys = new Set(keys);
  const reservedNames = new Set(RESERVED_CORE_PLUGINS);
  const knownCollisions = new Set(KNOWN_RESERVED_COLLISIONS);

  for (const key of keys) {
    const entry = pluginsData[key];
    const label = key === '' ? '<empty>' : key;

    if (key.length === 0) {
      errors.push('Catalog key must not be empty');
    }
    if (key.includes('/')) {
      errors.push(`Catalog key "${label}" must not contain "/"`);
    }
    if (/\s/.test(key)) {
      errors.push(`Catalog key "${label}" must not contain whitespace`);
    }

    if (!isPlainObject(entry)) {
      errors.push(`Catalog entry "${label}" must be a plain object with keys url and desc`);
    } else {
      const entryKeys = Object.keys(entry).sort();
      if (
        entryKeys.length !== 2 ||
        entryKeys[0] !== 'desc' ||
        entryKeys[1] !== 'url'
      ) {
        errors.push(`Catalog entry "${label}" must have exactly the keys url and desc`);
      }

      if (typeof entry.desc !== 'string' || entry.desc.length === 0) {
        errors.push(`Catalog entry "${label}" desc must be a non-empty string`);
      }

      const expectedUrl = `https://github.com/TeleBoxOrg/${meta.repo}/blob/main/${key}/${key}.ts?raw=true`;
      if (entry.url !== expectedUrl) {
        errors.push(`Catalog entry "${label}" url must equal ${expectedUrl}`);
      }
    }

    const sourcePath = path.join(resolvedRoot, key, `${key}.ts`);
    if (!isFile(sourcePath)) {
      errors.push(`Catalog plugin source file missing: ${key}/${key}.ts`);
    }

    if (reservedNames.has(key) && !knownCollisions.has(key)) {
      errors.push(`Catalog key "${label}" collides with a reserved core plugin name`);
    }
  }

  const allowedUnlistedDirs = new Set([
    ...BASE_UNLISTED_DIRS,
    ...extraUnlistedDirs,
  ]);
  try {
    for (const dirent of fs.readdirSync(resolvedRoot, { withFileTypes: true })) {
      if (!dirent.isDirectory()) continue;
      const dirName = dirent.name;
      if (dirName.startsWith('.')) continue;
      if (allowedUnlistedDirs.has(dirName)) continue;
      if (!catalogKeys.has(dirName)) {
        errors.push(`Unknown unlisted top-level directory: ${dirName}`);
      }
    }
  } catch (error) {
    errors.push(`Failed to list top-level directories: ${error.message}`);
  }

  let readmeContent;
  try {
    readmeContent = fs.readFileSync(path.join(resolvedRoot, 'README.md'), 'utf8');
  } catch (error) {
    errors.push(`Failed to read README.md: ${error.message}`);
  }

  if (readmeContent !== undefined) {
    const startIndex = readmeContent.indexOf(START_MARKER);
    const endIndex = readmeContent.indexOf(END_MARKER);
    if (
      startIndex === -1 ||
      endIndex === -1 ||
      endIndex < startIndex + START_MARKER.length
    ) {
      errors.push(`README.md must contain ${START_MARKER} before ${END_MARKER}`);
    } else {
      const actualSection = readmeContent.slice(startIndex, endIndex);
      if (actualSection !== buildExpectedSection(pluginsData)) {
        errors.push('README.md plugin list section is out of sync with plugins.json');
      }
    }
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
    console.error(`Plugin catalog validation failed with ${errors.length} error(s).`);
    return 1;
  }

  console.log('Plugin catalog validation passed.');
  return 0;
}

if (require.main === module) {
  process.exitCode = main();
}

module.exports = {
  DEFAULT_ROOT_DIR,
  RESERVED_CORE_PLUGINS,
  KNOWN_RESERVED_COLLISIONS,
  START_MARKER,
  END_MARKER,
  buildExpectedSection,
  isPlainObject,
  validateRepo,
  main,
};
