'use strict';

const root = document.querySelector('#root');
const modal = document.querySelector('#modal');
const modalBody = document.querySelector('#dialog-content');
const nav = { overview: '#overview-nav', work: '#work-nav', knowledge: '#knowledge-nav', mobile: '#mobile-nav' };
const state = { page:'overview', id:null, detail:null, search:'', sort:'recent', tab:'analysis', style:'', goal:'auto', action:null };
const stages = ['初识','初步交流','持续交流','熟悉','双方有明确进一步交流意愿','暂停','已结束'];
const styles = ['自然','简洁','幽默','成熟','直接','温和','有内容'];
const goals = [['auto','自动判断'],['respond','接住对方'],['empathize','表达关心'],['continue','延续话题'],
  ['share','分享自己'],['shift','自然换话题'],['invite','轻松邀约'],['close','自然收尾']];
const ratings = ['很自然','比较自然','不够自然','太机械','太主动','太冷淡','内容不够','不符合我的风格','其他'];
const roleLabels = { self:'我', peer:'对方', unknown:'待核对' };
const scores = { relevance:'相关性',natural:'自然度',continuity:'上下文',emotion:'情绪适配',
  information:'信息质量',style:'个性匹配',truth:'真实性',boundaries:'边界尊重',purpose:'目标贴合' };
const reviewFields = { topics:'话题', peerPoints:'对方表达', responseCoverage:'回应覆盖',
  naturalMoments:'自然片段', gaps:'断层与遗漏', questionPacing:'提问节奏', overExplanation:'解释节奏', nextSteps:'可延续内容' };

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value == null) continue;
    if (key === 'on') for (const [event, fn] of Object.entries(value)) node.addEventListener(event, fn);
    else if (key === 'checked') node.checked = value;
    else if (key === 'disabled') node.disabled = value;
    else node.setAttribute(key, value);
  }
  node.append(...children.flat(Infinity).filter(child => child != null).map(child =>
    child instanceof Node ? child : document.createTextNode(String(child))));
  return node;
}
function button(label, run, type = '', attrs = {}) {
  return el('button', { type:'button', class:type, ...attrs, on:{click: e => action(run, e.currentTarget)} }, label);
}
function action(run, node) {
  if (!run) return;
  if (node) node.disabled = true;
  Promise.resolve().then(run).catch(error => report(error.message, true)).finally(() => { if (node) node.disabled = false; });
}
async function call(name, input) {
  const result = await window.liaoran[name](input);
  if (result.error) throw new Error(result.error);
  return result.data;
}
let toastTimer;
function report(message, error = false) {
  const area = document.querySelector('#toast');
  area.textContent = message;
  area.hidden = false;
  area.dataset.error = String(error);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { area.hidden = true; }, error ? 7800 : 3200);
}
const date = (str, full = false) => str ? new Date(str).toLocaleString('zh-CN',
  {month:'numeric',day:'numeric', ...(full ? {year:'numeric'} : {}), hour:'2-digit',minute:'2-digit'}) : '暂无聊天';
