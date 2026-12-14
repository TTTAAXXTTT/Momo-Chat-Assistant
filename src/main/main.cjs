const { app, BrowserWindow, clipboard, dialog, ipcMain, nativeImage, safeStorage, session, shell, net } = require('electron');
const fs = require('node:fs/promises');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { Store } = require('../core/store.cjs');
const { ModelRouter, publicConfig, validateConfig } = require('../core/model.cjs');
const { Dialogue } = require('../core/engine.cjs');
const { diskVault } = require('../core/vault.cjs');
const { UserError, clean, fail } = require('../core/privacy.cjs');
const { MobileConsole } = require('./mobile-console.cjs');
const { androidRuntime } = require('./android-runtime.cjs');
app.setName('聊然陌陌');
const testMode = !app.isPackaged && process.env.LIAORAN_TEST_MODE === '1';
if (app.isPackaged) {
  for (const name of ['remote-debugging-port', 'remote-debugging-pipe']) app.commandLine.removeSwitch(name);
}
const testData = testMode && process.env.LIAORAN_TEST_USER_DATA;
if (testData) app.setPath('userData', path.resolve(testData));
if (!testData && !app.requestSingleInstanceLock()) app.exit(0);
const page = path.join(__dirname, '../ui/index.html');
const authorQQ = '230154231';
let authorTrialShown = false;
let window;
let store;
let dialogue;
let mobile;
let closing = false;
let ocrBusy = false;

function present() {
  window = new BrowserWindow({
    width: 1480, height: 960, minWidth: 875, minHeight: 650, backgroundColor:'#f7f7fb',
    show: false, autoHideMenuBar: true, title: '聊然陌陌 · 聊天工作台',
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), nodeIntegration: false,
      contextIsolation: true, sandbox: true, spellcheck: false, devTools: !app.isPackaged }
  });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());
  window.once('ready-to-show', () => { if (!testMode) window.show(); });
  window.on('closed', () => { window = null; });
  return window.loadFile(page);
}

const supplier = cfg => new ModelRouter(cfg, (url, options) => net.fetch(url, options));

function route(methods) {
  for (const [name, execute] of Object.entries(methods)) {
    ipcMain.handle('liaoran:' + name, async (event, input = {}) => {
      if (closing) return {error:'正在退出聊然。'};
      if (!window || event.sender !== window.webContents ||
          event.senderFrame !== window.webContents.mainFrame ||
          event.senderFrame?.url !== pathToFileURL(page).href) return { error: '访问来源无效' };
      try {
        return { data: await execute(input || {}) };
      }
      catch (error) {
        if (error instanceof UserError) return { error: error.message };
        console.error('[聊然]', name, error.name, error.code || '');
        return { error: '操作失败，请重试或查看随附的故障排查说明' };
      }
    });
  }
}

async function loadImage(source, bytes) {
  if (source === 'bytes') {
    if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.length > 15 * 1024 * 1024) fail('单张截图最大 15 MB');
    const image = nativeImage.createFromBuffer(Buffer.from(bytes));
    if (image.isEmpty()) fail('无法读取这张图片');
    return image;
  }
  if (source === 'clipboard') {
    const image = clipboard.readImage();
    return image.isEmpty() ? null : image;
  }
  const choice = await dialog.showOpenDialog(window, { title:'选择聊天截图', properties:['openFile'],
    filters:[{name:'聊天截图', extensions:['png','jpeg','jpg','bmp','webp']}] });
  if (choice.canceled) return null;
  const filename = choice.filePaths[0];
  if ((await fs.stat(filename)).size > 15 * 1024 * 1024) fail('单张截图最大 15 MB');
  const image = nativeImage.createFromPath(filename);
  if (image.isEmpty()) fail('无法读取这张图片');
  return image;
}

