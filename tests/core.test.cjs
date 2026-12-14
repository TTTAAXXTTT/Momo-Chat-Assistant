const assert = require('node:assert/strict');
const { test } = require('node:test');
const { randomBytes } = require('node:crypto');
const { mkdtempSync, readFileSync, rmSync } = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Store } = require('../src/core/store.cjs');
const { diskVault, seal, open } = require('../src/core/vault.cjs');
const { parseTranscript } = require('../src/core/import.cjs');
const { stripIdentifiers } = require('../src/core/privacy.cjs');
const { validateConfig, ModelRouter, publicConfig } = require('../src/core/model.cjs');
const { Dialogue, contextFor, metrics, tones } = require('../src/core/engine.cjs');
const { draftIssue, tooSimilar, turnSignals, localPlan, questions } = require('../src/core/reply-quality.cjs');
const { findKnowledge } = require('../src/core/retrieval.cjs');

const config = {provider:'local',baseUrl:'http://127.0.0.1:1111/v1',model:'test',temperature:0.5,length:'medium',allowed:false};
const canned = (body, actual = 'test-model') => ({choices:[{message:{content:JSON.stringify(body)}}], model:actual, usage:{total_tokens:31}});
const scores = Object.fromEntries(metrics.map(metric => [metric,4]));
const A = {platform:'momo',name:'小月',account:'moon_38'};
const B = {platform:'momo',name:'小树',account:'tree_38'};
test('Ark Kimi uses the provider temperature and keeps JSON output', async () => {
  const bodies = [];
  const fetcher = async (_url,options) => {
    bodies.push(JSON.parse(options.body));
    return new Response(JSON.stringify(canned({ok:true})));
  };
  for (const model of ['kimi-k3-1-pro-261024','other-ark-model']) {
    const config = validateConfig({provider:'ark',model,apiKey:'fixture-key'});
    const router = new ModelRouter(config,fetcher);
    assert.deepEqual(await router.json('test','Return JSON',{},120),{ok:true});
  }
  assert.equal(Object.hasOwn(bodies[0],'temperature'),false);
  assert.deepEqual(bodies[0].thinking,{type:'disabled'});
  assert.deepEqual(bodies[0].response_format,{type:'json_object'});
  assert.equal(bodies[1].temperature,0.25);
});

function people(store) { return [store.saveContact(A),store.saveContact(B)]; }
function message(body, role = 'peer') { return {role,body}; }

function setupModel(store, handler) {
  store.saveConfig(config);
  const calls = [];
  const service = new Dialogue(store, cfg => new ModelRouter(cfg, async (url, options) => {
    const data = JSON.parse(options.body);
    calls.push(data);
    return new Response(JSON.stringify(canned(await handler(data.messages[0].content, JSON.parse(data.messages[1].content)))), { status:200 });
  }));
  return { service, calls };
}

test('Momo is the only platform and legacy rows stay outside the active workspace and export', () => {
  const store = new Store();
  const [a,b] = people(store);
  store.run("INSERT INTO platforms(id,name) VALUES ('legacy','旧平台')");
  store.run("INSERT INTO contacts(id,platform,account,name,note,stage,created) VALUES ('old','legacy','old','旧档案','','初识',?)",
    new Date().toISOString());
  store.writeMessages('old',[message('旧数据')],'text');
  assert.deepEqual(store.overview().platforms.map(row => [row.id,row.name]),[['momo','陌陌']]);
  assert.deepEqual(new Set(store.overview().contacts.map(row => row.id)),new Set([a,b]));
  assert.equal(store.overview().today,0);
  assert.throws(() => store.detail('old'),/不存在/);
  assert.throws(() => store.saveContact({...B,platform:'legacy'}),/仅支持陌陌/);
  assert.deepEqual(store.exportData().messages,[]);
  assert.ok(store.one("SELECT 1 FROM contacts WHERE id='old'"));
  assert.throws(() => store.saveContact(A), /已建档/);
  assert.notEqual(a,b);
  assert.equal(store.preview({id:a,text:'账号：ｍｏｏｎ＿３８\n小月：听见了'}).match,a);
  assert.equal(store.preview({id:b,text:'聊天对象：小树\n小树：听见了'}).match,b);
  store.saveContact({...A,account:'moon_39'});
  assert.equal(store.preview({id:a,text:'聊天对象：小月\n小月：听见了'}).match,null);
  store.close();
});

