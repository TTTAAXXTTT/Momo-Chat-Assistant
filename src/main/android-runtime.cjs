const { execFile, spawn } = require('node:child_process');
const { existsSync, readdirSync, readFileSync } = require('node:fs');
const { fingerprintTree } = require('./runtime-integrity.cjs');
const path = require('node:path');
const { UserError, fail } = require('../core/privacy.cjs');

function childEnvironment(packaged) {
  const env = { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONDONTWRITEBYTECODE: '1' };
  for (const key of Object.keys(env)) {
    if (/^(?:LIAORAN_API_KEY|XINGLIAO_API_KEY|ARK_API_KEY)$/i.test(key) ||
        (packaged && /^(?:PYTHON|ADBUTILS_ADB_PATH$)/i.test(key))) delete env[key];
  }
  if (!packaged && process.env.LIAORAN_ANDROID_PYTHONPATH) env.PYTHONPATH = process.env.LIAORAN_ANDROID_PYTHONPATH;
  return env;
}

function binary(file,args,env,{input,timeout = 18000,maxBuffer = 1024*1024} = {}) {
  return new Promise((resolve,reject) => {
    const child = execFile(file,args,{windowsHide:true,timeout,encoding:'utf8',maxBuffer,env},
      (error,stdout) => error ? reject(error) : resolve(stdout));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

function bridgeProcess(python, launch, env) {
  let worker, active, idle, closed = false;
  let queue = Promise.resolve();

  function dispose(process,error) {
    if (!process || worker !== process) return;
    worker = undefined;
    clearTimeout(idle);
    const request = active;
    active = undefined;
    if (request) {
      clearTimeout(request.timer);
      request.reject(error);
      process.kill();
    } else {
      process.stdin.end();
    }
  }

  function reference(process,method) {
    for (const handle of [process,process.stdin,process.stdout]) handle[method]?.();
  }

  function start() {
    const process = spawn(python, launch.args, {
      windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'], env, ...(launch.cwd && { cwd: launch.cwd })
    });
    const disconnect = () => dispose(process,new Error('Android bridge disconnected'));
    process.on('error',disconnect);
    process.on('exit',disconnect);
    process.stdin.on('error',disconnect);
    process.stdout.on('error',disconnect);
    process.stdout.setEncoding('utf8');
    process.stdout.on('data',chunk => {
      if (worker !== process) return;
      const request = active;
      if (!request || (request.bytes += Buffer.byteLength(chunk)) > request.maxBuffer) {
        dispose(process,new Error('Android bridge reply exceeded its limit'));
        return;
      }
      const eol = chunk.indexOf('\n');
      if (eol < 0) {
        request.parts.push(chunk);
        return;
      }
      let reply;
      try {
        if (eol !== chunk.length-1) throw new Error('More than one Android bridge reply');
        request.parts.push(chunk.slice(0,eol));
        reply = JSON.parse(request.parts.join(''));
        if (typeof reply?.ok !== 'boolean') throw new Error('Malformed Android bridge reply');
      } catch (error) {
        dispose(process,error);
        return;
      }
      clearTimeout(request.timer);
      active = undefined;
      idle = setTimeout(() => dispose(process),60_000);
      idle.unref();
      reference(process,'unref');
      request.resolve(reply);
    });
    if (launch.startup) process.stdin.write(launch.startup);
    return process;
  }

  function exchange(input,{timeout,maxBuffer}) {
    return new Promise((resolve,reject) => {
      if (closed) throw new Error('Android bridge closed');
      const payload = JSON.stringify(input);
      if (Buffer.byteLength(payload) > 65536) throw new Error('Android bridge request exceeded its limit');
      clearTimeout(idle);
      const process = worker ??= start();
      reference(process,'ref');
      const timer = setTimeout(() => dispose(process,new Error('Android bridge timed out')),timeout);
      active = {timer,maxBuffer,bytes:0,parts:[],resolve,reject};
      process.stdin.write(payload+'\n');
    });
  }

  return {
    request(input,limits) {
      const response = queue.then(() => exchange(input,limits));
      queue = response.catch(() => {});
      return response;
    },
    close() {
      closed = true;
      dispose(worker,new Error('Android bridge closed'));
    }
  };
}

function compiledBridge() {
  const directory = path.join(__dirname, '../mobile');
  const files = readdirSync(directory).filter(name => name.endsWith('.pyc')).sort();
  const modules = files.map(name => [name.slice(0, -4), readFileSync(path.join(directory, name)).toString('base64')]);
  const code = `import base64, json, marshal, sys
from importlib.util import MAGIC_NUMBER
from types import ModuleType
for name, encoded in json.loads(sys.stdin.buffer.readline(1048576)):
    data = base64.b64decode(encoded, validate=True)
    if data[:4] != MAGIC_NUMBER:
        raise RuntimeError("Incompatible Android bridge")
    module = ModuleType(name)
    module.__file__ = "<bridge/" + name + ">"
    sys.modules[name] = module
    exec(marshal.loads(data[16:]), module.__dict__)
sys.modules["android_bridge"].serve()`;
  return { args: ['-I', '-B', '-X', 'utf8', '-c', code], startup: JSON.stringify(modules) + '\n' };
}

function androidRuntime(resources = process.resourcesPath, { packaged = false } = {}) {
  const bundled = resources && path.join(resources, 'android-python');
  const local = path.join(__dirname, '../../vendor/android-python');
  const directory = packaged || (bundled && existsSync(path.join(bundled, 'python.exe'))) ? bundled : local;
  const adbPath = path.join('deps', 'adbutils', 'binaries', 'adb.exe');
  const python = packaged ? path.join(directory, 'python.exe') :
    process.env.LIAORAN_ANDROID_PYTHON || (directory === bundled ? path.join(bundled, 'python.exe') : (existsSync(path.join(local, 'python.exe')) ? path.join(local, 'python.exe') : 'python'));
  const adb = packaged ? path.join(directory, adbPath) :
    process.env.LIAORAN_ANDROID_ADB || (directory === bundled ? path.join(bundled, adbPath) : (existsSync(path.join(local, adbPath)) ? path.join(local, adbPath) : 'adb'));
  const env = childEnvironment(packaged);
  const launch = packaged ? { ...compiledBridge(), cwd: directory } :
    { args: ['-B', path.join(__dirname, '../mobile/android_bridge.py'), '--serve'] };
  const worker = bridgeProcess(python, launch, env);
  let integrity;
  async function verifyRuntime() {
    if (!packaged) return;
    integrity ??= fingerprintTree(directory).then(actual => actual === require('./android-runtime.digest.json')).catch(() => false);
    if (!await integrity) fail('附带的安卓运行时校验失败，请重新安装官方版本。');
  }
  async function list() {
    await verifyRuntime();
    let text;
    try { text = await binary(adb,['devices','-l'],env); }
    catch { fail('无法启动 Android 调试工具。请检查附带运行时或 ADB。'); }
    return text.split(/\r?\n/).flatMap(line => {
      const match = line.match(/^([^\s]+)\s+(device|offline|unauthorized)(?:\s|$)/);
      return match ? [{id:match[1],status:match[2]}] : [];
    });
  }
  async function reverse(device,port,remove = false) {
    const endpoint = 'tcp:' + port;
    const args = remove ? ['reverse','--remove',endpoint] : ['reverse','--no-rebind',endpoint,endpoint];
    if (!remove) await verifyRuntime();
    try { await binary(adb,['-s',device,...args],env); }
    catch { if (!remove) fail('无法在此 Android 设备建立本地会话转发。'); }
  }
  async function install(device,apk) {
    await verifyRuntime();
    if (!existsSync(apk)) fail('当前构建缺少安卓回环测试应用。');
    try {
      const output = await binary(adb,['-s',device,'install','--no-incremental','-r',apk],env,{timeout:35000});
      if (!/^Success\s*$/m.test(output)) fail('安卓回环测试应用安装失败。');
    } catch { fail('安卓回环测试应用安装失败，请检查手机上的授权提示。'); }
  }
  async function bridge(input) {
    await verifyRuntime();
    let output;
    const sends = input.op === 'send' || (input.op === 'momo' && ['send','historySend','nearbyGreet'].includes(input.action));
    const bulk = input.op === 'momo' && ['directory','history','watchDirectory','openWatched'].includes(input.action);
    try { output = await worker.request(input,{timeout:bulk ? 100000 : 35000,maxBuffer:bulk ? 4*1024*1024 : 1024*1024}); }
    catch (failure) {
      if (failure instanceof UserError) throw failure;
      const error = new UserError(sends ? '手机操作未返回可校验的发送回执。' : '安卓控件读取失败或设备未响应。');
      error.code = 'android_bridge_timeout';
      error.uncertain = sends;
      throw error;
    }
    if (output.ok === true) return output;
    const error = new UserError(typeof output.error?.message === 'string' ?
      output.error.message.slice(0,240) : '安卓控件操作失败。');
    error.code = output.error?.code;
    error.uncertain = output.error?.uncertain === true;
    throw error;
  }
  return {list,reverse,install,bridge,close:worker.close};
}

module.exports = {androidRuntime};
