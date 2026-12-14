const moves = {
  respond: '接住对方的话',
  empathize: '回应对方的感受',
  continue: '推进当前话题',
  share: '分享已确认的真实经历或观点',
  shift: '顺势换个话题',
  invite: '提出轻松、可以拒绝的邀约',
  close: '自然收尾',
  wait: '等对方再开口'
};

const refusal = /别(?:再)?(?:问|聊|提)|(?:不想|不太想|不愿意|不方便|不想再)(?:再|继续)?(?:问|聊|提|说|回答|继续)|(?:先|就)到这|别(?:再)?(?:发消息|联系)|不要(?:再)?(?:联系|发消息)|别(?:换|加)微信/u;
const noContact = /(?:别|不要)(?:再)?(?:联系我|打扰我|给我发消息)|不想再(?:跟你联系|和你联系|联系你)|(?:^|[，,。！!])(?:请|以后(?:就|也)?|我们(?:就)?)?(?:别|不要)(?:再)?(?:联系|发消息)(?:了)?(?=[。！!，,\s]|$)/u;
const quoted = /“[^”]*”|「[^」]*」|『[^』]*』|"[^"]*"|(?:他|她|朋友|同事|前任)(?:跟我|对我)?说[：:][^。！!？?\n]*/gu;
const courtesy = /^(?:嗯[嗯啊呀]*|哦+|噢|收到|知道了|好的)[\p{P}\s～~]*$/u;
const jointPlan = /(?:一起|碰(?:头|面)|见面|几点(?:见|到)|哪天(?:见|来|去)|约(?:个|一下|哪天|几点))/u;
const assistantTalk = /作为(?:一个)?(?:AI|人工智能)|我确认你(?:已|看到了|收到了|听到了)|看来你(?:确实|已经)?(?:看到了|收到了|听到了)我(?:发|给)|谢谢你(?:愿意)?(?:和我)?分享|感谢你(?:的分享|愿意倾诉)|我(?:能|完全|充分)?理解你的感受|你的感受是(?:合理的|正常的|有效的)|尊重(?:你|对方)[^。！？]{0,24}的?边界|听起来你正经历着|从你(?:所)?描述的|根据你(?:的)?(?:描述|反馈)|我们可以(?:一起)?探讨|我会一直陪着你|请问您是否/u;
const placeholders = /〔(?:昵称|链接|邮箱|联系方式|证件号码|长号码|个人标识|地址|省略)〕|[（(\[](?:填入|插入|姓名|昵称|示例|这里)[^）)\]]*[）)\]]/u;
const questionTail = /(?:吗|么|是不是|好不好|行不行|去不去|要不要)(?:[～~\s]*)$/u;
const questionLead = /(?:^|[，,\s])(?:(?:那|所以|不过)[，,\s]*)?(?:(?:(?:周|星期)[一二三四五六日天]|今天|明天|后天)[，,\s]*)?(?:(?:你|您|我们|咱们)(?:大概|准备|打算|一般|想|更|最|觉得|比较|是)*[，,\s]*)?(?:几(?:点|号)|哪(?:天|个|里|边)(?!都)|(?:啥|什么)时候|怎么(?:去|看|想|办|走)|为什么)/u;
const cleanLetters = text => text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu,'');

function questions(text) {
  const explicit = text.match(/[？?]/g)?.length ?? 0;
  let inferred = 0;
  for (const [, clause, terminator] of text.matchAll(/([^。！!？?；;\n]+)([。！!？?；;\n]+|$)/gu)) {
    if (!/[？?]/.test(terminator) && (questionTail.test(clause) || questionLead.test(clause))) inferred++;
  }
  return explicit + inferred;
}

function turnSignals(messages, requestedGoal) {
  const peer = messages.findLast(row => row.role === 'peer');
  const last = messages.at(-1);
  const body = peer?.body || '';
  const direct = body.replace(quoted, '');
  const stop = noContact.test(direct);
  const boundary = stop || refusal.test(direct);
  const short = [...cleanLetters(body)].length < 5;
  const previous = messages.at(-2);
  const lowerEffort = last?.role === 'peer' && previous?.role === 'self' &&
    courtesy.test(body.trim()) && questions(previous.body) > 0 && !jointPlan.test(previous.body);
  const recentSelf = messages.filter(row => row.role === 'self').slice(-2);
  const consecutiveQuestions = recentSelf.length === 2 && recentSelf.every(row => questions(row.body) > 0);
  const awaitingPeer = last?.role === 'self';
  return {
    peer, boundary, stop, short, lowerEffort, awaitingPeer, requestedGoal,
    noFollowup: boundary || lowerEffort || consecutiveQuestions,
    peerQuestion: questions(body) > 0
  };
}

function localPlan(signals) {
  if (signals.stop) return {
    move:'close', goal:'结束交流', approach:'对方明确要求停止联系，直接停在这里就好。',
    nextMove:'结束本轮，等对方自己决定是否重新联系。', rationale:'对方已经明确表达了意愿。',
    avoid:'继续发消息或另换话题。', canWait:true
  };
  if (signals.awaitingPeer) return {
    move:'wait', goal:moves.wait, approach:'上一条是你发的，先等对方回这条。',
    nextMove:'等对方回复，再顺着对方接住的内容往下聊。', rationale:'当前还没有新的对方消息。',
    avoid:'重复提醒、补问或叠加一个新话题。', canWait:true
  };
  if (signals.lowerEffort && !['respond','close'].includes(signals.requestedGoal)) return {
    move:'wait', goal:moves.wait, approach:'对方简单应了一声，这轮可以停在这里。',
    nextMove:'有新的话题或对方继续开口时再接。', rationale:'对方简短应了一声，目前没有新的问题或话题。',
    avoid:'再确认对方看没看到，或立刻再问一个新问题。', canWait:true
  };
  return null;
}

function bigrams(text) {
  const letters = Array.from(text);
  return new Set(letters.slice(1).map((letter, i) => letters[i] + letter));
}

function tooSimilar(x, y) {
  const a = cleanLetters(x);
  const b = cleanLetters(y);
  if (a === b) return true;
  if (Math.min(a.length,b.length) >= 8 && (a.includes(b) || b.includes(a))) return true;
  const aPairs = bigrams(a);
  const bPairs = bigrams(b);
  const combined = aPairs.size + bPairs.size;
  if (!combined) return false;
  const shared = [...aPairs].filter(pair => bPairs.has(pair)).length;
  return 2 * shared / combined >= 0.72;
}

function draftIssue(body, options) {
  if (!body || [...body].length > options.maximum) return '超出长度或没有正文，缩成一条聊天消息';
  if (placeholders.test(options.redact(body))) return '含个人标识或占位符，改用已知的非敏感细节';
  if (assistantTalk.test(body)) return '含客服、模板共情或对话分析口吻，换成能直接发出的日常说法';
  if (options.peerBody && cleanLetters(body).length >= 8 && cleanLetters(body) === cleanLetters(options.peerBody)) {
    return '照着对方原话重复了一遍。保留一个细节，接上自己的回应';
  }
  if (questions(body) > options.questionLimit) return options.questionLimit ?
    '一条里有多个问题，只保留最值得接的一个' : '这条先别接着问，改成一句直接回应、短陈述或自然收尾';
  if (options.otherBodies.some(other => tooSimilar(body, other))) return '与已有候选太相似，换一个接话角度和句式';
  return '';
}

module.exports = { moves, questions, turnSignals, localPlan, draftIssue, tooSimilar };
