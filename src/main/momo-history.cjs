const { randomUUID } = require('node:crypto');
const { Store } = require('../core/store.cjs');
const { Dialogue } = require('../core/engine.cjs');
const { modelConfig } = require('../core/mobile-session.cjs');
const { UserError, clean, fail } = require('../core/privacy.cjs');
const { receiptText,readMomoText } = require('./momo-monitor.cjs');

class MomoHistory {
  constructor(runtime,store,createRouter) {
    this.runtime = runtime;
    this.store = store;
    this.createRouter = createRouter;
    this.pending = null;
    this.closing = false;
    this.reset();
  }
  reset() {
    this.device = null;
    this.entries = new Map();
    this.current = null;
    this.returnFrom = null;
  }
  get busy() { return this.pending !== null; }
  async operate(callback) {
    if (this.closing) fail('正在退出聊然。');
    if (this.busy) fail('正在扫描或处理陌陌会话，请等当前步骤结束。');
    this.pending = Promise.resolve().then(callback);
    try { return await this.pending; }
    finally { this.pending = null; }
  }
  async close() {
    this.closing = true;
    await this.pending?.catch(() => {});
  }
  call(action,input = {}) {
    return this.runtime.bridge({op:'momo',action,device:this.device,...input});
  }
  leaveFields() {
    return {leaveTitle:this.returnFrom?.title,leaveGuard:this.returnFrom?.guard};
  }
  async directory(input) {
    const device = clean(input.device,120,true);
    if (this.device !== device) this.returnFrom = null;
    this.device = device;
    this.current = null;
    this.entries.clear();
    const response = await this.call('directory',this.leaveFields());
    this.returnFrom = null;
    if (!Array.isArray(response.items)) fail('陌陌没有返回有效的消息列表。');
    const aliases = new Map();
    for (const row of response.items) aliases.set(row.alias,1+(aliases.get(row.alias) || 0));
    const items = response.items.map(row => ({id:row.id,alias:row.alias,preview:row.preview,time:row.time,
      unread:row.unread,ambiguous:aliases.get(row.alias)>1}));
    for (const row of items) this.entries.set(row.id,row);
    return {items,complete:response.complete === true};
  }
  async open(input) {
    if (input.device && input.device !== this.device) fail('所选设备已变化，请重新扫描原会话。');
    const id = clean(input.id,64,true);
    const entry = this.entries.get(id);
    if (!entry) fail('请先扫描陌陌消息列表并选择原会话。');
    if (entry.ambiguous) fail('消息列表有同名会话，请在手机上核对身份。');
    this.current = null;
    const view = await this.call('history',{alias:entry.alias,fingerprint:id,...this.leaveFields()});
    if (!view.title || !view.guard || !Array.isArray(view.history)) fail('未能核对手机上的原会话。');
    this.returnFrom = {title:view.title,guard:view.guard};
    const rows = [];
    for (const item of view.history) {
      const role = ['self','peer'].includes(item.role) ? item.role : 'unknown';
      const body = role === 'unknown' ? '' : await readMomoText(item);
      rows.push({role,body});
    }
    const token = randomUUID();
    const previous = rows.at(-1);
    const canGenerate = previous?.role === 'peer';
    const unreadableLatest = canGenerate && !previous.body;
    this.current = {token,entry,rows,canGenerate,unreadableLatest,title:view.title,guard:view.guard,draft:!!view.draft};
    return {token,alias:entry.alias,title:view.title,rows,canGenerate,hasPhoneDraft:!!view.draft};
  }
  match(input) {
    if (input.device && input.device !== this.device) fail('所选设备已变化，请重新扫描原会话。');
    if (!this.current || input.token !== this.current.token) fail('请重开原会话并核对最新消息。');
    return this.current;
  }
  async suggest(input) {
    const current = this.match(input);
    if (!current.canGenerate) fail('当前最后一条可见消息无法作为自动回复的来信。');
    const scratch = new Store();
    try {
      const config = modelConfig(this.store);
      const originalConfig = JSON.stringify(config);
      const assertProvider = () => {
        if (this.closing) fail('正在退出聊然，已停止后续模型调用。');
        if (JSON.stringify(this.store.config()) !== originalConfig) fail('模型配置已变化，请重新执行');
      };
      scratch.saveConfig(config);
      scratch.saveProfile(this.store.profile());
      const id = scratch.saveContact({platform:'momo',name:current.entry.alias});
      const readable = current.rows.filter(item => item.body && item.role !== 'unknown');
      if (readable.length) scratch.append(id,readable,'text');
      const result = await new Dialogue(scratch,this.createRouter).execute(id,'reply',{
        goal:'auto',unreadableLatest:current.unreadableLatest,assertProvider});
      return {candidates:result.candidates,plan:result.content.plan};
    } finally { scratch.close(); }
  }
  async send(input) {
    const current = this.match(input);
    if (current.draft) fail('手机输入框已有草稿，请先在手机上处理并重开会话。');
    const draft = clean(input.draft,500,true);
    if (draft.includes('\n')) fail('请把回复写成一条消息。');
    this.current = null;
    const sent = await this.call('historySend',{title:current.title,guard:current.guard,draft});
    try {
      if (sent.title !== current.title || sent.latest?.role !== 'self') fail('发出气泡的会话或方向不一致。');
      this.returnFrom = {title:sent.title,guard:sent.guard};
      let body = await readMomoText(sent.latest,draft,undefined,receiptText);
      if (!body || receiptText(body) !== receiptText(draft)) {
        const verified = await this.call('sentPreview',{alias:current.entry.alias,title:sent.title,guard:sent.guard});
        body = verified.preview;
      }
      if (!body || receiptText(body) !== receiptText(draft)) fail('无法确认发出消息的正文。');
      return {sent:true};
    } catch {
      const error = new UserError('已点击发送，发出正文待核对');
      error.uncertain = true;
      throw error;
    }
  }
}

module.exports = { MomoHistory };
