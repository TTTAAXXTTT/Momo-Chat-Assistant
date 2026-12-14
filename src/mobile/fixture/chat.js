'use strict';

const byId = (id) => document.getElementById(id);
const draft = byId('liaoran-draft');
const form = byId('liaoran-composer');
const status = byId('liaoran-status');
const button = byId('liaoran-send');
let lastRevision = 0;
let inboundId = '';

function render(state) {
  if (lastRevision >= state.revision) return;
  lastRevision = state.revision;
  inboundId = state.inbound?.id || '';
  byId('liaoran-chat-title').textContent = state.title;
  byId('liaoran-thread').textContent = state.thread;
  const receivedId = byId('liaoran-inbound-id');
  const receivedBody = byId('liaoran-inbound-body');
  receivedId.textContent = inboundId;
  receivedBody.textContent = state.inbound?.body || '';
  receivedId.hidden = receivedBody.hidden = !inboundId;
  byId('liaoran-last-role').textContent = state.lastRole || '';
  byId('liaoran-sent-count').textContent = String(state.sent.length);
  const last = byId('liaoran-last-sent');
  const lastId = byId('liaoran-last-sent-id');
  last.hidden = state.sent.length === 0;
  lastId.hidden = last.hidden;
  last.textContent = state.sent.at(-1)?.body || '';
  lastId.textContent = state.sent.at(-1)?.id || '';
}
async function update() {
  try {
    const response = await fetch('./api/state', { cache:'no-store' });
    if (response.ok) render(await response.json());
  } catch {}
}
form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!draft.value.trim() || !inboundId || button.disabled) return;
  button.disabled = true;
  try {
    const response = await fetch('./api/send', {
      method:'POST',
      headers:{ 'Content-Type':'application/json' },
      body:JSON.stringify({ inboundId, body:draft.value })
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error);
    draft.value = '';
    status.textContent = '已写入本机测试会话';
    render(data);
  } catch {
    status.textContent = '写入失败，请检查测试会话状态';
    await update();
  } finally {
    button.disabled = false;
  }
});

void update();
setInterval(update, 500);
