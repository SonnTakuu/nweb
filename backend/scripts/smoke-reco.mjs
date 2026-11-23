// 冒烟（0.6.13，由 scripts/smoke.mjs 调用）：视频推荐 R1（16-视频推荐-设计.md、16b-视频推荐-交付说明.md）在真进程里能用。
// 接在前面的视频步骤之后：carol 已绑定 Emby 替身、看过 m-1（进度上报）。只看接口通不通、权限对不对，不评推荐质量（那是单测和回放的事）。

export async function recoSmoke({ boss, carol, anon, show, logs }) {
  const home = await carol('GET', '/api/videos/reco?surface=home');
  const now = await carol('GET', '/api/videos/reco?surface=sora&device=phone');
  const itemsOf = (body) => Array.isArray(body?.items) ? body.items : Array.isArray(body?.rows) ? body.rows.flatMap((row) => row.items ?? []) : [];
  const homeItems = itemsOf(home.body);
  const nowItems = itemsOf(now.body);
  show('0.6.13：视频推荐（为你推荐 / 猜你现在想看）', home.status === 200 && Array.isArray(home.body?.rows) && home.body.surface === 'home' && now.status === 200 && Array.isArray(now.body?.items),
    `${home.status} ${homeItems.length} 部 / ${now.status} ${nowItems.length} 部${homeItems[0] ? `，第一条理由 ${homeItems[0].reasons?.[0]?.code ?? '-'}` : ''}`);

  const fb = await carol('POST', '/api/videos/reco/feedback', { json: { itemId: 'm-2', action: 'not_interested' } });
  const after = await carol('GET', '/api/videos/reco?surface=home');
  const undo = await carol('POST', '/api/videos/reco/feedback', { json: { itemId: 'm-2', action: 'undo' } });
  const afterItems = itemsOf(after.body);
  show('0.6.13：「不感兴趣」后不再推荐这部；可以撤销', fb.status === 200 && after.status === 200 && !afterItems.some((x) => x.id === 'm-2') && undo.status === 200,
    `${fb.status} → ${afterItems.length} 部，撤销 ${undo.status}`);

  const p0 = await carol('GET', '/api/videos/reco/prefs');
  const p1 = await carol('PUT', '/api/videos/reco/prefs', { json: { sora: true } });
  const p2 = await carol('PUT', '/api/videos/reco/prefs', { json: { sora: false } });
  show('0.6.13：推荐的个人开关（助手、家里人默认关；能开能关）', p0.status === 200 && p0.body?.sora === false && p0.body?.family === false && p1.body?.sora === true && p2.body?.sora === false,
    JSON.stringify(p0.body));

  const h = await boss('GET', '/api/admin/reco/health');
  const hUser = await carol('GET', '/api/admin/reco/health');
  const hAnon = await anon('GET', '/api/videos/reco');
  show('0.6.13：管理员的推荐汇总页只有管理员能看；访客不能取推荐', h.status === 200 && typeof h.body?.enabled === 'boolean' && hUser.status === 403 && hAnon.status === 401,
    `${h.status} / 普通用户 ${hUser.status} / 访客 ${hAnon.status}`);

  const leaked = logs.filter((l) => /Alpha|Bravo|Charlie/.test(l) && l.includes('reco'));
  show('0.6.13：服务日志里没有推荐结果的片名', leaked.length === 0, `${logs.length} 行日志`);
}
