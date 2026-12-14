const assert = require('node:assert/strict');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');

const appRoot = path.resolve(process.env.LIAORAN_TEST_APP_ROOT || path.join(__dirname,'..'));
const appModule = name => require(path.join(appRoot,'src',name));
const { Store } = appModule('core/store.cjs');
const { Dialogue } = appModule('core/engine.cjs');
const { ModelRouter, validateConfig, presets } = appModule('core/model.cjs');
const { androidRuntime } = appModule('main/android-runtime.cjs');
const { MobileConsole, fixtureContact } = appModule('main/mobile-console.cjs');

const notes = [
  {id:'MOBILE-NOTE-001',body:'我在河边拍到两只白鹭。飞起来的那张和水面倒影那张，你先想看哪张？'},
  {id:'MOBILE-NOTE-002',body:'刚翻到一张很清楚的倒影，水里有一圈波纹。我先发这张，你觉得怎么样？'}
];

async function poll(mobile, description, ready, timeout = 150000) {
  const until = Date.now() + timeout;
  do {
    const status = mobile.status();
    if (status.phase === 'error') throw new Error(status.error || '安卓会话停止');
    const state = mobile.inspectFixture();
    if (ready(status,state)) return {status,state};
    if (!status.active) throw new Error(`${description}前自动会话已停止（${status.step}）`);
    await sleep(350);
  } while (Date.now() < until);
  throw new Error(`等待超时（${description}，${mobile.status().step}）`);
}

function assertReceipt(sent, index) {
  const note = notes[index];
  const receipt = sent[index];
  assert.equal(sent.length,index+1,'每轮只可收到一条消息');
  assert.equal(receipt.inboundId,note.id,'发出的消息对应测试来信 ID');
  assert.ok(typeof receipt.id === 'string' && receipt.id.length > 0);
  assert.ok(typeof receipt.body === 'string' && receipt.body.trim().length > 0 && receipt.body.length <= 500);
  assert.doesNotMatch(receipt.body,/(?:作为AI|我来总结|尊重你的边界|MOBILE-NOTE-)/iu);
  return receipt;
}

async function main() {
  const device = process.env.LIAORAN_ANDROID_TEST_DEVICE;
  const model = process.env.LIAORAN_MODEL;
  const apiKey = process.env.LIAORAN_API_KEY || process.env.ARK_API_KEY;
  assert.ok(device && model && apiKey,'请设置 LIAORAN_ANDROID_TEST_DEVICE、LIAORAN_MODEL 和 LIAORAN_API_KEY');
  const store = new Store();
  const traces = [];
  const dialogue = new Dialogue(store, config => {
    const router = new ModelRouter(config);
    traces.push(router);
    return router;
  });
  const resources = process.env.LIAORAN_TEST_APP_ROOT ? path.dirname(appRoot) : process.resourcesPath;
  const runtime = androidRuntime(resources);
  const mobile = new MobileConsole(store,dialogue,runtime);
  try {
    store.saveConfig(validateConfig({
      provider:'ark',baseUrl:process.env.LIAORAN_BASE_URL || presets.ark,model,apiKey,
      allowed:true,temperature:0.5,length:'medium'
    }));
    const start = await mobile.start({device,maxSends:2});
    assert.ok(start.contactId && start.active);
    for (const [index,note] of notes.entries()) {
      mobile.inject(note);
      const {state} = await poll(mobile,`第 ${index+1} 条安卓回读`,
        (status,state) => status.sent >= index+1 && state.sent.length >= index+1);
      assertReceipt(state.sent,index);
      if (index === 0) {
        await sleep(4500);
        assert.equal(mobile.inspectFixture().sent.length,1,'没有新来信期间不会重复发出上一轮回复');
      }
    }
    const {status,state} = await poll(mobile,'发送上限',
      (status,state) => !status.active && status.phase === 'completed' && state.sent.length === 2);
    assert.equal(status.sent,2);
    assert.equal(status.held,0);
    assert.equal(state.lastRole,'self');
    assert.equal(new Set(state.sent.map(receipt => receipt.id)).size,2);
    const local = store.detail(start.contactId).messages;
    assert.deepEqual(local.map(row => [row.role,row.body,row.source]),[
      ['peer',notes[0].body,'android_in'], ['self',state.sent[0].body,'android_out'],
      ['peer',notes[1].body,'android_in'], ['self',state.sent[1].body,'android_out']
    ]);
    const events = store.all("SELECT incoming_id, outgoing_id, state FROM mobile_events WHERE contact_id=? ORDER BY incoming_id", start.contactId);
    assert.deepEqual(events.map(row => [row.incoming_id,row.outgoing_id,row.state]),
      notes.map((note,index) => [note.id,state.sent[index].id,'sent']));
    assert.ok(traces.length >= 2 && traces.every(router => router.requests > 0));
    if (process.env.LIAORAN_ANDROID_TEST_WRONG_CONTACT === '1') {
      const run = mobile.session.current;
      await assert.rejects(runtime.bridge({
        op:'send',device,profile:run.profile,expectedContact:fixtureContact+'（核对用）',
        messageId:notes[1].id,draft:'这条验收占位不会进入正确会话',outgoingCount:2,pendingDraft:''
      }), error => error.code === 'contact_mismatch' && error.uncertain === false);
      assert.deepEqual(mobile.inspectFixture().sent,state.sent);
    }
    const replies = state.sent.map(({id,inboundId,body}) => ({id,inboundId,body}));
    console.log(JSON.stringify({
      fixture:'Android 本机虚构会话', model, requests:traces.reduce((sum,router) => sum + router.requests,0),
      verified:replies.length, localMessages:local.length, replies
    },null,2));
  } finally {
    try { await mobile.close(); }
    finally { store.close(); }
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
