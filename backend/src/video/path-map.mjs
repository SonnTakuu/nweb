// Emby 里登记的库文件夹路径 → NWEB 容器里看到的路径（环境变量 NWEB_MEDIA_PATH_MAP；不写 = 两边相同）。

// NWEB_MEDIA_PATH_MAP："Emby 里的路径=NWEB 里的路径"，多组用 ; 分隔。
export function parsePathMap(raw) {
  const out = [];
  for (const part of String(raw ?? '').split(';').map((x) => x.trim()).filter(Boolean)) {
    const i = part.indexOf('=');
    const from = i > 0 ? part.slice(0, i).trim().replace(/\/+$/, '') : '';
    const to = i > 0 ? part.slice(i + 1).trim().replace(/\/+$/, '') : '';
    if (!from.startsWith('/') || !to.startsWith('/')) throw new Error('NWEB_MEDIA_PATH_MAP 写法不对：Emby路径=NWEB路径，多组用 ; 分隔，两边都要是绝对路径');
    out.push({ from, to });
  }
  return out.sort((a, b) => b.from.length - a.from.length);
}
