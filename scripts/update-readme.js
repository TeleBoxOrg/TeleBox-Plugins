'use strict';

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_ROOT_DIR = path.resolve(__dirname, '..');
const START_MARKER = '## 可用插件列表';
const END_MARKER = '## 技术栈';

function buildExpectedSection(pluginsData) {
  const pluginListMd = Object.keys(pluginsData)
    .map((name) => {
      const plugin = pluginsData[name] || {};
      const desc = plugin.desc || '';
      return { name, desc };
    })
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
    .map(({ name, desc }) => `- \`${name}\` - ${desc}  `)
    .join('\n');

  return `${START_MARKER}\n${pluginListMd}\n\n`;
}

function buildReadmeContent(readmeContent, pluginsData) {
  const startIndex = readmeContent.indexOf(START_MARKER);
  const endIndex = readmeContent.indexOf(END_MARKER);

  if (
    startIndex === -1 ||
    endIndex === -1 ||
    endIndex < startIndex + START_MARKER.length
  ) {
    throw new Error(`未找到插件列表标记（需要 ${START_MARKER} 和 ${END_MARKER}）`);
  }

  return (
    readmeContent.slice(0, startIndex) +
    buildExpectedSection(pluginsData) +
    readmeContent.slice(endIndex)
  );
}

function main(argv = process.argv.slice(2), defaultRootDir = DEFAULT_ROOT_DIR) {
  const checkOnly = argv.includes('--check');
  const positionalArgs = argv.filter((arg) => arg !== '--check');
  const rootDir = positionalArgs[0]
    ? path.resolve(positionalArgs[0])
    : path.resolve(defaultRootDir);

  try {
    const readmePath = path.join(rootDir, 'README.md');
    const pluginsData = JSON.parse(
      fs.readFileSync(path.join(rootDir, 'plugins.json'), 'utf8'),
    );
    const readmeContent = fs.readFileSync(readmePath, 'utf8');
    const nextContent = buildReadmeContent(readmeContent, pluginsData);
    const count = Object.keys(pluginsData).length;
    const changed = nextContent !== readmeContent;

    if (checkOnly) {
      if (changed) {
        console.error(
          `README.md 与 plugins.json 不同步（共 ${count} 个插件）；请运行 node scripts/update-readme.js`,
        );
        return 1;
      }
      console.log(`✅ README.md 已是最新状态，共 ${count} 个插件`);
      return 0;
    }

    if (changed) {
      fs.writeFileSync(readmePath, nextContent, 'utf8');
    }
    console.log(`✅ 已更新 README.md，共 ${count} 个插件`);
    return 0;
  } catch (error) {
    console.error(`❌ README.md 更新失败: ${error.message}`);
    return 1;
  }
}

if (require.main === module) {
  process.exitCode = main();
}

module.exports = {
  DEFAULT_ROOT_DIR,
  START_MARKER,
  END_MARKER,
  buildExpectedSection,
  buildReadmeContent,
  main,
};
