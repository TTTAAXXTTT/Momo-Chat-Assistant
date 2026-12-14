const { createHash } = require('node:crypto');
const { setTimeout: sleep } = require('node:timers/promises');
const { PSM } = require('tesseract.js');
const { recognize } = require('../core/ocr.cjs');
const { UserError, clean, fail } = require('../core/privacy.cjs');
const { canRecoverMomo, isMomoDeviceDisconnected, MomoRecovery } = require('./momo-recovery.cjs');
const actionObstructions = new Set(['nearby_overlay','element_unavailable','draft_unverified',
  'send_control_missing','messages_unverified']);
const recheckMs = 8000;

function normalized(text) {
  return text.normalize('NFKC').toLowerCase().replace(/[\p{P}\s]/gu,'').replaceAll('帳','账');
}

function receiptText(text) {
  return text.normalize('NFC').replace(/[\uff01-\uff5e]/g, char => String.fromCharCode(char.charCodeAt(0)-0xfee0))
    .replace(/\r\n?|\n/g,'').trim();
}

function scopedKey(...values) {
  return createHash('sha256').update(JSON.stringify(values)).digest('hex');
}

function draftFingerprint(text) {
  return createHash('sha256').update(text,'utf8').digest('hex');
}

function similarPreview(ocr,preview) {
  const scanned = Array.from(normalized(ocr));
  const displayed = Array.from(normalized(preview));
  if (scanned.length !== displayed.length || displayed.length < 8) return false;
  return displayed.filter((letter,index) => letter !== scanned[index]).length <= (displayed.length >= 18 ? 2 : 1);
}

async function readMomoText(message,expected,ocr = recognize,fold = normalized) {
  if (message?.body) return clean(message.body,1500,true);
  if (!message?.png) return '';
  const image = Buffer.from(message.png,'base64');
  for (const mode of [PSM.SINGLE_BLOCK,PSM.SPARSE_TEXT]) {
    const result = await ocr(image,{mode}).catch(() => null);
    if (result?.confidence >= 78 && (!expected || fold(result.text) === fold(expected))) {
      return clean(result.text,1500,true);
    }
  }
  return '';
}

function parseMomoContacts(input) {
  const lines = clean(input,4000,true).split('\n').filter(line => line.trim());
  if (lines.length > 10) fail('每次最多登记 10 个陌陌测试会话。');
  const contacts = lines.map((line,index) => {
    const parts = line.split(/[|｜]/u);
    if (parts.length !== 3 && parts.length !== 5) fail(`第 ${index + 1} 行请填写账号、昵称、核对句。直连收件机时再填设备和会话标题。`);
    const account = clean(parts[0],75,true).normalize('NFKC');
    const alias = clean(parts[1],60,true);
    const marker = clean(parts[2],60,true);
    if (Array.from(normalized(marker)).length < 8) fail('核对句至少需要 8 个字或字符，且每人不同。');
    const receiver = parts.length === 5 ? {device:clean(parts[3],120,true),title:clean(parts[4],80,true)} : null;
    return {account,alias,marker,receiver};
  });
  for (const field of ['account','alias','marker']) {
    if (new Set(contacts.map(item => normalized(item[field]))).size !== contacts.length) {
      fail('每个陌陌会话须有不同的账号、昵称和核对句。');
    }
  }
  const receivers = contacts.flatMap(row => row.receiver ? [row.receiver.device] : []);
  if (new Set(receivers).size !== receivers.length) fail('每个收件端须使用不同的设备。');
  return contacts;
}

function parseMomoNicknames(input) {
  const names = clean(input,4000,true).split('\n').map(line => line.trim().normalize('NFC')).filter(Boolean);
  if (names.length > 100 || names.some(name => name.length > 80 || /[\u0000-\u001f]/u.test(name))) {
    fail('请每行填写一个陌陌昵称，最多 100 个。');
  }
  return [...new Set(names)];
}

