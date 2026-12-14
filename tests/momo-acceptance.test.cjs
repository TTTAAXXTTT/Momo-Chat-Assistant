const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const { test } = require('node:test');

const appRoot = path.resolve(process.env.LIAORAN_TEST_APP_ROOT || path.join(__dirname,'..'));
const app = name => require(path.join(appRoot,'src',name));
const { Store } = app('core/store.cjs');
const { Dialogue } = app('core/engine.cjs');
const { ModelRouter,validateConfig } = app('core/model.cjs');
const { MobileConsole } = app('main/mobile-console.cjs');
const { MomoMonitor, parseMomoContacts } = app('main/momo-monitor.cjs');
const { UserError } = app('core/privacy.cjs');

const phone = 'usb-a';
const participants = [
  {account:'20001',alias:'青檀',receiver:'usb-b',marker:'河边拍鸟的核对句甲',history:[
    '我在河边拍到一只白鹭，起飞和倒影那两张你想先看哪张？',
    '另外一张是白鹭脚尖碰到水，你觉得和起飞那张比，哪个更适合做封面？'
  ],drafts:['先看它起飞的那张，我好奇翅膀刚张开的样子。','我会选起飞那张当封面，更容易一眼看清动作。']},
  {account:'20002',alias:'山梨',receiver:'usb-c',marker:'周末放风筝核对句乙',history:[
    '周末去放风筝，广场和小山坡你一般选哪个？',
    '那就广场吧。你觉得先找空地，还是到地方就把风筝拿出来？'
  ],drafts:['我更愿意先去开阔的广场，找个离人远一点的地方。','先找块空地，把线放开以后就省得来回挪了。']}
];
const contacts = participants.map(p => [p.account,p.alias,p.marker,p.receiver,'测试发送机'].join(' | ')).join('\n');
const title = person => `${person.alias}的测试私聊`;