const empty = (text, className = '') => el('p', { class:'empty ' + className }, text);
const avatar = contact => el('span', {class:'avatar','aria-hidden':'true'}, Array.from(contact.name)[0] || '聊');
const surface = (...children) => el('section', {class:'section surface'}, children);
const listText = rows => Array.isArray(rows) ? rows.join(' · ') : rows;
function labeled(label, value) {
  return value?.length ? el('div', {}, el('h3', {}, label), el('p', {}, listText(value))) : null;
}
function showModal(title, ...children) {
  document.querySelector('#dialog-title').textContent = title;
  modalBody.replaceChildren(...children);
  modalBody.scrollTop = 0;
  if (!modal.open) modal.showModal();
}
function formField(label, input, hint) {
  return el('label', {class:'field'}, label, input, hint ? el('small',{},hint) : null);
}
function field(name, value = '', attrs = {}) { return el('input', { name, value, autocomplete:'off', ...attrs }); }
function textField(name, value = '', attrs = {}) { return el('textarea', { name, rows:'3', ...attrs }, value); }
function select(name, values, selected = '', attrs = {}) {
  const control = el('select', { name, ...attrs }, values.map(item => {
    const [value, label] = Array.isArray(item) ? item : [item, item];
    return el('option', {value}, label);
  }));
  control.value = selected;
  return control;
}
function form(fields, submitLabel, handler, extra = []) {
  const error = el('p', {class:'error', role:'alert'});
  const submit = el('button', {type:'submit', class:'primary'}, submitLabel);
  return el('form', { on:{submit: async event => {
    event.preventDefault();
    const formNode = event.currentTarget;
    const values = Object.fromEntries(new FormData(formNode));
    submit.disabled = true;
    error.textContent = '';
    try { await handler(values, formNode); }
    catch (failure) { error.textContent = failure.message; }
    finally { submit.disabled = false; }
  }}}, fields, error, el('div',{class:'actions'}, extra, button('取消', () => modal.close()), submit));
}
async function refresh() {
  const id = state.id;
  const [overview, details] = await Promise.all([
    call('overview'), id ? call('detail', {id}) : Promise.resolve(null)
  ]);
  state.overview = overview;
  if (id === state.id) state.detail = details;
  render(state.page);
}
async function openContact(id) {
  if (id !== state.id) state.goal = 'auto';
  state.id = id;
  state.tab = 'analysis';
  state.detail = null;
  render('work');
  const detail = await call('detail', {id});
  if (state.id === id) {
    state.detail = detail;
    if (state.page === 'work') render('work');
  }
}

