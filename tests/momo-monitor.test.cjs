const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Store } = require('../src/core/store.cjs');
const { MobileSession } = require('../src/core/mobile-session.cjs');
const { UserError } = require('../src/core/privacy.cjs');
const { MomoMonitor, parseMomoContacts } = require('../src/main/momo-monitor.cjs');

const accounts = '10001 | 青檀 | 约好的青檀水鸟核对句\n10002 | 山梨 | 约好的山梨风筝核对句';
const texts = {青檀:'今天沿着河岸拍到了一只白鹭。',山梨:'我的新风筝总往左边歪。'};
const drafts = {青檀:'河岸上看到白鹭，还挺想看看那张照片。',山梨:'先看下两边的线是不是一样长。'};

function view(alias, body, event, role = 'peer') {
  return { title:alias + '的私聊',draft:'',pid:27,anchors:['a'.repeat(64)],guard:event,
    latest:{body,event,role} };
}

test('parses multiple explicitly identified test sessions and rejects ambiguous bindings', () => {
  assert.deepEqual(parseMomoContacts(accounts).map(entry => entry.alias), ['青檀','山梨']);
  assert.throws(() => parseMomoContacts(accounts.replace('山梨 |','青檀 |')), /不同/);
  assert.throws(() => parseMomoContacts('10001 | 青檀 | 你好'), /至少需要 8/);
  assert.deepEqual(parseMomoContacts(accounts.split('\n')[0] + ' | usb-b | 账号甲')[0].receiver,
    {device:'usb-b',title:'账号甲'});
});

test('monitors both unread contacts, replies in order and isolates chats and receipts', async t => {
  const store = new Store();
  t.after(() => store.close());
  store.saveConfig({provider:'local',baseUrl:'http://127.0.0.1:9999/v1',model:'test',allowed:true});
  const contacts = parseMomoContacts(accounts);
  const unread = new Set(['青檀','山梨']);
  const history = [];
  const runtime = {bridge:async request => {
    if (request.action === 'preflight') return {};
    if (request.action === 'bind') {
      return view(request.alias,contacts.find(entry => entry.alias === request.alias).marker,'binding-' + request.alias);
    }
    if (request.action === 'scan') return {sessions:request.aliases.map(alias => ({alias,unread:unread.has(alias)}))};
    if (request.action === 'read') {
      unread.delete(request.alias);
      return view(request.alias,texts[request.alias],'live-' + request.alias);
    }
    const alias = request.title.slice(0,-3);
    assert.equal(request.guard,'live-' + alias);
    assert.equal(request.draft,drafts[alias]);
    history.push(alias);
    return view(alias,request.draft,'sent-' + alias,'self');
  }};
  const monitor = new MomoMonitor(runtime,store,'device-a');
  const targets = await monitor.bind(contacts,() => false);
  const dialogue = {execute:async id => {
    const contact = store.contact(id);
    assert.deepEqual(store.detail(id).messages.map(message => message.body), [texts[contact.name]]);
    const inputRevision = contact.revision;
    store.updateRevision(id);
    return {content:{inputRevision,plan:{move:'respond'}},candidates:[{tone:'自然型',body:drafts[contact.name]}]};
  }};
  const session = new MobileSession(store,dialogue,request => monitor.bridge(request),{pollMs:1});
  session.start({targets,watch:() => monitor.watch(),maxSends:2,minutes:1});
  await session.current.done;
  assert.equal(session.status().phase,'completed',session.status().error);
  assert.deepEqual(history,['青檀','山梨']);
  assert.deepEqual(session.status().contacts.map(entry => [entry.name,entry.sent]),[['青檀',1],['山梨',1]]);
  for (const target of targets) {
    assert.deepEqual(store.detail(target.contactId).messages.map(message => message.body),
      [texts[target.alias],drafts[target.alias]]);
  }
});

test('after a send, a separate receiving phone must show the exact incoming reply', async () => {
  const sent = view('收件人','能看到白鹭的照片。','new');
  const runtime = {bridge:async request => {
    assert.equal(request.device,'phone-b');
    assert.equal(request.action,'receiver');
    assert.equal(request.receiverTitle,'账号甲');
    return sent;
  }};
  const monitor = new MomoMonitor(runtime,null,'phone-a');
  const target = {receiver:{device:'phone-b',title:'账号甲',pid:27}};
  assert.equal(await monitor.verifyReceiver(target,'old',sent.latest.body),true);
  sent.pid = 28;
  assert.equal(await monitor.verifyReceiver(target,'old',sent.latest.body),false);
});

