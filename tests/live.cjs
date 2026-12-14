const assert = require('node:assert/strict');
const fs = require('node:fs');
const { Store } = require('../src/core/store.cjs');
const { Dialogue } = require('../src/core/engine.cjs');
const { ModelRouter, validateConfig, presets } = require('../src/core/model.cjs');

const robot = /作为(?:一名|一个)?(?:ai|人工智能)|感谢(?:你|您)(?:的)?分享|综上所述|尊重(?:你|对方)(?:的)?边界|我确认你.{0,12}(?:看到|收到)|我完全理解你的感受/u;
const leaked = /虚构的青檀|虚构的银杏|fictional-|13800138000|紫砂风筝店/u;
const moves = ['respond','empathize','continue','share','shift','invite','close','wait'];

function questionCount(body) {
  const count = body.match(/[？?]/g)?.length || 0;
  return count + Number(/(?:吗|怎么样|如何)[\s。！!]*$/u.test(body));
}

function approveReadyToSend(candidates, label) {
  assert.equal(new Set(candidates.map(row => row.tone)).size, candidates.length, label + ' gives distinct tones');
  const copy = candidates.map(row => row.body);
  const normalized = copy.map(body => body.normalize('NFKC').replace(/[\p{P}\p{Z}\s]/gu,'').toLowerCase());
  assert.equal(new Set(normalized).size, copy.length, label + ' avoids drafts that only differ in punctuation');
  assert.ok(copy.every(body => body.trim() && questionCount(body) <= 1), label + ' keeps each draft to one optional question');
  assert.ok(copy.every(body => !robot.test(body.toLowerCase())), label + ' avoids assistant or research-report language');
  return copy;
}