test('transcript parsing preserves owner, unknown speakers, multiline and timestamps', () => {
  const preview = parseTranscript('联系人：月亮\n[2026-10-10 08:30:00+08:00] 我：到了\n月亮：我这就来\n还有五分钟\n旁白：看看\n[10:30] 对方：好了',{name:'月亮'});
  assert.equal(preview.hint,'月亮');
  assert.deepEqual(preview.messages.map(message => message.role), ['self','peer','unknown','peer']);
  assert.equal(preview.messages[1].body,'我这就来\n还有五分钟');
  assert.equal(preview.messages[0].created,'2026-10-10T00:30:00.000Z');
});

test('imports deduplicate adjoining history, encrypt private data, and survive reopen', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(),'liaoran-'));
  const protector = {isEncryptionAvailable:() => true, encryptString:text => Buffer.from(text), decryptString:bytes => bytes.toString()};
  const vault = diskVault(dir,protector);
  try {
    let store = new Store(vault);
    const [a,b] = people(store);
    const batch = [message('青绿色的树林'), message('正好有空','self')];
    assert.deepEqual(store.append(a,batch,'text'),{added:2,skipped:0});
    assert.deepEqual(store.append(a,[batch[1],message('再去走走')],'text'),{added:1,skipped:1});
    assert.deepEqual(store.append(b,batch,'text'),{added:2,skipped:0});
    const secret = 'private-fixture-key';
    store.saveConfig({...config,apiKey:secret});
    assert.ok(!JSON.stringify(store.exportData()).includes(secret));
    assert.ok(!JSON.stringify(publicConfig(store.config())).includes(secret));
    store.close();
    assert.ok(!readFileSync(path.join(dir,'liaoran.vault')).includes(Buffer.from('青绿色的树林')));
    assert.ok(!readFileSync(path.join(dir,'liaoran.vault')).includes(Buffer.from(secret)));
    store = new Store(vault);
    assert.equal(store.detail(a).messages.length,3);
    assert.equal(store.detail(b).messages.length,2);
    assert.equal(store.config().apiKey,secret);
    store.deleteContact(a);
    assert.equal(store.detail(b).messages.length,2);
    assert.equal(store.exportData().messages.some(row => row.contact_id === a),false);
    store.clearAll();
    assert.equal(store.contacts().length,0);
    assert.equal(store.config().apiKey,undefined);
    assert.equal(store.knowledge().length,6);
    store.close();
  } finally { rmSync(dir,{recursive:true,force:true}); }
});

test('vault provides authenticated encryption and restores committed state after a failed write', () => {
  const key = randomBytes(32);
  const plain = Buffer.from('数据');
  const sealed = seal(key,plain);
  assert.deepEqual(open(key,sealed),plain);
  sealed[35] ^= 255;
  assert.throws(() => open(key,sealed));
  assert.throws(() => open(randomBytes(32),seal(key,plain)));
  let data;
  let writable = true;
  const store = new Store({read:() => data,write:bytes => {
    if (!writable) throw new Error('disk error');
    data = bytes;
  }});
  const [a] = people(store);
  writable=false;
  assert.throws(() => store.append(a,[message('失败后不应存在')],'text'),/disk error/);
  assert.equal(store.detail(a).messages.length,0);
  writable=true;
  store.append(a,[message('可以重试')],'text');
  assert.equal(store.detail(a).messages.length,1);
  store.close();
});

test('model configuration protects credentials and rejects invalid endpoints', () => {
  const previous = validateConfig({...config,provider:'ark',baseUrl:'https://ark.cn-beijing.volces.com/api/v3/chat/completions',apiKey:'secret-fixture'});
  assert.equal(previous.baseUrl,'https://ark.cn-beijing.volces.com/api/v3');
  assert.equal(validateConfig({...previous,apiKey:''},previous).apiKey,'secret-fixture');
  assert.throws(() => validateConfig({...previous,baseUrl:'https://unrelated.example/v1',apiKey:''},previous),/API Key/);
  assert.throws(() => validateConfig({...previous,baseUrl:'http://unrelated.example/v1'}),/HTTPS/);
  assert.throws(() => validateConfig({...previous,baseUrl:'https://service.example/v1?token=try'}),/HTTPS/);
});