class TestPhones {
  constructor() {
    this.active = null;
    this.sent = [];
    this.calls = [];
    this.receipts = [];
    this.problems = new Map();
    this.drafts = new Map();
    this.replacements = [];
    this.transcript = new Map();
    this.pid = 15;
    this.views = new Map(participants.map(p => [p.alias,{message:p.marker,event:'binding',role:'peer',unread:false}]));
  }
  list() { return Promise.resolve([phone,...participants.map(p => p.receiver)].map(id => ({id,status:'device'}))); }
  pending(person, round, unread = true) {
    this.views.set(person.alias,{message:person.history[round],event:`turn-${round}`,role:'peer',unread});
  }
  requestView(person, receiver = false) {
    const view = this.views.get(person.alias);
    const role = receiver ? view.role === 'self' ? 'peer' : 'self' : view.role;
    const latest = {body:view.message,event:view.event,role,verified:view.verified};
    const history = this.transcript.get(person.alias);
    return {title:receiver ? '测试发送机' : title(person),draft:receiver ? '' : this.drafts.get(person.alias) || '',
      pid:receiver ? 22 : this.pid,
      anchors:['b'.repeat(64)],guard:`guard-${person.alias}-${view.event}`,
      latest,history:!receiver && history ? [...history,latest] : undefined};
  }
  async bridge(req) {
    this.calls.push(req.action);
    switch (req.action) {
      case 'prepare':
        this.active = null;
        return {tab:'messages'};
      case 'restart':
        if (this.problems.has('restart')) {
          this.problems.delete('restart');
          throw Object.assign(new UserError('安卓设备暂时无法响应'),{code:'android_unavailable'});
        }
        this.active = null;
        this.pid++;
        return {tab:'messages'};
      case 'watchDirectory':
        if (this.active) assert.equal(req.leaveTitle,title(this.active));
        this.active = null;
        return {complete:true,items:participants.map(person => ({
          alias:person.alias,id:`fingerprint-${person.alias}-${this.views.get(person.alias).event}`,
          unread:this.views.get(person.alias).unread}))};
      case 'openWatched': {
        const person = participants.find(person => person.alias === req.alias);
        assert.equal(req.fingerprint,`fingerprint-${req.alias}-${this.views.get(req.alias).event}`);
        if (this.problems.get(person.alias) === 'row covered') {
          this.views.get(req.alias).unread = false;
          throw Object.assign(new UserError('目标位置有其他界面覆盖'),{code:'nearby_overlay'});
        }
        this.active = person;
        const view = this.requestView(person);
        this.views.get(req.alias).unread = false;
        return view;
      }
      case 'preflight': return req.receiverTitle
        ? this.requestView(participants.find(p => p.receiver === req.device),true) : {};
      case 'bind':
      case 'read': {
        const person = participants.find(p => p.alias === req.alias);
        assert.equal(req.device,phone);
        this.active = person;
        const view = this.requestView(person);
        if (req.action === 'read') {
          assert.equal(req.title,view.title);
          assert.ok(this.views.get(person.alias).unread || req.force,'unread or a verified rescan opens a thread');
        }
        this.views.get(person.alias).unread = false;
        if (this.problems.get(person.alias) === 'wrong title') view.title = '未登记的另一个会话';
        return view;
      }
      case 'scan':
        if (this.active) assert.equal(req.leaveTitle,title(this.active));
        this.active = null;
        return {sessions:req.aliases.map(alias => ({alias,unread:this.views.get(alias).unread}))};
      case 'send': {
        const person = this.active;
        assert.equal(req.title,title(person));
        assert.equal(req.guard,this.requestView(person).guard);
        const previous = this.views.get(person.alias);
        assert.equal(previous.role,'peer');
        const issue = this.problems.get(person.alias);
        if (issue === 'draft changes once') {
          this.problems.delete(person.alias);
          this.drafts.set(person.alias,'刚输入的内容');
        }
        const oldDraft = this.drafts.get(person.alias) || '';
        if (req.expectedDraftHash !== undefined &&
            createHash('sha256').update(oldDraft,'utf8').digest('hex') !== req.expectedDraftHash) {
          throw Object.assign(new UserError('草稿已变化'),{code:'draft_changed'});
        }
        if (issue === 'keyboard once') {
          this.problems.delete(person.alias);
          throw Object.assign(new UserError('输入法遮挡'),{code:'keyboard_busy'});
        }
        this.sent.push({alias:person.alias,incoming:previous.message,body:req.draft});
        if (oldDraft) this.replacements.push({alias:person.alias,oldDraft,body:req.draft});
        this.drafts.delete(person.alias);
        this.views.set(person.alias,{message:req.draft,event:`sent-${previous.event}`,role:'self',unread:false});
        if (issue === 'lost receipt') {
          this.problems.delete(person.alias);
          throw Object.assign(new UserError('回执丢失'),{code:'send_uncertain',uncertain:true});
        }
        return this.requestView(person);
      }
      case 'receiver': {
        const person = participants.find(p => p.receiver === req.device);
        assert.equal(req.receiverTitle,'测试发送机');
        const view = this.requestView(person,true);
        if (view.latest.role === 'peer') {
          if (this.problems.get(person.alias) === 'receiver reset') view.pid++;
          else this.receipts.push({alias:person.alias,body:view.latest.body});
        }
        return view;
      }
      default: throw new Error('Unexpected test bridge action ' + req.action);
    }
  }
}

function setup(t, {live = false} = {}) {
  const store = new Store();
  const routers = [];
  const seenByModel = [];
  const seenPhoneHistory = [];
  const submittedHistory = [];
  const runtime = new TestPhones();
  store.saveConfig(live ? validateConfig({provider:'ark',model:process.env.LIAORAN_MODEL,
    apiKey:process.env.LIAORAN_API_KEY,allowed:true,length:'short',temperature:0.35}) :
    {provider:'local',model:'fixture',baseUrl:'http://127.0.0.1:9999/v1',allowed:true});
  const engine = live && new Dialogue(store, config => {
    const router = new ModelRouter(config);
    const request = router.json.bind(router);
    router.json = (step,system,data,...args) => {
      if (step === 'analysis') submittedHistory.push(data.messages);
      return request(step,system,data,...args);
    };
    routers.push(router);
    return router;
  });
  const dialogue = {execute:async (id,...args) => {
    const contact = store.contact(id);
    const person = participants.find(row => row.alias === contact.name);
    const history = store.detail(id).messages;
    const latest = history.at(-1);
    const other = participants.find(row => row !== person);
    assert.ok(!history.some(message => other.history.includes(message.body) || other.drafts.includes(message.body)));
    seenByModel.push({alias:person.alias,body:latest.body,turns:history.length});
    if (args[1]?.phoneHistory) seenPhoneHistory.push({alias:person.alias,history:args[1].phoneHistory});
    if (engine) return engine.execute(id,...args);
    const draft = person.drafts[person.history.indexOf(latest.body)];
    assert.ok(draft);
    store.updateRevision(id);
    return {content:{inputRevision:contact.revision,plan:{move:'respond'}},candidates:[{tone:'自然型',body:draft}]};
  }};
  const mobile = new MobileConsole(store,dialogue,runtime);
  mobile.session.pollMs = 2;
  t.after(async () => { await mobile.close(); store.close(); });
  const options = {device:phone,contacts,authorized:true,minutes:1,maxSends:2};
  return {mobile,store,runtime,options,routers,seenByModel,seenPhoneHistory,submittedHistory};
}

