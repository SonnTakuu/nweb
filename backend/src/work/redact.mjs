// 看板文字的过滤（docs/18 §3.7、docs/18b）：卡的正文、评论、挂起原因、交审说明在离开 Mac 之前（连接器）和进 NWEB 库之前（后端）各过一遍。
// 这个文件在两处各有一份、内容必须一字不差：后端 src/work/redact.mjs 与连接器 connector/lib/redact.mjs（单测比对两份是否相同）。
// 不依赖任何别的文件（连接器单独部署在 Mac 上）。
//
// 过滤什么：
//   1. 看起来像秘密的串：私钥块、常见服务的令牌前缀（sk-、ghp_、xoxb-、AKIA、AIza、glpat-、hf_、nweb_pat_、nwpm_/nwcn_……）、JWT、Telegram bot 令牌、
//      Authorization: Bearer 后面的值、「password / token / secret / api_key … = 值」「密码 / 令牌 / 密钥：值」里的值、网址里的 用户名:密码@、
//      网址查询串里 token / key / sig / password 一类参数的值、长的随机串（32 位以上大小写字母数字混合的 base64，或 48 位以上的十六进制）。
//   2. 本机绝对路径（/Users/…、/home/…、/private/…、/tmp/…、/var/…、/opt/…、/Volumes/…、~/…、file://…）：换成「［本机路径］」。相对路径保留。
//   3. 进程号（pid 12345、PID: 12345）。
// 换成的标记本身不会再被匹配（过两遍结果不变）。宁可多遮：遮错了 Owner 去 Mac 上看原卡即可，漏遮了就出了 Mac。

export const REDACTED = '［已隐藏］';
export const PATH_MASK = '［本机路径］';

const RULES = [
  // 私钥块（整段）
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, () => REDACTED],
  // 网址里的 用户名:密码@
  [/\b([a-z][a-z0-9+.-]{1,15}:\/\/)[^\s/@:'"<>]+:[^\s/@'"<>]+@/gi, (_, p) => `${p}${REDACTED}@`],
  // Authorization: Bearer / Basic / token 后面的值
  [/\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}/g, (_, k) => `${k} ${REDACTED}`],
  // 常见服务的令牌前缀
  [/\b(?:sk|pk|rk)-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{16,}/g, () => REDACTED],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|\bgithub_pat_[A-Za-z0-9_]{20,}/g, () => REDACTED],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/g, () => REDACTED],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, () => REDACTED],
  [/\bAIza[0-9A-Za-z_-]{30,}/g, () => REDACTED],
  [/\b(?:glpat|hf|nweb_pat|nwpm|nwcn|nwcp|shpat|shpss|npm|pypi)[-_][A-Za-z0-9_-]{16,}/g, () => REDACTED],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{6,}/g, () => REDACTED],
  [/\b\d{8,10}:[A-Za-z0-9_-]{35}\b/g, () => REDACTED],
  // 网址查询串里的秘密参数
  [/([?&#](?:access_token|refresh_token|id_token|token|api_key|apikey|key|sig|signature|secret|password|passwd|pwd|auth|code)=)[^&#\s'"<>]+/gi, (_, k) => `${k}${REDACTED}`],
  // key = 值 / key: 值（英文键名）
  [/\b((?:[A-Za-z0-9]+[_-])*(?:password|passwd|pwd|passphrase|secret|token|api[_-]?key|apikey|access[_-]?key|private[_-]?key|client[_-]?secret|authorization|cookie|credentials?)(?:[_-][A-Za-z0-9]+)*)(\s*["']?\s*[:=]\s*["']?)(?!［|Bearer\b|Basic\b|Token\b)([^\s"'`,;，。；）)]{6,})/gi,
    (_, k, sep) => `${k}${sep}${REDACTED}`],
  // 中文键名：密码 / 口令 / 令牌 / 密钥 / 私钥 / 凭据 ：值
  [/((?:密码|口令|令牌|密钥|私钥|凭据|凭证|token)\s*[:：=]\s*)(?!［)([^\s，。；,;）)]{4,})/gi, (_, k) => `${k}${REDACTED}`],
  // 本机绝对路径
  [/\bfile:\/\/[^\s'"`<>）)\]]+/g, () => PATH_MASK],
  [/(^|[\s'"`(（\[<=:：,，])(~\/|\/(?:Users|home|private|tmp|var|opt|Volumes|etc|root|srv|mnt|Library|System|usr|run|data)\/)[^\s'"`<>）)\]，。；,;]*/g, (_, pre) => `${pre}${PATH_MASK}`],
  // 进程号
  [/\b(pids?|PIDs?)(\s*[:=#]?\s*)\d{2,}/g, (_, k, sep) => `${k}${sep}${REDACTED}`],
  // 长的随机串：base64 风格（大小写字母和数字都有）32 位以上；十六进制 48 位以上
  [/(?<![A-Za-z0-9+/_-])(?=[A-Za-z0-9+/_-]{32,})(?=[A-Za-z0-9+/_-]*[A-Z])(?=[A-Za-z0-9+/_-]*[a-z])(?=[A-Za-z0-9+/_-]*[0-9])[A-Za-z0-9+/_-]{32,}={0,2}/g, () => REDACTED],
  [/\b[0-9a-fA-F]{48,}\b/g, () => REDACTED],
];

// 过滤一段文字。max：最多保留多少个字（码点），超出截断加「…」。非字符串 → ''。
export function redactText(input, { max = 20_000 } = {}) {
  if (typeof input !== 'string' || input === '') return '';
  let s = input.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
  for (const [re, fn] of RULES) s = s.replace(re, fn);
  const cps = [...s];
  return cps.length > max ? `${cps.slice(0, Math.max(1, max - 1)).join('')}…` : s;
}

// 一行短文字（标题、负责人、原因的第一行）：去掉换行，再过滤。
export function redactLine(input, { max = 300 } = {}) {
  return redactText(typeof input === 'string' ? input.replace(/\s*\n\s*/g, ' ').trim() : '', { max });
}

// 这段文字里还有没有像秘密的东西（单测、自检用）：过滤后和原文不同 = 有。
export const looksSensitive = (s) => typeof s === 'string' && redactText(s, { max: Infinity }) !== s.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
