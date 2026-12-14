'use strict';

let mobileDevices = [];
let mobileDevice = '';
let mobileRefreshing = false;
let mobileLabEnabled = false;
let momoContacts = '';
let momoLimit = '20';
let momoMinutes = '60';
let momoScope = 'momo-names';

function momoSetup(available) {
  const device = select('momoDevice',available.map(row => [row.id,row.id]),mobileDevice,{id:'momo-device',required:true});
  device.addEventListener('change', () => { mobileDevice = device.value; });
  const scope = select('momoScope',[['momo-names','按昵称监控'],['momo-all','监控全部会话']],momoScope,{id:'momo-scope'});
  const contacts = textField('momoContacts',momoContacts,{maxlength:4000,id:'momo-contacts',rows:4,
    placeholder:'每行一个消息页里的陌陌昵称'});
  const names = formField('陌陌昵称',contacts);
  function syncScope() {
    names.hidden = scope.value === 'momo-all';
    contacts.disabled = names.hidden;
    contacts.required = !names.hidden;
  }
  scope.addEventListener('change',() => {momoScope = scope.value; syncScope();});
  syncScope();
  contacts.addEventListener('input', () => { momoContacts = contacts.value; });
  const count = field('momoLimit',momoLimit,{type:'number',min:1,max:100,required:true,id:'momo-limit'});
  const minutes = field('momoMinutes',momoMinutes,{type:'number',min:1,max:240,required:true,id:'momo-minutes'});
  count.addEventListener('input', () => { momoLimit = count.value; });
  minutes.addEventListener('input', () => { momoMinutes = minutes.value; });
  const start = el('button',{type:'submit',class:'primary',id:'momo-start',disabled:!mobileDevice},'开始监控并自动回复');
  const error = el('p',{role:'alert',class:'error',id:'momo-error'});
  async function begin(mode) {
    error.textContent = '';
    try {
      await call('mobileStart',{mode,device:device.value,maxSends:count.value,minutes:minutes.value,
        contacts:contacts.value});
      state.overview = await call('overview');
      report('陌陌监控已启动');
    } catch (failure) { error.textContent = failure.message; }
    await updateMobileStatus();
  }
  const resume = button('继续上次监控',() => begin('momo-resume'),'',{id:'momo-resume',disabled:true});
  return el('section',{class:'section'},el('h2',{},'陌陌多会话监控'),
    el('p',{class:'muted'},'每次开始或继续监控时，优先回复所选范围内已有的未读私聊，再持续处理新来信。发送时用新回复替换该会话已有的草稿。'),
    el('form',{class:'stack',on:{submit:event => {
      event.preventDefault();
      action(() => begin(scope.value),start);
    }}},formField('已授权 Android 设备',device),formField('监控范围',scope),names,
    formField('本次发送总上限',count),formField('监控时长（分钟）',minutes),
    el('div',{class:'actions left'},start,resume,button('刷新设备',refreshMobileDevices))),error);
}