async function waitFor(condition, timeout = 12_000) {
  const till = Date.now()+timeout;
  while (!condition() && Date.now()<till) await sleep(5);
  assert.ok(condition(),'timed out waiting for a test milestone');
}

test('installer modules handle two alternating rounds, native receipts and a resumed backlog independently',
  {timeout:120_000}, async t => {
    const live = process.env.LIAORAN_MOMO_E2E_LIVE === '1';
    const {mobile,store,runtime,options,routers,seenByModel} = setup(t,{live});
    await mobile.start({...options,mode:'momo'});
    for (const person of participants) runtime.pending(person,0);
    await mobile.session.current.done;
    assert.equal(mobile.status().phase,'completed',mobile.status().error);
    assert.equal(mobile.status().resumeDevice,phone);

    for (const person of participants) runtime.pending(person,1,false);
    await mobile.start({...options,mode:'momo-resume',contacts:undefined});
    await mobile.session.current.done;
    const status = mobile.status();
    assert.equal(status.phase,'completed',status.error);
    assert.equal(runtime.calls.filter(action => action === 'bind').length,2);
    assert.deepEqual(runtime.sent.map(x => x.alias),['青檀','山梨','青檀','山梨']);
    assert.deepEqual(runtime.receipts,runtime.sent.map(({alias,body}) => ({alias,body})));
    assert.deepEqual(seenByModel.map(({alias,turns}) => [alias,turns]),[['青檀',1],['山梨',1],['青檀',3],['山梨',3]]);
    assert.deepEqual(status.contacts.map(row => [row.name,row.sent,row.received]),[['青檀',1,1],['山梨',1,1]]);
    for (const person of participants) {
      const id = status.contacts.find(row => row.name === person.alias).id;
      const rows = store.detail(id).messages;
      assert.deepEqual(rows.map(row => row.role),['peer','self','peer','self']);
      assert.deepEqual(rows.filter(row => row.role === 'peer').map(row => row.body),person.history);
    }
    if (live) t.diagnostic(`4 replies and 4 verified receiver records, ${routers.reduce((n,x) => n+x.requests,0)} real Ark requests`);
  });

test('a changed receiver is reported and the sent reply is never repeated on resume', async t => {
  const {mobile,runtime,options,store} = setup(t);
  await mobile.start({...options,mode:'momo'});
  runtime.problems.set(participants[0].alias,'receiver reset');
  runtime.pending(participants[0],0);
  await mobile.session.current.done;
  const ending = mobile.status();
  assert.equal(ending.phase,'error');
  assert.match(ending.error,/收件手机暂未核对/);
  assert.equal(ending.sent,1);
  assert.equal(ending.contacts[0].received,0);
  assert.equal(runtime.sent.length,1);
  assert.deepEqual(store.detail(ending.contacts[0].id).messages.map(row => row.role),['peer','self']);

  const reads = runtime.calls.filter(action => action === 'read').length;
  await mobile.start({...options,mode:'momo-resume',contacts:undefined});
  await waitFor(() => runtime.calls.filter(action => action === 'read').length >= reads+2);
  await mobile.close();
  assert.equal(runtime.sent.length,1);
});

test('a changed title blocks model access and sends, and only up to ten distinct contacts can register', async t => {
  const {mobile,runtime,options,seenByModel} = setup(t);
  const rows = Array.from({length:11},(_,i) => `${i+10} | 测试对象${i} | 专用核对句用于测试${i}`);
  assert.equal(parseMomoContacts(rows.slice(0,10).join('\n')).length,10);
  assert.throws(() => parseMomoContacts(rows.join('\n')),/最多登记 10/);
  await mobile.start({...options,mode:'momo'});
  runtime.pending(participants[0],0);
  runtime.problems.set(participants[0].alias,'wrong title');
  await mobile.session.current.done;
  const status = mobile.status();
  assert.equal(status.phase,'error');
  assert.match(status.error,/会话与授权对象不一致/);
  assert.equal(seenByModel.length,0);
  assert.equal(runtime.sent.length,0);
});

