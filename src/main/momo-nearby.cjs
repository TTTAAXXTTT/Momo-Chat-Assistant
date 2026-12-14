const { randomUUID } = require('node:crypto');
const { setTimeout: sleep } = require('node:timers/promises');
const { UserError, clean, fail } = require('../core/privacy.cjs');
const { readMomoText, receiptText } = require('./momo-monitor.cjs');
const { canRecoverMomo, isMomoDeviceDisconnected, restartMomo, MomoRecovery } = require('./momo-recovery.cjs');

const isDigest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const skipOnHome = new Set(['nearby_stale','nearby_open_unresponsive']);
const skipAndRestart = new Set(['nearby_identity','nearby_existing_chat','draft_present']);

function greetingText(text) {
  const draft = clean(text,120,true);
  if (/[\u0000-\u001f]/.test(draft)) fail('请把招呼写成一条单行消息。');
  return draft;
}

class MomoNearby {
  constructor(runtime, store) {
    this.runtime = runtime;
    this.store = store;
    this.batch = null;
    this.reset();
  }

  reset() {
    this.device = '';
    this.guard = '';
    this.entries = new Map();
    this.current = null;
  }

  call(action, input = {}) {
    return this.runtime.bridge({op:'momo',action,device:this.device,...input});
  }

  async list(input) {
    const device = clean(input.device,120,true);
    this.reset();
    this.device = device;
    const view = await this.call('nearbyList',{refresh:input.refresh === true});
    if (!isDigest(view?.guard) || !Array.isArray(view.items) || view.items.length > 80) {
      throw Object.assign(new UserError('手机未返回可核对的附近列表。'),{code:'nearby_layout'});
    }
    const counts = new Map();
    const parsed = view.items.map(item => {
      if (!isDigest(item?.id)) {
        throw Object.assign(new UserError('陌陌用户卡片无法核对。'),{code:'nearby_layout'});
      }
      const alias = clean(item.alias,120,true);
      counts.set(alias,(counts.get(alias) || 0) + 1);
      return {id:item.id,alias,status:clean(item.status,80),summary:clean(item.summary,240)};
    });
    const items = parsed.map(item => ({...item,ambiguous:counts.get(item.alias) > 1}));
    for (const item of items) this.entries.set(item.id,item);
    this.guard = view.guard;
    return {items};
  }

  async open(input) {
    if (input.device !== this.device) fail('设备已变化，请重新读取附近的人。');
    const entry = this.entries.get(input.id);
    if (!entry || !this.guard) fail('请重新读取附近的人，再选一张当前卡片。');
    if (entry.ambiguous) fail('当前列表有同名卡片，请在手机上核对身份。');
    const guard = this.guard;
    this.guard = '';
    this.current = null;
    const profile = await this.call('nearbyOpen',{fingerprint:entry.id,guard});
    if (profile?.alias !== entry.alias || !isDigest(profile.guard) || !isDigest(profile.identity)) {
      throw Object.assign(new UserError('个人资料与所选卡片无法核对。'),{code:'nearby_identity'});
    }
    const previous = this.store.nearbyGreeting(profile.identity);
    const token = randomUUID();
    const mode = profile.mode;
    const canGreet = profile.canGreet === true && ['text','native'].includes(mode) && !previous;
    this.current = {token,alias:entry.alias,guard:profile.guard,identity:profile.identity,mode,canGreet};
    return {token,alias:entry.alias,mode,canGreet,
      status:previous === 'sent' ? '已打过招呼' : previous ? '上次发送结果待核对' :
        canGreet ? '已核对手机上的个人资料' : '当前资料页没有可核对的聊天入口'};
  }

  async navigate(input) {
    const device = clean(input.device,120,true);
    if (!['home','messages'].includes(input.tab)) fail('请选择陌陌首页或消息。');
    this.reset();
    this.device = device;
    return this.call('nearbyNavigate',{tab:input.tab});
  }

  batchStatus() {
    if (!this.batch) return null;
    const {active,sent,uncertain,skipped,refreshes,step,wake} = this.batch;
    return {active,sent,uncertain,skipped,refreshes,step,stopping:active && wake.signal.aborted};
  }

  stopBatch() {
    if (this.batch?.active) {
      this.batch.step = '正在停止，核对当前动作';
      this.batch.wake.abort();
    }
    return this.batchStatus();
  }

  async returnProfile() {
    const {alias,identity,guard} = this.current;
    this.current = null;
    await this.call('nearbyReturnProfile',{alias,identity,guard});
  }

