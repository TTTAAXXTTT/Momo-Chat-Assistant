const { execFileSync, spawnSync } = require('node:child_process');
const { cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } = require('node:fs/promises');
const path = require('node:path');
const { transform } = require('esbuild');
const { fingerprintTree, excludeBuildFile } = require('../src/main/runtime-integrity.cjs');

const root = path.resolve(__dirname, '..');
const vendor = path.join(root, 'vendor/android-python');
const pkg = require('../package.json');

async function copyApplication(source, destination) {
  await mkdir(destination, { recursive: true });
  for (const entry of await readdir(source, { withFileTypes: true })) {
    if (excludeBuildFile(entry.name) || /\.(?:map|py)$/.test(entry.name) || entry.name === 'fixture') continue;
    const input = path.join(source, entry.name);
    const output = path.join(destination, entry.name);
    if (entry.isDirectory()) await copyApplication(input, output);
    else if (/\.(?:cjs|js)$/.test(entry.name)) {
      const code = (await transform(await readFile(input, 'utf8'), {
        minify: true, sourcemap: false, charset: 'utf8', legalComments: 'inline', target: 'es2024'
      })).code;
      await writeFile(output, code);
    } else await cp(input, output);
  }
}

async function compileBridge(destination) {
  const sources = path.join(root, 'src/mobile');
  const scripts = (await readdir(sources)).filter(name => name.endsWith('.py')).sort();
  const compiler = [
    'import pathlib, py_compile, sys',
    'root, dest = map(pathlib.Path, sys.argv[1:3])',
    'for name in sys.argv[3:]:',
    '    py_compile.compile(str(root / name), str(dest / (name + "c")), "bridge/" + name, doraise=True)'
  ].join('\n');
  execFileSync(path.join(vendor, 'python.exe'), ['-I', '-B', '-X', 'utf8', '-c', compiler,
    sources, destination, ...scripts], { windowsHide: true, stdio: 'inherit' });
}

async function main() {
  const prefix = path.join(root, '.release-');
  const stage = await mkdtemp(prefix);
  try {
    const source = path.join(stage, 'src');
    await copyApplication(path.join(root, 'src'), source);
    await compileBridge(path.join(source, 'mobile'));
    const digest = await fingerprintTree(vendor, name => excludeBuildFile(name) || /^(liaoran|xingliao)\.key$/.test(name));
    await writeFile(path.join(source, 'main/android-runtime.digest.json'), JSON.stringify(digest));
    const config = path.join(stage, 'builder.json');
    await writeFile(config, JSON.stringify({ ...pkg.build,
      files: [{ from: source, to: 'src', filter: ['**/*'] }, 'package.json']
    }));
    const cli = require.resolve('electron-builder/cli.js');
    const result = spawnSync(process.execPath, [cli, '--config', config, '--win', 'nsis', '--x64', '--publish', 'never',
      ...process.argv.slice(2)], { cwd: root, stdio: 'inherit', windowsHide: true });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
  } finally {
    if (stage.startsWith(prefix) && path.dirname(stage) === root) await rm(stage, { recursive: true, force: true });
  }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
