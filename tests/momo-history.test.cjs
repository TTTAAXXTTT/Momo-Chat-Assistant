const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const appRoot = path.resolve(process.env.LIAORAN_TEST_APP_ROOT || path.join(__dirname,'..'));
const app = name => require(path.join(appRoot,'src',name));
const { Store } = app('core/store.cjs');
const { ModelRouter,validateConfig } = app('core/model.cjs');
const { MomoHistory } = app('main/momo-history.cjs');

const b = {id:'1'.repeat(64),alias:'青檀',preview:'上次那个灯塔你还记得吗？',time:'10:30',unread:true};
const c = {id:'2'.repeat(64),alias:'山梨',preview:'下次再看看风筝。',time:'昨天',unread:false};
const original = [{role:'self',body:'我喜欢北面海边那座白色灯塔。'}, {role:'peer',body:b.preview}];
const line = '记得，就是北面海边那座白色灯塔。';

function parts(t, opts = {}) {
  const store = new Store();
  t.after(() => store.close());
  store.saveConfig({provider:'local',baseUrl:'http://127.0.0.1:9999/v1',model:'fixture',allowed:true});
  const calls = [];
  const modelCalls = [];
  const runtime = {bridge:async request => {
    calls.push(request);
    if (request.action === 'directory') return {items:opts.items || [b,c],complete:true};
    if (request.action === 'history') return {title:'与青檀对话',guard:'original',draft:opts.draft || '',history:opts.history || original};
    if (request.action === 'historySend') {
      if (opts.receiptText) return {title:'与青檀对话',guard:'new',latest:{role:'self',body:opts.receiptText}};
      if (opts.uncertain) return {title:'与青檀对话',guard:'new',latest:{role:'self',body:'这条正文和草稿不同。'}};
      return {title:'与青檀对话',guard:'new',latest:{role:'self',body:request.draft}};
    }
    if (request.action === 'sentPreview') return {preview:opts.receiptText || '正文仍然和草稿不同。'};
    throw new Error('Unexpected bridge call');
  }};
  if (opts.live) {
    store.saveConfig(validateConfig({provider:'ark',model:process.env.LIAORAN_MODEL,apiKey:process.env.LIAORAN_API_KEY,
      allowed:true,length:'short',temperature:0.35}));
    return {desk:new MomoHistory(runtime,store,config => new ModelRouter(config)),store,calls};
  }
  const createRouter = config => new ModelRouter(config, async (_url, request) => {
    const body = JSON.parse(request.body);
    const system = body.messages[0].content;
    const data = JSON.parse(body.messages[1].content);
    modelCalls.push(data);
    opts.onModelCall?.(store,modelCalls.length);
    let response;
    const scores = {relevance:4,natural:4,continuity:4,emotion:4,information:4,style:4,truth:4,boundaries:4,purpose:4};
    if (system.includes('已确认对方发来一条新消息')) {
      response = {body:'北边那座白色灯塔，从岸上看还挺显眼的。',sourceId:data.messages[0].id};
    } else if (system.includes('核对候选是否自然地接住前文')) {
      response = {pass:!opts.rejectContext};
    } else if (system.includes('独立审稿')) {
      response = {reviews:data.candidates.map(row => ({tone:row.tone,pass:true,scores}))};
    } else if (system.includes('指定语气')) {
      const phrases = {[data.requested[0]]:line,轻松型:'白色那个我有印象，就在北边海岸。',深入型:'你说的是北边那一座，我记得它的塔身是白色的。'};
      response = {candidates:data.requested.map(tone => ({tone,body:phrases[tone]}))};
    } else if (system.includes('自然沟通目标')) {
      response = {move:'respond',goal:'接住对方的问题',approach:'沿用原聊天对灯塔的位置和颜色描述',nextMove:'先确认是同一座'};
    } else {
      response = {analysis:{gist:'对方提到之前聊过的灯塔',topics:['灯塔']}};
    }
    return Response.json({choices:[{message:{content:JSON.stringify(response)}}]});
  });
  return {desk:new MomoHistory(runtime,store,createRouter),store,calls,modelCalls};
}

test('scans the directory locally, attaches just the chosen original history, and sends back to that original chat', async t => {
  const {desk,store,calls,modelCalls} = parts(t);
  const index = await desk.directory({device:'usb-a'});
  assert.equal(index.items.length,2);
  assert.equal(index.complete,true);
  assert.equal(modelCalls.length,0);
  const conversation = await desk.open({id:b.id});
  assert.deepEqual(conversation.rows,original);
  assert.equal(calls[1].alias,b.alias);
  assert.equal(calls[1].fingerprint,b.id);
  assert.equal(modelCalls.length,0);
  const suggested = await desk.suggest({token:conversation.token});
  assert.ok(suggested.candidates.some(row => row.body === line));
  assert.ok(modelCalls.some(row => JSON.stringify(row).includes('北面海边那座白色灯塔')));
  assert.ok(modelCalls.every(row => !JSON.stringify(row).includes('风筝')));
  assert.equal(store.contacts().length,0);
  await assert.rejects(desk.send({token:'not-open',draft:line,confirmed:true}),/重开原会话/);
  assert.equal(calls.length,2);
  assert.deepEqual(await desk.send({token:conversation.token,draft:line}),{sent:true});
  assert.deepEqual(calls.at(-1),{op:'momo',action:'historySend',device:'usb-a',title:'与青檀对话',guard:'original',draft:line});
  await assert.rejects(desk.send({token:conversation.token,draft:line,confirmed:true}),/重开原会话/);
});

