const { randomUUID } = require('node:crypto');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { clean, fail, stripIdentifiers, restrictedMemory } = require('./privacy.cjs');
const { parseTranscript, identifyContact, removeOverlap } = require('./import.cjs');
const seeds = require('./knowledge.json');

const schema = readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
const stages = ['初识', '初步交流', '持续交流', '熟悉', '双方有明确进一步交流意愿', '暂停', '已结束'];
const roles = new Set(['self', 'peer', 'unknown']);
const origins = new Set(['text', 'ocr', 'sent']);
const knowledgeFields = ['source', 'authors', 'url'];
const now = () => new Date().toISOString();
const decode = (row, ...keys) => row && Object.fromEntries(Object.entries(row).map(([k, v]) => [k, keys.includes(k) ? JSON.parse(v) : v]));
const contentRows = (rows, ...keys) => rows.map(row => decode(row, ...keys));

class Store {
  constructor(vault = null) {
    this.vault = vault;
    this.db = new DatabaseSync(':memory:');
    const file = vault?.read();
    if (file) this.db.deserialize(file);
    this.db.exec(schema);
    for (const seed of seeds) {
      this.run('INSERT OR IGNORE INTO knowledge_sources VALUES (?,?,?,?)', seed.id, seed.authors, seed.source, seed.url);
      const entry = Object.fromEntries(Object.entries(seed).filter(([key]) => !knowledgeFields.includes(key)));
      this.run('INSERT OR IGNORE INTO psychology_knowledge VALUES (?,?,?)', seed.id, seed.id, JSON.stringify(entry));
    }
  }
  one(sql, ...args) { return this.db.prepare(sql).get(...args); }
  all(sql, ...args) { return this.db.prepare(sql).all(...args); }
  run(sql, ...args) { return this.db.prepare(sql).run(...args); }
  tx(action) {
    this.db.exec('BEGIN IMMEDIATE');
    let committed = false;
    try {
      const result = action();
      this.db.exec('COMMIT');
      committed = true;
      this.vault?.write(this.db.serialize());
      return result;
    } catch (error) {
      if (!committed) this.db.exec('ROLLBACK');
      else if (this.vault) {
        const lastGood = this.vault.read();
        if (lastGood) this.db.deserialize(lastGood);
        else {
          this.db.close();
          this.db = new Store().db;
        }
        this.db.exec('PRAGMA foreign_keys=ON');
      }
      throw error;
    }
  }
  contact(id) {
    const found = this.one("SELECT * FROM contacts WHERE id=? AND platform='momo'", clean(id, 70, true));
    if (!found) fail('对象已删除或不存在');
    return found;
  }
  updateRevision(id) { this.run('UPDATE contacts SET revision=revision+1 WHERE id=?', id); }
  contacts() {
    return this.all(`SELECT c.*, p.name as platform_name,
      (SELECT MAX(m.created) FROM messages m WHERE m.contact_id=c.id) AS last_chat,
      (SELECT t.name FROM topics t JOIN model_runs r ON r.id=t.run_id WHERE t.contact_id=c.id ORDER BY r.created DESC,t.rowid LIMIT 1) AS topic,
      (SELECT s.summary FROM conversation_summaries s JOIN conversations v ON v.id=s.conversation_id WHERE v.contact_id=c.id ORDER BY s.created DESC LIMIT 1) AS summary,
      (SELECT COUNT(*) FROM reminders r WHERE r.contact_id=c.id AND r.done=0) AS pending
      FROM contacts c JOIN platforms p ON p.id=c.platform WHERE c.platform='momo' ORDER BY COALESCE(last_chat,c.created) DESC`)
      .map(row => ({ ...row, summary: row.summary ? JSON.parse(row.summary).summary : '' }));
  }
  overview() {
    const date = new Date();
    date.setHours(0,0,0,0);
    return {
      contacts: this.contacts(), platforms: this.all("SELECT * FROM platforms WHERE id='momo'"),
      today: this.one(`SELECT COUNT(DISTINCT m.contact_id) AS count FROM messages m
        JOIN contacts c ON c.id=m.contact_id WHERE c.platform='momo' AND m.created>=?`, date.toISOString()).count,
      recentReviews: this.one(`SELECT COUNT(*) AS count FROM conversation_summaries s
        JOIN conversations v ON v.id=s.conversation_id JOIN contacts c ON c.id=v.contact_id
        WHERE c.platform='momo'`).count,
      reminders: this.all(`SELECT r.*,c.name FROM reminders r JOIN contacts c ON c.id=r.contact_id
        WHERE c.platform='momo' AND r.done=0 ORDER BY r.due IS NULL,r.due,r.created DESC`)
    };
  }
  saveContact(input) {
    if (input.platform != null && input.platform !== 'momo') fail('当前仅支持陌陌');
    const stage = input.stage || stages[0];
    if (!stages.includes(stage)) fail('请选择有效的关系阶段');
    const name = clean(input.name, 60, true);
    const account = clean(input.account, 80).normalize('NFKC');
    const note = stripIdentifiers(clean(input.note, 2400));
    const previous = input.id ? this.contact(input.id) : null;
    const id = previous?.id || randomUUID();
    if (account && this.one("SELECT id FROM contacts WHERE platform='momo' AND account=? AND id<>?", account, id)) fail('该陌陌号已建档');
    return this.tx(() => {
      if (previous) this.run('UPDATE contacts SET account=?,name=?,note=?,stage=?,revision=revision+1 WHERE id=?', account, name, note, stage, id);
      else this.run("INSERT INTO contacts(id,platform,account,name,note,stage,created) VALUES (?,'momo',?,?,?,?,?)", id, account, name, note, stage, now());
      if (!previous || previous.stage !== stage) this.run('INSERT INTO relationship_states VALUES (?,?,?,?)', randomUUID(), id, stage, now());
      return id;
    });
  }
  deleteContact(id) {
    this.contact(id);
    return this.tx(() => { this.run('DELETE FROM contacts WHERE id=?', id); });
  }
  detail(id, before) {
    const contact = this.contact(id);
    const messages = this.all(`SELECT * FROM messages WHERE contact_id=? AND seq<?
      ORDER BY seq DESC LIMIT 101`, id, Number.isSafeInteger(before) && before > 0 ? before : Number.MAX_SAFE_INTEGER);
    return {
      contact, messages: messages.slice(0,100).reverse(), more: messages.length > 100,
      memories: this.all(`SELECT m.*,s.body AS source_text,s.created AS source_time,s.role AS source_role,
        e.memory_id IS NOT NULL as event FROM contact_memories m JOIN messages s ON s.id=m.source_id
        LEFT JOIN memory_events e ON e.memory_id=m.id WHERE m.contact_id=? ORDER BY m.created DESC,m.rowid DESC`, id),
      reminders: this.all('SELECT * FROM reminders WHERE contact_id=? ORDER BY done,due IS NULL,due,created DESC', id),
      history: this.all('SELECT * FROM relationship_states WHERE contact_id=? ORDER BY created DESC', id),
      summaries: contentRows(this.all(`SELECT s.*,r.model,r.prompt_version FROM conversation_summaries s
        JOIN conversations v ON v.id=s.conversation_id JOIN model_runs r ON r.id=s.run_id
        WHERE v.contact_id=? ORDER BY s.created DESC LIMIT 20`, id), 'summary'),
      latest: this.latestReplies(id)
    };
  }
  latestReplies(id) {
    const run = decode(this.one(`SELECT r.* FROM model_runs r WHERE r.contact_id=? AND r.stage='reply'
      ORDER BY r.created DESC,r.rowid DESC LIMIT 1`, id), 'content');
    if (run) run.candidates = contentRows(this.all(`SELECT c.*, f.edited, f.rating, f.reason, f.adopted
      FROM reply_candidates c LEFT JOIN reply_feedback f ON f.candidate_id=c.id
      WHERE c.run_id=? ORDER BY c.rowid`, run.id), 'scores');
    return run || null;
  }
  preview(input) {
    const current = input.id ? this.contact(input.id) : null;
    const first = parseTranscript(input.text, current);
    const match = identifyContact(this.contacts(), first.hint);
    const target = match ? this.contact(match) : current;
    return { ...parseTranscript(input.text, target), match };
  }
  append(id, incoming, source) {
    this.contact(id);
    if (!Array.isArray(incoming) || !incoming.length || incoming.length > 300 || !origins.has(source)) fail('导入内容无效');
    const rows = incoming.map(row => {
      if (!roles.has(row.role)) fail('请为每条消息选择有效的说话人');
      const declared = typeof row.created === 'string' && row.created.length < 40 ? new Date(row.created) : null;
      const created = declared && Number.isFinite(declared.valueOf()) ? declared.toISOString() : null;
      return { role: row.role, body: stripIdentifiers(clean(row.body, 8000, true)), created };
    });
    const history = this.all('SELECT role,body FROM messages WHERE contact_id=? ORDER BY seq DESC LIMIT 300', id).reverse();
    const newRows = source === 'sent' ? rows : removeOverlap(history, rows);
    if (!newRows.length) return { added: 0, skipped: rows.length };
    this.tx(() => this.writeMessages(id,newRows,source));
    return { added: newRows.length, skipped: rows.length - newRows.length };
  }
  ensureConversation(id, stamp) {
    const opened = this.one('SELECT id FROM conversations WHERE contact_id=? AND closed IS NULL', id);
    if (opened) return opened.id;
    const thread = randomUUID();
    this.run('INSERT INTO conversations VALUES (?,?,?,NULL)', thread, id, stamp);
    return thread;
  }
  writeMessages(id, rows, source) {
    const stamp = now();
    const thread = this.ensureConversation(id,stamp);
    for (const row of rows) this.run(`INSERT INTO messages(id,contact_id,conversation_id,role,body,created,source)
      VALUES (?,?,?,?,?,?,?)`, randomUUID(), id, thread, row.role, row.body, row.created || stamp, source);
    this.run('INSERT INTO audit_logs VALUES (?,?,?,?)', randomUUID(), id, source === 'sent' ? 'manual_sent_record' : 'import_' + source, stamp);
    this.updateRevision(id);
  }
  newMobileContact(account) {
    return this.saveContact({name:'安卓回环测试', account, note:'本机虚构测试会话'});
  }
  watchBinding(scope) {
    return decode(this.one(`SELECT b.contact_id,b.anchors,
      EXISTS(SELECT 1 FROM momo_watch_drafts d WHERE d.scope=b.scope) AS draft_waiting
      FROM momo_watch_bindings b WHERE b.scope=?`,scope),'anchors');
  }
  saveWatchBinding(scope,id,anchors) {
    this.tx(() => this.run(`INSERT INTO momo_watch_bindings VALUES (?,?,?)
      ON CONFLICT(scope) DO UPDATE SET anchors=excluded.anchors`,scope,id,JSON.stringify(anchors)));
  }
  clearWatchDraft(scope) {
    this.tx(() => this.run('DELETE FROM momo_watch_drafts WHERE scope=?',scope));
  }
  watchHasPending(scope) {
    return Boolean(this.one("SELECT 1 FROM mobile_events WHERE scope=? AND state='pending' LIMIT 1",scope));
  }
  watchIsUncertain(scope) {
    return Boolean(this.one("SELECT 1 FROM mobile_events WHERE scope=? AND state IN ('sending','uncertain') LIMIT 1",scope));
  }
  watchEventState(scope,eventId) {
    return this.one('SELECT state FROM mobile_events WHERE scope=? AND incoming_id=?',scope,eventId)?.state;
  }
  mobileIngest(contactId, scope, incoming, latestId) {
    const stuck = this.one("SELECT incoming_id FROM mobile_events WHERE scope=? AND state IN ('sending','uncertain') LIMIT 1",scope);
    if (stuck) fail('上一条发送结果待核对，请查看手机上的实际消息');
    const state = latestId && this.watchEventState(scope,latestId);
    const unseen = incoming.filter(row => !this.one('SELECT 1 FROM mobile_events WHERE scope=? AND incoming_id=?',scope,row.id));
    const outdated = this.one("SELECT 1 FROM mobile_events WHERE scope=? AND state='pending' AND incoming_id<>?",scope,latestId || '');
    if (unseen.length || outdated) this.tx(() => {
      if (outdated) this.run("UPDATE mobile_events SET state='seen',updated=? WHERE scope=? AND state='pending' AND incoming_id<>?",
        now(),scope,latestId || '');
      for (const row of unseen) this.run('INSERT INTO mobile_events VALUES (?,?,?,?,NULL,NULL,?)',
        contactId,scope,row.id,row.id === latestId ? 'pending' : 'seen',now());
      const readable = unseen.filter(row => row.body !== null);
      if (readable.length) this.writeMessages(contactId,
        readable.map(row => ({role:'peer',body:stripIdentifiers(clean(row.body,8000,true))})), 'android_in');
    });
    if (!latestId) return null;
    return state || (unseen.some(row => row.id === latestId) ? 'pending' : null);
  }
  mobileTransition(scope, incomingId, from, to, draft = null) {
    this.tx(() => {
      const changed = this.run('UPDATE mobile_events SET state=?,draft=COALESCE(?,draft),updated=? WHERE scope=? AND incoming_id=? AND state=?',
        to,draft,now(),scope,incomingId,from).changes;
      if (!changed) fail('该安卓消息已处理或状态发生变化');
    });
  }
  mobileReceipt(contactId, scope, incomingId, outgoingId, body) {
    this.tx(() => {
      const changed = this.run("UPDATE mobile_events SET state='sent',outgoing_id=?,updated=? WHERE scope=? AND incoming_id=? AND state='sending'",
        outgoingId,now(),scope,incomingId).changes;
      if (!changed) fail('安卓发送回执未匹配');
      this.writeMessages(contactId,[{role:'self',body:stripIdentifiers(clean(body,8000,true))}],'android_out');
    });
  }
  editMessage(input) {
    this.contact(input.id);
    if (!roles.has(input.role)) fail('请选择有效的说话人');
    const body = stripIdentifiers(clean(input.body, 8000, true));
    return this.tx(() => {
      if (!this.run('UPDATE messages SET body=?,role=? WHERE id=? AND contact_id=?', body, input.role, input.message, input.id).changes) fail('该消息不存在');
      this.run("UPDATE contact_memories SET status='待核对' WHERE contact_id=? AND source_id=?", input.id, input.message);
      this.updateRevision(input.id);
    });
  }
  memory(input) {
    const owner = this.contact(input.id);
    return this.tx(() => {
      const item = this.one('SELECT * FROM contact_memories WHERE id=? AND contact_id=?', input.memory, owner.id);
      if (!item) fail('记忆不存在');
      if (input.remove) this.run('DELETE FROM contact_memories WHERE id=?', item.id);
      else {
        const value = stripIdentifiers(clean(input.value, 500, true), [owner.name, owner.account]);
        if (restrictedMemory.test(value)) fail('请移除个人标识或敏感信息');
        const source = this.one('SELECT body FROM messages WHERE id=?', item.source_id);
        const quote = clean(input.quote || item.quote, 160, true);
        if (!source.body.includes(quote) || restrictedMemory.test(quote)) fail('请从当前来源消息填写准确的非敏感原文片段');
        this.run("UPDATE contact_memories SET value=?,quote=?,status='已确认' WHERE id=?", value, quote, item.id);
      }
      this.updateRevision(owner.id);
    });
  }
  profile() {
    return {
      ...decode(this.one('SELECT profile FROM users WHERE id=1'), 'profile').profile,
      ...decode(this.one('SELECT preferences FROM user_style_profiles WHERE id=1'), 'preferences').preferences
    };
  }
  saveProfile(input) {
    const fields = ['name', 'intro', 'interests', 'life', 'experiences', 'style', 'avoid'];
    const values = Object.fromEntries(fields.map(key => [key, stripIdentifiers(clean(input[key], key === 'name' ? 60 : 2500))]));
    const { style, avoid, ...profile } = values;
    this.tx(() => {
      this.run('UPDATE users SET profile=? WHERE id=1', JSON.stringify(profile));
      this.run('UPDATE user_style_profiles SET preferences=? WHERE id=1', JSON.stringify({ style, avoid }));
    });
    return values;
  }
  learnedStyle() {
    const rows = this.all(`SELECT f.edited FROM reply_feedback f
      JOIN reply_candidates r ON r.id=f.candidate_id JOIN model_runs m ON m.id=r.run_id
      JOIN contacts c ON c.id=m.contact_id WHERE c.platform='momo' AND f.adopted=1 AND f.edited<>''
      UNION ALL SELECT m.body AS edited FROM messages m JOIN contacts c ON c.id=m.contact_id
      WHERE c.platform='momo' AND m.source='sent' AND m.role='self' LIMIT 100`);
    if (rows.length < 5) return {};
    const texts = rows.map(x => x.edited);
    return {
      samples: texts.length,
      averageLength: Math.round(texts.reduce((sum, sample) => sum + Array.from(sample).length, 0) / texts.length),
      emojiRate: Math.round(100 * texts.filter(text => /\p{Extended_Pictographic}/u.test(text)).length / texts.length),
      exclamationRate: Math.round(100 * texts.filter(text => /[!！]/.test(text)).length / texts.length),
      casualParticleRate: Math.round(100 * texts.filter(text => /[呀啦嘛呗哈呢](?:[。！!？?～~\s]|$)/u.test(text)).length / texts.length)
    };
  }
  feedback(input) {
    this.contact(input.id);
    const candidate = this.one(`SELECT c.*,r.contact_id FROM reply_candidates c JOIN model_runs r ON r.id=c.run_id
      WHERE c.id=? AND r.contact_id=?`, input.candidate, input.id);
    if (!candidate) fail('找不到该对象的回复候选');
    const edited = stripIdentifiers(clean(input.edited, 3500, true));
    const rating = clean(input.rating, 30);
    const reason = stripIdentifiers(clean(input.reason, 800));
    return this.tx(() => {
      this.run(`INSERT INTO reply_feedback VALUES (?,?,?,?,?,?) ON CONFLICT(candidate_id) DO UPDATE SET
        edited=excluded.edited,rating=excluded.rating,reason=excluded.reason,adopted=excluded.adopted,created=excluded.created`,
        candidate.id, edited, rating, reason, input.adopted === true ? 1 : 0, now());
    });
  }
  config() { return decode(this.one('SELECT config FROM model_configs WHERE id=1'), 'config')?.config || {}; }
  saveConfig(config) {
    return this.tx(() => { this.run('INSERT OR REPLACE INTO model_configs VALUES (1,?)', JSON.stringify(config)); });
  }
  reminder(input) {
    const contact = this.contact(input.id);
    return this.tx(() => {
      if (input.reminder) {
        if (!this.run('UPDATE reminders SET done=? WHERE id=? AND contact_id=?', input.done ? 1 : 0, input.reminder, contact.id).changes) fail('提醒不存在');
      } else {
        const due = input.due ? new Date(clean(input.due, 50)) : null;
        if (due && Number.isNaN(due.valueOf())) fail('日期无效');
        this.run('INSERT INTO reminders VALUES (?,?,?,?,0,?)', randomUUID(), contact.id,
          stripIdentifiers(clean(input.body, 350, true)), due?.toISOString() || null, now());
      }
    });
  }
  snapshot(id, stage = 'reply', allowEmpty = false) {
    const contact = this.contact(id);
    const active = this.one('SELECT id FROM conversations WHERE contact_id=? AND closed IS NULL', id)?.id ||
      (allowEmpty && this.tx(() => this.ensureConversation(id,now())));
    if (!active) fail('请先导入本轮聊天记录');
    const recent = stage === 'reflection'
      ? this.all('SELECT id,role,body,created,conversation_id FROM messages WHERE conversation_id=? ORDER BY seq DESC LIMIT 60', active)
      : this.all('SELECT id,role,body,created,conversation_id FROM messages WHERE contact_id=? ORDER BY seq DESC LIMIT 30', id);
    return {
      contact, active, recent: recent.reverse(), profile: this.profile(), style: this.learnedStyle(),
      prior: contentRows(this.all(`SELECT s.summary FROM conversation_summaries s JOIN conversations c ON c.id=s.conversation_id
        WHERE c.contact_id=? ORDER BY s.created DESC LIMIT 4`, id), 'summary'),
      memories: this.all(`SELECT m.*,e.memory_id IS NOT NULL AS event FROM contact_memories m LEFT JOIN memory_events e ON e.memory_id=m.id
        WHERE m.contact_id=? AND m.status IN ('已提取','已确认') ORDER BY m.rowid DESC LIMIT 150`, id)
    };
  }
  saveRun(snapshot, result, stage) {
    const { contact, active } = snapshot;
    return this.tx(() => {
      const current = this.contact(contact.id);
      if (current.revision !== contact.revision || !this.one('SELECT id FROM conversations WHERE id=? AND closed IS NULL', active)) fail('聊天内容已变化，请重新分析');
      const stamp = now();
      const run = randomUUID();
      const { candidates, memories, meta, ...content } = result;
      content.inputRevision = current.revision;
      this.run('INSERT INTO model_runs VALUES (?,?,?,?,?,?,?,?,?,?)', run, contact.id, active,
        meta.model, stage, meta.version, meta.requests, meta.tokens, JSON.stringify(content), stamp);
      for (const candidate of candidates || []) this.run('INSERT INTO reply_candidates VALUES (?,?,?,?,?)',
        randomUUID(), run, candidate.tone, candidate.body, JSON.stringify(candidate.scores));
      for (const topic of content.analysis?.topics || content.reflection?.topics || []) {
        this.run('INSERT OR IGNORE INTO topics VALUES (?,?,?,?)', randomUUID(), contact.id, run, topic);
      }
      for (const item of memories) this.insertMemory(contact.id, snapshot.recent, item, run, stamp);
      if (stage === 'reflection') {
        const report = content.reflection;
        this.run('INSERT INTO conversation_summaries VALUES (?,?,?,?)', active, run, JSON.stringify(report), stamp);
        this.run('UPDATE conversations SET closed=? WHERE id=?', stamp, active);
      }
      this.updateRevision(contact.id);
      return stage === 'reply' ? this.latestReplies(contact.id) : { id: run, ...content, ...meta };
    });
  }
  insertMemory(contact, messages, item, run, stamp) {
    const message = messages.find(m => m.id === item.sourceId && m.role === 'peer');
    if (!message || !message.body.includes(item.quote) || restrictedMemory.test(item.quote + item.value + item.label)) return;
    const same = this.one(`SELECT id FROM contact_memories WHERE contact_id=? AND label=? AND value=?`, contact, item.label, item.value);
    if (same) return;
    const different = this.one(`SELECT id FROM contact_memories WHERE contact_id=? AND label=? AND status IN ('已确认','已提取')`, contact, item.label);
    const memory = randomUUID();
    this.run('INSERT INTO contact_memories VALUES (?,?,?,?,?,?,?,?,?,?)', memory, contact, item.sourceId,
      item.label, item.value, item.quote, item.confidence, different ? '待核对' : '已提取', stamp, run);
    if (item.event) this.run('INSERT INTO memory_events VALUES (?)', memory);
  }
  knowledge() {
    return this.all(`SELECT k.content,s.authors,s.publication,s.url FROM psychology_knowledge k
      JOIN knowledge_sources s ON s.id=k.source_id ORDER BY k.rowid`).map(({ content, ...source }) => ({ ...JSON.parse(content), ...source }));
  }
  exportData() {
    const ids = "SELECT id FROM contacts WHERE platform='momo'";
    const runs = `SELECT id FROM model_runs WHERE contact_id IN (${ids})`;
    const direct = ['conversations','messages','model_runs','contact_memories','topics',
      'relationship_states','reminders','audit_logs','mobile_events'];
    const queries = {
      platforms:"id='momo'", contacts:"platform='momo'",
      ...Object.fromEntries(direct.map(table => [table,`contact_id IN (${ids})`])),
      memory_events:`memory_id IN (SELECT id FROM contact_memories WHERE contact_id IN (${ids}))`,
      conversation_summaries:`conversation_id IN (SELECT id FROM conversations WHERE contact_id IN (${ids}))`,
      reply_candidates:`run_id IN (${runs})`,
      reply_feedback:`candidate_id IN (SELECT id FROM reply_candidates WHERE run_id IN (${runs}))`
    };
    const global = ['users','user_style_profiles','knowledge_sources','psychology_knowledge'];
    return {
      version: 1, exported: now(),
      ...Object.fromEntries(global.map(table => [table,this.all(`SELECT * FROM ${table}`)])),
      ...Object.fromEntries(Object.entries(queries).map(([table,query]) => [table,this.all(`SELECT * FROM ${table} WHERE ${query}`)])),
      model_configs: this.config().model ? [{ ...this.config(), apiKey: undefined }] : []
    };
  }
  nearbyGreeting(identity) {
    return this.one('SELECT state FROM nearby_greetings WHERE identity=?',identity)?.state;
  }
  reserveNearbyGreeting(identity) {
    const reserved = this.tx(() => this.run("INSERT OR IGNORE INTO nearby_greetings VALUES (?,'pending')",identity).changes);
    if (!reserved) fail('这位用户已有打招呼记录，请核对手机上的会话。');
  }
  finishNearbyGreeting(identity, state) {
    this.tx(() => state ? this.run("UPDATE nearby_greetings SET state=? WHERE identity=? AND state='pending'",state,identity)
      : this.run("DELETE FROM nearby_greetings WHERE identity=? AND state='pending'",identity));
  }
  clearAll() {
    this.tx(() => {
      this.run('DELETE FROM contacts');
      this.run('DELETE FROM sqlite_sequence WHERE name=?', 'messages');
      this.run("UPDATE users SET profile='{}'");
      this.run("UPDATE user_style_profiles SET preferences='{}'");
      this.run('DELETE FROM model_configs');
      this.run('DELETE FROM nearby_greetings');
    });
  }
  close() { this.db.close(); }
}

module.exports = { Store, stages };
