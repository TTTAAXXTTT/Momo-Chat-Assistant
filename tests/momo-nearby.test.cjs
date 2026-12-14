const assert = require('node:assert/strict');
const test = require('node:test');
const path = require('node:path');
const root = path.resolve(process.env.LIAORAN_TEST_APP_ROOT || path.join(__dirname,'..'));
const app = name => require(path.join(root,'src',name));
const { Store } = app('core/store.cjs');
const { UserError } = app('core/privacy.cjs');
const { MobileConsole } = app('main/mobile-console.cjs');
const { MomoNearby } = app('main/momo-nearby.cjs');

const card = {id:'a'.repeat(64),alias:'测试对象',status:'在线',summary:'正在挑照片'};
const indexGuard = 'b'.repeat(64);
const profileGuard = 'c'.repeat(64);
const identity = 'd'.repeat(64);
const device = 'usb-a';
const body = '嗨，看见你也喜欢拍照。';

function harness(t, {items = [card], failure, reply, mode = 'text', returnFails = false, blankOutgoing = false,
  store = new Store()} = {}) {
  t.after(() => store.close());
  const calls = [];
  const runtime = {bridge:async input => {
    calls.push(input);
    if (input.action === 'nearbyList') return {guard:indexGuard,items};
    if (input.action === 'nearbyOpen') return {guard:profileGuard,identity,alias:card.alias,canGreet:true,mode};
    if (input.action === 'nearbyNavigate' || input.action === 'restart') {
      if (returnFails instanceof Error) throw returnFails;
      if (returnFails) throw new UserError('手机画面已变化');
      return {tab:input.tab};
    }
    if (failure) throw failure;
    const latest = {role:'self',body:blankOutgoing ? '' : reply || input.draft,verified:true};
    return {alias:card.alias,latest,submitted:input.draft,origin:{guard:profileGuard}};
  }};
  return {store,calls,runtime,nearby:new MomoNearby(runtime,store)};
}

async function selectCard(nearby) {
  await nearby.list({device});
  return nearby.open({device,id:card.id});
}

test('refresh only reads, and greeting consumes the verified device and profile token', async t => {
  const {nearby,store,calls} = harness(t);
  await nearby.list({device,refresh:true});
  assert.equal(calls[0].refresh,true);
  const profile = await nearby.open({device,id:card.id});
  assert.equal(calls[1].guard,indexGuard);
  await assert.rejects(nearby.greet({device:'usb-b',token:profile.token,draft:body,confirmed:true}),/重新读取/);
  assert.equal(calls.length,2);
  assert.deepEqual(await nearby.greet({device,token:profile.token,draft:body}),
    {status:'sent',homeReturned:true});
  assert.equal(calls[2].guard,profileGuard);
  assert.equal(calls[2].identity,identity);
  assert.equal(calls[3].action,'nearbyNavigate');
  assert.equal(calls[3].tab,'home');
  assert.equal(store.nearbyGreeting(identity),'sent');
  await assert.rejects(nearby.greet({device,token:profile.token,draft:body,confirmed:true}),/重新读取/);
  assert.equal((await selectCard(nearby)).canGreet,false);
  assert.equal(calls.filter(row => row.action === 'nearbyGreet').length,1);
});

test('greeting composer requires explicit text, and a return failure preserves the receipt', async t => {
  const {nearby,store,calls} = harness(t,{mode:'native',returnFails:true});
  const profile = await selectCard(nearby);
  assert.equal(profile.mode,'native');
  await assert.rejects(nearby.greet({device,token:profile.token,confirmed:true}),/必填/);
  assert.deepEqual(await nearby.greet({device,token:profile.token,confirmed:true,draft:'你好'}),
    {status:'sent',homeReturned:false});
  assert.equal(calls[2].mode,'native');
  assert.equal(calls[2].draft,'你好');
  assert.equal(store.nearbyGreeting(identity),'sent');
});

test('same-name cards remain visible and block Android navigation', async t => {
  const {nearby,calls} = harness(t,{items:[card,{...card,id:'e'.repeat(64)}]});
  const rows = (await nearby.list({device})).items;
  assert.equal(rows.length,2);
  assert.ok(rows.every(row => row.ambiguous));
  await assert.rejects(nearby.open({device,id:card.id}),/同名/);
  assert.equal(calls.length,1);
});

test('popup before sending releases the reservation and requires a fresh selection', async t => {
  const {nearby,store,calls} = harness(t,{failure:new UserError('发现弹窗，已暂停')});
  const profile = await selectCard(nearby);
  await assert.rejects(nearby.greet({device,token:profile.token,draft:body,confirmed:true}),/弹窗/);
  assert.equal(store.nearbyGreeting(identity),undefined);
  await assert.rejects(nearby.greet({device,token:profile.token,draft:body,confirmed:true}),/重新读取/);
  assert.equal(calls.filter(row => row.action === 'nearbyGreet').length,1);
});

