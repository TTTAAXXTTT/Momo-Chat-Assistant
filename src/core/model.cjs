const { clean, fail, UserError } = require('./privacy.cjs');
const presets = {
  ark: 'https://ark.cn-beijing.volces.com/api/v3',
  deepseek: 'https://api.deepseek.com/v1',
  qwen: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  glm: 'https://open.bigmodel.cn/api/paas/v4',
  local: 'http://127.0.0.1:11434/v1'
};
const temporaryStatuses = new Set([408,429,500,502,503,504]);
function isLocal(url) { return ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname); }
function validateConfig(input, previous = {}) {
  const provider = clean(input.provider, 24, true);
  if (!Object.hasOwn(presets, provider) && provider !== 'compatible') fail('请选择支持的模型供应商');
  let url;
  try { url = new URL(clean(input.baseUrl || presets[provider], 350, true)); }
  catch { fail('请填写有效的模型 API 地址'); }
  if ((!isLocal(url) && url.protocol !== 'https:') || !['http:', 'https:'].includes(url.protocol) ||
      url.username || url.password || url.search || url.hash) fail('远程端点须使用无账户信息或查询参数的 HTTPS 地址');
  const baseUrl = url.href.replace(/\/+$/, '').replace(/\/chat\/completions$/, '');
  const model = clean(input.model, 160, true);
  const apiKey = clean(input.apiKey, 500) || (url.origin === safeOrigin(previous.baseUrl) ? previous.apiKey || '' : '');
  if (/[^\x21-\x7e]/.test(apiKey)) fail('API Key 含有无效字符');
  if (!isLocal(url) && !apiKey) fail('请提供当前服务的 API Key');
  const temperature = input.temperature == null || input.temperature === '' ? 0.6 : Number(input.temperature);
  if (!Number.isFinite(temperature) || temperature < 0 || temperature > 1) fail('温度须在 0 到 1 之间');
  const length = ['short', 'medium', 'long'].includes(input.length) ? input.length : 'medium';
  const jsonMode = typeof input.jsonMode === 'boolean' ? input.jsonMode : provider === 'ark';
  return { provider, baseUrl, model, apiKey, temperature, length, jsonMode, allowed: input.allowed === true };
}
function safeOrigin(value) {
  try { return new URL(value).origin; } catch { return null; }
}
function publicConfig(config) {
  const { apiKey, ...fields } = config;
  return { ...fields, hasKey: Boolean(apiKey), presets };
}
function parseObject(text) {
  if (typeof text !== 'string') fail('模型未返回文本内容');
  const stripped = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  const start = stripped.indexOf('{');
  const end = stripped.lastIndexOf('}');
  const candidate = !stripped.startsWith('[') && start >= 0 && end > start ? stripped.slice(start,end+1) : stripped;
  try {
    const data = JSON.parse(candidate);
    if (!data || typeof data !== 'object' || Array.isArray(data)) fail('模型未返回 JSON 对象');
    return data;
  } catch (error) {
    if (error instanceof UserError) throw error;
    fail('模型返回的 JSON 无法解析，请重试');
  }
}
class ModelRouter {
  constructor(config, fetcher = fetch) {
    if (!config.model || !config.baseUrl) fail('请先在 AI 设置中配置模型');
    this.config = config;
    this.fetcher = fetcher;
    this.requests = 0;
    this.tokens = 0;
    this.outputBudget = 0;
    this.actualModel = config.model;
    this.trace = [];
  }
  async json(step, system, payload, maxTokens, temperature = 0.25) {
    const { baseUrl, model, apiKey } = this.config;
    this.requests++;
    this.outputBudget += maxTokens;
    if (this.requests > 6 || this.outputBudget > 6600) fail('已达到本轮模型调用预算');
    const headers = { 'Content-Type': 'application/json' };
    if (apiKey) headers.Authorization = 'Bearer ' + apiKey;
    const ark = new URL(baseUrl).hostname === 'ark.cn-beijing.volces.com';
    const body = {
      model, stream: false, max_tokens: maxTokens,
      messages: [{role:'system', content: system}, {role:'user', content: JSON.stringify(payload)}]
    };
    // Ark fixes this Kimi model's temperature according to its thinking mode.
    if (!ark || model !== 'kimi-k3-1-pro-261024') body.temperature = temperature;
    if (ark) body.thinking = { type: 'disabled' };
    if (this.config.jsonMode) body.response_format = { type: 'json_object' };
    let response;
    try {
      response = await this.fetcher(baseUrl + '/chat/completions', {
        method:'POST', headers, body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(45000)
      });
    } catch (error) {
      throw Object.assign(new UserError(error.name === 'TimeoutError' ? '模型请求超时' :
        '无法连接模型服务，请检查地址、网络和代理'),{code:'model_temporary'});
    }
    if (!response.ok) {
      if (response.status === 403) {
        const code = (await response.json().catch(() => null))?.error?.code;
        if (code === 'AccountOverdueError') fail('方舟账户欠费（HTTP 403），模型服务暂停');
      }
      const hint = { 401:'检查 API Key',403:'检查模型权限',404:'检查 API 地址和模型 ID',429:'检查用量或稍后重试' }[response.status] || '检查模型设置后重试';
      const message = `模型请求失败（HTTP ${response.status}），${hint}`;
      if (temporaryStatuses.has(response.status)) {
        throw Object.assign(new UserError(message),{code:'model_temporary'});
      }
      fail(message);
    }
    let data;
    try { data = await response.json(); } catch { fail('模型服务未返回 JSON 响应'); }
    const option = data.choices?.[0];
    this.tokens += Number.isFinite(data.usage?.total_tokens) ? data.usage.total_tokens : 0;
    this.actualModel = typeof data.model === 'string' ? data.model.slice(0,160) : model;
    this.trace.push({ step, model: this.actualModel, tokens: data.usage?.total_tokens ?? null });
    if (option?.finish_reason === 'length') fail('模型输出达到长度上限，请缩短导入区间或重试');
    return parseObject(option?.message?.content);
  }
}
module.exports = { ModelRouter, validateConfig, publicConfig, isLocal, presets, parseObject };
