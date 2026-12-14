'use strict';

const momoHistoryState = {index:null,selected:null,device:'',query:'',draft:'',options:[],notice:'',busy:false,monitoring:false};

function resetMomoHistoryState() {
  Object.assign(momoHistoryState,{index:null,selected:null,device:'',query:'',draft:'',options:[],notice:'',busy:false});
}

function updateMomoHistoryStatus(active) {
  momoHistoryState.monitoring = active;
  document.querySelector('.momo-history')?.syncActions?.();
}

function momoHistorySection(available) {
  const history = momoHistoryState;
  const selectedDevice = history.device || available[0]?.id || '';
  const connected = available.some(row => row.id === selectedDevice);
  const devices = available.map(row => [row.id,row.id]);
  if (selectedDevice && !connected) devices.unshift([selectedDevice,`上次设备（离线） ${selectedDevice}`]);
  const device = select('momoHistoryDevice',devices,selectedDevice,{id:'momo-history-device'});
  const update = () => { if (state.page === 'mobile') render('mobile'); };
  const blocked = () => history.busy || history.monitoring || !connected;
  async function perform(text,work) {
    if (blocked()) return;
    history.busy = true;
    history.notice = '';
    announce.textContent = text;
    syncActions();
    try { await work(); }
    catch (error) { history.notice = error.message; }
    finally { history.busy = false; update(); }
  }
  const scan = el('button',{type:'button',class:'primary',id:'momo-history-scan'},'扫描原会话');
  scan.addEventListener('click', () => void perform('正在扫描陌陌消息列表…',async () => {
    history.selected = null;
    history.draft = '';
    history.options = [];
    history.index = null;
    history.device = device.value;
    history.index = await call('momoDirectory',{device:device.value});
  }));

  const list = el('div',{class:'momo-history-list',id:'momo-history-list','aria-label':'陌陌原会话'});
  function drawList() {
    const query = history.query.normalize('NFKC').toLowerCase();
    const rows = history.index?.items || [];
    list.replaceChildren(...rows.filter(row => `${row.alias}\n${row.preview}`.normalize('NFKC').toLowerCase().includes(query)).map(row => {
      const pick = el('button',{type:'button',class:'momo-history-row','data-ambiguous':String(row.ambiguous),
        disabled:row.ambiguous || blocked()},
        el('span',{class:'momo-history-label'},el('strong',{},row.alias),el('small',{},row.ambiguous ? '同名待核对' : row.time)),
        el('span',{class:'muted truncate'},row.preview || '暂无文字预览'));
      pick.addEventListener('click',() => void perform('正在读取手机上的原会话…',async () => {
        history.draft = '';
        history.options = [];
        history.selected = null;
        history.selected = await call('momoOpenHistory',{device:selectedDevice,id:row.id});
        if (history.selected.hasPhoneDraft) history.notice = '手机上已有草稿。处理该草稿后，可以在这里重开会话。';
      }));
      return pick;
    }));
    if (history.index && !list.childElementCount) list.append(empty('没有匹配的会话。'));
  }
  const search = field('momoHistorySearch',history.query,{type:'search',placeholder:'搜索会话或消息预览','aria-label':'搜索陌陌会话',disabled:!history.index,id:'momo-history-search'});
  search.addEventListener('input',() => { history.query = search.value.trim(); drawList(); });
  device.addEventListener('change', () => {
    if (history.busy || history.monitoring) return;
    history.device = device.value;
    history.index = null;
    history.selected = null;
    history.draft = '';
    history.options = [];
    history.notice = '';
    update();
  });
  drawList();
  const count = history.index ? `找到 ${history.index.items.length} 个会话${history.index.complete ? '' : ' · 这次只扫描到部分列表'}` : '';
  const deviceNote = selectedDevice && !connected ? '上次设备已离线。重连后刷新设备，或手动选择另一台。' : '';
  const announce = el('p',{class:'muted',role:'status','aria-live':'polite'},history.notice || deviceNote || count);
  let right = empty('选择一个会话后，可以查看最近的可见消息并接着回复。');
  const selected = history.selected;
  let syncSelected;
  if (selected) {
    const transcript = el('div',{class:'momo-history-list momo-transcript'},...selected.rows.map(row =>
      el('div',{class:'momo-history-message '+row.role},el('small',{},row.role === 'self' ? '我' : row.role === 'peer' ? selected.title : '未识别方向'),
        el('p',{},row.body || '这条消息无法识别为文字'))));
    const form = textField('momoHistoryDraft',history.draft,{maxlength:500,rows:3,placeholder:'写下要发送的回复',id:'momo-history-draft'});
    const send = el('button',{type:'button',class:'primary',id:'momo-history-send',disabled:true},'发送到原会话');
    const allow = () => { send.disabled = blocked() || selected.hasPhoneDraft || !form.value.trim() || /[\r\n]/.test(form.value.trim()); };
    form.addEventListener('input',() => { history.draft = form.value; allow(); });
    send.addEventListener('click',() => void perform('正在核对会话并发送…',async () => {
      const draft = form.value.trim();
      if (!draft || /[\r\n]/.test(draft)) throw new Error('请填写一条单行回复。');
      try {
        const reply = await call('momoSendHistory',{device:selectedDevice,token:selected.token,draft});
        if (reply.sent) history.notice = `已发送并在「${selected.title}」核对发出正文。`;
      } finally {
        history.selected = null;
        history.index = null;
        history.draft = '';
        history.options = [];
      }
    }));
    const generateLabel = selected.canGenerate && !selected.rows.at(-1)?.body ? '根据上下文生成' : '根据原记录生成';
    const generate = el('button',{type:'button',id:'momo-history-generate',disabled:!selected.canGenerate},generateLabel);
    generate.addEventListener('click',() => void perform('正在根据原记录生成回复…',async () => {
      const result = await call('momoSuggest',{device:selectedDevice,token:selected.token});
      history.options = result.candidates || [];
      if (!history.options.length) history.notice = result.plan?.approach || '这一轮暂时适合等待。';
    }));
    const options = history.options.map(option=>button(option.body,() => {
      if (!blocked()) { history.draft = option.body; update(); }
    },'subtle'));
    syncSelected = () => {
      form.disabled = blocked();
      generate.disabled = blocked() || !selected.canGenerate;
      for (const option of options) option.disabled = blocked();
      allow();
    };
    right = el('div',{class:'stack'},el('h3',{},selected.title),transcript,generate,
      ...options,
      formField('回复',form),send);
  }
  const section = el('section',{class:'section momo-history'},el('h2',{},'检索陌陌原会话'),
    el('p',{class:'muted'},'在手机上打开陌陌「消息」页。扫描会话目录后，再选中你要接着聊的对象。'),
    el('div',{class:'dashboard-grid'},el('div',{class:'stack'},formField('Android 设备',device),
      el('div',{class:'actions left'},scan,button('刷新设备',refreshMobileDevices)),search,announce,list),right));
  function syncActions() {
    section.setAttribute('aria-busy',String(history.busy));
    device.disabled = history.busy || history.monitoring || !available.length;
    scan.disabled = blocked();
    for (const pick of list.querySelectorAll('.momo-history-row')) pick.disabled = blocked() || pick.dataset.ambiguous === 'true';
    syncSelected?.();
  }
  section.syncActions = syncActions;
  syncActions();
  return section;
}