test('a confirmed Nearby overlay before sending stops without restarting the app', async t => {
  const overlay = Object.assign(new UserError('发现弹窗，已暂停'), {code:'nearby_overlay'});
  const {store,calls,runtime} = harness(t,{failure:overlay});
  const mobile = new MobileConsole(store,{},runtime);
  await mobile.nearbyAction('list',{device});
  const profile = await mobile.nearbyAction('open',{device,id:card.id});
  await assert.rejects(mobile.nearbyAction('greet',{device,token:profile.token,draft:body}),/弹窗/);
  assert.deepEqual(calls.map(row=>row.action),['nearbyList','nearbyOpen','nearbyGreet']);
  assert.equal(store.nearbyGreeting(identity),undefined);
});

test('an overlay on the way home preserves the sent receipt and stops navigation', async t => {
  const overlay = Object.assign(new UserError('发现弹窗，已暂停'), {code:'nearby_overlay'});
  const {nearby,store,calls} = harness(t,{returnFails:overlay});
  const profile = await selectCard(nearby);
  assert.deepEqual(await nearby.greet({device,token:profile.token,draft:body}),{status:'sent',homeReturned:false});
  assert.equal(store.nearbyGreeting(identity),'sent');
  assert.equal(calls.filter(row=>row.action==='restart').length,0);
});

test('greeting verifies exact submitted text and the same chat outgoing bubble when its text cannot be read', async t => {
  const {nearby,store,calls} = harness(t,{blankOutgoing:true});
  const profile = await selectCard(nearby);
  assert.deepEqual(await nearby.greet({device,token:profile.token,draft:body}),
    {status:'sent',homeReturned:true,verifiedBy:'draft-and-bubble'});
  assert.equal(store.nearbyGreeting(identity),'sent');
  assert.deepEqual(calls.map(row => row.action),['nearbyList','nearbyOpen','nearbyGreet','nearbyNavigate']);
  assert.equal(calls.at(-1).origin.guard,profileGuard);
});

test('changed receipt stays uncertain across database reopen and blocks another greeting', async t => {
  let stored;
  const vault = {read:() => stored,write:data => {stored = Buffer.from(data);}};
  const first = harness(t,{store:new Store(vault),reply:body.replace('。','？')});
  const profile = await selectCard(first.nearby);
  assert.deepEqual(await first.nearby.greet({device,token:profile.token,draft:body}),{status:'uncertain',recovered:true});
  const second = harness(t,{store:new Store(vault)});
  assert.equal(second.store.nearbyGreeting(identity),'uncertain');
  assert.equal((await selectCard(second.nearby)).canGreet,false);
  second.store.clearAll();
  assert.equal(second.store.nearbyGreeting(identity),undefined);
});

test('nearby work holds the device while a list request is in flight', async t => {
  const store = new Store();
  t.after(() => store.close());
  let finish;
  const runtime = {bridge:() => new Promise(resolve => {finish = resolve;})};
  const mobile = new MobileConsole(store,{},runtime);
  const reading = mobile.nearbyAction('list',{device});
  assert.equal(mobile.status().nearbyBusy,true);
  assert.throws(() => mobile.historyAction('directory',{device}),/附近/);
  assert.throws(() => mobile.assertIdleContact(),/附近/);
  await assert.rejects(mobile.start({device}),/陌陌操作/);
  finish({guard:indexGuard,items:[]});
  await reading;
  assert.equal(mobile.status().nearbyBusy,false);
});

test('automatic nearby refreshes, sends sequentially to new eligible profiles, and skips known recipients', async t => {
  const store = new Store();
  t.after(() => store.close());
  const second = {...card,alias:'第二位测试对象',id:'e'.repeat(64)};
  const secondIdentity = 'f'.repeat(64);
  const calls = [];
  let refreshes = 0;
  store.reserveNearbyGreeting(identity);
  store.finishNearbyGreeting(identity,'sent');
  const mobile = new MobileConsole(store,{}, {bridge:async request => {
    calls.push(request);
    if (request.action === 'nearbyList') {
      if (request.refresh) refreshes++;
      return {guard:indexGuard,items:refreshes === 1 ? [card] : [card,second]};
    }
    if (request.action === 'nearbyOpen') {
      const first = request.fingerprint === card.id;
      return {guard:profileGuard,identity:first ? identity : secondIdentity,alias:first ? card.alias : second.alias,
        mode:'native',canGreet:true};
    }
    if (request.action === 'nearbyGreet') return {alias:second.alias,latest:{role:'self',body:request.draft},origin:{guard:profileGuard}};
    return {tab:'home'};
  }});
  const run = mobile.nearbyAction('autoGreet',{device,draft:body,maxSends:1,minutes:1});
  await assert.rejects(mobile.nearbyAction('list',{device}),/安卓操作/);
  const result = await run;
  assert.deepEqual(result,{active:false,sent:1,uncertain:0,skipped:1,refreshes:2,step:'已达到本次发送上限',stopping:false});
  assert.deepEqual(calls.map(row=>row.action),['nearbyList','nearbyOpen','nearbyReturnProfile','nearbyList',
    'nearbyList','nearbyOpen','nearbyGreet','nearbyNavigate']);
  assert.deepEqual(calls.filter(row=>row.action==='nearbyList').map(row=>row.refresh),[true,false,true]);
  assert.equal(store.nearbyGreeting(secondIdentity),'sent');
});

