// 前端地址（路径模式）：由 NWeb 后端提供页面时，前端用真实路径 /<服务 slug>/<其余>，不用哈希。
// slug 由 config.mjs 按服务的英文名算出（例：视频服务叫 Cinema → /cinema/），见 04 说明文档「服务路径名」。
// 生成前端地址的地方（推送的跳转地址等）一律走这里，不要在别处手拼 '#/…' 或 '/videos/…'。

// 服务 id → 服务名都没设时的默认 slug。
export const DEFAULT_SLUGS = Object.freeze({ photos: 'photos', videos: 'videos', posts: 'posts', chat: 'chat' });

// 不属于某个服务的前端页面（路径固定，不随服务名变）。
export const FIXED_PAGES = Object.freeze({ settings: 'settings', setup: 'setup', login: 'login', admin: 'admin' });

// rest：服务内的其余路径（例如 'latest/~p/abc'），各段由调用方负责编码；前后的 / 会被去掉。
export function appUrl(slugs, serviceId, rest = '') {
  const head = Object.hasOwn(FIXED_PAGES, serviceId) ? FIXED_PAGES[serviceId] : (slugs?.[serviceId] ?? DEFAULT_SLUGS[serviceId]);
  if (!head) throw new Error(`appUrl: 未知的服务 ${serviceId}`);
  const tail = String(rest).replace(/^\/+|\/+$/g, '');
  return tail ? `/${head}/${tail}` : `/${head}/`;
}

// 绑定一份 slugs：const url = createAppUrl(config.slugs); url('posts', 'latest/~p/x')
export const createAppUrl = (slugs) => (serviceId, rest) => appUrl(slugs, serviceId, rest);