test('all-session monitoring discovers new arrivals with no pre-registered names',
  {timeout:120_000},async t => {
    const live = process.env.LIAORAN_MOMO_WATCH_LIVE === '1';
    const {mobile,runtime,store,routers,seenPhoneHistory,submittedHistory} = setup(t,{live});
    const known = [
      {event:'older-photo',role:'self',body:'我比较想看鸟翅膀刚张开的照片。'},
      {event:'older-kite',role:'self',body:'我希望广场边边有块空地，放线方便。'}
    ];
    participants.forEach((person,index) => runtime.transcript.set(person.alias,[known[index]]));
    await mobile.start({device:phone,mode:'momo-all',minutes:1,maxSends:2});
    assert.equal(mobile.status().active,true);
    assert.deepEqual(store.contacts(),[]);
    runtime.pending(participants[0],0);
    await waitFor(() => runtime.sent.length===1 || !mobile.status().active,live ? 55_000 : 4_000);
    runtime.pending(participants[1],0);
    await mobile.session.current.done;
    assert.equal(mobile.status().phase,'completed',mobile.status().error);
    assert.deepEqual(runtime.sent.map(row => row.alias),['青檀','山梨']);
    assert.equal(runtime.calls.includes('bind'),false);
    assert.equal(store.contacts().length,2);
    assert.deepEqual(seenPhoneHistory.map(row=>[row.alias,row.history.map(message=>message.body)]),
      participants.map((person,index)=>[person.alias,[known[index].body,person.history[0]]]));
    if (live) {
      assert.deepEqual(submittedHistory.map(messages=>messages.map(row=>row.body)),
        participants.map((person,index)=>[known[index].body,person.history[0]]));
      t.diagnostic(`two newly discovered sessions with verified history; ${routers.reduce((n,r) => n+r.requests,0)} real Ark requests`);
    }
  });

test('a change to an existing conversation detects incoming text without an unread badge', async t => {
  const {mobile,runtime} = setup(t);
  await mobile.start({device:phone,mode:'momo-all',minutes:1,maxSends:1});
  await waitFor(() => mobile.momo.discovery.rows.size===2);
  runtime.pending(participants[0],0,false);
  await waitFor(() => !mobile.status().active,4_000);
  assert.equal(mobile.status().phase,'completed',mobile.status().error);
  assert.deepEqual(runtime.sent.map(row=>row.alias),['青檀']);
});

test('verified unreadable arrivals reply from the same chat and never replay the reply',
  {timeout:120_000},async t => {
  const {mobile,runtime,store} = setup(t);
  const live = process.env.LIAORAN_MOMO_CONTEXT_LIVE === '1';
  if (live) store.saveConfig(validateConfig({provider:'ark',model:process.env.LIAORAN_MODEL,
    apiKey:process.env.LIAORAN_API_KEY,allowed:true,length:'short',temperature:0.35}));
  const [person] = participants;
  const detected = {message:'',event:'unreadable-media',role:'peer',unread:true,verified:true};
  runtime.views.set(person.alias,{...detected});
  runtime.transcript.set(person.alias,[{role:'self',event:'photo-topic',body:'你那天在河边看到了什么？'},
    {role:'peer',event:'photo-answer',body:'看到一只白鹭在水边站了好久。'}]);
  const steps = [];
  const contextual = '白鹭原地站那么久，像是在等鱼自己游过去。';
  mobile.session.dialogue = new Dialogue(store,config => {
    const provider = new ModelRouter(config);
    return {actualModel:config.model,requests:0,tokens:0,trace:[],json:async (step,system,data,...args) => {
      steps.push(step);
      assert.equal(data.latestIncoming.readable,false);
      assert.ok(data.messages.at(-1).body.includes('白鹭'));
      assert.ok(data.messages.every(message => message.body.length));
      if (live) return provider.json(step,system,data,...args);
      return step === 'context-reply' ? {body:contextual,sourceId:data.messages.at(-1).id} : {pass:true};
    }};
  });
  const start = {device:phone,mode:'momo-all',minutes:1,maxSends:1};
  await mobile.start(start);
  await waitFor(() => !mobile.status().active,live ? 55_000 : 4_000);
  assert.equal(mobile.status().phase,'completed',mobile.status().error);
  assert.deepEqual(steps,['context-reply','context-review']);
  const id = store.contacts()[0].id;
  assert.equal(store.detail(id).messages.length,1);
  assert.equal(store.detail(id).messages[0].role,'self');
  assert.equal(runtime.sent.length,1);
  if (live) assert.match(runtime.sent[0].body,/白鹭|水边|河边/);
  else assert.equal(runtime.sent[0].body,contextual);
  runtime.views.set(person.alias,{...detected});
  await mobile.start(start);
  await waitFor(() => runtime.calls.filter(action => action === 'openWatched').length >= 2,4_000);
  await waitFor(() => mobile.status().step === '正在监控陌陌新消息',4_000);
  assert.equal(runtime.sent.length,1);
  await mobile.close();
});

