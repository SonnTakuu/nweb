// 统一的错误响应：{ error: { code, message } }。
// code 给前端程序判断用（英文、稳定）；message 是能直接显示给用户的中文短句（前端应以 code 为准，用自己的字典出文字）。

// extra：少数错误带的补充字段（例如 webhook 地址被拒的 reason），并进 error 对象；不放任何密钥。
export function apiError(c, status, code, message, headers, extra) {
  if (headers) for (const [k, v] of Object.entries(headers)) c.header(k, v);
  return c.json({ error: { code, message, ...(extra ?? {}) } }, status, { 'content-type': 'application/json; charset=utf-8' });
}

// store 层和路由层抛出的「预料之中」的错误。server.mjs 的 onError 把它变成上面的响应；
// 其他错误一律 500 internal（不带错误内容）。
// 类本身用 digitaq-core 的同一个（login-hub 的 oidc／connect 路由抛它），onError 的 instanceof 才认得出；apiError 保留本仓带 charset 的写法。
import { AppError } from '#digitaq-core/errors.mjs';
export { AppError };

export const notFound = (what = 'post') => (what === 'user'
  ? new AppError(404, 'user_not_found', '没有这个用户')
  : what === 'attachment'
    ? new AppError(404, 'not_found', '找不到这个附件，或者你看不到它')
    : new AppError(404, 'not_found', '这条动态不存在，或者你看不到它'));
export const badRequest = (code, message) => new AppError(400, code, message);
export const forbidden = (message = '你没有权限做这件事') => new AppError(403, 'forbidden', message);