function render(page) {
  state.page = page;
  for (const [key, selector] of Object.entries(nav)) {
    const node = document.querySelector(selector);
    if (key === page) node.setAttribute('aria-current','page');
    else node.removeAttribute('aria-current');
  }
  if (!state.overview) { root.replaceChildren(empty('正在打开工作台…','center')); return; }
  root.replaceChildren(page === 'overview' ? dashboard() : page === 'work' ? board() :
    page === 'mobile' ? mobilePage() : knowledgePage());
  if (page === 'mobile') void updateMobileStatus().catch(() => {});
  if (page === 'work') {
    const area = root.querySelector('#messages');
    if (area) area.scrollTop = area.scrollHeight;
  }
}
function dashboard() {
  const { contacts, today, recentReviews, reminders } = state.overview;
  const ordered = contacts.filter(item => item.last_chat).slice(0,6);
  const recent = contacts.filter(item => item.summary).slice(0,4);
  const contactCard = (item, description) => button('', () => openContact(item.id), 'dash-contact');
  const card = (item, detail) => {
    const node = contactCard(item);
    node.replaceChildren(avatar(item), el('span',{},el('strong',{class:'ellipsis'}, item.name),
      el('small',{class:'ellipsis'}, detail)), el('small',{},item.platform_name));
    return node;
  };
  return el('div',{class:'dashboard'},
    el('div',{class:'heading'},el('div',{},el('h1',{},'聊天总览'),el('p',{class:'muted'},'查看近期交流、复盘和待跟进事项。')),
      button('＋ 新建对象', () => contactDialog(), 'primary')),
    el('div',{class:'stats'},[['聊天对象', contacts.length],['今日交流', today],['待跟进', reminders.length],['会话复盘', recentReviews]]
      .map(([label, value]) => el('div',{class:'tile'},el('small',{},label),el('b',{},value)))),
    el('div',{class:'dashboard-grid'},
      el('section',{class:'section'},el('h2',{},'最近聊天'),
        el('div',{class:'stack'},ordered.length ? ordered.map(item => card(item,[item.topic, item.stage,date(item.last_chat)].filter(Boolean).join(' · ')))
          : empty('暂无聊天记录。可以创建对象后粘贴聊天文本，或者从截图识别。'))),
      el('div',{class:'stack'},
        el('section',{class:'section'},el('h2',{},'待跟进'), reminders.length ? reminders.slice(0,6).map(r =>
          el('div',{class:'info'},el('h3',{},r.name),el('p',{},r.body),r.due ? el('small',{},date(r.due,true)) : null,
            button('查看对象', () => openContact(r.contact_id), 'subtle'))) : empty('暂无待跟进事项。')),
        el('section',{class:'section'},el('h2',{},'最近复盘'),el('div',{class:'stack'},recent.length ? recent.map(item => card(item,item.summary)) : empty('结束一轮聊天后，可以生成并保留复盘。'))))));
}
function fillContactList(node) {
  const query = state.search.toLowerCase().trim();
  const list = state.overview.contacts.filter(item =>
    !query || (item.name + ' ' + item.account).toLowerCase().includes(query));
  if (state.sort === 'name') list.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
  node.replaceChildren(...(list.length ? list.map(item => {
    const control = button('', () => openContact(item.id), 'contact-row', {'aria-current': item.id === state.id ? 'true':'false'});
    control.replaceChildren(avatar(item),el('div',{},el('strong',{class:'ellipsis'},item.name),
      el('small',{class:'ellipsis'},[item.platform_name,item.stage,item.topic].filter(Boolean).join(' · '))));
    return control;
  }) : [empty('没有符合条件的聊天对象。')]));
}
function board() {
  const list = el('div');
  const sort = select('sort', [['recent','最近交流'],['name','按名称']], state.sort, {'aria-label':'排序'});
  const search = field('search', state.search, {type:'search',placeholder:'搜索对象', 'aria-label':'搜索对象'});
  for (const [node, handler] of [[sort, () => {state.sort=sort.value;}],[search, () => {state.search=search.value;}]]) {
    node.addEventListener('input', () => { handler(); fillContactList(list); });
  }
  fillContactList(list);
  const sidebar = el('aside',{class:'sidebar'},el('div',{class:'panel-head'},el('h2',{},'聊天对象'),
    button('＋ 新建', () => contactDialog())),el('div',{class:'filters'},search,sort),list);
  if (!state.detail) {
    return el('div',{class:'board'},sidebar,el('section',{class:'section wide-center'},
      empty(state.id ? '正在加载对象…' : '选择左侧的聊天对象，或新建档案开始导入。','center')));
  }
  const detail = state.detail;
  const contact = detail.contact;
  const isBusy = state.action?.id === contact.id;
  const messageArea = el('div',{class:'message-area',id:'messages','aria-label':'聊天记录','tabindex':'0'});
  populateMessages(messageArea, detail);
  const goal = select('goal',goals,state.goal,{disabled:isBusy});
  goal.addEventListener('change', () => { state.goal = goal.value; });
  const preference = select('style',[['','按我的风格'],...styles],state.style,{'aria-label':'回复风格'});
  preference.addEventListener('input', () => { state.style = preference.value; });
  const main = el('section',{class:'main-panel'},
    el('div',{class:'contact-header'},el('div',{class:'inline'},avatar(contact),
      el('div',{},el('h1',{class:'ellipsis'},contact.name),
        el('small',{},'陌陌 · 人工辅助'),el('span',{class:'stage'},contact.stage))),
      button('编辑档案', () => contactDialog(contact))),
    surface(el('div',{class:'panel-title'},el('h2',{},'聊天记录'),
      el('div',{class:'inline'},button('记录已发送', () => sentDialog(contact), 'subtle'),button('导入记录', () => importDialog(contact)))),
      messageArea,
      el('div',{class:'composer'},
        el('div',{class:'composer-options'},
          el('label',{class:'composer-goal'},el('small',{},'本轮目标'),goal),preference),
        el('div',{class:'composer-actions'},
          button(isBusy && state.action.kind === 'reflection' ? '正在复盘…' : '结束本轮并复盘', () => generate(contact.id,'reflection'), '', {disabled:isBusy}),
          button(isBusy && state.action.kind === 'reply' ? '正在分析与审核…' : detail.latest ? '重新生成' : '生成回复',
            () => generate(contact.id,'reply'), 'primary', {disabled:isBusy})))),
    candidatePanel(detail));
  return el('div',{class:'board'},sidebar,main,inspector(detail));
}
function populateMessages(container, detail) {
  const older = detail.more ? button('加载更早记录', async () => {
    const height = container.scrollHeight;
    const list = await call('detail',{id:detail.contact.id,before:detail.messages[0]?.seq});
    detail.messages.unshift(...list.messages);
    detail.more = list.more;
    populateMessages(container, detail);
    container.scrollTop = container.scrollHeight - height;
  },'subtle') : null;
  let previous;
  const rows = detail.messages.map(message => {
    const separator = previous && previous !== message.conversation_id
      ? el('small', {class:'empty'}, '下一轮会话') : null;
    previous = message.conversation_id;
    return [separator,el('div',{class:'message-row '+message.role},
      el('div',{class:'bubble'},el('small',{},roleLabels[message.role], ' · ',date(message.created)),el('p',{},message.body)),
      button('纠错', () => messageDialog(detail.contact, message), 'subtle', {'aria-label':'纠正这条消息'}))];
  }).flat().filter(Boolean);
  container.replaceChildren(...[older, ...(rows.length ? rows : [empty('导入聊天文本或截图，核对消息的说话人后即可生成回复。','center')])].filter(Boolean));
}
function candidatePanel(detail) {
  const { latest, contact } = detail;
  const heading = el('div',{class:'panel-title'},el('h2',{},'回复候选'),
    latest ? el('small',{},date(latest.created),' · ',latest.model) : null);
  if (latest && latest.content.inputRevision + 1 !== contact.revision) {
    return surface(heading,el('div',{class:'candidate-list'},empty('对话或对象记忆已更新，重新生成可查看当前候选。')));
  }
  const cards = latest?.candidates.map(candidate =>
    el('article',{class:'candidate'},el('div',{class:'tone'},candidate.tone),
      el('div',{class:'inline'},el('p',{},candidate.edited || candidate.body),
        button('编辑 / 反馈', () => candidateDialog(contact,candidate),'subtle'),
        button('复制', async () => { await call('clip',{text:candidate.edited || candidate.body}); report('已复制回复'); }))));
  const plan = latest?.content?.plan;
  const guidance = plan && el('div',{class:'reply-guidance'},
    el('h3',{},plan.goal || (plan.canWait ? '可以先等一等' : '本轮建议')),
    el('p',{},cards?.length ? plan.nextMove || plan.approach : plan.approach || plan.nextMove ||
      (plan.canWait ? '可以等对方有新消息再接话。' : '本轮暂无合适的回复候选。')));
  return surface(heading,el('div',{class:'candidate-list'},guidance,cards,
    !latest ? empty('导入对话后生成回复，查看本轮建议和候选。') : null));
}
function inspector(detail) {
  const tabs = [['analysis','分析'],['memory','记忆'],['review','复盘'],['profile','档案']];
  const buttons = el('div',{class:'tabs','aria-label':'对象详情'},tabs.map(([id,label]) =>
    button(label, () => { state.tab = id; root.querySelector('.inspector').replaceWith(inspector(detail)); }, '',
      {role:'tab','aria-selected':String(state.tab === id)})));
  const { contact, latest, memories, summaries, history, reminders } = detail;
  let content;
  if (state.tab === 'analysis') {
    const analysis = latest?.content?.analysis;
    const plan = latest?.content?.plan;
    const emotion = analysis?.emotion;
    content = analysis || plan ? el('section',{class:'section info stack'},
      labeled('回应目标',plan?.goal),labeled('表达建议',plan?.approach),
      labeled('下一步',plan?.nextMove),labeled('判断依据',plan?.rationale),labeled('避免',plan?.avoid),
      plan?.canWait || analysis?.endRound ? el('small',{},plan?.canWait ? '可以把下一步留到对方回应时。' : '可以考虑收尾。') : null,
      labeled('对话摘要',analysis?.gist), labeled('当前话题',analysis?.topics),
      labeled('情绪线索',emotion && `${emotion.label} · ${Math.round(100*emotion.confidence)}%\n${emotion.evidence}`),
      analysis && labeled('对话状态',[analysis.engagement,analysis.participation,analysis.continuity,analysis.exchange,analysis.naturalness].filter(Boolean)),
      labeled('还可回应',analysis?.unanswered),labeled('对方边界',analysis?.boundaries),el('small',{},latest.prompt_version))
      : empty('生成回复后查看本轮目标、表达建议和对话分析。');
  }
  if (state.tab === 'memory') {
    content = memories.length ? el('div',{class:'stack'},memories.map(memory =>
      el('article',{class:'section info'},el('h3',{},memory.label),el('small',{},
        memory.event ? '事件 · ' : '',memory.status,' · ',Math.round(memory.confidence*100),'%'),
        el('p',{},memory.value),el('details',{},el('summary',{},'查看来源'),el('p',{},memory.source_text),
          el('small',{},roleLabels[memory.source_role],' · ',date(memory.source_time,true))),
        button('修订 / 删除', () => memoryDialog(contact,memory),'subtle')))) : empty('暂无长期记忆。分析和复盘会提取有原话支持的信息。');
  }
  if (state.tab === 'review') {
    content = summaries.length ? el('div',{class:'stack'},summaries.map(row =>
      el('article',{class:'section info stack'},el('small',{},date(row.created,true),' · ',row.model),
        labeled('本轮复盘',row.summary.summary),Object.entries(reviewFields).map(([key,label]) => labeled(label,row.summary[key])),
        row.summary.followUps.map(text => el('div',{},el('p',{}, text),button('添加提醒', () => remindDialog(contact,text),'subtle'))))))
      : empty('点击「结束本轮并复盘」保存本轮要点。');
  }
  if (state.tab === 'profile') {
    content = el('div',{class:'stack'},
      el('section',{class:'section info stack'},labeled('平台账号',contact.account || '未填写'),labeled('我的备注',contact.note || '暂无备注'),
        labeled('建档日期',date(contact.created,true)),button('编辑档案', () => contactDialog(contact),'subtle')),
      el('section',{class:'section info stack'},el('h3',{},'关系时间线'),history.map(x => el('small',{},date(x.created,true),' · ',x.stage))),
      el('section',{class:'section info stack'},el('h3',{},'待跟进提醒'),reminders.filter(x => !x.done).map(x =>
        el('div',{},el('p',{},x.body),x.due ? el('small',{},date(x.due,true)) : null,
          button('标为完成', async () => { await call('reminder',{id:contact.id,reminder:x.id,done:true}); await refresh(); },'subtle'))),
        button('新建提醒', () => remindDialog(contact))));
  }
  return el('aside',{class:'inspector','aria-label':'对象详情'},buttons,content);
}
function knowledgePage() {
  return el('div',{class:'dashboard'},el('div',{class:'heading'},el('div',{},el('h1',{},'沟通知识'),
    el('p',{class:'muted'},'对话分析会按情境检索相关的研究原则。'))),
    el('div',{class:'knowledge-grid'},(state.knowledge || []).map(row =>
      el('article',{class:'section'},el('small',{},row.category,' · 证据 ',row.grade),el('h2',{},row.name),el('p',{},row.conclusion),
        el('details',{},el('summary',{},'应用与限制'),labeled('适用',row.applies),labeled('限制',row.notFor),labeled('伦理',row.ethics),
          labeled('示例',row.example),el('small',{},row.authors,' · ',row.publication)),
        button('打开研究来源', () => call('openSource',{id:row.id}),'subtle')))));
}