test('auto-reply replaces an existing draft and sends while the previous draft stays out of the model context', async t => {
  const {mobile,runtime,store} = setup(t);
  runtime.pending(participants[0],0);
  runtime.drafts.set('青檀','手机原来的草稿');
  await mobile.start({device:phone,mode:'momo-names',contacts:'青檀',minutes:1,maxSends:1});
  await waitFor(() => !mobile.status().active,4_000);
  assert.equal(mobile.status().phase,'completed',mobile.status().error);
  assert.equal(mobile.status().contacts[0].detected,1);
  assert.deepEqual(runtime.replacements,[{alias:'青檀',oldDraft:'手机原来的草稿',body:participants[0].drafts[0]}]);
  assert.equal(runtime.sent.length,1);
  assert.equal(runtime.drafts.has('青檀'),false);
  const saved = store.detail(store.contacts()[0].id).messages.map(row=>row.body);
  assert.deepEqual(saved,[participants[0].history[0],participants[0].drafts[0]]);
});

test('a draft changed while generating is rechecked before the reply is sent once', async t => {
  const {mobile,runtime} = setup(t);
  runtime.pending(participants[0],0);
  runtime.drafts.set('青檀','第一次的草稿');
  runtime.problems.set('青檀','draft changes once');
  await mobile.start({device:phone,mode:'momo-names',contacts:'青檀',minutes:1,maxSends:1});
  await waitFor(() => !mobile.status().active,4_000);
  assert.equal(mobile.status().phase,'completed',mobile.status().error);
  assert.equal(runtime.calls.filter(action=>action==='send').length,2);
  assert.equal(runtime.calls.filter(action=>action==='restart').length,0);
  assert.deepEqual(runtime.replacements,[{alias:'青檀',oldDraft:'刚输入的内容',body:participants[0].drafts[0]}]);
  assert.equal(runtime.sent.length,1);
});

test('a model decision to wait leaves the draft untouched', async t => {
  const {mobile,runtime,store} = setup(t);
  runtime.pending(participants[0],0);
  runtime.drafts.set('青檀','手机原来的草稿');
  mobile.session.dialogue = {execute:async id=>{
    const {revision} = store.contact(id);
    store.updateRevision(id);
    return {content:{inputRevision:revision,plan:{canWait:true,move:'wait'}},candidates:[]};
  }};
  await mobile.start({device:phone,mode:'momo-names',contacts:'青檀',minutes:1,maxSends:1});
  await waitFor(() => mobile.status().held===1,4_000);
  mobile.stop();
  await mobile.session.current.done;
  assert.equal(runtime.calls.includes('send'),false);
  assert.equal(runtime.drafts.get('青檀'),'手机原来的草稿');
});

test('an upgrade rechecks a verified older binding whose first message had no recorded reply attempt', async t => {
  const {mobile,runtime,store} = setup(t);
  const name = participants[0].alias;
  const scope = createHash('sha256').update(JSON.stringify(['momo-discovery',phone,name])).digest('hex');
  const contact = store.saveContact({name});
  store.saveWatchBinding(scope,contact,['b'.repeat(64)]);
  store.run('INSERT INTO momo_watch_drafts VALUES (?)',scope);
  runtime.pending(participants[0],0,false);
  runtime.drafts.set(name,'旧版留下的草稿');
  await mobile.start({device:phone,mode:'momo-all',minutes:1,maxSends:1});
  await waitFor(() => !mobile.status().active,4_000);
  assert.equal(mobile.status().phase,'completed',mobile.status().error);
  assert.deepEqual(runtime.sent.map(row=>row.alias),['青檀']);
  assert.equal(runtime.replacements[0].oldDraft,'旧版留下的草稿');
  assert.equal(store.watchBinding(scope).draft_waiting,0);
  assert.equal(store.contacts().length,1);
});

