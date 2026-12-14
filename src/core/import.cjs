const { clean, fail } = require('./privacy.cjs');

function parseTranscript(raw, contact) {
  const text = clean(raw, 48000, true);
  const rows = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const messages = [];
  let hint = '';
  for (const original of rows) {
    const time = original.match(/^\[?(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:\d{2})?)\]?\s+/);
    const stamped = time ? new Date(time[1] + 'T' + time[2]) : null;
    const created = stamped && Number.isFinite(stamped.valueOf()) ? stamped.toISOString() : null;
    const line = time ? original.slice(time[0].length) : original;
    const heading = line.match(/^(?:聊天对象|联系人|对象|账号)\s*[:：]\s*(.{1,80})$/);
    if (heading && !messages.length && !hint) { hint = heading[1].trim(); continue; }
    const speaker = line.replace(/^\[\d{1,2}:\d{2}(?::\d{2})?\]\s*/, '').match(/^([^：:]{1,35})\s*[:：]\s*(.+)$/);
    const label = speaker?.[1].trim();
    const role = ['我', '自己', '本人', '我方', 'me'].includes(label?.toLowerCase()) ? 'self' :
      ['对方', 'TA', contact?.name, contact?.account].filter(Boolean).includes(label) ? 'peer' : 'unknown';
    if (role !== 'unknown') messages.push({ role, body: speaker[2].trim(), created });
    else if (speaker && label && /^[\p{L}\p{N}_· ]{1,18}$/u.test(label) && !/^\d+$/.test(label)) messages.push({ role, body: line, created });
    else if (!time && messages.at(-1)?.role !== 'unknown' && messages.length && !/^\d{1,2}:\d{2}$/.test(line)) {
      messages.at(-1).body += '\n' + line;
    } else if (!/^\d{1,2}:\d{2}$/.test(line)) messages.push({ role, body: line, created });
  }
  if (!messages.length) fail('这段内容没有可导入的消息');
  if (messages.length > 300) fail('单次最多导入 300 条消息，请分批导入');
  return { hint, messages };
}

function identifyContact(contacts, hint) {
  const value = hint.normalize('NFKC').trim().toLocaleLowerCase();
  if (!value) return null;
  const matches = contacts.filter(c =>
    [c.name, c.account].some(label => label.normalize('NFKC').toLocaleLowerCase() === value));
  return matches.length === 1 ? matches[0].id : null;
}

function removeOverlap(history, incoming) {
  for (let count = Math.min(history.length, incoming.length); count > 0; count--) {
    if (incoming.slice(0, count).every((row, i) => {
      const old = history[history.length - count + i];
      return old.role === row.role && old.body === row.body;
    })) return incoming.slice(count);
  }
  return incoming;
}

module.exports = { parseTranscript, identifyContact, removeOverlap };