function contactDialog(current) {
  showModal(current ? '编辑对象档案' : '新建聊天对象',
    form([el('div',{class:'form-grid'},formField('显示名称',field('name',current?.name,{required:true,maxlength:60})),
      formField('陌陌号',field('account',current?.account,{maxlength:80}),'陌陌号用于匹配导入的聊天对象。'),
      formField('关系阶段',select('stage',stages,current?.stage || stages[0]))),
      formField('我的备注',textField('note',current?.note,{maxlength:2400}))],
    '保存对象',async input => {
      const id = await call('saveContact',{...input,id:current?.id});
      modal.close(); state.overview = await call('overview'); await openContact(id); report('对象档案已保存');
    },current ? [button('删除对象', () => deleteDialog(current),'danger')] : []));
}
function deleteDialog(contact) {
  showModal('删除对象',form([el('p',{},`删除「${contact.name}」将同时删除对话、记忆、候选、反馈和复盘。`)],
    '确认删除',async () => { await call('deleteContact',{id:contact.id}); modal.close(); state.id=null; state.detail=null; await refresh(); report('已删除对象及其关联数据'); }));
}
function importDialog(contact) {
  const raw = textField('text','',{rows:9,required:true,maxlength:48000,placeholder:'聊天对象：小雨\n我：今天拍到什么了？\n小雨：在河边看到一只白鹭。'});
  let source = 'text';
  raw.addEventListener('paste',event => {
    const image = [...event.clipboardData.items].find(item => item.type.startsWith('image/'))?.getAsFile();
    if (image) {
      event.preventDefault();
      action(async () => {
        if (image.size > 15 * 1024 * 1024) throw new Error('单张截图最大 15 MB');
        await fromImage('bytes', new Uint8Array(await image.arrayBuffer()));
      });
    }
  });
  async function fromImage(method, bytes) {
    const instruction = el('p',{class:'muted'},'正在本地识别截图…');
    raw.before(instruction);
    try {
      const result = await call('ocr',{source:method,bytes});
      if (result) { raw.value = result.text; source = 'ocr'; report(`截图识别完成（${result.confidence}%），请核对文字和说话人`); }
    } finally { instruction.remove(); }
  }
  showModal('导入聊天记录',
    form([el('p',{class:'muted'},`当前对象为「${contact.name}」。可以粘贴文本、打开文件或从截图识别。`),
      el('div',{class:'actions left'},button('打开文本',async () => {
        const text = await call('readImport'); if (text != null) {raw.value=text;source='text';}
      }),button('选择截图', () => fromImage('file')),button('剪贴板截图', () => fromImage('clipboard'))),
      formField('聊天文本',raw,'可使用「我：」「对方：」或对象名称标注每一条消息。')],
      '预览并核对',async input => {
        let preview = await call('preview',{id:contact.id,text:input.text});
        const target = preview.match === contact.id ? contact :
          state.overview.contacts.find(item => item.id === preview.match) || contact;
        const afterConfirm = () => previewDialog(target,preview,source,() => importDialog(contact));
        if (target.id !== contact.id) {
          showModal('确认匹配的对象', form([el('p',{},`导入内容的对象为「${preview.hint}」，匹配到「${target.name}」。请确认是否导入该对象。`)],
            '使用匹配对象',afterConfirm,[button('继续使用当前对象',async () => {
              preview = await call('preview',{id:contact.id,text:input.text.replace(/^\s*(?:聊天对象|联系人|对象|账号)\s*[:：].+\n/u,'')});
              previewDialog(contact,preview,source,() => importDialog(contact));
            })]));
          return;
        }
        afterConfirm();
      }));
}
function previewDialog(contact, preview, source, back) {
  const views = preview.messages.map((row,index) => {
    const role = select('role' + index,Object.entries(roleLabels),row.role,{'aria-label':'说话人 '+(index+1)});
    const body = textField('message' + index,row.body,{rows:'1',required:true,maxlength:8000,'aria-label':'消息 '+(index+1)});
    return { node:el('div',{class:'preview-row'},role,body), role, body };
  });
  showModal('核对导入预览',form([el('p',{},`导入至「${contact.name}」。核对说话人和文字后保存。`),
    preview.hint && !preview.match ? el('small',{},`识别到「${preview.hint}」，请手动核对当前选择。`) : null,
    el('div',{class:'preview-list'},views.map(view => view.node))],
    '保存到聊天记录',async () => {
      const rows = views.map(({role,body}, index) => ({role:role.value,body:body.value,created:preview.messages[index].created}));
      const result = await call('append',{id:contact.id,rows,source});
      modal.close(); state.overview = await call('overview'); await openContact(contact.id);
      report(`已导入 ${result.added} 条${result.skipped ? `，跳过 ${result.skipped} 条重叠消息` : ''}`);
    },[button('返回导入', back)]));
}
function messageDialog(contact, message) {
  showModal('纠正聊天消息',form([formField('说话人',select('role',Object.entries(roleLabels),message.role)),
    formField('消息内容',textField('body',message.body,{required:true,maxlength:8000}))],'保存纠正',async input => {
    await call('editMessage',{id:contact.id,message:message.id,...input}); modal.close(); await refresh(); report('已修改消息');
  }));
}
function sentDialog(contact, text = '') {
  showModal('记录实际发送',form([el('p',{class:'muted'},'请先在陌陌发送，再同步实际发出的内容。'),
    formField('我发出的内容',textField('body',text,{required:true,maxlength:8000}))],'保存发送记录',async input => {
    await call('append',{id:contact.id,rows:[{role:'self',body:input.body}],source:'sent'});
    modal.close(); await refresh(); report('已同步发送记录');
  }));
}
function candidateDialog(contact, candidate) {
  const input = textField('edited',candidate.edited || candidate.body,{required:true,maxlength:3500});
  showModal(candidate.tone + ' · 编辑与反馈',form([
    formField('实际用语',input),
    formField('评价',select('rating',[['','选择评价'],...ratings],candidate.rating || '')),
    formField('修改原因',textField('reason',candidate.reason || '',{rows:'2',maxlength:800})),
    el('label',{class:'checkline'},el('input',{name:'adopted',type:'checkbox',checked:Boolean(candidate.adopted)}),'最终采用此回复'),
    el('details',{},el('summary',{},'查看审核得分（满分 4）'),
      el('p',{},Object.entries(scores).filter(([key]) => Number.isFinite(candidate.scores?.[key]))
        .map(([key,label]) => label+' '+candidate.scores[key]).join(' · ')))],
    '保存反馈',async values => {
      await call('feedback',{...values,id:contact.id,candidate:candidate.id,adopted:values.adopted === 'on'});
      modal.close(); await refresh(); report('已保存编辑与反馈');
    },[button('复制编辑稿', async () => { await call('clip',{text:input.value}); report('已复制编辑稿'); }),
      button('记录已发送', () => sentDialog(contact,input.value))]));
}
function memoryDialog(contact, memory) {
  showModal('修订对象记忆',form([el('small',{},'来源消息'),
    el('p',{},memory.source_text),formField('保留的原文片段',field('quote',memory.quote,{required:true,maxlength:160})),
    formField('记忆内容',textField('value',memory.value,{required:true,maxlength:500}))],
    '保存并确认',async values => {
      await call('memory',{...values,id:contact.id,memory:memory.id}); modal.close(); await refresh(); report('已确认对象记忆');
    },[button('删除记忆',() => showModal('删除对象记忆',form([el('p',{},memory.value)],
      '确认删除',async () => { await call('memory',{id:contact.id,memory:memory.id,remove:true}); modal.close(); await refresh(); report('已删除记忆'); })),'danger')]));
}
function remindDialog(contact, text = '') {
  showModal('新建跟进提醒',form([formField('提醒内容',textField('body',text,{required:true,maxlength:350})),
    formField('提醒时间',field('due','',{type:'datetime-local'}))],'保存提醒',async input => {
      await call('reminder',{...input,id:contact.id,due:input.due ? new Date(input.due).toISOString() : ''});
      modal.close(); await refresh(); report('已保存提醒');
    }));
}
async function generate(id, kind) {
  if (state.action) throw new Error('正在处理一项 AI 任务');
  const input = {id,goal:state.goal,style:state.style ? '更'+state.style:''};
  state.action = { id, kind };
  render('work');
  try {
    const result = await call(kind === 'reply' ? 'generate' : 'reflect',kind === 'reply' ? input : {id});
    if (state.id === id) {
      state.tab = kind === 'reply' ? 'analysis' : 'review';
      if (kind === 'reflection') state.goal = 'auto';
    }
    await refresh();
    if (kind === 'reflection') report('已复盘并结束本轮会话');
    else if (result.candidates.length) report(`已有 ${result.candidates.length} 条回复通过审核`);
    else report('已给出本轮沟通建议');
  } finally { state.action=null; render(state.page); }
}

