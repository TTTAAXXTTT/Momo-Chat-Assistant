'use strict';

const momoNearbyState = {device:'',items:null,canSelect:false,selected:null,notice:'',busy:false,blocked:false,
  batch:null,autoDraft:'你好',autoLimit:'3',autoMinutes:'15'};

function resetMomoNearbyState(device = '') {
  Object.assign(momoNearbyState,{device,items:null,canSelect:false,selected:null,notice:''});
}

function updateMomoNearbyStatus(blocked, batch) {
  momoNearbyState.blocked = blocked;
  momoNearbyState.batch = batch;
  document.querySelector('.momo-nearby')?.syncActions?.();
}

function momoNearbySection(available) {
  const nearby = momoNearbyState;
  const selectedDevice = nearby.device || available[0]?.id || '';
  const connected = available.some(row => row.id === selectedDevice);
  const devices = available.map(row => [row.id,row.id]);
  if (selectedDevice && !connected) devices.unshift([selectedDevice,'上次设备（离线） ' + selectedDevice]);
  const device = select('momoNearbyDevice',devices,selectedDevice,{id:'momo-nearby-device'});
  const rerender = () => { if (state.page === 'mobile') render('mobile'); };
  const locked = () => nearby.busy || nearby.blocked || !connected;
  const announce = el('p',{class:'muted',role:'status','aria-live':'polite',id:'momo-nearby-status'},
    nearby.notice || (nearby.items ? '当前屏识别到 ' + nearby.items.length + ' 人' : ''));

  async function perform(message, work) {
    if (locked()) return;
    nearby.busy = true;
    announce.textContent = message;
    syncActions();
    try { await work(); }
    catch (error) { nearby.notice = error.message; }
    finally { nearby.busy = false; rerender(); }
  }

  function loadList(refresh) {
    return perform(refresh ? '正在下拉刷新手机列表…' : '正在读取手机上的附近卡片…',async () => {
      resetMomoNearbyState(selectedDevice);
      const result = await call('momoNearbyList',{device:selectedDevice,refresh});
      nearby.items = result.items;
      nearby.canSelect = true;
    });
  }

  const read = el('button',{type:'button',class:'primary',id:'momo-nearby-read'},'读取附近的人');
  const refresh = el('button',{type:'button',id:'momo-nearby-refresh'},'下拉刷新');
  const home = el('button',{type:'button',id:'momo-nearby-home'},'切到手机首页');
  const messages = el('button',{type:'button',id:'momo-nearby-messages'},'切到手机消息');
  function switchPage(tab, title) {
    return perform('正在切换手机页面…',async () => {
      resetMomoNearbyState(selectedDevice);
      await call('momoNearbyNavigate',{device:selectedDevice,tab});
      nearby.notice = '手机已切到' + title;
    });
  }
  home.addEventListener('click',() => void switchPage('home','首页'));
  messages.addEventListener('click',() => void switchPage('messages','消息'));
  read.addEventListener('click',() => void loadList(false));
  refresh.addEventListener('click',() => void loadList(true));
  device.addEventListener('change',() => {
    if (nearby.busy || nearby.blocked) return;
    resetMomoNearbyState(device.value);
    rerender();
  });

  const people = (nearby.items || []).map(row => {
    const pick = el('button',{type:'button',class:'momo-history-row momo-nearby-row',
      'data-ambiguous':String(row.ambiguous)},
      el('span',{class:'momo-history-label'},el('strong',{},row.alias),el('small',{},row.ambiguous ? '同名待核对' : row.status)),
      row.summary ? el('span',{class:'muted truncate'},row.summary) : null);
    pick.addEventListener('click',() => void perform('正在核对所选资料…',async () => {
      nearby.canSelect = false;
      nearby.selected = null;
      nearby.notice = '';
      nearby.selected = await call('momoNearbyOpen',{device:selectedDevice,id:row.id});
      nearby.notice = nearby.selected.status;
    }));
    return pick;
  });
  const list = el('div',{id:'momo-nearby-list',class:'momo-history-list','aria-label':'当前可见的附近用户'},
    people.length ? people : nearby.items ? empty('当前屏没有可核对的用户卡片。') : null);
  const selected = nearby.selected;
  let syncGreeting;
  const sendPane = selected ? el('div',{class:'stack'},el('h3',{},selected.alias)) :
    empty('选择一位用户并核对资料后，可以发送一条招呼。');
  if (selected?.canGreet) {
    const greeting = textField('nearbyGreeting','你好',{id:'momo-nearby-draft',rows:2,maxlength:120});
    const send = el('button',{type:'button',class:'primary',id:'momo-nearby-send',disabled:true},'给「' + selected.alias + '」打招呼');
    syncGreeting = () => {
      greeting.disabled = locked();
      const draft = greeting.value.trim();
      send.disabled = locked() || !draft || /[\r\n]/.test(draft);
    };
    greeting.addEventListener('input',syncGreeting);
    send.addEventListener('click',() => void perform('正在核对私聊并发送…',async () => {
      const draft = greeting.value.trim();
      if (!draft || /[\r\n]/.test(draft)) return;
      nearby.selected = null;
      nearby.notice = '';
      const result = await call('momoNearbyGreet',{device:selectedDevice,token:selected.token,draft});
      const checked = result.verifiedBy === 'draft-and-bubble' ? '已核对发送前正文与发出气泡' : '已核对发出正文';
      nearby.notice = result.status !== 'sent' ? (result.recovered ? '已恢复首页，上一条招呼结果待核对' : '发送结果待核对，请查看手机上的陌陌') :
        checked + (result.homeReturned ? '，手机已返回首页' : '，返回首页待核对');
    }));
    sendPane.append(formField('招呼内容',greeting),send);
  }

  const autoDraft = textField('nearbyAutoDraft',nearby.autoDraft,{id:'momo-nearby-auto-draft',rows:2,maxlength:120,required:true});
  const autoLimit = field('nearbyAutoLimit',nearby.autoLimit,{type:'number',min:1,max:20,required:true});
  const autoMinutes = field('nearbyAutoMinutes',nearby.autoMinutes,{type:'number',min:1,max:60,required:true});
  const autoStart = el('button',{type:'submit',class:'primary',id:'momo-nearby-auto-start'},'自动刷新并打招呼');
  const autoStop = el('button',{type:'button',id:'momo-nearby-auto-stop'},'停止自动打招呼');
  const autoStatus = el('p',{class:'muted',role:'status','aria-live':'polite',id:'momo-nearby-auto-status'});
  autoDraft.addEventListener('input',() => {nearby.autoDraft = autoDraft.value; syncActions();});
  autoLimit.addEventListener('input',() => {nearby.autoLimit = autoLimit.value;});
  autoMinutes.addEventListener('input',() => {nearby.autoMinutes = autoMinutes.value;});
  autoStop.addEventListener('click',async () => {
    autoStop.disabled = true;
    try {nearby.batch = await call('momoNearbyStopAuto');}
    catch (error) {autoStatus.textContent = error.message; return;}
    syncActions();
  });
  const auto = el('form',{class:'stack',on:{submit:event => {
    event.preventDefault();
    const draft = autoDraft.value.trim();
    if (!draft || /[\r\n]/.test(draft)) return;
    void perform('正在启动附近自动打招呼…',async () => {
      resetMomoNearbyState(selectedDevice);
      nearby.batch = await call('momoNearbyAutoGreet',{device:selectedDevice,draft,
        maxSends:autoLimit.value,minutes:autoMinutes.value});
    });
  }}},el('h3',{},'附近自动打招呼'),formField('自动招呼内容',autoDraft),formField('本次发送上限',autoLimit),
  formField('运行时长（分钟）',autoMinutes),el('div',{class:'actions left'},autoStart,autoStop),autoStatus);
  const section = el('section',{class:'section momo-nearby'},el('h2',{},'陌陌附近的人'),
    el('p',{class:'muted'},'在手机打开陌陌「首页 → 附近」。下拉刷新时请停留在列表顶部。'),
    el('div',{class:'dashboard-grid'},el('div',{class:'stack'},formField('Android 设备',device),
      el('div',{class:'actions left'},home,messages,read,refresh),announce,list),el('div',{class:'stack'},sendPane,auto)));
  function syncActions() {
    section.setAttribute('aria-busy',String(nearby.busy));
    device.disabled = nearby.busy || nearby.blocked || !available.length;
    home.disabled = messages.disabled = read.disabled = refresh.disabled = locked();
    for (const pick of people) pick.disabled = locked() || !nearby.canSelect || pick.dataset.ambiguous === 'true';
    syncGreeting?.();
    const batch = nearby.batch;
    autoDraft.disabled = autoLimit.disabled = autoMinutes.disabled = locked();
    autoStart.disabled = locked() || !autoDraft.value.trim() || /[\r\n]/.test(autoDraft.value.trim());
    autoStop.disabled = !batch?.active || batch.stopping;
    const pending = batch?.uncertain ? ' · 回执待核对 ' + batch.uncertain : '';
    const text = batch ? `${batch.step} · 已发送 ${batch.sent}${pending} · 跳过候选 ${batch.skipped} · 已刷新 ${batch.refreshes}` : '';
    if (autoStatus.textContent !== text) autoStatus.textContent = text;
  }
  section.syncActions = syncActions;
  syncActions();
  return section;
}