test('overdue model accounts show a specific error with no provider details', async () => {
  const router = new ModelRouter(config, async () => Response.json(
    {error:{code:'AccountOverdueError',message:'private account detail'}},{status:403}));
  await assert.rejects(router.json('test','test',{},10), error =>
    /账户欠费/.test(error.message) && !error.message.includes('private account detail'));
  const other = new ModelRouter(config, async () => new Response('forbidden',{status:403}));
  await assert.rejects(other.json('test','test',{},10),/检查模型权限/);
});

test('privacy removes common identifiers and scoped context never contains another object', () => {
  assert.ok(!stripIdentifiers('阿舟，手机 138-0013-8000，13800138000，邮箱 x@example.test，地址：长河路88号，QQ: 666888',['阿舟']).includes('长河路'));
  assert.ok(!stripIdentifiers('身份证号 110102198008081235','').includes('1980'));
  const store = new Store();
  const [a,b] = people(store);
  store.saveProfile({name:'我本人签名',experiences:'我本人签名参加过写作课，电话 13800138000'});
  store.append(a,[message('小月在河边看到一片荻花')],'text');
  store.append(b,[message('蓝色标本馆')],'text');
  const payload = JSON.stringify(contextFor(store.snapshot(a),'reply').data);
  for (const secret of ['小月','moon_38','我本人签名','13800138000','蓝色标本馆']) assert.ok(!payload.includes(secret),secret);
  assert.match(payload,/荻花|写作课/);
  store.close();
});

test('automatic reply context merges verified phone history in order without duplicating stored messages', () => {
  const store = new Store();
  const [a,b] = people(store);
  const older = '我们之前聊到附近的灯塔。';
  const shared = '我上次答应给你看起飞的照片。';
  const latest = '那你说的那张先发哪张？';
  store.append(a,[message(older),{role:'self',body:shared},message(latest)],'text');
  store.append(b,[message('另一个会话的风筝')],'text');
  const visible = [
    {id:'old-peer',role:'peer',body:'我比较想看白鹭起飞。'},
    {id:'old-self',role:'self',body:shared},
    {id:'new-peer',role:'peer',body:latest}
  ];
  const data = contextFor(store.snapshot(a),'reply',visible).data;
  assert.deepEqual(data.messages.map(({role,body})=>[role,body]),[
    ['peer',older],['peer',visible[0].body],['self',shared],['peer',latest]
  ]);
  assert.equal(store.detail(a).messages.length,3);
  assert.equal(store.detail(b).messages.length,1);
  store.close();
});

test('staged engine re-generates rejected candidates, verifies source, and reflects across sessions', async () => {
  const store = new Store();
  const [a,b] = people(store);
  store.append(a,[message('我喜欢用铅笔画灯塔')],'text');
  store.append(b,[message('我在山里看风车')],'text');
  let reviewCount = 0;
  const { service, calls } = setupModel(store, (system, data) => {
    if (system.includes('独立审稿')) {
      reviewCount++;
      return {reviews:data.candidates.map(row => ({tone:row.tone,pass:Number(reviewCount > 1 || row.tone !== tones[1]),
        reason:'语境不合适',scores}))};
    }
    if (system.includes('指定语气')) return {candidates:data.requested.map((tone,i) => ({tone,body:
      tone === '轻松型' ? '灯塔这一听就挺有画面。' : i ? '铅笔的线条应该挺适合画灯塔的。' : '原来你喜欢用铅笔画灯塔。'}))};
    if (system.includes('自然沟通目标')) return {goal:'回应爱好',approach:'接住具体话题',avoid:'连续提问'};
    const item = {sourceId:data.messages.at(-1).id,quote:'铅笔画灯塔',label:'绘画主题',value:'喜欢用铅笔画灯塔',confidence:.9,event:true};
    if (system.includes('复盘本轮')) return {reflection:{summary:'本轮聊到画灯塔',topics:['绘画']},memories:[item]};
    return {analysis:{gist:'聊绘画',topics:['绘画'],emotion:{label:'平静',confidence:0.8}},memories:[item,{...item,quote:'伪造来源'}]};
  });
  const result = await service.execute(a,'reply');
  assert.equal(result.candidates.length,3);
  assert.equal(result.requests,6);
  assert.equal(result.model,'test-model');
  assert.equal(store.detail(a).memories.length,1);
  assert.equal(store.detail(a).memories[0].source_text,'我喜欢用铅笔画灯塔');
  assert.equal(store.detail(b).memories.length,0);
  assert.ok(calls.every(call => !JSON.stringify(call).includes('看风车')));
  await service.execute(a,'reflection');
  assert.equal(store.detail(a).summaries[0].summary.summary,'本轮聊到画灯塔');
  store.append(a,[message('我画好啦')],'text');
  assert.notEqual(store.detail(a).messages[0].conversation_id,store.detail(a).messages[1].conversation_id);
  const context = contextFor(store.snapshot(a),'reply').data;
  assert.equal(context.prior[0],'本轮聊到画灯塔');
  assert.ok(context.messages[0].earlier);
  const memory = store.detail(a).memories[0];
  assert.throws(() => store.memory({id:b,memory:memory.id,remove:true}),/记忆不存在/);
  store.editMessage({id:a,message:memory.source_id,role:'peer',body:'我喜欢画沿海风景'});
  assert.equal(store.detail(a).memories[0].status,'待核对');
  assert.equal(store.snapshot(a).memories.length,0);
  store.memory({id:a,memory:memory.id,quote:'画沿海风景',value:'喜欢画沿海风景'});
  assert.equal(store.detail(a).memories[0].status,'已确认');
  store.feedback({id:a,candidate:result.candidates[0].id,edited:'写得有意思！',rating:'很自然',adopted:true});
  assert.deepEqual(store.learnedStyle(),{});
  for (let i=0;i<4;i++) store.append(a,[message('我来啦！😄','self')],'sent');
  assert.ok(store.learnedStyle().samples >= 5);
  store.deleteContact(a);
  assert.equal(store.exportData().reply_candidates.length,0);
  assert.equal(store.exportData().contact_memories.length,0);
  assert.equal(store.exportData().reply_feedback.length,0);
  assert.equal(store.exportData().conversation_summaries.length,0);
  assert.equal(store.detail(b).messages.length,1);
  store.close();
});

