const { createHash } = require('node:crypto');
const { readdir, readFile } = require('node:fs/promises');
const path = require('node:path');

function excludeBuildFile(name) {
  return name === '__pycache__' || /^\.env(?:\.|$)/.test(name) || /\.(?:pyc|pyo|log|db|sqlite|sqlite3|vault)$/.test(name);
}

async function fingerprintTree(directory, exclude = () => false) {
  const tree = createHash('sha256');
  async function visit(relative) {
    const items = await readdir(path.join(directory, relative), { withFileTypes: true });
    items.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    for (const item of items) {
      if (exclude(item.name)) continue;
      const filename = path.posix.join(relative, item.name);
      if (item.isDirectory()) await visit(filename);
      else if (item.isFile()) {
        const digest = createHash('sha256').update(await readFile(path.join(directory, filename))).digest('hex');
        tree.update(filename + '\0' + digest + '\n');
      } else throw new Error('Invalid Android runtime entry');
    }
  }
  await visit('');
  return tree.digest('hex');
}

module.exports = { fingerprintTree, excludeBuildFile };