test('starting the monitor rechecks a new tail after an earlier verified reply even without an unread badge', async t => {
  const {mobile,runtime,store} = setup(t);
  const [person] = participants;
  const scope = createHash('sha256').update(JSON.stringify(['momo-discovery',phone,person.alias])).digest('hex');
  const contact = store.saveContact({name:person.alias});
  store.saveWatchBinding(scope,contact,['b'.repeat(64)]);
  store.mobileIngest(contact,scope,[{id:'turn-0',body:person.history[0]}],'turn-0');
  store.mobileTransition(scope,'turn-0','pending','sending',person.drafts[0]);
  store.mobileReceipt(contact,scope,'turn-0','sent-turn-0',person.drafts[0]);
  runtime.pending(person,1,false);
  await mobile.start({device:phone,mode:'momo-all',minutes:1,maxSends:1});
  await waitFor(() => !mobile.status().active,4_000);
  assert.equal(mobile.status().phase,'completed',mobile.status().error);
  assert.deepEqual(runtime.sent.map(row=>[row.alias,row.incoming]),[[person.alias,person.history[1]]]);
  assert.equal(store.watchEventState(scope,'turn-0'),'sent');
  assert.equal(store.watchEventState(scope,'turn-1'),'sent');
});

test('nickname-only monitoring resumes an unsent draft path after app restart and ignores unselected chats', async t => {
  const {mobile,runtime} = setup(t);
  runtime.pending(participants[0],0);
  runtime.pending(participants[1],0);
  runtime.problems.set(participants[0].alias,'keyboard once');
  await mobile.start({device:phone,mode:'momo-names',contacts:'青檀',minutes:1,maxSends:1});
  await waitFor(() => !mobile.status().active,4_000);
  assert.equal(mobile.status().phase,'completed',mobile.status().error);
  assert.deepEqual(runtime.sent.map(row => row.alias),['青檀']);
  assert.equal(runtime.calls.filter(action => action === 'restart').length,1);
  assert.equal(runtime.calls.filter(action => action === 'send').length,2);
});

test('all-session monitoring skips the idle interval when another verified conversation is queued', async t => {
  const {mobile,runtime} = setup(t);
  mobile.session.pollMs = 10_000;
  runtime.pending(participants[0],0);
  runtime.pending(participants[1],0);
  await mobile.start({device:phone,mode:'momo-all',minutes:1,maxSends:2});
  await waitFor(() => !mobile.status().active,4_000);
  assert.equal(mobile.status().phase,'completed',mobile.status().error);
  assert.deepEqual(runtime.sent.map(row => row.alias),['青檀','山梨']);
});

test('startup keeps queued unread conversations ahead of new arrivals even after a badge clears',
  {timeout:150_000},async t => {
  const live = process.env.LIAORAN_MOMO_STARTUP_LIVE === '1';
  const {mobile,runtime,routers} = setup(t,{live});
  const [first,second] = participants;
  runtime.pending(first,0);
  runtime.pending(second,0);
  const bridge = runtime.bridge.bind(runtime);
  let directoryLoading = false;
  runtime.bridge = async request => {
    const reply = await bridge(request);
    if (request.action === 'watchDirectory' && directoryLoading) {
      directoryLoading = false;
      return {...reply,items:[]};
    }
    if (request.action === 'send' && runtime.sent.length === 1) {
      runtime.views.get(second.alias).unread = false;
      runtime.pending(first,1);
      directoryLoading = true;
    }
    return reply;
  };
  await mobile.start({device:phone,mode:'momo-all',minutes:live ? 3 : 1,maxSends:3});
  await waitFor(() => runtime.sent.length >= 2 || !mobile.status().active,live ? 75_000 : 4_000);
  assert.notEqual(mobile.status().phase,'error',mobile.status().error);
  assert.deepEqual(runtime.sent.slice(0,2).map(row => row.incoming),[first.history[0],second.history[0]]);
  await waitFor(() => !mobile.status().active,live ? 65_000 : 4_000);
  assert.equal(mobile.status().phase,'completed',mobile.status().error);
  assert.deepEqual(runtime.sent.map(row => row.incoming),[first.history[0],second.history[0],first.history[1]]);
  if (live) t.diagnostic(`${routers.reduce((n,r) => n+r.requests,0)} real Ark requests`);
});

test('resuming checks messages that arrived while stopped within the previous nickname scope', async t => {
  const {mobile,runtime,store} = setup(t);
  const [first,second] = participants;
  runtime.pending(first,0);
  await mobile.start({device:phone,mode:'momo-names',contacts:first.alias,minutes:1,maxSends:1});
  await waitFor(() => !mobile.status().active,4_000);
  assert.equal(mobile.status().phase,'completed',mobile.status().error);
  runtime.pending(first,1);
  runtime.pending(second,0);
  await mobile.start({device:phone,mode:'momo-resume',minutes:1,maxSends:1});
  await waitFor(() => !mobile.status().active,4_000);
  assert.equal(mobile.status().phase,'completed',mobile.status().error);
  assert.deepEqual(runtime.sent.map(row => row.incoming),first.history);
  assert.equal(store.contacts().length,1);
});