test('original chat generation uses readable history even if the latest incoming has no text', async t => {
  const {desk,modelCalls} = parts(t,{history:[original[0],{role:'peer',body:''}]});
  await desk.directory({device:'usb-a'});
  const current = await desk.open({id:b.id});
  assert.equal(current.canGenerate,true);
  assert.equal(current.rows.at(-1).body,'');
  const result = await desk.suggest({token:current.token});
  assert.match(result.candidates[0].body,/白色灯塔/);
  assert.deepEqual(modelCalls[0].messages.map(row => row.body),[original[0].body]);
});

test('unreadable incoming with no reliable context falls back to a short clarification', async t => {
  for (const opts of [{history:[{role:'peer',body:''}]},
    {history:[original[0],{role:'peer',body:''}],rejectContext:true}]) {
    const {desk,modelCalls} = parts(t,opts);
    await desk.directory({device:'usb-a'});
    const current = await desk.open({id:b.id});
    const result = await desk.suggest({token:current.token});
    assert.match(result.candidates[0].body,/没看清.*打几个字/);
    assert.equal(modelCalls.length,opts.rejectContext ? 2 : 0);
  }
});

test('same-name directory entries and an existing phone draft cannot trigger a send', async t => {
  const duplicate = parts(t,{items:[b,{...c,alias:b.alias}]});
  const listing = await duplicate.desk.directory({device:'usb-a'});
  assert.ok(listing.items.every(row => row.ambiguous));
  await assert.rejects(duplicate.desk.open({id:b.id}),/同名会话/);
  const {desk,calls} = parts(t,{draft:'先前在手机上写的草稿'});
  await desk.directory({device:'usb-a'});
  const current = await desk.open({id:b.id});
  assert.equal(current.hasPhoneDraft,true);
  await assert.rejects(desk.send({token:current.token,draft:line,confirmed:true}),/已有草稿/);
  assert.ok(calls.every(row => row.action !== 'historySend'));
});

test('an unverified sender-side receipt requires a fresh selection and never replays the send', async t => {
  const {desk,calls} = parts(t,{uncertain:true});
  await desk.directory({device:'usb-a'});
  const current = await desk.open({id:b.id});
  const reply = {token:current.token,draft:line,confirmed:true};
  await assert.rejects(desk.send(reply),/待核对/);
  await assert.rejects(desk.send(reply),/重开原会话/);
  assert.equal(calls.filter(row=>row.action==='historySend').length,1);
});

test('receipts preserve question marks, punctuation, and the exact ASCII case', async t => {
  const {desk,calls} = parts(t,{receiptText:'OK。'});
  await desk.directory({device:'usb-a'});
  const current = await desk.open({id:b.id,device:'usb-a'});
  await assert.rejects(desk.send({token:current.token,device:'usb-b',draft:'OK？',confirmed:true}),/设备已变化/);
  await assert.rejects(desk.send({token:current.token,device:'usb-a',draft:'ok？',confirmed:true}),/待核对/);
  assert.deepEqual(calls.map(item=>item.action),['directory','history','historySend','sentPreview']);
});

test('a changed model authorization prevents follow-up requests using copied original records', async t => {
  const {desk,modelCalls} = parts(t,{onModelCall:(store,count) => {
    if (count===1) store.saveConfig({...store.config(),baseUrl:'http://127.0.0.1:9998/v1'});
  }});
  await desk.directory({device:'usb-a'});
  const current = await desk.open({id:b.id});
  await assert.rejects(desk.suggest({token:current.token}),/模型配置已变化/);
  assert.equal(modelCalls.length,1);
});

test('real Ark uses the chosen original record for its reply', {skip:process.env.LIAORAN_MOMO_HISTORY_LIVE !== '1'}, async t => {
  const {desk,calls} = parts(t,{live:true});
  await desk.directory({device:'usb-a'});
  const current = await desk.open({id:b.id});
  const result = await desk.suggest({token:current.token});
  const chosen = result.candidates.find(row => /灯塔|白色|北边|北面/.test(row.body));
  assert.ok(chosen,'a real candidate uses the existing lighthouse context');
  assert.doesNotMatch(chosen.body,/风筝/);
  assert.deepEqual(await desk.send({token:current.token,draft:chosen.body,confirmed:true}),{sent:true});
  assert.equal(calls.at(-1).guard,'original');
  assert.equal(calls.at(-1).draft,chosen.body);
});
