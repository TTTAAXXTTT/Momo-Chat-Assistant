const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const { mkdtemp, readFile, writeFile, rm } = require('node:fs/promises');
const { createServer } = require('node:net');
const { createServer: createHttpServer } = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');

const pause = ms => new Promise(resolve => setTimeout(resolve,ms));
async function retry(action, max = 15000) {
  const end = Date.now() + max;
  while (Date.now() < end) {
    try {
      const result = await action();
      if (result) return result;
    } catch {}
    await pause(150);
  }
  throw new Error('Timed out waiting for the desktop app');
}
async function reservePort() {
  const server = createServer();
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}
async function localFixture() {
  const requests = [];
  const scores = Object.fromEntries(['relevance','natural','continuity','emotion','information','style','truth',
    'boundaries','purpose'].map(key => [key,4]));
  const server = createHttpServer(async (request, response) => {
    let raw = '';
    for await (const chunk of request) raw += chunk.toString();
    const { messages } = JSON.parse(raw);
    const [instruction, input] = messages.map(row => row.content);
    const data = JSON.parse(input);
    requests.push({ instruction, data });
    let body;
    if (instruction.includes('独立审稿')) body = {reviews:data.candidates.map(({tone}) => ({tone,pass:true,scores}))};
    else if (instruction.includes('指定语气')) body = {candidates:[
      {tone:'自然型',body:'先看剪影吧，我平时也更爱看这种。'},
      {tone:'轻松型',body:'剪影先到先得，傍晚那张我想看。'},
      {tone:'深入型',body:'想看那张剪影。傍晚的光一过，轮廓就跟白天不一样了。'}
    ]};
    else if (instruction.includes('自然沟通目标')) body = {move:'respond',goal:'接住剪影和细节的选择',
      approach:'用你前面说的偏好直接回答。',nextMove:'先说想看傍晚那张剪影。',rationale:'她正问你想看哪一种。',avoid:'再追加一个问题。'};
    else if (instruction.includes('复盘本轮')) body = {reflection:{summary:'本轮聊了白鹭和傍晚的剪影。',topics:['白鹭']},memories:[]};
    else body = {analysis:{gist:'正在聊傍晚拍到的白鹭和照片偏好',topics:['白鹭','剪影'],
      unanswered:['想看剪影还是细节'],emotion:{label:'平静',confidence:0.3}},memories:[]};
    response.writeHead(200, {'Content-Type':'application/json'});
    response.end(JSON.stringify({model:'mock-ui-model',choices:[{message:{content:JSON.stringify(body)}}]}));
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  return {endpoint:`http://127.0.0.1:${server.address().port}/v1`,requests,
    stop:() => new Promise(resolve => server.close(resolve))};
}
async function cdp(url) {
  const socket = new WebSocket(url);
  await new Promise((resolve,reject) => {
    socket.addEventListener('open',resolve,{once:true});
    socket.addEventListener('error',reject,{once:true});
  });
  let sequence = 0;
  const pending = new Map();
  const errors = [];
  function settle(id, error, result) {
    const task = pending.get(id);
    if (!task) return;
    pending.delete(id);
    clearTimeout(task.timeout);
    if (error) task.reject(error);
    else task.resolve(result);
  }
  socket.addEventListener('message',({data}) => {
    const message = JSON.parse(data);
    if (message.method === 'Runtime.exceptionThrown') errors.push(message.params.exceptionDetails.text);
    settle(message.id, message.error ? new Error(message.error.message) : null, message.result);
  });
  socket.addEventListener('close',() => {
    const error = new Error('Desktop debugging connection closed');
    for (const id of pending.keys()) settle(id,error);
  },{once:true});
  const send = (method, params = {}) => new Promise((resolve,reject) => {
    const id = ++sequence;
    const timeout = setTimeout(() => settle(id,new Error('Desktop command timed out: ' + method)),15000);
    pending.set(id,{resolve,reject,timeout});
    try { socket.send(JSON.stringify({id,method,params})); }
    catch (error) { settle(id,error); }
  });
  await send('Runtime.enable');
  const run = async expression => {
    const output = await send('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});
    if (output.exceptionDetails) throw new Error(output.exceptionDetails.exception?.description ?? output.exceptionDetails.text);
    return output.result.value;
  };
  return {run, send, errors, close: () => socket.close()};
}
async function start(directory) {
  const port = await reservePort();
  const binary = process.env.LIAORAN_TEST_EXE || require('electron');
  const root = path.join(__dirname,'..');
  const flags = ['--remote-debugging-port='+port,'--remote-debugging-address=127.0.0.1'];
  if (process.env.LIAORAN_UI_PROXY) flags.push('--proxy-server='+process.env.LIAORAN_UI_PROXY);
  const env = {...process.env,LIAORAN_TEST_MODE:'1',LIAORAN_TEST_USER_DATA:directory};
  delete env.LIAORAN_API_KEY;
  delete env.ARK_API_KEY;
  const child = spawn(binary, process.env.LIAORAN_TEST_EXE ? flags : [...flags,root], {
    cwd:root, env, windowsHide:true, stdio:['ignore','pipe','pipe']
  });
  let output = '';
  child.stderr.on('data',text => { output += text; });
  child.stdout.resume();
  try {
    const target = await retry(async () => {
      if (child.exitCode != null) return false;
      const all = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      return all.find(item => item.type === 'page' && item.url.includes('/ui/index.html'));
    });
    const session = await cdp(target.webSocketDebuggerUrl);
    return { ...session, stop: async () => {
      try { await Promise.race([session.send('Browser.close'),pause(1000)]); } catch {}
      session.close();
      const end = once(child,'exit');
      if (child.exitCode == null) await Promise.race([end,pause(process.env.LIAORAN_ANDROID_TEST_DEVICE ? 6000 : 1300)]);
      if (child.exitCode == null) { child.kill(); await end; }
    }};
  } catch (error) {
    child.kill();
    if (output) console.error(output.slice(0,5000));
    throw error;
  }
}
const click = (session, label) => session.run(`(() => {
  const matches = [...document.querySelectorAll('button')].filter(node => node.textContent.trim() === ${JSON.stringify(label)});
  const active = matches.find(node => node.closest('dialog[open]')) || matches.at(0);
  if (!active || active.disabled) return false;
  active.click(); return true;
})()`);
const fill = (session, name, value) => session.run(
  `document.querySelector('dialog [name=${name}]').value = ${JSON.stringify(value)}`);
const sees = (session, text) => retry(() => session.run(`document.body.innerText.includes(${JSON.stringify(text)})`));
const press = (session, label) => retry(() => click(session,label));
const authorContact = '作者QQ：230154231';
async function verifyAuthorDialog(session) {
  await retry(() => session.run(`document.querySelector('#author-trial-dialog')?.open &&
    document.querySelector('#author-trial-title').textContent === '联系作者' &&
    document.querySelector('#author-trial-message').textContent === '添加作者 QQ 230154231，免费体验。'`));
  assert.equal(await session.run(`(() => {
    const width = document.querySelector('#author-trial-dialog').getBoundingClientRect().width;
    const number = document.querySelector('.author-contact-info strong');
    return width > 0 && width <= 372 && getComputedStyle(number).userSelect === 'all' &&
      document.querySelector('#copy-author-qq').textContent === '复制 QQ';
  })()`),true);
  await press(session,'关闭');
  assert.equal(await session.run("document.querySelector('#author-trial-dialog').open"),false);
}
async function expectStatus(session, label) {
  const status = await retry(() => session.run(`(() => {
    const toast = document.querySelector('#toast');
    if (toast.hidden) return null;
    if (toast.dataset.error === 'true') return {error:toast.textContent};
    return toast.textContent.includes(${JSON.stringify(label)}) ? {ok:true} : null;
  })()`), 50000);
  assert.ok(status.ok, status.error || ('Missing desktop status: ' + label));
}

async function expectAndroid(session, value) {
  const result = await retry(() => session.run(`(async () => {
    const status = (await liaoran.mobileStatus()).data;
    const failure = status.error || document.querySelector('#android-error')?.textContent;
    if (failure) return {failure};
    return status.sent >= ${value} ? status : null;
  })()`),85000);
  assert.equal(result.failure,undefined,result.failure);
  return result;
}

async function verifyAndroid(session,device) {
  await press(session,'安卓自动会话');
  await retry(() => session.run(`[...document.querySelectorAll('#android-device option')]
    .some(option => option.value === ${JSON.stringify(device)})`));
  await session.run(`(() => {
    const select = document.querySelector('#android-device');
    select.value = ${JSON.stringify(device)};
    select.dispatchEvent(new Event('change'));
    document.querySelector('#android-limit').value = 2;
  })()`);
  await press(session,'启动全自动测试');
  await expectStatus(session,'安卓回环已启动');
  const notes = [
    '我今天在河边拍到一只白鹭，刚翻完照片，最喜欢它展开翅膀的那一张。',
    '对了，白鹭飞起来时水面刚好有一圈涟漪。我在挑照片，你觉得剪影和水面细节哪个更适合留着？'
  ];
  for (const [index,body] of notes.entries()) {
    await session.run(`document.querySelector('#android-incoming').value = ${JSON.stringify(body)}`);
    await press(session,'投放测试来信');
    await expectAndroid(session,index+1);
  }
  await sees(session,'已达到本次发送上限');
  const receipts = await session.run('(async () => (await liaoran.mobileFixtureState()).data.sent)()');
  assert.equal(receipts.length,2);
  assert.equal(new Set(receipts.map(row => row.inboundId)).size,2);
  const messages = await session.run(`(async () => {
    const id = (await liaoran.mobileStatus()).data.contactId;
    return (await liaoran.detail({id})).data.messages;
  })()`);
  assert.deepEqual(messages.filter(row => row.source === 'android_out').map(row => row.body), receipts.map(row => row.body));
  assert.deepEqual(messages.filter(row => row.source === 'android_in').map(row => row.body), notes);
  await press(session,'打开本地会话记录');
  await sees(session,'安卓回环测试');
  await sees(session,receipts.at(-1).body);
  console.log('Windows GUI: two real Android auto-sends confirmed by native UI and local conversation receipts');
}

async function verifyNearby(session,device) {
  await retry(() => session.run("document.querySelector('#momo-nearby-device')?.value === " + JSON.stringify(device)));
  const visibleCount = () => session.run("(() => { const panel = document.querySelector('.momo-nearby'); " +
    "return panel?.getAttribute('aria-busy') === 'false' && panel.querySelectorAll('.momo-nearby-row').length; })()");
  await press(session,'切到手机消息');
  await sees(session,'手机已切到消息');
  await press(session,'切到手机首页');
  await sees(session,'手机已切到首页');
  await press(session,'读取附近的人');
  const before = await retry(visibleCount,35000);
  assert.equal(await session.run("document.querySelector('#momo-nearby-send') === null"),true);
  await press(session,'下拉刷新');
  const after = await retry(visibleCount,35000);
  assert.equal(await session.run("document.querySelector('#momo-nearby-send') === null"),true);
  console.log('Windows GUI: official Momo Nearby read and pull-to-refresh passed (' + before + ' / ' + after + ' visible users)');
  const adb = process.env.LIAORAN_ANDROID_ADB || path.join(__dirname,'../vendor/android-python/deps/adbutils/binaries/adb.exe');
  const shade = action => execFileSync(adb,['-s',device,'shell','cmd','statusbar',action],{windowsHide:true,timeout:6000});
  shade('expand-notifications');
  try {
    await pause(500);
    await press(session,'下拉刷新');
    await retry(() => session.run("(() => {const p = document.querySelector('#momo-nearby-status'); " +
      "return /弹窗|遮挡|失焦|操作焦点/.test(p?.textContent || '') && !document.querySelector('.momo-nearby-row');})()"),35000);
  } finally { shade('collapse'); }
  await press(session,'读取附近的人');
  await retry(visibleCount,35000);
  console.log('Windows GUI: real Android overlay blocked refresh, and reading recovered after dismissal');

  const alias = process.env.LIAORAN_MOMO_NEARBY_ALIAS;
  if (alias) {
    const matched = await session.run("(() => {const rows = [...document.querySelectorAll('.momo-nearby-row')]" +
      ".filter(row => !row.disabled && row.querySelector('strong')?.textContent === " + JSON.stringify(alias) + "); " +
      "if (rows.length === 1) rows[0].click(); return rows.length === 1; })()");
    if (matched) {
      await sees(session,'给「' + alias + '」打招呼');
      assert.equal(await session.run("document.querySelector('#momo-nearby-confirm') === null"),true);
      console.log('Windows GUI: verified the designated physical profile and the single-step send control');
    } else console.log('Windows GUI: the designated profile moved off the current Nearby screen');
  }
}

async function main() {
  const directory = await mkdtemp(path.join(os.tmpdir(),'liaoran-ui-'));
  const fixture = await localFixture();
  let session;
  try {
    session = await start(directory);
    await verifyAuthorDialog(session);
    await session.send('Emulation.setDeviceMetricsOverride',{width:860,height:650,deviceScaleFactor:1,mobile:false});
    assert.equal(await session.run(`(() => {
      const contact = document.querySelector('#author-contact');
      const bounds = contact.getBoundingClientRect();
      const navigation = document.querySelector('nav').getBoundingClientRect();
      const settings = document.querySelector('#settings').getBoundingClientRect();
      return contact.textContent === ${JSON.stringify(authorContact)} && bounds.width > 0 &&
        bounds.left >= navigation.right && bounds.right <= settings.left && settings.right <= innerWidth;
    })()`),true);
    await session.send('Emulation.clearDeviceMetricsOverride');
    await press(session,authorContact);
    await verifyAuthorDialog(session);
    console.log('Windows GUI: compact startup author dialog and top-right QQ at narrow width passed');
    await sees(session,'聊天总览');
    const firstLaunch = await session.run(`(async () => {
      const {data:overview} = await liaoran.overview();
      const {data:profile} = await liaoran.profile();
      const {data:config} = await liaoran.getConfig();
      return {contacts:overview.contacts.length, profile, savedKey:config.hasKey, model:config.model || '',
        platforms:overview.platforms.map(row => row.name)};
    })()`);
    assert.deepEqual(firstLaunch,{contacts:0,profile:{},savedKey:false,model:'',platforms:['陌陌']});
    console.log('Windows GUI: fresh Momo-only profile has no contacts, personal details, saved model or key');
    assert.equal(await session.run("typeof require"),'undefined');
    assert.equal(await session.run("typeof window.liaoran.overview"),'function');
    await press(session,'安卓自动会话');
    await sees(session,'陌陌附近的人');
    await sees(session,'自动刷新并打招呼');
    assert.equal(await session.run("typeof window.liaoran.momoNearbyAutoGreet"),'function');
    assert.equal(await session.run("document.querySelector('#momo-nearby-auto-stop').disabled"),true);
    await sees(session,'陌陌多会话监控');
    await sees(session,'检索陌陌原会话');
    if (process.env.LIAORAN_TEST_EXE) {
      assert.equal(await session.run("(async () => (await liaoran.mobileStatus()).data.labEnabled)()"),false);
      assert.equal(await session.run("document.querySelector('#android-start') === null"),true);
    }
    assert.equal(await session.run("typeof window.liaoran.momoOpenHistory"),'function');
    assert.equal(await session.run("document.querySelector('#momo-authorized') === null"),true);
    assert.deepEqual(await session.run("[...document.querySelector('#momo-scope').options].map(row => row.value)"),
      ['momo-names','momo-all']);
    assert.equal(await session.run(`(() => {const scope=document.querySelector('#momo-scope');
      scope.value='momo-all'; scope.dispatchEvent(new Event('change'));
      const hidden=document.querySelector('#momo-contacts').disabled;
      scope.value='momo-names'; scope.dispatchEvent(new Event('change'));
      return hidden && document.querySelector('#momo-contacts').required;})()`),true);
    assert.equal(await session.run("document.querySelector('#momo-contacts').tagName"),'TEXTAREA');
    assert.equal(await session.run("document.querySelector('#momo-resume').disabled"),true);
    if (process.env.LIAORAN_MOMO_NEARBY_DEVICE) await verifyNearby(session,process.env.LIAORAN_MOMO_NEARBY_DEVICE);
    assert.deepEqual(await session.run(`(() => {
      Object.assign(momoHistoryState,{device:'old-phone',index:{complete:true,items:[{id:'a',alias:'测试对象',preview:'原消息'}]}});
      const card=momoHistorySection([{id:'new-phone'}]);
      const before={selected:card.querySelector('#momo-history-device').value,scanLocked:card.querySelector('#momo-history-scan').disabled,
        oldEntryLocked:card.querySelector('.momo-history-row').disabled};
      resetMomoHistoryState();
      return before;
    })()`),{selected:'old-phone',scanLocked:true,oldEntryLocked:true});
    await session.run("document.querySelector('#overview-nav').click()");
    await sees(session,'聊天总览');
    await press(session,'＋ 新建对象');
    assert.equal(await session.run("document.querySelector('select[name=platform]') === null"),true);
    await fill(session,'name','小雨');
    await fill(session,'account','rain-231');
    await press(session,'保存对象');
    await sees(session,'生成回复');
    await press(session,'导入记录');
    await fill(session,'text','聊天对象：小雨\n小雨：在河边看到一只白鹭。\n我：剪影我平时看得多一点，下次给我看看照片。\n小雨：好啊。那张是傍晚拍的，你喜欢看剪影还是拍细节？');
    await press(session,'预览并核对');
    await sees(session,'核对导入预览');
    assert.equal(await session.run("document.querySelector('[name=role0]').value"),'peer');
    await press(session,'保存到聊天记录');
    await sees(session,'在河边看到一只白鹭');
    await press(session,'导入记录');
    const imageData = (await readFile(path.join(__dirname,'ocr-fixture.png'))).toString('base64');
    const image = `Uint8Array.from(atob(${JSON.stringify(imageData)}), c => c.charCodeAt(0))`;
    await session.run(`(() => {
      const clipboardData = new DataTransfer();
      clipboardData.items.add(new File([${image}], 'capture.png', {type:'image/png'}));
      document.querySelector('textarea[name=text]').dispatchEvent(new ClipboardEvent('paste',
        {clipboardData,bubbles:true,cancelable:true}));
    })()`);
    await sees(session,'截图识别完成');
    assert.match(await session.run("document.querySelector('textarea[name=text]').value"),/河边|白鹭/);
    await press(session,'取消');
    await press(session,'AI 设置');
    await fill(session,'provider','local');
    await fill(session,'baseUrl',fixture.endpoint);
    await fill(session,'model','mock-ui-model');
    await fill(session,'apiKey','fixture-ui-only-never-exported');
    await press(session,'保存模型');
    await sees(session,'模型设置已保存');
    const settings = await session.run('(async () => (await liaoran.getConfig()).data)()');
    assert.equal(settings.model,'mock-ui-model');
    assert.equal(settings.hasKey,true);
    assert.equal(settings.apiKey,undefined);
    const encrypted = await readFile(path.join(directory,'liaoran.vault'));
    assert.equal(encrypted.subarray(0,4).toString(),'LRA1');
    assert.equal(encrypted.includes(Buffer.from('fixture-ui-only-never-exported')),false);
    assert.equal(encrypted.includes(Buffer.from('一只白鹭')),false);
    const wrapped = await readFile(path.join(directory,'liaoran.key'));
    assert.notEqual(wrapped.length,44);
    const errors = session.errors.slice();
    if (process.env.LIAORAN_UI_SCREENSHOT) {
      const image = await session.send('Page.captureScreenshot',{format:'png'});
      await writeFile(process.env.LIAORAN_UI_SCREENSHOT,Buffer.from(image.data,'base64'));
    }
    await session.stop();
    session = await start(directory);
    await verifyAuthorDialog(session);
    await sees(session,'小雨');
    await press(session,'工作台');
    await sees(session,'在河边看到一只白鹭');
    assert.equal(await session.run("document.querySelector('select[name=goal]').value"),'auto');
    if (process.env.LIAORAN_UI_LIVE === '1') {
      assert.ok(process.env.LIAORAN_MODEL && process.env.LIAORAN_API_KEY);
      await press(session,'AI 设置');
      await fill(session,'provider','ark');
      await fill(session,'baseUrl',process.env.LIAORAN_BASE_URL || 'https://ark.cn-beijing.volces.com/api/v3');
      await fill(session,'model',process.env.LIAORAN_MODEL);
      await fill(session,'apiKey',process.env.LIAORAN_API_KEY);
      await session.run("document.querySelector('[name=allowed]').checked = true; document.querySelector('[name=jsonMode]').checked = true;");
      await press(session,'测试连接');
      await expectStatus(session,'连接成功');
      await press(session,'保存模型');
      await sees(session,'模型设置已保存');
    }
    await session.run("const choice = document.querySelector('select[name=goal]'); choice.value='respond'; choice.dispatchEvent(new Event('change', {bubbles:true}));");
    await press(session,'生成回复');
    await expectStatus(session,'条回复通过审核');
    assert.ok(await session.run("document.querySelectorAll('.candidate').length >= 1"));
    await sees(session,'下一步');
    if (process.env.LIAORAN_UI_LIVE !== '1') {
      assert.equal(fixture.requests.find(row => row.instruction.includes('自然沟通目标')).data.pacing.requestedGoal,'respond');
    }
    await press(session,'编辑 / 反馈');
    await fill(session,'edited','原来河边就能看到白鹭。');
    await press(session,'保存反馈');
    await sees(session,'已保存编辑与反馈');
    await press(session,'导入记录');
    await fill(session,'text','我：你那张照片我发给你了，收到了吗？\n小雨：嗯。');
    await press(session,'预览并核对');
    await press(session,'保存到聊天记录');
    await sees(session,'收到了吗');
    await session.run("const autoGoal = document.querySelector('select[name=goal]'); autoGoal.value='auto'; autoGoal.dispatchEvent(new Event('change', {bubbles:true}));");
    await press(session,'重新生成');
    const beforeWait = fixture.requests.length;
    await expectStatus(session,'已给出本轮沟通建议');
    await sees(session,'对方简单应了一声');
    assert.equal(await session.run("document.querySelectorAll('.candidate').length"),0);
    assert.equal(fixture.requests.length,beforeWait);
    await press(session,'结束本轮并复盘');
    await sees(session,'本轮复盘');
    console.log('Windows GUI: goal selection, next action, reply, feedback, deliberate wait and reflection passed (' +
      (process.env.LIAORAN_UI_LIVE === '1' ? 'real Ark' : 'local scripted API') + ')');
    if (process.env.LIAORAN_ANDROID_TEST_DEVICE) await verifyAndroid(session,process.env.LIAORAN_ANDROID_TEST_DEVICE);
    await press(session,'沟通知识');
    await sees(session,'自我披露与舒适边界');
    await session.run("momoHistoryState.device='old-phone'; momoHistoryState.index={items:[]}; momoHistoryState.draft='旧的界面草稿'; true");
    await press(session,'AI 设置');
    await press(session,'清空数据');
    await fill(session,'confirmation','清空所有数据');
    await press(session,'清空所有数据');
    await expectStatus(session,'已清空个人数据');
    assert.deepEqual(await session.run(`(async()=>{const overview=(await liaoran.overview()).data;
      const settings=(await liaoran.getConfig()).data;const mobile=(await liaoran.mobileStatus()).data;
      return {contacts:overview.contacts.length,storedKey:settings.hasKey,history:momoHistoryState.index,draft:momoHistoryState.draft,
        fixture:mobile.hasFixture,resumeDevice:mobile.resumeDevice};})()`),
      {contacts:0,storedKey:false,history:null,draft:'',fixture:false,resumeDevice:null});
    assert.deepEqual([...errors,...session.errors],[]);
    console.log('Windows GUI: launch, transcript preview, offline screenshot OCR, save, reopen, DPAPI vault, and evidence library passed');
  } finally {
    if (session) await session.stop();
    await fixture.stop();
    await rm(directory,{recursive:true,force:true,maxRetries:5,retryDelay:200});
  }
}
main().catch(error => { console.error(error); process.exitCode=1; });
