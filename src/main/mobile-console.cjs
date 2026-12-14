const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { MobileSession, modelConfig } = require('../core/mobile-session.cjs');
const { clean, fail } = require('../core/privacy.cjs');
const { androidRuntime } = require('./android-runtime.cjs');
const { MomoMonitor, parseMomoContacts, parseMomoNicknames } = require('./momo-monitor.cjs');
const { canRecoverMomo, isMomoDeviceDisconnected, restartMomo } = require('./momo-recovery.cjs');
const { MomoHistory } = require('./momo-history.cjs');
const { MomoNearby } = require('./momo-nearby.cjs');

const fixturePackage = 'work.liaoran.fixture';
const fixtureContact = '安卓回环测试';
const resource = name => ({resourceId:fixturePackage + ':id/' + name});

function fixtureProfile(port, token) {
  return {
    package:fixturePackage, activity:'.MainActivity', loopback:{port,session:token},
    threadIdentity:token,
    selectors:{
      contactTitle:resource('chat_title'), threadIdentity:resource('thread_identity'),
      inbound:resource('inbound_body'), inboundId:resource('inbound_id'),
      outgoing:resource('last_outgoing_body'), outgoingId:resource('last_outgoing_id'),
      outgoingCount:resource('sent_count'), lastRole:resource('last_role'),
      draft:resource('draft'), send:resource('send')
    }
  };
}