function mobilePage() {
  const available = mobileDevices.filter(item => item.status === 'device');
  if (!available.some(row => row.id === mobileDevice)) mobileDevice = available[0]?.id || '';
  const device = select('device',available.map(row => [row.id,row.id]),mobileDevice,{id:'android-device',required:true});
  device.addEventListener('change', () => { mobileDevice = device.value; });
  const count = field('maxSends','3',{type:'number',min:1,max:10,required:true,id:'android-limit'});
  const start = el('button',{type:'submit',class:'primary',id:'android-start',disabled:!mobileDevice},'启动全自动测试');
  const error = el('p',{role:'alert',class:'error',id:'android-error'});
  const bootstrap = el('form',{class:'stack',on:{submit:event => {
    event.preventDefault();
    action(async () => {
      error.textContent = '';
      try {
        await call('mobileStart',{device:device.value,maxSends:count.value});
        state.overview = await call('overview');
        report('安卓回环已启动');
      } catch (failure) { error.textContent = failure.message; }
      await updateMobileStatus();
    },start);
  }}}, formField('已授权 Android 设备',device),
  formField('本次回复上限',count),
  el('div',{class:'actions left'},start,button('刷新设备',refreshMobileDevices)));
  const incoming = textField('message','',{required:true,maxlength:1000,id:'android-incoming',rows:3,
    placeholder:'例如 我刚在河边拍到了白鹭，这张照片我很喜欢。'});
  const inject = el('button',{type:'submit',class:'primary',id:'android-inject',disabled:true},'投放测试来信');
  const drop = el('form',{class:'stack',on:{submit:event => {
    event.preventDefault();
    action(async () => {
      try {
        await call('mobileInject',{body:incoming.value});
        incoming.value = '';
        report('已投放虚构来信');
      } catch (failure) { report(failure.message,true); }
      await updateMobileStatus();
    },inject);
  }}},formField('模拟对方来信',incoming),inject);
  const stop = button('停止自动会话',async () => { await call('mobileStop'); await updateMobileStatus(); },'',{id:'android-stop',disabled:true});
  const records = button('打开本地会话记录',async () => {
    const status = await call('mobileStatus');
    if (status.contactId) {
      state.overview = await call('overview');
      await openContact(status.contactId);
    }
  },'',{id:'android-open-records',disabled:true});
  return el('div',{class:'dashboard'},
    el('div',{class:'heading'},el('div',{},el('h1',{},'安卓自动会话'),
      el('p',{class:'muted'},'读取附近的人、接着聊原会话，或监控陌陌消息页的指定私聊。'))),
    momoNearbySection(available),
    momoHistorySection(available),
    el('div',{class:'dashboard-grid'},
      el('div',{class:'stack'},momoSetup(available),
        mobileLabEnabled ? el('section',{class:'section'},el('h2',{},'启动回环测试'),bootstrap,
          available.length ? null : empty('未发现已授权的设备。连接 Android 后刷新设备。'),error) : null),
      el('div',{class:'stack'},
        el('section',{class:'section'},el('h2',{},'会话状态'),
          el('p',{id:'android-step',role:'status','aria-live':'polite'},'待启动'),
          el('p',{id:'android-stats',class:'muted'},'已发送 0 · 已等待 0'),
          el('div',{class:'stack',id:'momo-status-contacts'}),
          el('div',{class:'actions left'},stop,mobileLabEnabled ? records : null)),
        mobileLabEnabled ? el('section',{class:'section'},el('h2',{},'测试对端'), drop) : null)));
}

async function refreshMobileDevices() {
  const [devices,status] = await Promise.all([call('mobileList'),call('mobileStatus')]);
  mobileDevices = devices;
  mobileLabEnabled = status.labEnabled === true;
  if (state.page === 'mobile') render('mobile');
  await updateMobileStatus();
}

async function updateMobileStatus() {
  if (state.page !== 'mobile' || mobileRefreshing) return;
  mobileRefreshing = true;
  try {
    const status = await call('mobileStatus');
    const step = document.querySelector('#android-step');
    if (!step || state.page !== 'mobile') return;
    const sentence = status.error || status.step;
    if (step.textContent !== sentence) step.textContent = sentence;
    document.querySelector('#android-stats').textContent = '已发送 ' + status.sent + ' · 已等待 ' + status.held;
    updateMomoHistoryStatus(status.active || status.nearbyBusy);
    updateMomoNearbyStatus(status.active || status.historyBusy || status.nearbyBusy, status.nearbyBatch);
    const blocked = status.active || status.historyBusy || status.nearbyBusy;
    document.querySelector('#momo-start').disabled = blocked || !mobileDevice;
    document.querySelector('#momo-resume').disabled = blocked || !mobileDevice || status.resumeDevice !== mobileDevice;
    document.querySelector('#android-stop').disabled = !status.active;
    if (mobileLabEnabled) {
      const labStart = document.querySelector('#android-start');
      if (labStart) {
        labStart.disabled = blocked || !mobileDevice;
        document.querySelector('#android-inject').disabled = status.phase !== 'running' || !status.hasFixture;
        document.querySelector('#android-open-records').disabled = !status.contactId;
        document.querySelector('#android-device').disabled = !!status.active;
      }
    }
    document.querySelector('#momo-device').disabled = !!status.active;
    document.querySelector('#momo-scope').disabled = !!status.active;
    const contacts = document.querySelector('#momo-status-contacts');
    const values = status.contacts || [];
    const fingerprint = JSON.stringify(values);
    if (contacts.dataset.status !== fingerprint) {
      contacts.dataset.status = fingerprint;
      contacts.replaceChildren(...values.map(row => button(`${row.name} · ${row.closed ? '已结束' : `新来信 ${row.detected} · 已发送 ${row.sent}`}` +
        (row.received == null ? '' : ` · 收件已核对 ${row.received}`) +
        (row.unreadable ? ` · ${row.unreadable} 条待人工核对` : '') + (row.notice ? ' · ' + row.notice : '') +
        (!row.closed && !row.visible ? ' · 未在消息页定位' : ''),
        async () => { state.overview = await call('overview'); await openContact(row.id); },'subtle')));
    }
  } finally { mobileRefreshing = false; }
}