function recoveryBatch(t,handle) {
  const store = new Store();
  t.after(() => store.close());
  const second = {...card,alias:'另一个测试对象',id:'e'.repeat(64)};
  const profiles = new Map([[card.id,{alias:card.alias,identity}],[second.id,{alias:second.alias,identity:'f'.repeat(64)}]]);
  const calls = [];
  const nearby = new MomoNearby({bridge:async request => {
    assert.equal(request.device,device);
    calls.push(request);
    const override = await handle(request,nearby,calls);
    if (override) return override;
    if (request.action === 'nearbyList') return {guard:indexGuard,items:[card,second]};
    if (request.action === 'nearbyOpen') return {guard:profileGuard,canGreet:true,mode:'native',
      ...profiles.get(request.fingerprint)};
    if (request.action === 'nearbyGreet') return {alias:request.alias,latest:{role:'self',body:request.draft},origin:{guard:profileGuard}};
    return {tab:request.tab};
  }},store);
  return {nearby,store,calls,second};
}

const bridgeError = (code,uncertain = false) =>
  Object.assign(new UserError('测试安卓恢复'),{code,uncertain});

test('automatic nearby resumes the same batch after a pre-send overlay and after a return-home overlay', async t => {
  let overlayBefore = true, overlayAfter = true;
  const {nearby,store,calls,second} = recoveryBatch(t,request => {
    if (request.action === 'nearbyGreet' && overlayBefore) {
      overlayBefore = false;
      throw bridgeError('nearby_overlay');
    }
    if (request.action === 'nearbyNavigate' && overlayAfter) {
      overlayAfter = false;
      throw bridgeError('nearby_overlay');
    }
  });
  const result = await nearby.autoGreet({device,draft:body,maxSends:2,minutes:1});
  assert.equal(result.sent,2);
  assert.equal(result.uncertain,0);
  assert.deepEqual(calls.filter(row=>row.action==='nearbyGreet').map(row=>row.alias),[card.alias,card.alias,second.alias]);
  assert.deepEqual(calls.filter(row=>row.action==='restart').map(row=>row.tab),['home','home']);
  assert.equal(store.nearbyGreeting(identity),'sent');
});

test('automatic nearby isolates an uncertain send and counts it toward the limit', async t => {
  let reads = 0;
  const {nearby,store,calls,second} = recoveryBatch(t,request => {
    if (request.action === 'nearbyGreet' && request.identity === identity) throw bridgeError('android_bridge_timeout',true);
    if (request.action === 'nearbyList' && reads++ > 0) {
      return {guard:indexGuard,items:[{...card,id:'9'.repeat(64)},second]};
    }
  });
  const result = await nearby.autoGreet({device,draft:body,maxSends:2,minutes:1});
  assert.equal(result.step,'已达到本次发送上限');
  assert.equal(result.sent,1);
  assert.equal(result.uncertain,1);
  assert.deepEqual(calls.filter(row=>row.action==='nearbyGreet').map(row=>row.alias),[card.alias,second.alias]);
  assert.equal(store.nearbyGreeting(identity),'uncertain');
});

test('automatic nearby preserves its limits and retries after refresh failure, restart failure and USB loss', async t => {
  let reads = 0, restarts = 0;
  const {nearby,calls} = recoveryBatch(t,request => {
    if (request.action === 'nearbyList' && reads++ === 0) throw bridgeError('nearby_refresh');
    if (request.action === 'restart') {
      if (++restarts === 1) throw bridgeError('android_unavailable');
      if (restarts === 2) throw bridgeError('device_not_authorized');
    }
  });
  const result = await nearby.autoGreet({device,draft:body,maxSends:1,minutes:1});
  assert.equal(result.sent,1);
  assert.equal(result.refreshes,1);
  assert.deepEqual(calls.slice(0,5).map(row=>row.action),['nearbyList','restart','restart','restart','nearbyList']);
});

test('stopping automatic nearby cancels remaining restart attempts', async t => {
  const {nearby,calls} = recoveryBatch(t,(request,runner) => {
    if (request.action === 'nearbyList') throw bridgeError('nearby_refresh');
    runner.stopBatch();
    throw bridgeError('nearby_overlay');
  });
  const result = await nearby.autoGreet({device,draft:body,maxSends:1,minutes:1});
  assert.match(result.step,/已停止/);
  assert.deepEqual(calls.map(row=>row.action),['nearbyList','restart']);
});

test('stopping automatic nearby while refreshing does not select any profile', async t => {
  const store = new Store();
  t.after(() => store.close());
  let finish;
  const calls = [];
  const nearby = new MomoNearby({bridge:request => {
    calls.push(request.action);
    return new Promise(resolve=>{finish=resolve;});
  }},store);
  const run = nearby.autoGreet({device,draft:body,maxSends:3,minutes:1});
  assert.equal(nearby.stopBatch().stopping,true);
  finish({guard:indexGuard,items:[card]});
  assert.match((await run).step,/已停止/);
  assert.deepEqual(calls,['nearbyList']);
});
