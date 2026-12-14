const assert = require('node:assert/strict');
const { readFileSync, existsSync } = require('node:fs');
const { createHash } = require('node:crypto');
const path = require('node:path');
const asar = require('@electron/asar');
const { getCurrentFuseWire, FuseV1Options: fuse } = require('@electron/fuses');
const { NtExecutable, NtExecutableResource } = require('resedit');
const { fingerprintTree } = require('../src/main/runtime-integrity.cjs');

async function verifyRelease(executable) {
  const resources = path.join(path.dirname(executable), 'resources');
  const archive = path.join(resources, 'app.asar');
  const fileNames = asar.listPackage(archive).map(name => name.replaceAll('\\', '/'));
  assert.ok(fileNames.includes('/src/ui/author-trial.js'));
  assert.ok(!fileNames.some(name => /\/(?:windows-license|license-config|license|authorization)\.(?:cjs|json|html|js|css)$/i.test(name)));
  assert.ok(fileNames.includes('/src/mobile/android_bridge.pyc'));
  assert.ok(!fileNames.some(name => name.startsWith('/src/') && /\.(?:py|map)$/.test(name)));
  assert.ok(!fileNames.some(name => /(?:private.key|签名密钥|authorization\.dat|issuer\.py)/i.test(name)));
  assert.ok(!existsSync(path.join(resources, 'app')), 'Application must be loaded from its ASAR');
  for (const name of fileNames.filter(name => /^\/src\/.+\.[a-z]+$/.test(name))) {
    assert.ok(!asar.statFile(archive, path.normalize(name.slice(1))).unpacked, `Loose application file: ${name}`);
  }
  const digest = JSON.parse(asar.extractFile(archive, path.join('src', 'main', 'android-runtime.digest.json')));
  assert.equal(await fingerprintTree(path.join(resources, 'android-python')), digest);

  const wire = await getCurrentFuseWire(executable);
  for (const index of [fuse.RunAsNode, fuse.EnableNodeOptionsEnvironmentVariable, fuse.EnableNodeCliInspectArguments]) {
    assert.equal(wire[index], '0'.charCodeAt(0));
  }
  for (const index of [fuse.EnableEmbeddedAsarIntegrityValidation, fuse.OnlyLoadAppFromAsar]) {
    assert.equal(wire[index], '1'.charCodeAt(0));
  }
  const image = NtExecutable.from(readFileSync(executable));
  const entries = NtExecutableResource.from(image).entries;
  const integrity = entries.find(entry => entry.type === 'INTEGRITY' && entry.id === 'ELECTRONASAR');
  assert.ok(integrity, 'Missing executable ASAR hash');
  const recorded = JSON.parse(Buffer.from(integrity.bin)).find(entry => entry.file === 'resources\\app.asar');
  const expected = createHash('sha256').update(asar.getRawHeader(archive).headerString).digest('hex');
  assert.deepEqual(recorded, { file: 'resources\\app.asar', alg: 'SHA256', value: expected });
  console.log('Windows release fuses, ASAR seal, packaged code, and bundled Android runtime passed');
}

verifyRelease(path.resolve(process.argv[2])).catch(error => { console.error(error); process.exitCode = 1; });
