class UserError extends Error {}
function fail(message) { throw new UserError(message); }
function clean(input, max, required = false) {
  if (input != null && typeof input !== 'string') fail('输入格式不正确');
  const text = (input ?? '').trim().replace(/\u0000/g, '').replace(/\r\n/g, '\n');
  if ((required && !text) || text.length > max) fail(required && !text ? '请填写必填内容' : `输入超过 ${max} 字符`);
  return text;
}

function stripIdentifiers(input, names = []) {
  let text = String(input || '');
  for (const name of [...new Set(names)].filter(Boolean).sort((a, b) => b.length - a.length)) {
    if (name.length > 1 && /^[\p{L}\p{N}_· ]+$/u.test(name)) text = text.replaceAll(name, '〔昵称〕');
  }
  return text
    .replace(/(?:https?:\/\/|www\.)[^\s，。！、]+/gi, '〔链接〕')
    .replace(/[\w.%+-]+@[\w.-]+\.[a-z]{2,}/gi, '〔邮箱〕')
    .replace(/(?:\+?86[- ]?)?1[3-9](?:[ -]?\d){9}/g, '〔联系方式〕')
    .replace(/(?<!\d)\d{17}[\dXx](?!\d)/g, '〔证件号码〕')
    .replace(/(?<!\d)(?:\d[ -]?){15,23}\d(?!\d)/g, '〔长号码〕')
    .replace(/(?:微信号|微信|QQ号|QQ|手机号|电话|银行卡号|身份证号|证件号)\s*[:：号是=]?\s*[a-z0-9_-]{5,}/gi, '〔个人标识〕')
    .replace(/(?:住址|地址)\s*[:：][^，。\n]{4,80}/g, '〔地址〕')
    .replace(/[\p{Script=Han}]{1,30}(?:路|街|巷|大道)\s*\d{1,6}\s*(?:弄|号)(?:\d{1,6}(?:栋|室))?/gu, '〔地址〕');
}

const restrictedMemory = /〔(?:昵称|链接|邮箱|联系方式|证件号码|长号码|个人标识|地址)〕|身份证|住址|银行卡|手机号|微信号|性取向|宗教|政治立场|民族|病史|未成年|依恋类型/u;

module.exports = { UserError, fail, clean, stripIdentifiers, restrictedMemory };