app.whenReady().then(async () => {
  session.defaultSession.setPermissionRequestHandler((webContents, permission, callback) => callback(false));
  session.defaultSession.setPermissionCheckHandler(() => false);
  try { store = new Store(diskVault(app.getPath('userData'), safeStorage)); }
  catch { fail('请检查用户数据目录及 Windows 加密凭据。现有数据文件已保留。'); }
  dialogue = new Dialogue(store, supplier);
  const runtime = androidRuntime(undefined, { packaged: app.isPackaged });
  mobile = new MobileConsole(store, dialogue, runtime, { allowLoopback: !app.isPackaged });
  function editContact(id,change) { mobile.assertIdleContact(id); return change(); }
  route({
    authorTrial: () => {
      const showOnLaunch = !authorTrialShown;
      authorTrialShown = true;
      return { qq: authorQQ, showOnLaunch };
    },
    copyAuthorQQ: () => clipboard.writeText(authorQQ),
    overview: () => store.overview(),
    detail: ({ id, before }) => store.detail(id, before),
    saveContact: input => input.id ? editContact(input.id,() => store.saveContact(input)) : store.saveContact(input),
    deleteContact: ({ id }) => editContact(id,() => store.deleteContact(id)),
    preview: input => store.preview(input),
    append: ({ id, rows, source }) => editContact(id,() => store.append(id,rows,source)),
    editMessage: input => editContact(input.id,() => store.editMessage(input)),
    memory: input => editContact(input.id,() => store.memory(input)),
    profile: () => store.profile(),
    saveProfile: input => store.saveProfile(input),
    feedback: input => store.feedback(input),
    getConfig: () => publicConfig(store.config()),
    saveConfig: input => {
      const values = validateConfig(input, store.config());
      store.saveConfig(values);
      return publicConfig(values);
    },
    testModel: async input => {
      const router = supplier(validateConfig(input, store.config()));
      await router.json('test', '这是一条连接测试。只输出一个 JSON 对象。', { instruction: '请返回 JSON 对象 {"ok":true}。' }, 120);
      return { model: router.actualModel };
    },
    generate: ({ id, style, goal }) => editContact(id,() => dialogue.execute(id,'reply',{style,goal})),
    reflect: ({ id }) => editContact(id,() => dialogue.execute(id,'reflection')),
    mobileList: () => mobile.list(),
    momoDirectory: input => mobile.historyAction('directory',input),
    momoOpenHistory: input => mobile.historyAction('open',input),
    momoSuggest: input => mobile.historyAction('suggest',input),
    momoSendHistory: input => mobile.historyAction('send',input),
    momoNearbyList: input => mobile.nearbyAction('list',input),
    momoNearbyOpen: input => mobile.nearbyAction('open',input),
    momoNearbyGreet: input => mobile.nearbyAction('greet',input),
    momoNearbyAutoGreet: input => mobile.nearbyAction('autoGreet',input),
    momoNearbyStopAuto: () => mobile.nearby.stopBatch(),
    momoNearbyNavigate: input => mobile.nearbyAction('navigate',input),
    mobileStart: input => mobile.start(input),
    mobileStatus: () => mobile.status(),
    mobileStop: () => mobile.stop(),
    mobileInject: input => mobile.inject(input),
    mobileFixtureState: () => {
      if (!testMode) fail('此端点只供回环自动化测试使用。');
      return mobile.inspectFixture();
    },
    reminder: input => store.reminder(input),
    knowledge: () => store.knowledge(),
    openSource: async ({ id }) => {
      const entry = store.knowledge().find(row => row.id === id);
      if (entry?.url.startsWith('https://')) await shell.openExternal(entry.url);
    },
    readImport: async () => {
      const result = await dialog.showOpenDialog(window, { title:'选择对话文本', properties:['openFile'],
        filters:[{name:'文本文件', extensions:['txt','md']}] });
      if (result.canceled) return null;
      const file = result.filePaths[0];
      if ((await fs.stat(file)).size > 160000) fail('文件过大，请分批导入');
      const buffer = await fs.readFile(file);
      try { return new TextDecoder('utf-8', { fatal: true }).decode(buffer); }
      catch { fail('文件须采用 UTF-8 编码'); }
    },
    ocr: async ({ source, bytes }) => {
      if (ocrBusy) fail('截图识别正在进行');
      ocrBusy = true;
      try {
        const image = await loadImage(source, bytes);
        if (!image && source === 'clipboard') fail('剪贴板中没有图片，可先用 Windows 截图工具截取聊天内容');
        if (!image) return null;
        const { width, height } = image.getSize();
        if (width * height > 28000000) fail('截图尺寸过大，请缩小后导入');
        const raster = width > 2200 || height > 3600
          ? image.resize({ width: Math.floor(width * Math.min(2200 / width, 3600 / height)) }) : image;
        return await require('../core/ocr.cjs').recognize(raster.toPNG());
      } finally { ocrBusy = false; }
    },
    clip: ({ text }) => { clipboard.writeText(clean(text, 10000, true)); },
    exportData: async () => {
      const selection = await dialog.showSaveDialog(window, { title:'导出明文备份',
        defaultPath: '聊然备份.json', filters:[{ name:'JSON 备份', extensions:['json'] }] });
      if (selection.canceled) return false;
      await fs.writeFile(selection.filePath, JSON.stringify(store.exportData(), null, 2), 'utf8');
      return true;
    },
    clearAll: async ({ confirmation }) => {
      if (confirmation !== '清空所有数据') fail('请输入「清空所有数据」确认');
      mobile.assertIdleContact();
      store.clearAll();
      await mobile.resetLocalState();
    }
  });
  await present();
}).catch(error => {
  dialog.showErrorBox('聊然无法打开', error instanceof UserError ? error.message : '启动失败，请检查本机应用环境。');
  app.exit(1);
});
app.on('second-instance', () => { if (window) { if (window.isMinimized()) window.restore(); window.focus(); } });
app.on('window-all-closed', () => app.quit());
app.on('before-quit', event => {
  if (closing || !mobile) return;
  event.preventDefault();
  closing = true;
  mobile.close().catch(() => {}).finally(() => app.quit());
});
app.on('will-quit', () => {
  store?.close();
});