class MomoMonitor {
  constructor(runtime,store,device,{ocr = recognize} = {}) {
    this.runtime = runtime;
    this.store = store;
    this.device = device;
    this.ocr = ocr;
    this.targets = [];
    this.current = null;
    this.cursor = 0;
    this.discovery = null;
    this.recovery = new MomoRecovery(runtime,device,'messages');
    this.directoryIncomplete = false;
  }
  call(action, input = {}) {
    return this.runtime.bridge({op:'momo',action,device:this.device,...input});
  }
  receiver(action, receiver) {
    return this.call(action,{device:receiver.device,receiverTitle:receiver.title});
  }
  readText(message,expected) { return readMomoText(message,expected,this.ocr); }
  readReceipt(message,expected) { return readMomoText(message,expected,this.ocr,receiptText); }
  startDiscovery(names) {
    this.discovery = {needsPreparation:true,names:names && new Set(names),unread:new Set(),scanUnread:true,pending:new Set(),
      skipped:new Map(),rechecks:new Map(),rows:new Map(),backlog:false};
    return this.targets;
  }
  hasBacklog() { return this.discovery?.backlog === true; }
  waitingNotice() { return this.discovery?.rechecks.values().next().value?.notice; }
  processed(target) { this.discovery.rechecks.delete(target.alias.normalize('NFC')); }
  async restore(error,controls) {
    const {target, stopped, pause, step} = controls;
    if (!this.discovery || stopped()) return false;
    const requeue = () => {
      if (target) this.discovery.pending.add(target.alias.normalize('NFC'));
    };
    if (isMomoDeviceDisconnected(error)) {
      requeue();
      step('安卓连接已中断，正在等待原设备通过 USB 重新连接并授权');
      await pause(2500);
      return !stopped();
    }
    if (error.code === 'model_temporary') {
      requeue();
      step('模型服务暂时不可用，正在等待重试。' + error.message);
      await pause(recheckMs);
      return !stopped();
    }
    if (!error.uncertain && actionObstructions.has(error.code)) {
      const alias = target?.alias || error.watchedAlias;
      const fingerprint = target?.fingerprint || error.watchedFingerprint;
      if (alias && fingerprint) {
        const name = alias.normalize('NFC');
        const repeated = this.discovery.rechecks.get(name)?.fingerprint === fingerprint;
        const notice = `「${alias}」暂缓操作，稍后重新核对。 ${error.message}`;
        this.discovery.pending.add(name);
        this.discovery.rechecks.set(name,{fingerprint,retryAt:Date.now()+recheckMs,notice});
        if (target) target.notice = error.message + '，稍后重新核对';
        step(notice);
        if (!repeated) return true;
      }
    }
    if (error.code === 'directory_partial' && !this.directoryIncomplete) {
      this.directoryIncomplete = true;
      step(error.message + '，稍后重新读取消息页');
      await pause(recheckMs);
      return !stopped();
    }
    const affected = target || this.current?.target;
    if (affected && ['contact_mismatch','unsupported_chat'].includes(error.code)) {
      affected.force = false;
      affected.notice = error.message;
      const name = affected.alias.normalize('NFC');
      if (affected.fingerprint) this.discovery.skipped.set(name,affected.fingerprint);
      this.discovery.pending.delete(name);
      this.discovery.unread.delete(name);
      this.discovery.rechecks.delete(name);
      return true;
    }
    if (!canRecoverMomo(error)) return false;
    if (affected) {
      affected.force = !error.uncertain;
      affected.notice = error.uncertain ? '上一条发送结果待核对' : '正在重新核对会话';
    }
    if (!error.uncertain) requeue();
    if (!await this.recovery.restart(controls,error)) return false;
    this.current = null;
    this.discovery.needsPreparation = false;
    return true;
  }
  async discover() {
    const options = this.discovery;
    if (options.needsPreparation) {
      await this.call('prepare',{tab:'messages'});
      options.needsPreparation = false;
    }
    options.backlog = false;
    const previous = this.current;
    const scan = await this.call('watchDirectory',{leaveTitle:previous?.target.expectedContact,leaveGuard:previous?.guard});
    this.current = null;
    if (scan.changed && previous && !previous.target.closed) options.pending.add(previous.target.alias.normalize('NFC'));
    if (!scan.complete) {
      throw Object.assign(new UserError('陌陌消息目录未完整读取，无法核对重名会话'),{code:'directory_partial'});
    }
    this.directoryIncomplete = false;
    if (!scan.items.length) {
      if (!options.pending.size && !options.rechecks.size) this.recovery.reset();
      return [];
    }
    const counts = new Map();
    for (const row of scan.items) {
      const name = row.alias.normalize('NFC');
      counts.set(name,(counts.get(name) || 0)+1);
    }
    const queuedUnread = new Map();
    const ready = [];
    const catchUp = [];
    const rows = new Map();
    for (const row of scan.items) {
      const name = row.alias.normalize('NFC');
      if (options.names && !options.names.has(name) || counts.get(name) !== 1) continue;
      const last = options.rows.get(name);
      rows.set(name,row);
      const changed = Boolean(last && (last.id !== row.id || row.unread && !last.unread));
      if (changed) options.pending.add(name);
      const scope = scopedKey('momo-discovery',this.device,name);
      const target = this.targets.find(entry => entry.scope === scope);
      if (target) target.visible = true;
      if (target?.closed || options.skipped.get(name) === row.id || this.store.watchIsUncertain(scope)) {
        options.unread.delete(name);
        continue;
      }
      if (row.unread && (options.scanUnread || !last?.unread || last.id !== row.id)) options.unread.add(name);
      const deferred = options.rechecks.get(name);
      if (deferred?.fingerprint === row.id && deferred.retryAt > Date.now()) continue;
      const stored = this.store.watchBinding(scope);
      const candidate = {row,name,scope,target,stored};
      if (options.unread.has(name)) {
        queuedUnread.set(name,candidate);
      } else if (row.unread || options.pending.has(name) || target?.force || stored?.draft_waiting ||
          this.store.watchHasPending(scope)) {
        ready.push(candidate);
      } else if (!target && stored) {
        catchUp.push(candidate);
      }
    }
    options.scanUnread = false;
    options.rows = rows;
    for (const name of options.unread) {
      if (!rows.has(name)) options.unread.delete(name);
    }
    for (const name of options.rechecks.keys()) {
      if (!rows.has(name)) options.rechecks.delete(name);
    }
    const unread = [...options.unread].filter(name => queuedUnread.has(name));
    const choices = ready.length ? ready : catchUp;
    if (!unread.length && !choices.length) {
      if (!options.pending.size && !options.rechecks.size) this.recovery.reset();
      return [];
    }
    options.backlog = unread.length + ready.length + catchUp.length > 1;
    const selected = unread.length ? queuedUnread.get(unread[0]) : choices[this.cursor++ % choices.length];
    const {row,name,scope,stored} = selected;
    let target = selected.target;
    const anchor = target?.anchors?.at(-1) || stored?.anchors?.at(-1);
    options.pending.add(name);
    let view;
    try {
      view = await this.call('openWatched',{alias:row.alias,fingerprint:row.id,anchor});
    } catch (error) {
      if (actionObstructions.has(error.code)) {
        error.watchedAlias = row.alias;
        error.watchedFingerprint = row.id;
      }
      if (!['unsupported_chat','contact_mismatch'].includes(error.code)) throw error;
      options.rechecks.delete(name);
      options.pending.delete(name);
      options.unread.delete(name);
      options.skipped.set(name,row.id);
      return [];
    }
    options.pending.delete(name);
    options.unread.delete(name);
    if (!view.title || !view.anchors?.length || (anchor && !(view.visibleKeys || view.anchors).includes(anchor))) {
      if (target) target.notice = '该会话的身份锚点已变化';
      options.rechecks.delete(name);
      options.skipped.set(name,row.id);
      this.current = {target:{expectedContact:view.title,alias:name,closed:true},guard:view.guard};
      return [];
    }
    if (!target) {
      const contactId = stored?.contact_id || this.store.saveContact({name});
      target = {device:this.device,contactId,scope,expectedContact:view.title,alias:row.alias,
        profile:{mode:'momo'},anchors:view.anchors,closed:false};
      this.targets.push(target);
      this.store.saveWatchBinding(scope,contactId,view.anchors);
    }
    target.force = false;
    target.notice = '';
    target.pid = view.pid;
    target.fingerprint = row.id;
    target.prepared = view;
    this.current = {target,guard:view.guard};
    return [target];
  }
  async bind(contacts, stopped) {
    await this.call('preflight');
    const bindings = [];
    for (const input of contacts) {
      if (stopped()) fail('已取消启动。');
      if (input.receiver?.device === this.device) fail('收件端与发送端需要使用不同的实体手机。');
      const view = await this.call('bind',{alias:input.alias});
      if (!view.title || view.draft || view.latest?.role !== 'peer' || !view.anchors?.length) {
        fail(`「${input.alias}」尚未收到核对句，或输入框已有草稿。`);
      }
      const text = await this.readText(view.latest,input.marker);
      if (!text) {
        const scanned = await this.readText(view.latest);
        if (!view.preview || normalized(view.preview) !== normalized(input.marker) || !scanned ||
            !similarPreview(scanned,view.preview)) fail(`「${input.alias}」的最后一条来信与核对句不一致。`);
      } else if (normalized(text) !== normalized(input.marker)) fail(`「${input.alias}」的最后一条来信与核对句不一致。`);
      let receiver;
      if (input.receiver) {
        const received = await this.receiver('preflight',input.receiver);
        const mirrored = await this.readText(received.latest,input.marker);
        if (!mirrored || normalized(mirrored) !== normalized(input.marker) || received.latest.role !== 'self') {
          fail(`「${input.alias}」的收件端未显示对应的核对句和发送方向。`);
        }
        receiver = {...input.receiver,pid:received.pid};
      }
      if (stopped()) fail('已取消启动。');
      const scan = await this.call('scan',{aliases:[input.alias],leaveTitle:view.title,leaveGuard:view.guard});
      bindings.push({input,view,receiver,scan});
    }
    if (stopped()) fail('已取消启动。');
    this.targets = bindings.map(({input,view,receiver,scan}) => {
      const existing = this.store.contacts().find(row => row.platform === 'momo' && row.account === input.account);
      const contactId = existing?.id || this.store.saveContact({platform:'momo',name:input.alias,account:input.account});
      const scope = scopedKey('momo',this.device,contactId);
      return {device:this.device,contactId,scope,expectedContact:view.title,alias:input.alias,
        profile:{mode:'momo'},anchors:view.anchors.slice(-1),lastEvent:view.latest.event,force:scan.changed === true,
        preview:scan.sessions[0]?.preview,closed:false,receiver,pid:view.pid};
    });
    return this.targets;
  }
  async watch() {
    if (this.discovery) return this.discover();
    const active = this.targets.filter(target => !target.closed);
    if (!active.length) return [];
    const previous = this.current;
    const scan = await this.call('scan',{aliases:active.map(target => target.alias),
      leaveTitle:previous?.target.expectedContact,leaveGuard:previous?.guard});
    if (scan.changed && previous && !previous.target.closed) previous.target.force = true;
    this.current = null;
    const rows = new Map(scan.sessions.map(row => [row.alias,row]));
    for (const target of active) {
      const row = rows.get(target.alias);
      target.visible = Boolean(row);
      if (row?.preview && target.preview && row.preview !== target.preview) target.force = true;
      if (row?.preview) target.preview = row.preview;
    }
    for (let offset=0; offset<this.targets.length; offset++) {
      const index = (this.cursor + offset) % this.targets.length;
      const target = this.targets[index];
      const row = rows.get(target.alias);
      if (target.closed || !row || (!target.force && !row.unread)) continue;
      this.cursor = (index + 1) % this.targets.length;
      return [target];
    }
    return [];
  }
  resume(device) {
    if (this.device !== device || (!this.discovery && !this.targets.some(target => !target.closed))) {
      fail('当前设备没有可继续的陌陌监控。');
    }
    if (this.discovery) {
      this.recovery.reset();
      this.discovery.scanUnread = true;
      this.discovery.skipped.clear();
      this.discovery.rechecks.clear();
    }
    for (const target of this.targets) {
      if (target.closed) continue;
      target.force = true;
      target.sent = 0;
      target.received = 0;
      target.detected = 0;
      target.unreadable = 0;
      target.unreadableEvent = null;
      target.lastDetectedEvent = null;
    }
    return this.targets;
  }
  targetFor(input) {
    const target = this.targets.find(row => row.contactId === input.contactId);
    if (!target || target.expectedContact !== input.expectedContact || target.closed) fail('陌陌会话与登记对象不一致。');
    return target;
  }
  async incomingText(message,view,target) {
    let body = await this.readText(message);
    const preview = view.preview;
    const currentDraft = view.draft && normalized(view.draft);
    if (message.body || !message.png || message.event !== view.latest.event || !preview ||
        preview.length >= 240 || /^(?:\[|【|草稿[：:])|(?:…|\.{3})$/.test(preview) ||
        (currentDraft && currentDraft.startsWith(normalized(preview))) ||
        (body && (normalized(body) === normalized(preview) || !similarPreview(body,preview)))) return {body};
    try {
      const request = {alias:target.alias,title:target.expectedContact,guard:view.guard};
      if (this.discovery) request.expectedDraftHash = draftFingerprint(view.draft);
      const verified = await this.call('recheckPreview',request);
      if (verified.preview && receiptText(verified.preview) === receiptText(preview)) body = verified.preview;
    } catch (error) {
      if (!['inbound_changed','draft_changed'].includes(error.code)) throw error;
      target.force = true;
      return {rescan:true};
    }
    return {body};
  }
  async inspect(input,target) {
    let view = target.prepared;
    target.prepared = null;
    try {
      view ??= await this.call('read',{alias:target.alias,title:target.expectedContact,
        anchors:target.anchors,force:target.force});
    } catch (error) {
      if (error.code !== 'unread_changed' || target.force) throw error;
      target.force = true;
      return {rescan:true};
    }
    if (view.pid !== target.pid) fail('陌陌已重新启动，请用新的核对句重新登记会话。');
    this.current = {target,guard:view.guard};
    target.force = false;
    const known = this.discovery && view.latest?.role === 'peer' &&
      this.store.watchEventState(target.scope,view.latest.event);
    const fresh = view.latest?.role === 'peer' && view.latest.event !== target.lastEvent && (!known || known === 'pending');
    if (fresh && target.lastDetectedEvent !== view.latest.event) {
      target.detected = (target.detected || 0) + 1;
      target.lastDetectedEvent = view.latest.event;
    }
    if (view.draft && !this.discovery) {
      return {contact:view.title,inbound:[],outgoing:[],lastRole:null,draft:view.draft};
    }
    const clearDraftWait = Boolean(this.discovery && this.store.watchBinding(target.scope)?.draft_waiting);
    if (!fresh || view.latest.event === target.unreadableEvent) {
      if (clearDraftWait) this.store.clearWatchDraft(target.scope);
      return {contact:view.title,inbound:[],outgoing:[],lastRole:null,draft:''};
    }
    const inbound = [];
    for (const message of view.incoming || [view.latest]) {
      const {body,rescan} = await this.incomingText(message,view,target);
      if (rescan) return {rescan:true};
      if (body) inbound.push({id:message.event,body});
    }
    const unreadableLatest = inbound.at(-1)?.id !== view.latest.event;
    if (unreadableLatest && (!this.discovery || !view.latest.verified)) {
      target.unreadableEvent = view.latest.event;
      target.unreadable = (target.unreadable || 0) + 1;
      target.notice = '已检测到来信，正文暂时无法核对';
      if (clearDraftWait) this.store.clearWatchDraft(target.scope);
      return {contact:view.title,inbound:[],outgoing:[],lastRole:null,draft:''};
    }
    const decoded = new Map(inbound.map(row => [row.id,row.body]));
    const history = [];
    for (const message of view.history || []) {
      if (!['peer','self'].includes(message.role)) continue;
      const body = decoded.get(message.event) ?? await this.readText(message);
      if (body) history.push({id:message.event,role:message.role,body});
    }
    if (unreadableLatest) {
      inbound.push({id:view.latest.event,body:null});
      target.notice = '来信正文无法识别，正在参考原会话回复';
    }
    this.current.view = view;
    this.current.unreadableLatest = unreadableLatest;
    if (target.receiver) {
      const remote = await this.receiver('receiver',target.receiver);
      const body = await this.readText(remote.latest,inbound.at(-1).body);
      if (!body || normalized(body) !== normalized(inbound.at(-1).body) || remote.latest.role !== 'self' ||
          remote.pid !== target.receiver.pid) fail('收件手机没有显示对应的已发来信，暂停当前测试。');
      this.current.receiverGuard = remote.guard;
    }
    target.anchors = view.anchors;
    if (this.discovery) this.store.saveWatchBinding(target.scope,target.contactId,view.anchors);
    return {contact:view.title,inbound,history,unreadableLatest,outgoing:[],outgoingCount:0,lastRole:'peer',
      lastInboundId:view.latest.event,draft:view.draft,replaceDraft:Boolean(this.discovery),clearDraftWait};
  }
  async send(input,target) {
    const checked = this.current;
    if (checked?.target !== target || checked.view?.latest.event !== input.messageId) fail('当前陌陌待回复会话已经变化。');
    let after;
    try {
      const request = {title:target.expectedContact,guard:checked.guard,draft:input.draft};
      if (this.discovery) request.expectedDraftHash = draftFingerprint(checked.view.draft);
      after = await this.call('send',request);
    } catch (error) {
      if (['inbound_changed','draft_changed'].includes(error.code) && !error.uncertain) target.force = true;
      throw error;
    }
    try {
      if (after.latest?.role !== 'self' || after.title !== target.expectedContact || !after.anchors?.length) {
        fail('发送后的陌陌气泡方向或会话无法核对。');
      }
      const body = await this.readReceipt(after.latest,input.draft);
      if (!body || receiptText(body) !== receiptText(input.draft)) {
        const list = await this.call('sentPreview',{alias:target.alias,title:target.expectedContact,guard:after.guard});
        if (!list.preview || receiptText(list.preview) !== receiptText(input.draft)) fail('发送后的陌陌正文无法逐字核对。');
      }
    } catch {
      const error = new UserError('陌陌已执行发送，发出内容暂时无法核对。');
      error.uncertain = true;
      throw error;
    }
    target.anchors = after.anchors;
    if (this.discovery) this.store.saveWatchBinding(target.scope,target.contactId,after.anchors);
    target.lastEvent = input.messageId;
    if (checked.unreadableLatest) target.notice = '已根据原会话回复无法识别的来信';
    this.recovery.reset();
    this.current = {target,guard:after.guard};
    const receiverVerified = target.receiver ? await this.verifyReceiver(target,checked.receiverGuard,input.draft) : undefined;
    return {id:after.latest.event,body:input.draft,receiverVerified};
  }
  async verifyReceiver(target,guard,draft) {
    for (let attempts = 0; attempts < 4; attempts++) {
      if (attempts) await sleep(600);
      const remote = await this.receiver('receiver',target.receiver).catch(() => null);
      if (!remote || remote.pid !== target.receiver.pid) return false;
      if (remote.guard === guard || remote.latest?.role !== 'peer') continue;
      const body = await this.readReceipt(remote.latest,draft).catch(() => '');
      if (body && receiptText(body) === receiptText(draft)) return true;
    }
    return false;
  }
  bridge(input) {
    const target = this.targetFor(input);
    return input.op === 'send' ? this.send(input,target) : this.inspect(input,target);
  }
}

module.exports = { MomoMonitor,parseMomoContacts,parseMomoNicknames,normalized,receiptText,readMomoText };
