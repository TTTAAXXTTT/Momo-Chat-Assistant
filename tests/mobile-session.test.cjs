const assert = require('node:assert/strict');
const { test } = require('node:test');
const { Store } = require('../src/core/store.cjs');
const { MobileSession } = require('../src/core/mobile-session.cjs');
const { UserError } = require('../src/core/privacy.cjs');

const contact = '聊然验收 · 河边鱼友';
const profile = 'android-fixture';
const scope = 'fixture-session-1';
const inbound1 = {id:'in-1',body:'河边发现了几只白鹭。'};
const inbound2 = {id:'in-2',body:'靠木桥那段也看得到。'};
const draft1 = '木桥那边视野开阔，正好能看清它们。';
const draft2 = '等光线柔和一点，木桥这段应该挺好拍。';
const receipt1 = {id:'out-1',body:draft1};
const receipt2 = {id:'out-2',body:draft2};

function view(inbound, outgoing = [], extra = {}) {
  return {
    contact, inbound, outgoing, outgoingCount:outgoing.length,
    lastInboundId:inbound.at(-1)?.id ?? null, lastRole:inbound.length ? 'peer' : null, draft:'',
    ...extra
  };
}

function setup(t, { inspect, send, plan, maxSends = 1 }) {
  const store = new Store();
  t.after(() => store.close());
  const id = store.newMobileContact('fixture-session-1');
  store.saveConfig({provider:'generic',baseUrl:'http://127.0.0.1:9999/v1',model:'fixture-model',allowed:true});
  const calls = {inspect:[], send:[], plan:[]};
  const bridge = async request => {
    calls[request.op].push(request);
    const expected = {device:'emulator-5554', profile, expectedContact:contact};
    for (const [field,value] of Object.entries(expected)) assert.equal(request[field],value);
    if (request.op === 'inspect') return inspect(request,calls.inspect.length);
    assert.equal(request.pendingDraft,'');
    return send(request,calls.send.length);
  };
  const dialogue = {execute:async (contactId,stage,options) => {
    assert.equal(contactId,id);
    assert.equal(stage,'reply');
    assert.deepEqual(options,{goal:'auto'});
    const latest = store.detail(id).messages.at(-1);
    calls.plan.push(latest);
    const body = plan ? await plan(latest,calls.plan.length) : draft1;
    const inputRevision = store.contact(id).revision;
    store.updateRevision(id);
    return {
      content:{inputRevision,plan:{canWait:body === null,move:'wait'}},
      candidates:body === null ? [] : [{tone:'自然型',body}]
    };
  }};
  const session = new MobileSession(store,dialogue,bridge,{pollMs:2,maxMs:750});
  const settings = {profile,device:'emulator-5554',contactId:id,scope,expectedContact:contact,maxSends};
  const messages = () => store.detail(id).messages.map(({role,body}) => ({role,body}));
  const events = () => store.all('SELECT incoming_id,state,outgoing_id,draft FROM mobile_events ORDER BY incoming_id');
  async function run() {
    session.start(settings);
    await session.current.done;
    return session.status();
  }
  return {store,session,calls,settings,messages,events,run};
}

test('Android session records two verified turns and deduplicates repeated poll snapshots', async t => {
  const {run,calls,messages,events} = setup(t,{
    maxSends:2,
    inspect:(_request,index) => index === 1 ? view([inbound1]) :
      index <= 3 ? view([inbound1],[receipt1],{lastRole:'self'}) : view([inbound1,inbound2],[receipt1]),
    plan:(_latest,index) => index === 1 ? draft1 : draft2,
    send:(request,index) => {
      assert.equal(request.messageId,index === 1 ? 'in-1' : 'in-2');
      assert.equal(request.outgoingCount,index-1);
      assert.equal(request.draft,index === 1 ? draft1 : draft2);
      return index === 1 ? receipt1 : receipt2;
    }
  });
  assert.deepEqual(await run(),{
    phase:'completed',step:'已达到本次发送上限',sent:2,held:0,active:false,
    contactId:calls.plan[0]?.contact_id,maxSends:2,error:undefined
  });
  assert.deepEqual(calls.inspect.map(request => request.open),[true,false,false,false]);
  assert.deepEqual(messages(),[
    {role:'peer',body:inbound1.body},{role:'self',body:draft1},
    {role:'peer',body:inbound2.body},{role:'self',body:draft2}
  ]);
  assert.deepEqual(events().map(row => [row.incoming_id,row.state,row.outgoing_id]),[
    ['in-1','sent','out-1'],['in-2','sent','out-2']
  ]);
});