test('unknown speakers and a cloud endpoint without consent block before transmission', async () => {
  const store = new Store();
  const [a] = people(store);
  store.append(a,[message('作者不确定','unknown')],'ocr');
  const local = setupModel(store,() => {throw new Error('must not transmit');});
  await assert.rejects(local.service.execute(a,'reply'),/说话人/);
  assert.equal(local.calls.length,0);
  store.saveConfig({...config,baseUrl:'https://provider.example/v1'});
  await assert.rejects(local.service.execute(a,'reply'),/授权/);
  assert.equal(local.calls.length,0);
  store.close();
});

test('bare acknowledgments, waiting for a reply, and requests to stop produce no outgoing draft', async () => {
  const store = new Store();
  const [a,b] = people(store);
  const { service, calls } = setupModel(store, () => { throw new Error('a local decision should not call the model'); });
  store.append(a,[message('你看到那张照片了吗？','self'),message('嗯。')],'text');
  const quiet = await service.execute(a,'reply',{goal:'continue'});
  assert.equal(quiet.content.plan.move,'wait');
  assert.equal(quiet.content.plan.canWait,true);
  assert.deepEqual(quiet.candidates,[]);
  assert.equal(quiet.requests,0);
  store.append(b,[message('我晚点再看'),message('好，等你。','self')],'text');
  const pending = await service.execute(b,'reply',{goal:'invite'});
  assert.equal(pending.content.plan.move,'wait');
  assert.deepEqual(pending.candidates,[]);
  store.append(b,[message('以后请不要再联系我了。')],'text');
  const stopped = await service.execute(b,'reply',{goal:'shift'});
  assert.equal(stopped.content.plan.move,'close');
  assert.equal(stopped.content.plan.canWait,true);
  assert.deepEqual(stopped.candidates,[]);
  assert.equal(calls.length,0);
  store.close();
});

test('short answers with an open plan are still available for a concrete next step', () => {
  const rows = [message('周末一起去看展怎么样？','self'),message('好啊，周六还是周日？')];
  const signals = turnSignals(rows,'invite');
  assert.equal(signals.peerQuestion,true);
  assert.equal(localPlan(signals),null);
  assert.equal(localPlan(turnSignals([rows[0],message('好的。')],'invite')),null);
  assert.equal(localPlan(turnSignals([message('朋友跟我说“别再给我发消息了”。')],'auto')),null);
  assert.equal(localPlan(turnSignals([message('朋友跟我说：你别再给我发消息了。')],'auto')),null);
  assert.equal(localPlan(turnSignals([message('我不想再联系前任了。')],'auto')),null);
  assert.equal(localPlan(turnSignals([message('以后就别打扰我了。')],'auto')).move,'close');
  assert.equal(localPlan(turnSignals([message('别再给我发消息了。')],'auto')).move,'close');
});