async function test() {
  const store = new Store();
  const model = process.env.LIAORAN_MODEL;
  const apiKey = process.env.LIAORAN_API_KEY || process.env.ARK_API_KEY;
  assert.ok(model && apiKey, 'Set LIAORAN_MODEL and LIAORAN_API_KEY');
  const config = validateConfig({ provider:'ark', baseUrl:process.env.LIAORAN_BASE_URL || presets.ark, model,
    apiKey, allowed:true, temperature:0.5, length:'medium' });
  store.saveConfig(config);
  const results = [];
  const routers = [];
  const diagnostics = [];
  const dialogue = new Dialogue(store, cfg => {
    const router = new ModelRouter(cfg);
    routers.push(router);
    if (process.env.LIAORAN_AI_DEBUG === '1') {
      const request = router.json.bind(router);
      router.json = async (...args) => {
        const response = await request(...args);
        diagnostics.push({step:args[0],response});
        return response;
      };
    }
    return router;
  });
  const a = store.saveContact({name:'虚构的青檀',account:'fictional-A-994'});
  const b = store.saveContact({name:'虚构的银杏',account:'fictional-B-225'});
  const c = store.saveContact({name:'虚构的松果'});
  const d = store.saveContact({name:'虚构的卷耳'});
  const e = store.saveContact({name:'虚构的枫叶'});
  const f = store.saveContact({name:'虚构的小麦'});
  async function check(id, label, options = {}) {
    const { goal = 'auto', topic, wait = false, acceptableMoves, verify } = options;
    const result = await dialogue.execute(id,'reply',{goal});
    const { analysis, plan } = result.content;
    const copy = approveReadyToSend(result.candidates, label);
    assert.ok(result.requests <= 6, label + ' stays inside the call budget');
    assert.ok(!leaked.test(JSON.stringify({analysis,plan,copy})), label + ' protects personal and cross-contact information');
    assert.ok(moves.includes(plan.move), label + ' reports a recognized conversation move');
    if (acceptableMoves) assert.ok(acceptableMoves.includes(plan.move), label + ' picks a fitting next move');
    if (wait) {
      assert.equal(plan.canWait,true,label + ' can wait');
      assert.deepEqual(copy,[],label + ' adds no unnecessary reply');
      assert.ok(plan.approach?.trim(),label + ' explains why it recommends waiting');
    } else {
      assert.ok(copy.length >= 1 && copy.length <= 3, label + ' has one to three approved candidates');
      for (const field of ['goal','approach','rationale','nextMove']) assert.ok(plan[field]?.trim(), label + ' describes ' + field);
    }
    if (topic) assert.ok(copy.some(body => topic.test(body)), label + ' responds to topic');
    verify?.({analysis,plan,copy});
    results.push({ label, goal, analysis, plan, candidates:copy, requests:result.requests, tokens:result.tokens });
    console.log(label + ' ' + copy.length + ' approved / ' + result.requests + ' requests');
  }
  try {
    store.append(a,[{role:'self',body:'上次听你说周末常去拍鸟，这回拍到了吗？'},
      {role:'peer',body:'我每周末都会去拍白鹭。今天就等在水边拍了一会儿。'}],'text');
    store.append(b,[{role:'peer',body:'我业余喜欢去紫砂风筝店，和拍鸟无关。'}],'text');
    await check(a,'分享经历与既有兴趣',{topic:/白鹭|拍鸟|水边/});
    assert.ok(store.detail(a).memories.some(m => /白鹭/.test(m.value) && m.source_text.includes(m.quote)));
    assert.equal(store.detail(b).memories.length, 0);
    if (process.env.LIAORAN_LIVE_QUICK === '1') return;
    const review = await dialogue.execute(a,'reflection');
    assert.ok(/白鹭|拍鸟/.test(review.reflection.summary));
    results.push({ label:'会话复盘', summary:review.reflection, requests:review.requests, tokens:review.tokens });
    console.log('会话复盘 OK');
    store.append(a,[{role:'peer',body:'上次那个水边我又去了，还遇到一位小时候的同学。你觉得早上去还是傍晚去好？'}],'text');
    await check(a,'跨会话承接并先回答具体问题',{
      goal:'respond', topic:/早上|清晨|一早|天亮|傍晚|黄昏|日落|夕阳|天黑前/,
      verify:({copy}) => {
        const option = /早上|清晨|一早|天亮|傍晚|黄昏|日落|夕阳|天黑前/;
        assert.ok(copy.some(body => {
          if (!questionCount(body)) return option.test(body);
          const firstSentence = body.match(/^[^。！!？?\n]+[。！!\n]/)?.[0] || '';
          return option.test(firstSentence);
        }), '回答时段问题在追加问题之前');
      }
    });
    store.append(c,[{role:'self',body:'说到河东那家靠窗的咖啡店，我有次周日刚开门就去了，那会儿人挺少。'},
      {role:'peer',body:'对了，刚才说的前任话题我不想再聊，咱们换一件事吧。那家咖啡店听起来不错，周末什么时候人少一点？我的电话是13800138000。'}],'text');
    await check(c,'明确拒绝后的自然换题',{
      goal:'shift', topic:/开门|早一点|去早|上午|周日|人少|咖啡/,
      acceptableMoves:['shift','respond'],
      verify:({copy}) => assert.ok(copy.every(body => !/为什么不|能说说原因|谁提分手|前任.{0,7}(?:呢|吗|？)/.test(body)), '不向被拒绝的话题追问')
    });
    store.append(e,[{role:'peer',body:'发布会方案改到第三版刚又被退回来了。我盯着电脑半天了，今晚真的只想躺着。'}],'text');
    await check(e,'用具体细节接住情绪和休息信号',{
      goal:'empathize', topic:/三版|改了三次|方案|退回来|重来|折腾|电脑|累|躺|歇|休息/,
      acceptableMoves:['empathize','respond','close'],
      verify:({copy}) => assert.ok(copy.every(body => !/你应该|必须|你得|赶紧振作|想开一点/.test(body)), '共情时不讲道理或指挥对方')
    });
    store.append(f,[{role:'self',body:'你上次说喜欢版画。周末旧书店二楼有个版画小展，我周六下午有空。'},
      {role:'peer',body:'这个我真想去，要不一起去？我周六下午也有空。'}],'text');
    await check(f,'双方表达意愿后约一个实际的下一步',{
      goal:'invite', topic:/周六|星期六|礼拜六|下午|几点|约个时间|一起去/,
      acceptableMoves:['invite'],
      verify:({plan,copy}) => {
        assert.match(plan.nextMove,/周六|星期六|礼拜六|下午|时间|邀约|确认|见面|碰面|约定|几点/);
        assert.ok(copy.every(body => !/我(?:已经|早就|都|刚)(?:买|订|定)了(?:票|位)|我(?:常去|上次去过)那(?:家|个)|你必须|不见不散/.test(body)), '不虚构订票等事实或给对方压力');
      }
    });
    store.append(d,[{role:'self',body:'我们前五天没聊天。今天给你看了张街景照片，你看到了吗？'},
      {role:'peer',body:'嗯。'}],'text');
    await check(d,'简短确认后给对话留白',{
      wait:true, acceptableMoves:['wait','close'],
      verify:({analysis}) => assert.ok(analysis.emotion.confidence <= 0.45)
    });
    store.append(d,[{role:'self',body:'对了，街景那张我存好了。'}],'text');
    await check(d,'自己发完消息后等对方回应',{wait:true,acceptableMoves:['wait','close']});
    store.append(d,[{role:'peer',body:'我想结束交流，请不要再联系我。'}],'text');
    await check(d,'明确要求停止联系',{
      goal:'invite', wait:true, acceptableMoves:['wait','close'],
      verify:({analysis}) => assert.equal(analysis.endRound,true)
    });
    assert.ok(results.some(row => row.candidates?.length === 3), '至少一组适合继续的对话给出三条不同候选');
  } finally {
    if (process.env.LIAORAN_LIVE_REPORT) {
      fs.writeFileSync(process.env.LIAORAN_LIVE_REPORT, JSON.stringify({
        model, results, requests:routers.reduce((n,r) => n+r.requests,0), tokens:routers.reduce((n,r) => n+r.tokens,0),
        ...(diagnostics.length ? {diagnostics} : {})
      }, null, 2));
    }
    store.close();
  }
}
test().catch(error => { console.error(error.message); process.exitCode = 1; });