async function settings() {
  const config = await call('getConfig');
  const provider = select('provider',[['ark','火山方舟 / 豆包'],['deepseek','DeepSeek'],['qwen','通义千问'],
    ['glm','智谱'],['compatible','其他兼容接口'],['local','本地模型']],config.provider || 'ark');
  const baseUrl = field('baseUrl',config.baseUrl || config.presets.ark,{required:true,maxlength:350});
  const key = field('apiKey','',{type:'password',maxlength:500,placeholder:config.hasKey ? '已加密保存，留空保留' : '输入 API Key'});
  const check = el('input',{type:'checkbox',name:'allowed',checked:config.allowed === true});
  const jsonMode = el('input',{type:'checkbox',name:'jsonMode',checked:config.jsonMode ?? provider.value === 'ark'});
  provider.addEventListener('change', () => {
    baseUrl.value=config.presets[provider.value] || '';
    key.value='';
    check.checked=false;
    jsonMode.checked=provider.value === 'ark';
  });
  baseUrl.addEventListener('input',() => { check.checked=false; });
  const formNode = form([el('div',{class:'form-grid'},formField('模型供应商',provider),
      formField('模型 ID / Endpoint ID',field('model',config.model,{required:true,maxlength:160}))),
    formField('API 基础地址',baseUrl),formField('API Key',key),
    el('div',{class:'form-grid'},formField('回复温度',field('temperature',config.temperature ?? '0.6',{type:'number',min:'0',max:'1',step:'0.05'})),
      formField('候选回复长度',select('length',[['short','短'],['medium','适中'],['long','长']],config.length || 'medium'))),
    el('label',{class:'checkline'},jsonMode,'使用模型的 JSON 输出模式'),
    el('label',{class:'checkline'},check,'授权此远程端点处理经过缩减和去标识处理的对话上下文。'),
    el('hr'),el('div',{class:'actions left'},button('我的档案', profileDialog),button('导出数据', exportDialog),
      button('清空数据',clearDialog,'danger'))], '保存模型',async values => {
    await call('saveConfig',{...values,allowed:check.checked,jsonMode:jsonMode.checked}); modal.close(); report('模型设置已保存');
  },[button('测试连接',async () => {
    if (!formNode.reportValidity()) return;
    const values = Object.fromEntries(new FormData(formNode));
    const result = await call('testModel',{...values,allowed:check.checked,jsonMode:jsonMode.checked});
    report('连接成功 · '+result.model);
  })]);
  showModal('AI 与数据设置',formNode);
}
async function profileDialog() {
  const values = await call('profile');
  showModal('我的档案',form([
    formField('我在聊天中的称呼',field('name',values.name,{maxlength:60}),'用于去标识处理。'),
    ...[['intro','自我介绍'],['interests','兴趣爱好'],['life','愿意分享的工作及生活信息'],
      ['experiences','真实且愿意分享的经历'],['style','语言与语气习惯'],['avoid','回避的表达方式']]
      .map(([id,label]) => formField(label,textField(id,values[id],{rows:'2',maxlength:2500})))],
    '保存档案',async input => { await call('saveProfile',input); await settings(); report('个人档案已保存'); },
    [button('返回设置',settings)]));
}
function exportDialog() {
  showModal('导出聊天数据',form([el('p',{},'将导出可读的 JSON 文件，其中包含聊天、对象档案和反馈。请选取仅自己可访问的目录。')],
    '选择导出位置',async () => { if (await call('exportData')) { modal.close(); report('已导出 JSON 数据'); } }));
}
function clearDialog() {
  showModal('清空所有数据',form([el('p',{},'此操作会清除聊天对象、会话、个人档案、反馈和模型配置。'),
    formField('输入「清空所有数据」确认',field('confirmation','',{required:true}))],
  '清空所有数据',async input => {
    await call('clearAll',input); resetMomoHistoryState(); resetMomoNearbyState();
    modal.close(); state.id=null; state.detail=null; await refresh(); report('已清空个人数据');
  }));
}

document.querySelector('#close-modal').addEventListener('click',() => modal.close());
document.querySelector('#settings').addEventListener('click',() => action(settings));
document.querySelector(nav.overview).addEventListener('click',() => render('overview'));
document.querySelector(nav.work).addEventListener('click',() => {
  if (!state.id && state.overview?.contacts.length) action(() => openContact(state.overview.contacts[0].id));
  else render('work');
});
document.querySelector(nav.knowledge).addEventListener('click',() => action(async () => {
  state.knowledge ||= await call('knowledge'); render('knowledge');
}));
document.querySelector(nav.mobile).addEventListener('click',() => {
  render('mobile'); action(refreshMobileDevices);
});
setInterval(() => { void updateMobileStatus().catch(() => {}); },850);
action(refresh);
