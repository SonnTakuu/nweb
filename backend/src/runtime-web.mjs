// The container decodes the mounted PNG once, before opening its database.
// Requests only see the public fields and the prepared install icons.
import { readFile } from 'node:fs/promises';

export async function prepareBrandAssets(iconPath) {
  try {
    const {default: sharp} = await import('sharp');
    const image = sharp(await readFile(iconPath), {limitInputPixels: 32_000_000, failOn: 'warning'});
    const info = await image.metadata();
    if (info.format !== 'png' || info.width !== info.height) throw new Error();
    const files = new Map();
    for (const [path, size] of [['apple-touch-icon.png', 180], ['icon-192.png', 192], ['icon-512.png', 512], ['favicon-32.png', 32]]) {
      files.set(path, await image.clone().resize(size, size).png().toBuffer());
    }
    const png = files.get('icon-512.png');
    files.set('icon-512-maskable.png', png);
    const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><image width="512" height="512" href="data:image/png;base64,${png.toString('base64')}"/></svg>`);
    files.set('icon.svg', svg);
    files.set('favicon.svg', svg);
    // One 32px PNG image in an ICO directory (6-byte header, 16-byte entry).
    const small = files.get('favicon-32.png');
    const header = Buffer.from([0,0,1,0,1,0,32,32,0,0,1,0,32,0,0,0,0,0,22,0,0,0]);
    header.writeUInt32LE(small.length, 14);
    files.set('favicon.ico', Buffer.concat([header, small]));
    return files;
  } catch {
    throw new Error('brand.icon：请提供可解码的正方形 PNG（最多 3200 万像素），并确保镜像已安装 sharp。');
  }
}

export function brandManifest(brand) {
  return JSON.stringify({
    name: brand.name, short_name: brand.shortName, id: '/' + brand.bundleId,
    start_url: '/', scope: '/', display: 'standalone',
    background_color: brand.themeColor, theme_color: brand.themeColor,
    icons: [
      {src: '/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any'},
      {src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any'},
      {src: '/icon-512-maskable.png', sizes: '512x512', type: 'image/png', purpose: 'maskable'},
    ],
  });
}

const escape = (s) => String(s).replace(/[&<>"']/g, ch => ({'&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'})[ch]);

export function renderBrandPage(html, brand) {
  // Brand configuration is available synchronously to the offline shell. Escape
  // '<' in JSON because even a quoted closing script tag ends an HTML script.
  const json = JSON.stringify(brand).replaceAll('<', '\\u003c');
  const meta = {'apple-mobile-web-app-title': brand.shortName, 'application-name': brand.name, 'theme-color': brand.themeColor};
  return html.replace(/<head>/i, () => `<head><script>window.__NWEB_BRAND__=${json}</script>`)
    .replace(/<title>[^<]*<\/title>/i, () => `<title>${escape(brand.name)}</title>`)
    .replace(/(<meta name="(theme-color|application-name|apple-mobile-web-app-title)" content=")[^"]*"/g, (_, prefix, key) => prefix + escape(meta[key]) + '"')
    .replace(/(<div id="splash" aria-hidden="true">)[\s\S]*?<\/div>/, (_, start) =>
      start + `<svg viewBox="0 0 180 180"><image href="/apple-touch-icon.png" width="180" height="180"/></svg><b>${escape(brand.name)}</b><small>${escape(brand.version)}</small></div>`);
}