class MobileConsole {
  constructor(store,dialogue,runtime = androidRuntime(),{allowLoopback = true} = {}) {
    this.store = store;
    this.runtime = runtime;
    this.allowLoopback = allowLoopback;
    this.session = new MobileSession(store,dialogue,input => input.profile?.mode === 'momo'
      ? this.momo.bridge(input) : this.runtime.bridge(input));
    this.fixture = null;
    this.momo = null;
    this.history = new MomoHistory(runtime,store,dialogue.createRouter);
    this.nearby = new MomoNearby(runtime,store);
    this.nearbyPending = null;
    this.starting = false;
    this.cancelled = false;
  }
  list() { return this.runtime.list(); }
  historyAction(method,input) {
    if (this.starting || this.session.status().active) fail('请先停止安卓自动监控再处理原会话。');
    if (this.nearbyPending) fail('请等当前附近操作结束。');
    return this.history.operate(() => this.performUi(this.history,method,input,'messages',['directory']));
  }
  async nearbyAction(method,input) {
    if (this.starting || this.session.status().active || this.history.busy || this.nearbyPending) {
      fail('请等当前安卓操作结束，再操作附近的人。');
    }
    this.nearbyPending = Promise.resolve().then(() => method === 'autoGreet' ? this.nearby.autoGreet(input) :
      this.performUi(this.nearby,method,input,input.tab || 'home',['list','navigate']));
    try { return await this.nearbyPending; }
    finally { this.nearbyPending = null; }
  }
  async performUi(action,method,input,tab,repeatable) {
    try { return await action[method](input); }
    catch (error) {
      const device = input.device || action.device;
      if (!device || !canRecoverMomo(error)) throw error;
      if (action === this.nearby && error.code === 'nearby_overlay' && !error.uncertain) throw error;
      try { await restartMomo(this.runtime,device,tab); }
      catch { fail(error.message + '。陌陌重启失败，请检查手机连接和前台。'); }
      action.reset();
      if (!error.uncertain && repeatable.includes(method)) return action[method](input);
      fail(error.message + '。已重新打开陌陌。');
    }
  }
  status() {
    const info = this.starting ? {phase:'starting',active:true,step:this.starting,sent:0,held:0,historyBusy:this.history.busy} :
      {...this.session.status(),hasFixture:Boolean(this.fixture),
        historyBusy:this.history.busy,nearbyBusy:Boolean(this.nearbyPending),
        resumeDevice:this.momo && (this.momo.discovery || this.momo.targets.some(target => !target.closed))
          ? this.momo.device : null};
    if (info.active && info.step === '正在监控陌陌新消息') {
      info.step = this.momo?.waitingNotice?.() || info.step;
    }
    return {...info,nearbyBatch:this.nearby.batchStatus(),labEnabled:this.allowLoopback};
  }
  async start(input) {
    const device = clean(input.device,120,true);
    if (this.starting || this.session.status().active) fail('已有安卓会话正在运行。');
    if (this.history.busy || this.nearbyPending) fail('请等当前陌陌操作结束，再启动监控。');
    const resuming = input.mode === 'momo-resume';
    const legacy = input.mode === 'momo' && this.allowLoopback;
    const discovery = input.mode === 'momo-all' || input.mode === 'momo-names';
    const momoMode = resuming || legacy || discovery;
    if (!momoMode && !this.allowLoopback) fail('请选择陌陌自动监控。');
    const maxSends = Number(input.maxSends);
    const limit = momoMode ? 100 : 10;
    if (!Number.isSafeInteger(maxSends) || maxSends < 1 || maxSends > limit) fail(`发送上限须为 1 到 ${limit} 条。`);
    const minutes = Number(input.minutes);
    let contacts, names;
    if (momoMode) {
      if (!Number.isSafeInteger(minutes) || minutes < 1 || minutes > 240) fail('监控时长须为 1 到 240 分钟。');
      if (legacy) {
        if (input.authorized !== true) fail('请确认测试会话授权。');
        contacts = parseMomoContacts(input.contacts);
      }
      if (input.mode === 'momo-names') names = parseMomoNicknames(input.contacts);
    }
    modelConfig(this.store);
    this.starting = resuming ? '正在继续陌陌监控' : momoMode ? '正在打开陌陌消息页' : '准备回环应用和本地连接';
    this.cancelled = false;
    let prepared;
    this.preparation = new Promise(resolve => { prepared = resolve; });
    try {
      await this.clearFixture();
      const dynamicStart = discovery || resuming && this.momo?.discovery;
      if (!dynamicStart && !(await this.runtime.list()).some(row => row.id === device && row.status === 'device')) {
        fail('此 Android 设备未连接或未授权。');
      }
      if (momoMode) {
        const monitor = resuming ? this.momo : new MomoMonitor(this.runtime,this.store,device);
        if (!monitor) fail('没有可继续的陌陌监控，请重新登记测试会话。');
        if (this.cancelled) fail('已取消启动。');
        const targets = resuming ? monitor.resume(device) : discovery ?
          monitor.startDiscovery(names || null) : await monitor.bind(contacts,() => this.cancelled);
        if (this.cancelled) fail('已取消启动。');
        this.momo = monitor;
        const dynamic = Boolean(monitor.discovery);
        return this.session.start({targets,watch:() => monitor.watch(),maxSends,minutes,dynamic,
          hasBacklog:dynamic ? () => monitor.hasBacklog() : undefined,
          recover:dynamic ? (error,context) => monitor.restore(error,context) : undefined,
          processed:dynamic ? target => monitor.processed(target) : undefined,
          retryable:dynamic ? error => canRecoverMomo(error) || isMomoDeviceDisconnected(error) : undefined});
      }
      this.momo = null;
      const directory = path.join(__dirname,'../mobile/fixture');
      const {startFixture} = require(path.join(directory,'server.cjs'));
      const server = await startFixture();
      this.fixture = {server,device,forwarded:false};
      const token = new URL(server.url).pathname.split('/').find(part => /^[0-9a-f]{32}$/.test(part));
      if (!token || !Number.isSafeInteger(server.port)) fail('回环测试会话建立失败。');
      await this.runtime.install(device,path.join(directory,'LiaoranAndroidFixture.apk'));
      if (this.cancelled) fail('已取消启动。');
      await this.runtime.reverse(device,server.port);
      this.fixture.forwarded = true;
      if (this.cancelled) fail('已取消启动。');
      const contactId = this.store.newMobileContact(randomUUID());
      const scope = createHash('sha256').update(fixturePackage+'\0'+device+'\0'+token).digest('hex');
      return this.session.start({device,profile:fixtureProfile(server.port,token),contactId,scope,
        expectedContact:fixtureContact,maxSends});
    } catch (error) {
      await this.clearFixture();
      throw error;
    } finally {
      this.starting = false;
      prepared();
      this.preparation = null;
    }
  }
  stop() {
    if (this.starting) this.cancelled = true;
    return this.session.stop();
  }
  inject({body,id}) {
    if (!this.fixture || !this.session.status().active) fail('请先启动安卓回环会话。');
    const message = clean(body,1000,true);
    return this.fixture.server.inject(message,id == null ? undefined : clean(id,80,true));
  }
  inspectFixture() {
    if (!this.fixture) fail('当前没有安卓回环会话。');
    return this.fixture.server.state();
  }
  assertIdleContact(id) {
    if (!id && this.starting) fail('请先停止安卓会话。');
    if (!id && this.history.busy) fail('请等待当前陌陌原会话操作结束。');
    if (!id && this.nearbyPending) fail('请等待当前陌陌附近操作结束。');
    this.session.assertIdleContact(id);
  }
  async resetLocalState() {
    this.session.current = null;
    this.momo = null;
    this.history.reset();
    this.nearby.reset();
    await this.clearFixture();
  }
  async clearFixture() {
    const fixture = this.fixture;
    this.fixture = null;
    if (!fixture) return;
    try { if (fixture.forwarded) await this.runtime.reverse(fixture.device,fixture.server.port,true); }
    finally { await fixture.server.close(); }
  }
  async close() {
    this.stop();
    this.nearby.stopBatch();
    await this.preparation;
    await this.session.close();
    await this.history.close();
    await this.nearbyPending?.catch(() => {});
    try { await this.clearFixture(); }
    finally { this.runtime.close?.(); }
  }
}

module.exports = {MobileConsole,fixtureProfile,fixtureContact};