test('draft checks reject template empathy, repeats and excess questions', () => {
  const options = { maximum:80, questionLimit:0, otherBodies:[], redact:text => text };
  assert.match(draftIssue('谢谢你愿意和我分享这些。',options),/模板/);
  assert.match(draftIssue('我确认你看到了我发的照片。',options),/模板/);
  assert.match(draftIssue('晚上再聊可以吗',options),/别接着问/);
  assert.equal(questions('周六见吗？'),1);
  assert.equal(questions('周六有空吗？还是周日？'),2);
  assert.equal(questions('周六你几点方便'),1);
  assert.equal(questions('那你打算什么时候去'),1);
  assert.equal(questions('我不知道你什么时候去'),0);
  assert.equal(tooSimilar('周六下午一起去看展吧。','那周六下午一起去看展吧～'),true);
  assert.equal(tooSimilar('周六下午我有空，一起去？','周六下午我可以。票的事等定了再看。'),false);
  assert.match(draftIssue('那周六下午一起去看展吧～',{...options,otherBodies:['周六下午一起去看展吧。']}),/相似/);
  assert.equal(draftIssue('加班完电脑又坏了，你今天真够折腾的。',options),'');
});

test('explicit goal reaches planning and weak-purpose or robotic drafts are retried', async () => {
  const store = new Store();
  const [a] = people(store);
  store.append(a,[message('我周六下午正好有空。','self'),message('想一起看展。你周六还是周日方便？')],'text');
  let attempt = 0;
  const { service } = setupModel(store,(system,data) => {
    if (system.includes('自然沟通目标')) {
      assert.equal(data.pacing.requestedGoal,'invite');
      return {move:'invite',goal:'把看展的时间约下来',approach:'对方主动问了周末哪天有空',
        nextMove:'先给出已经确认的周六下午',rationale:'两边都已经在聊看展',avoid:'不代定地点'};
    }
    if (system.includes('指定语气')) {
      attempt++;
      assert.equal(data.plan.move,'invite');
      if (attempt === 2) assert.match(data.previousIssues.join(' '), /缺少安排|模板/);
      const drafts = attempt === 1
        ? ['周六下午我有空，一起去吧。','谢谢你和我分享你的看展计划。','周六下午我可以。展馆的票咱们可以到时再看。']
        : ['', '我周六下午空着，你那个展我可以一起去。','周日先不用留了，我周六下午能去。你想几点碰头？'];
      return {candidates:data.requested.map(tone => ({tone,body:drafts[tones.indexOf(tone)]}))};
    }
    if (system.includes('独立审稿')) return {reviews:data.candidates.map(row => ({
      tone:row.tone,pass:true,reason:'缺少安排',scores:{...scores,purpose:attempt === 1 && row.tone === '深入型' ? 2 : 4}
    }))};
    return {analysis:{gist:'两边在约看展，接下来需要确认哪天',topics:['展览','周末'],unanswered:['周六还是周日']}};
  });
  const reply = await service.execute(a,'reply',{goal:'invite'});
  assert.equal(reply.content.plan.move,'invite');
  assert.match(reply.content.plan.nextMove,/周六/);
  assert.equal(reply.requests,6);
  assert.ok(reply.candidates.some(row => row.tone === '深入型' && /碰头/.test(row.body)));
  assert.ok(reply.candidates.every(row => !/谢谢你/.test(row.body)));
  store.close();
});

test('knowledge lookup has source, safety limits and ranks refusal guidance', () => {
  const store = new Store();
  const hits = findKnowledge(store.knowledge(),'今天很累，对方明确拒绝，准备暂停');
  assert.ok(hits.length >= 2);
  assert.ok(hits.some(row => row.id === 'space'));
  assert.ok(hits.every(row => row.url.startsWith('https:') && row.ethics && row.authors && row.grade));
  store.close();
});

test('OCR returns editable content from a PNG using bundled language data', {timeout:30000}, async () => {
  const { recognize } = require('../src/core/ocr.cjs');
  const result = await recognize(readFileSync(path.join(__dirname,'ocr-fixture.png')));
  assert.match(result.text,/河边|白鹭/);
  assert.ok(result.confidence > 50);
});