test('an already-replied inbound is ingested but never generates a second response', async t => {
  const h = setup(t,{
    inspect:(_request,index) => {
      if (index === 2) h.session.stop();
      return view([inbound1],[receipt1],{lastRole:'self'});
    },
    send:() => assert.fail('outgoing should not be replayed')
  });
  assert.equal((await h.run()).phase,'stopped');
  assert.equal(h.calls.plan.length,0);
  assert.equal(h.calls.send.length,0);
  assert.deepEqual(h.messages(),[{role:'peer',body:inbound1.body}]);
  assert.equal(h.events()[0].state,'seen');
});

test('an incoming change before a click discards the stale draft and plans against the new inbound', async t => {
  const h = setup(t,{
    inspect:(_request,index) => index === 1 ? view([inbound1]) : view([inbound1,inbound2]),
    plan:(_latest,index) => index === 1 ? draft1 : draft2,
    send:(request,index) => {
      if (index === 1) throw Object.assign(new UserError('安卓最新来信已变化'),{code:'inbound_changed',uncertain:false});
      assert.equal(request.messageId,'in-2');
      return receipt2;
    }
  });
  assert.equal((await h.run()).sent,1);
  assert.deepEqual(h.calls.plan.map(message => message.body),[inbound1.body,inbound2.body]);
  assert.deepEqual(h.events().map(row => [row.incoming_id,row.state]),[['in-1','seen'],['in-2','sent']]);
  assert.deepEqual(h.messages().map(message => message.body),[inbound1.body,inbound2.body,draft2]);
});

test('a phone draft is preserved without importing or sending a replacement', async t => {
  const h = setup(t,{
    inspect:() => view([inbound1],[],{draft:'原有草稿'}),
    send:() => assert.fail('should preserve existing draft')
  });
  assert.match((await h.run()).error,/草稿/);
  assert.deepEqual(h.messages(),[]);
  assert.equal(h.calls.plan.length,0);
  assert.equal(h.calls.send.length,0);
});

test('a different contact cannot be imported or sent a reply', async t => {
  const h = setup(t,{
    inspect:() => view([inbound1],[],{contact:'未获授权的联系人'}),
    send:() => assert.fail('should not operate an unrelated contact')
  });
  assert.match((await h.run()).error,/对象不一致/);
  assert.deepEqual(h.messages(),[]);
  assert.equal(h.calls.plan.length,0);
  assert.equal(h.calls.send.length,0);
});

test('an uncertain send is never replayed across a session restart', async t => {
  const h = setup(t,{
    inspect:() => view([inbound1]),
    send:() => {throw Object.assign(new UserError('设备已失联'),{code:'send_uncertain',uncertain:true});}
  });
  assert.match((await h.run()).error,/发送结果待核对/);
  assert.equal(h.events()[0].state,'uncertain');
  assert.match((await h.run()).error,/发送结果待核对/);
  assert.equal(h.calls.send.length,1);
  assert.deepEqual(h.messages(),[{role:'peer',body:inbound1.body}]);
});

test('a mismatching receipt never becomes a local outgoing message', async t => {
  const h = setup(t,{
    inspect:() => view([inbound1]),
    send:() => ({id:'out-1',body:'另一条文字'})
  });
  assert.match((await h.run()).error,/回读同一条完整消息/);
  assert.equal(h.events()[0].state,'uncertain');
  assert.deepEqual(h.messages(),[{role:'peer',body:inbound1.body}]);
});

test('stopping during planning prevents the already-generated reply from reaching Android', async t => {
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const h = setup(t,{
    inspect:() => view([inbound1]),
    plan:() => {started.resolve(); return finish.promise;},
    send:() => assert.fail('cancelled reply should never reach Android')
  });
  const run = h.run();
  await started.promise;
  h.session.stop();
  finish.resolve(draft1);
  assert.equal((await run).phase,'stopped');
  assert.equal(h.calls.send.length,0);
  assert.equal(h.events()[0].state,'pending');
  assert.deepEqual(h.messages(),[{role:'peer',body:inbound1.body}]);
});

test('a decision to wait is recorded once without sending a filler message', async t => {
  const h = setup(t,{
    inspect:(_request,index) => {
      if (index === 3) h.session.stop();
      return view([inbound1]);
    },
    plan:() => null,
    send:() => assert.fail('wait should not send')
  });
  assert.equal((await h.run()).held,1);
  assert.equal(h.calls.plan.length,1);
  assert.equal(h.events()[0].state,'held');
  assert.equal(h.calls.send.length,0);
});