  async autoGreet(input) {
    if (this.batch?.active) fail('自动打招呼已在运行。');
    const device = clean(input.device,120,true);
    const draft = greetingText(input.draft);
    const maxSends = Number(input.maxSends);
    const minutes = Number(input.minutes);
    if (!Number.isSafeInteger(maxSends) || maxSends < 1 || maxSends > 20) fail('发送上限须为 1 到 20 条。');
    if (!Number.isSafeInteger(minutes) || minutes < 1 || minutes > 60) fail('运行时长须为 1 到 60 分钟。');
    const run = this.batch = {active:true,sent:0,uncertain:0,skipped:0,refreshes:0,
      step:'正在刷新附近列表',wake:new AbortController()};
    const deadline = Date.now() + minutes * 60_000;
    const stopped = () => run.wake.signal.aborted || Date.now() >= deadline;
    const pause = ms => sleep(Math.min(ms,Math.max(0,deadline-Date.now())),null,{signal:run.wake.signal})
      .catch(error => { if (error.name !== 'AbortError') throw error; });
    const recovery = new MomoRecovery(this.runtime,device,'home');
    const controls = {stopped,pause,step:message => { run.step = message; }};
    const atLimit = () => run.sent + run.uncertain >= maxSends;
    const visited = new Set();
    const contacted = new Set();
    const retries = new Set();
    const skip = entry => {
      if (!entry || visited.has(entry.id)) return;
      visited.add(entry.id);
      run.skipped++;
    };
    let leavingProfile = this.device === device && Boolean(this.current);
    let homePending = false;
    let refresh = true;
    try {
      while (!stopped() && !atLimit()) {
        let entry;
        try {
          if (leavingProfile) {
            leavingProfile = false;
            await this.returnProfile();
          }
          if (stopped()) break;
          run.step = refresh ? '正在刷新附近列表' : '正在读取附近列表';
          const {items} = await this.list({device,refresh});
          if (refresh) run.refreshes++;
          if (stopped()) break;
          entry = items.find(row => !row.ambiguous && !visited.has(row.id) && !contacted.has(row.alias));
          if (!entry) {
            recovery.reset();
            refresh = true;
            run.step = '等待下一次刷新';
            await pause(4000);
            continue;
          }
          refresh = false;
          run.step = '正在核对资料和聊天入口';
          const profile = await this.open({device,id:entry.id});
          if (stopped() || !profile.canGreet) {
            if (!stopped()) skip(entry);
            await this.returnProfile();
            recovery.reset();
            continue;
          }
          run.step = '正在发送并核对回执';
          const result = await this.greet({device,token:profile.token,draft},{batch:true});
          visited.add(entry.id);
          contacted.add(entry.alias);
          if (result.status === 'sent') run.sent++;
          else run.uncertain++;
          if (result.homeReturned) recovery.reset();
          else {
            homePending = true;
            throw result.recoveryError;
          }
        } catch (error) {
          if (skipOnHome.has(error.code) && !error.uncertain && entry) {
            skip(entry);
            continue;
          }
          const cardMismatch = skipAndRestart.has(error.code) && !error.uncertain;
          const disconnected = isMomoDeviceDisconnected(error);
          if (!cardMismatch && !disconnected && !canRecoverMomo(error)) throw error;
          if (cardMismatch || entry && !disconnected && !error.uncertain) {
            if (cardMismatch || retries.has(entry.id)) skip(entry);
            else retries.add(entry.id);
          }
          this.reset();
          if (!await recovery.restart(controls,error)) break;
          homePending = false;
        }
      }
      run.step = run.wake.signal.aborted ? '已停止自动打招呼' : atLimit() ? '已达到本次发送上限' : '已达到本次运行时限';
      if (homePending) run.step += '，手机首页待核对';
    } catch (error) {
      run.step = error instanceof UserError ? error.message : '自动打招呼已停止，未能核对当前操作';
    } finally { run.active = false; }
    return this.batchStatus();
  }

  async greet(input,{batch = false} = {}) {
    const current = this.current;
    if (input.device !== this.device || !current || input.token !== current.token) {
      fail('请重新读取列表，并核对这位用户的资料。');
    }
    if (!current.canGreet) fail('当前对象无法发送新的招呼。');
    const draft = greetingText(input.draft);
    this.store.reserveNearbyGreeting(current.identity);
    this.current = null;
    let tapped = false;
    try {
      const result = await this.call('nearbyGreet',
        {guard:current.guard,identity:current.identity,alias:current.alias,mode:current.mode,draft});
      tapped = true;
      if (result.alias !== current.alias) throw new UserError('发送对象无法核对。');
      if (result.latest?.role !== 'self') throw new UserError('发出气泡无法核对。');
      const body = await readMomoText(result.latest,draft,undefined,receiptText);
      const verifiedDraft = !body && !result.latest.body && result.latest.verified === true &&
        result.submitted === draft && Boolean(result.origin);
      if (!verifiedDraft && (!body || receiptText(body) !== receiptText(draft))) throw new UserError('发出正文无法核对。');
      this.store.finishNearbyGreeting(current.identity,'sent');
      const confirmation = {status:'sent',...(verifiedDraft ? {verifiedBy:'draft-and-bubble'} : {})};
      let recoveryError;
      try {
        if (result.origin && (await this.call('nearbyNavigate',{tab:'home',origin:result.origin})).tab === 'home') {
          return {...confirmation,homeReturned:true};
        }
      } catch (error) {
        if (!batch && error.code === 'nearby_overlay') return {...confirmation,homeReturned:false};
        recoveryError = error;
      }
      if (batch) return {...confirmation,homeReturned:false,recoveryError:recoveryError ||
        Object.assign(new UserError('未能核对已经返回陌陌首页。'),{code:'nearby_screen'})};
      try {
        await restartMomo(this.runtime,this.device,'home');
        return {...confirmation,homeReturned:true};
      } catch {}
      return {...confirmation,homeReturned:false};
    } catch (error) {
      if (tapped || error.uncertain) {
        this.store.finishNearbyGreeting(current.identity,'uncertain');
        if (batch) return {status:'uncertain',homeReturned:false,
          recoveryError:Object.assign(new UserError('上一条招呼的发送结果待核对。'),{uncertain:true})};
        const recovered = await restartMomo(this.runtime,this.device,'home').then(() => true,() => false);
        return {status:'uncertain',recovered};
      }
      this.store.finishNearbyGreeting(current.identity,null);
      throw error;
    }
  }
}

module.exports = { MomoNearby };