test('a blocked row is rechecked without restarting or losing the other incoming conversation', async t => {
  const {mobile,runtime} = setup(t);
  runtime.pending(participants[0],0);
  runtime.pending(participants[1],0);
  runtime.problems.set('青檀','row covered');
  await mobile.start({device:phone,mode:'momo-all',minutes:1,maxSends:2});
  await waitFor(() => runtime.sent.length===1);
  assert.deepEqual(runtime.sent.map(row=>row.alias),['山梨']);
  assert.equal(runtime.views.get('青檀').unread,false);
  assert.match(mobile.momo.waitingNotice(),/稍后重新核对/);
  assert.equal(runtime.calls.includes('restart'),false);
  runtime.problems.delete('青檀');
  mobile.momo.discovery.rechecks.get('青檀').retryAt = 0;
  await waitFor(() => !mobile.status().active);
  assert.deepEqual(runtime.sent.map(row=>row.alias),['山梨','青檀']);
  assert.equal(runtime.calls.includes('restart'),false);
});

test('persistent app startup failures back off and still retry after two failures', async () => {
  const failure = Object.assign(new UserError('设备未响应'),{code:'android_unavailable'});
  const operations = [];
  const waits = [];
  const notices = [];
  let restarts = 0;
  const runtime = {bridge:async ({action})=>{
    operations.push(action);
    if (action==='prepare' || action==='restart' && ++restarts < 5) throw failure;
    return {tab:'messages'};
  }};
  const monitor = new MomoMonitor(runtime,null,phone);
  monitor.startDiscovery();
  await assert.rejects(monitor.watch(),{code:'android_unavailable'});
  const control = {stopped:()=>false,pause:async ms=>waits.push(ms),step:message=>notices.push(message)};
  assert.equal(await monitor.restore(failure,control),true);
  assert.deepEqual(operations,['prepare','restart','restart','restart','restart','restart']);
  assert.deepEqual(waits,[2000,4000,8000,16000]);
  assert.match(notices.at(-1),/重新打开陌陌/);
});

test('monitor can start under an overlay and processes the already unread chat after restart', async t => {
  const {mobile,runtime} = setup(t);
  runtime.pending(participants[0],0);
  const bridge = runtime.bridge.bind(runtime);
  runtime.bridge = async request => {
    if (request.action === 'prepare') throw Object.assign(new UserError('消息页有遮挡'),{code:'nearby_overlay'});
    return bridge(request);
  };
  const started = await mobile.start({device:phone,mode:'momo-all',minutes:1,maxSends:1});
  assert.equal(started.active,true);
  await mobile.session.current.done;
  assert.equal(mobile.status().phase,'completed',mobile.status().error);
  assert.deepEqual(runtime.calls.slice(0,3),['restart','watchDirectory','openWatched']);
  assert.deepEqual(runtime.sent.map(row => row.alias),['青檀']);
});

test('monitor resumes a pending reply after a transient model response without restarting the phone app', {timeout:15000},async t => {
  const {mobile,runtime,store} = setup(t);
  const execute = mobile.session.dialogue.execute;
  let attempts = 0;
  const router = new ModelRouter(store.config(),async () => new Response('{}',{status:503}));
  mobile.session.dialogue.execute = async (...args) => {
    if (++attempts === 1) await router.json('fixture','system',{},32);
    return execute(...args);
  };
  runtime.pending(participants[0],0);
  await mobile.start({device:phone,mode:'momo-all',minutes:1,maxSends:1});
  await waitFor(() => /模型服务暂时不可用/.test(mobile.status().step));
  assert.equal(runtime.views.get('青檀').unread,false);
  await mobile.session.current.done;
  assert.equal(mobile.status().phase,'completed',mobile.status().error);
  assert.equal(attempts,2);
  assert.deepEqual(runtime.sent.map(row => row.alias),['青檀']);
  assert.equal(runtime.calls.includes('restart'),false);
});

