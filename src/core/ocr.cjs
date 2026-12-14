const path = require('node:path');
const { createWorker, PSM } = require('tesseract.js');
const { fail } = require('./privacy.cjs');

let worker, idle;
let queue = Promise.resolve();

async function release() {
  const closing = worker;
  worker = undefined;
  clearTimeout(idle);
  await closing?.terminate();
}

async function start() {
  const langPath = path.dirname(require.resolve('@tesseract.js-data/chi_sim/4.0.0_best_int/chi_sim.traineddata.gz'));
  let rejectWorker;
  const failed = new Promise((resolve, reject) => { rejectWorker = reject; });
  const engine = await Promise.race([createWorker('chi_sim', 1, {
    langPath, cacheMethod: 'none',
    workerPath: require.resolve('tesseract.js/src/worker-script/node/index.js'),
    corePath: path.dirname(require.resolve('tesseract.js-core/package.json')),
    errorHandler: rejectWorker
  }), failed]);
  const thread = engine.worker;
  thread.on('error',() => { if (worker === engine) worker = undefined; });
  thread.once('exit',() => { if (worker === engine) worker = undefined; });
  return engine;
}

async function recognizeImage(engine,png,mode) {
  const thread = engine.worker;
  let onError, onExit;
  const failed = new Promise((resolve,reject) => {
    onError = reject;
    onExit = () => reject(new Error('OCR worker exited while reading an image'));
    thread.once('error',onError);
    thread.once('exit',onExit);
  });
  try {
    return await Promise.race([(async () => {
      await engine.setParameters({ tessedit_pageseg_mode:mode, preserve_interword_spaces:'1' });
      return engine.recognize(png);
    })(),failed]);
  } finally {
    thread.off('error',onError);
    thread.off('exit',onExit);
  }
}

async function read(png,mode) {
  clearTimeout(idle);
  let result;
  try {
    worker ??= await start();
    worker.worker.ref();
    result = await recognizeImage(worker,png,mode);
  } catch (error) {
    await release().catch(() => {});
    throw error;
  }
  worker.worker.unref();
  idle = setTimeout(() => release().catch(() => {}),60_000);
  idle.unref();
  const text = result.data.text.trim().replace(/([\p{Script=Han}])[ \t]+(?=[\p{Script=Han}])/gu, '$1');
  if (!text) fail('未能在图片中识别文字');
  return { text, confidence: Math.round(result.data.confidence) };
}

function recognize(png,{ mode = PSM.SPARSE_TEXT } = {}) {
  const result = queue.then(() => read(png,mode));
  queue = result.catch(() => {});
  return result;
}

module.exports = { recognize };