test('a native list preview corrects an OCR substitution only after the same bubble is rechecked', async t => {
  const store = new Store();
  t.after(() => store.close());
  const [contact] = parseMomoContacts('10007 | 青檀 | 今晚的白鹭照片测试一下');
  const incoming = '河边刚拍到白鹭飞起来了。';
  const actions = [];
  const runtime = {bridge:async request => {
    actions.push(request.action);
    if (request.action === 'preflight') return {};
    if (request.action === 'scan') return {sessions:[{alias:contact.alias,unread:true}]};
    if (request.action === 'recheckPreview') {
      assert.equal(request.guard,'live');
      return {preview:incoming};
    }
    const preview = request.action === 'bind' ? contact.marker : incoming;
    const shown = view(contact.alias,'',request.action === 'bind' ? 'challenge' : 'live');
    shown.preview = preview;
    shown.latest.png = Buffer.from(preview.replace('鹭','警')).toString('base64');
    return shown;
  }};
  const monitor = new MomoMonitor(runtime,store,'device-a',{
    ocr:async buffer => ({text:buffer.toString(),confidence:85})
  });
  const [target] = await monitor.bind([contact],() => false);
  const read = await monitor.bridge({op:'inspect',...target});
  assert.equal(read.inbound[0].body,incoming);
  assert.deepEqual(actions,['preflight','bind','scan','read','recheckPreview']);
});

test('a low-confidence short text is recognized only after its anchored list preview is verified', async () => {
  const calls = [];
  const runtime = {bridge:async request => {
    calls.push(request);
    return {preview:'在吗？'};
  }};
  const monitor = new MomoMonitor(runtime,null,'phone-a',{ocr:async () => ({text:'在吗',confidence:55})});
  const latest = {role:'peer',event:'read-one',png:Buffer.from('image').toString('base64')};
  const original = {latest,guard:'checked-guard',preview:'在吗？'};
  assert.deepEqual(await monitor.incomingText(latest,original,{alias:'青檀',expectedContact:'与青檀对话'}),{body:'在吗？'});
  assert.equal(calls[0].action,'recheckPreview');
  assert.equal(calls[0].guard,'checked-guard');
  assert.deepEqual(await monitor.incomingText(latest,{...original,preview:'[图片]'},{alias:'青檀'}),{body:''});
  assert.equal(calls.length,1);
});

test('resuming rechecks known sessions even if the unread badge was cleared', async () => {
  const runtime = {bridge:async request => {
    assert.equal(request.action,'scan');
    return {sessions:[{alias:'青檀',unread:false}]};
  }};
  const monitor = new MomoMonitor(runtime,null,'phone-a');
  const target = {alias:'青檀',anchors:['known'],lastEvent:'already-handled',sent:1,closed:false};
  monitor.targets = [target];
  assert.deepEqual(await monitor.watch(),[]);
  assert.throws(() => monitor.resume('phone-b'),/没有可继续/);
  assert.equal(monitor.resume('phone-a')[0].lastEvent,'already-handled');
  assert.deepEqual(await monitor.watch(),[target]);
  assert.equal(target.sent,0);
});

test('a lost unread mark and a failed model request leave the same message available for one reply on resume', {timeout:5000}, async t => {
  const store = new Store();
  t.after(() => store.close());
  store.saveConfig({provider:'local',baseUrl:'http://127.0.0.1:9999/v1',model:'test',allowed:true});
  const [person] = parseMomoContacts(accounts);
  const phone = 'device-a';
  let readCount = 0;
  let sends = 0;
  let failFirst = true;
  const runtime = {bridge:async request => {
    if (request.action === 'preflight') return {};
    if (request.action === 'bind') return view(person.alias,person.marker,'challenge');
    if (request.action === 'scan') return {sessions:[{alias:person.alias,unread:readCount===0}]};
    if (request.action === 'read') {
      if (++readCount === 1) {
        assert.equal(request.force,false);
        throw Object.assign(new UserError('未读标记已消失'),{code:'unread_changed'});
      }
      assert.equal(request.force,true);
      return view(person.alias,texts[person.alias],'same-new-message');
    }
    assert.equal(request.action,'send');
    sends++;
    return view(person.alias,request.draft,'receipt-once','self');
  }};
  const monitor = new MomoMonitor(runtime,store,phone);
  const targets = await monitor.bind([person],() => false);
  const dialogue = {execute:async id => {
    if (failFirst) {
      failFirst = false;
      throw new UserError('模型暂时不可用');
    }
    const inputRevision = store.contact(id).revision;
    store.updateRevision(id);
    return {content:{inputRevision},candidates:[{tone:'自然型',body:drafts[person.alias]}]};
  }};
  const session = new MobileSession(store,dialogue,request => monitor.bridge(request),{pollMs:1});
  const options = {targets,watch:() => monitor.watch(),maxSends:1,minutes:1};
  session.start(options);
  await session.current.done;
  assert.equal(session.status().error,'模型暂时不可用');
  assert.equal(sends,0);
  assert.equal(readCount,2);
  monitor.resume(phone);
  session.start(options);
  await session.current.done;
  assert.equal(session.status().sent,1,session.status().error);
  assert.equal(sends,1);
  assert.deepEqual(store.detail(targets[0].contactId).messages.map(row=>row.body),[texts[person.alias],drafts[person.alias]]);
});