test('monitor waits for the same USB phone and replies to the unread message after reconnecting',
  {timeout:150_000},async t => {
  const live = process.env.LIAORAN_MOMO_USB_LIVE === '1';
  const {mobile,runtime,routers} = setup(t,{live});
  const [first,second] = participants;
  const bridge = runtime.bridge.bind(runtime);
  let connected = true;
  runtime.bridge = async request => {
    assert.equal(request.device,phone);
    if (!connected) throw Object.assign(new UserError('ADB 设备未连接'),{code:'device_not_authorized'});
    return bridge(request);
  };
  runtime.pending(first,0);
  await mobile.start({device:phone,mode:'momo-all',minutes:live ? 3 : 1,maxSends:2});
  await waitFor(() => runtime.sent.length === 1 || !mobile.status().active,live ? 65_000 : 12_000);
  assert.equal(runtime.sent.length,1,mobile.status().error);
  connected = false;
  await waitFor(() => /等待原设备/.test(mobile.status().step) || !mobile.status().active);
  assert.equal(mobile.status().active,true,mobile.status().error);
  runtime.pending(second,0);
  connected = true;
  await waitFor(() => !mobile.status().active,live ? 65_000 : 6_000);
  assert.equal(mobile.status().phase,'completed',mobile.status().error);
  assert.deepEqual(runtime.sent.map(row => row.alias),[first.alias,second.alias]);
  assert.equal(runtime.calls.includes('restart'),false);
  if (live) t.diagnostic(`${routers.reduce((n,r) => n+r.requests,0)} real Ark requests`);
});

test('a disconnect before the send click keeps the reply pending and sends just once after recovery', async t => {
  const {mobile,runtime,store} = setup(t);
  const [person] = participants;
  const bridge = runtime.bridge.bind(runtime);
  let disconnectedOnce = false;
  runtime.bridge = async request => {
    if (request.action === 'send' && !disconnectedOnce) {
      disconnectedOnce = true;
      throw Object.assign(new UserError('ADB 设备未连接'),{code:'device_not_authorized'});
    }
    return bridge(request);
  };
  runtime.pending(person,0);
  await mobile.start({device:phone,mode:'momo-all',minutes:1,maxSends:1});
  await waitFor(() => /等待原设备/.test(mobile.status().step) || !mobile.status().active);
  assert.equal(mobile.status().active,true,mobile.status().error);
  assert.deepEqual(store.exportData().mobile_events.map(row => row.state),['pending']);
  await waitFor(() => !mobile.status().active,6_000);
  assert.equal(mobile.status().phase,'completed',mobile.status().error);
  assert.deepEqual(runtime.sent.map(row => row.alias),[person.alias]);
  assert.equal(runtime.calls.includes('restart'),false);
});

test('lost send receipt is isolated and all-session monitoring continues to another person', async t => {
  const {mobile,runtime,store} = setup(t);
  runtime.pending(participants[0],0);
  runtime.problems.set(participants[0].alias,'lost receipt');
  await mobile.start({device:phone,mode:'momo-all',minutes:1,maxSends:1});
  await waitFor(() => runtime.calls.includes('restart'),4_000);
  runtime.pending(participants[1],0);
  await waitFor(() => !mobile.status().active,4_000);
  assert.equal(mobile.status().phase,'completed',mobile.status().error);
  assert.deepEqual(runtime.sent.map(row => row.alias),['青檀','山梨']);
  assert.deepEqual(store.exportData().mobile_events.map(row => row.state).sort(),['sent','uncertain']);
});

test('monitor retries a failed app restart and sends the pending reply once', async t => {
  const {mobile,runtime} = setup(t);
  runtime.pending(participants[0],0);
  runtime.problems.set(participants[0].alias,'keyboard once');
  runtime.problems.set('restart',true);
  await mobile.start({device:phone,mode:'momo-names',contacts:'青檀',minutes:1,maxSends:1});
  await waitFor(() => /正在等待陌陌恢复/.test(mobile.status().step));
  assert.equal(mobile.status().active,true);
  await mobile.session.current.done;
  assert.equal(mobile.status().phase,'completed',mobile.status().error);
  assert.equal(runtime.calls.filter(action => action === 'restart').length,2);
  assert.deepEqual(runtime.sent.map(row => row.alias),['青檀']);
});

test('stopping during the restart delay cancels the wait without sending', async t => {
  const {mobile,runtime} = setup(t);
  runtime.pending(participants[0],0);
  runtime.problems.set(participants[0].alias,'keyboard once');
  runtime.problems.set('restart',true);
  await mobile.start({device:phone,mode:'momo-all',minutes:1,maxSends:1});
  await waitFor(() => /正在等待陌陌恢复/.test(mobile.status().step));
  mobile.stop();
  await mobile.session.current.done;
  assert.equal(mobile.status().phase,'stopped',mobile.status().error);
  assert.equal(runtime.calls.filter(action => action === 'restart').length,1);
  assert.deepEqual(runtime.sent,[]);
});
