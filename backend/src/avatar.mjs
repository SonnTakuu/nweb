// 头像 data URI 的校验（用户头像与 0.6.6 的助手头像共用）：只收 png / jpeg / jpg / gif / webp，核对文件头，最大 256 KiB。
export const MAX_AVATAR_BYTES = 256 * 1024;
const AVATAR_MAGIC = { 'image/png': [0x89, 0x50, 0x4e, 0x47], 'image/jpeg': [0xff, 0xd8, 0xff], 'image/gif': [0x47, 0x49, 0x46, 0x38], 'image/webp': [0x52, 0x49, 0x46, 0x46] };

export function isAvatarDataUri(v) {
  const m = typeof v === 'string' ? /^data:(image\/(?:png|jpeg|jpg|gif|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(v) : null;
  if (!m) return false;
  const type = m[1] === 'image/jpg' ? 'image/jpeg' : m[1];
  const bytes = Buffer.from(m[2], 'base64');
  const magic = AVATAR_MAGIC[type];
  return bytes.length > 0 && bytes.length <= MAX_AVATAR_BYTES && magic.every((b, i) => bytes[i] === b)
    && !(type === 'image/webp' && bytes.toString('latin1', 8, 12) !== 'WEBP');
}
