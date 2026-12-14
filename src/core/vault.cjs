const { createCipheriv, createDecipheriv, randomBytes } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const MAGIC = Buffer.from('LRA1');
function atomicWrite(file, bytes) {
  const temporary = file + '.' + randomBytes(8).toString('hex') + '.tmp';
  try {
    const descriptor = fs.openSync(temporary, 'wx', 0o600);
    try {
      fs.writeFileSync(descriptor, bytes);
      fs.fsyncSync(descriptor);
    } finally {
      fs.closeSync(descriptor);
    }
    fs.renameSync(temporary, file);
  } finally {
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
}

function seal(key, plaintext) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(MAGIC);
  const data = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([MAGIC, iv, cipher.getAuthTag(), data]);
}

function open(key, sealed) {
  if (!sealed.subarray(0, 4).equals(MAGIC) || sealed.length < 33) throw new Error('加密数据格式无效');
  const cipher = createDecipheriv('aes-256-gcm', key, sealed.subarray(4, 16));
  cipher.setAAD(MAGIC);
  cipher.setAuthTag(sealed.subarray(16, 32));
  return Buffer.concat([cipher.update(sealed.subarray(32)), cipher.final()]);
}

function diskVault(directory, safeStorage) {
  if (!safeStorage.isEncryptionAvailable()) throw new Error('无法访问系统加密服务');
  fs.mkdirSync(directory, { recursive: true });
  const snapshot = path.join(directory, 'liaoran.vault');
  const keyFile = path.join(directory, 'liaoran.key');
  if (!fs.existsSync(keyFile)) {
    if (fs.existsSync(snapshot)) throw new Error('缺少此数据库的 Windows 加密密钥');
    atomicWrite(keyFile, safeStorage.encryptString(randomBytes(32).toString('base64')));
  }
  const key = Buffer.from(safeStorage.decryptString(fs.readFileSync(keyFile)), 'base64');
  if (key.length !== 32) throw new Error('无法解锁本地数据');
  return {
    read: () => fs.existsSync(snapshot) ? open(key, fs.readFileSync(snapshot)) : null,
    write: (bytes) => atomicWrite(snapshot, seal(key, bytes))
  };
}

module.exports = { diskVault, seal, open };
