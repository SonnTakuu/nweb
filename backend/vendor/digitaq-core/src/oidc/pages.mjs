// 提供方的两个网页：登录、授权确认。样式取自 NWEB 登录页（素材库 ui.login-form：.lgf/.lgg/.lgl/.lgb，分组底 --sxcard、角 14px、主按钮 50px），
// 颜色取 NWEB 的令牌（亮暗两套）。不自写玻璃材质。
import { readFileSync } from 'node:fs';

// 素材库 token.color（kit_pin 钉版取入，frontend/kit/KIT_PIN）；--ink2 引用其 --ink2-ink，不自拷数值。
const KIT_COLOR = readFileSync(new URL('./kit/color.css', import.meta.url), 'utf8');

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));

const CSS = `${KIT_COLOR}
:root{color-scheme:light dark;--ink:#000;--ink2:var(--ink2-ink);--accent:#0a84ff;--sxcard:#fff;--sxsep:rgba(60,60,67,.29);--bg:#f2f2f7}
@media (prefers-color-scheme:dark){:root{--ink:#fff;--accent:#3b9bff;--sxcard:#1c1c1e;--sxsep:rgba(84,84,88,.65);--bg:#000}}
*{box-sizing:border-box}html,body{margin:0;min-height:100%;background:var(--bg);color:var(--ink);font:17px/1.4 -apple-system,BlinkMacSystemFont,"SF Pro Text","PingFang SC","Hiragino Sans",system-ui,sans-serif;-webkit-font-smoothing:antialiased}
body{display:flex;min-height:100vh;min-height:100dvh;padding:24px 16px}
button{font:inherit;border:0;cursor:pointer}
.lgf{width:min(360px,100%);margin:auto;flex:none;display:flex;flex-direction:column;align-items:stretch;text-align:center}
.lgi{width:76px;height:76px;margin:0 auto 14px;border-radius:18px;display:grid;place-items:center;color:#fff;background:linear-gradient(160deg,#5ac8fa,#0a84ff);box-shadow:0 6px 20px rgba(10,132,255,.3);font-weight:700;font-size:26px}
.lgf h1{margin:0;font-size:28px;font-weight:700}.lgf>p{margin:6px 0 22px;color:var(--ink2);font-size:15px}
.lgg{background:var(--sxcard);border-radius:14px;overflow:hidden;text-align:left;margin-top:14px}
.lgl{display:flex;align-items:center;gap:12px;min-height:50px;padding:0 16px;position:relative}.lgl+.lgl{box-shadow:inset 0 .5px 0 var(--sxsep)}
.lgl span{flex:none;width:34%;font-size:16px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.lgl input{flex:1;min-width:0;height:48px;border:0;background:none;font:inherit;font-size:16px;color:var(--ink);outline:0}
.lgb{width:100%;margin-top:20px;height:50px;border-radius:14px;background:var(--accent);color:#fff;font-weight:600;font-size:17px}
.lgg2{width:100%;margin-top:10px;height:44px;border-radius:14px;color:var(--accent);background:none;font-weight:600;font-size:16px}
.lge{font-size:13px;line-height:1.35;color:#ff3b30;text-align:center;padding:10px 0 0}
.lgt{font-size:13px;font-weight:600;color:var(--ink2);text-align:left;margin:18px 16px 6px}
.lgn{font-size:12.5px;line-height:1.4;color:var(--ink2);text-align:left;padding:6px 16px 0}
.sc{padding:12px 16px;font-size:16px}.sc+.sc{box-shadow:inset 0 .5px 0 var(--sxsep)}`;

function page(title, inner) {
  return `<!doctype html><html lang="zh"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta name="referrer" content="no-referrer"><title>${esc(title)}</title><style>${CSS}</style></head><body>${inner}</body></html>`;
}

const head = (brand, sub) => `<div class="lgi" aria-hidden="true">${esc(String(brand).slice(0, 1))}</div><h1>${esc(brand)}</h1><p>${esc(sub)}</p>`;

export function loginPage({ brand, clientName, rid, csrf, error = '', username = '' }) {
  return page(`登录 ${brand}`, `<form class="lgf" method="post" action="/oauth/login" novalidate>${head(brand, `登录后继续前往「${clientName}」`)}
<div class="lgg"><label class="lgl"><span>用户名</span><input name="username" autocomplete="username" autocapitalize="none" value="${esc(username)}" required></label><label class="lgl"><span>密码</span><input name="password" type="password" autocomplete="current-password" required></label></div>
<input type="hidden" name="rid" value="${esc(rid)}"><input type="hidden" name="csrf" value="${esc(csrf)}">
${error ? `<div class="lge" role="alert">${esc(error)}</div>` : ''}<button class="lgb" type="submit">登录</button></form>`);
}

const SCOPE_TEXT = {
  openid: '知道你是谁（用户名、显示名、头像）', profile: null, offline_access: '保持登录（不用每次重新授权）',
  'notes:read': '读你的笔记和动态', 'notes:write': '替你写笔记、发动态', 'family:read': '看家人名单和家族日历',
  'calendar:read': '看家族日历', 'tickets:read': '看分给你的工单',
  'chat:read': '看你和妻子、和 Sora 的聊天', 'chat:write': '替你在这两条聊天里发消息、标已读',
};
export function consentPage({ brand, clientName, scopes, rid, csrf, who }) {
  const items = scopes.map((s) => SCOPE_TEXT[s]).filter(Boolean).map((t) => `<div class="sc">${esc(t)}</div>`).join('');
  return page(`授权 ${clientName}`, `<form class="lgf" method="post" action="/oauth/consent">${head(brand, `「${clientName}」想用你的 ${brand} 账号（${who}）`)}
<div class="lgt">它将可以</div><div class="lgg" style="margin-top:0">${items}</div><div class="lgn">以后可以在 ${esc(brand)} 的设置里撤销。</div>
<input type="hidden" name="rid" value="${esc(rid)}"><input type="hidden" name="csrf" value="${esc(csrf)}">
<button class="lgb" type="submit" name="decision" value="allow">允许</button><button class="lgg2" type="submit" name="decision" value="deny">不允许</button></form>`);
}

export function errorPage({ brand, message }) {
  return page(brand, `<div class="lgf">${head(brand, message)}</div>`);
}
