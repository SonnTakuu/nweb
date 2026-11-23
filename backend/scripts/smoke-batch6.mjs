// 冒烟（0.6.6，由 scripts/smoke.mjs 调用）：项目级全局变量进实例设置——改了不重启就生效、密钥只写不读、恢复为环境变量值、
// 主题色、助手显示名。接在聊天冒烟之后（它改的是环境变量给的令牌，要等聊天那些步骤跑完）。

export async function batch6Smoke({ base, boss, carol, show, notifyToken, agentToken, logs }) {
  const cfg = async () => (await fetch(`${base}/api/config`)).json();
  const notify = (tok) => fetch(`${base}/api/chat/notify`, { method: 'POST', headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json' }, body: '{}' });

  // 主题色：默认 default；管理员改，匿名的 /api/config 立即带 theme:{name}；非法值、普通用户都拒绝；恢复
  const t0 = (await cfg()).theme;
  const tPut = await boss('PUT', '/api/admin/instance/appearance', { json: { theme: 'bluepurple' } });
  const t1 = (await cfg()).theme;
  const tBad = await boss('PUT', '/api/admin/instance/appearance', { json: { theme: 'red' } });
  const tUser = await carol('PUT', '/api/admin/instance/appearance', { json: { theme: 'pink' } });
  const tDel = await boss('DELETE', '/api/admin/instance/appearance/theme');
  show('0.6.6：主题色（默认 default；管理员改成 bluepurple 后匿名 /api/config 立即带 theme；非法值 400、普通用户 403；恢复默认）',
    t0?.name === 'default' && tPut.status === 200 && t1?.name === 'bluepurple' && tBad.status === 400 && tUser.status === 403 && tDel.status === 200 && (await cfg()).theme.name === 'default',
    `${t0?.name} → ${t1?.name}；非法 ${tBad.status}；普通用户 ${tUser.status}`);

  // fx2 液态玻璃：默认 15；管理员改成 100 → 匿名 /api/config 的 theme.glass；越界 / 非整数 400；恢复默认
  const g0 = (await cfg()).theme?.glass;
  const gPut = await boss('PUT', '/api/admin/instance/appearance', { json: { glass: 100 } });
  const g1 = (await cfg()).theme?.glass;
  const gBad = await boss('PUT', '/api/admin/instance/appearance', { json: { glass: 101 } });
  const gFloat = await boss('PUT', '/api/admin/instance/appearance', { json: { glass: 15.5 } });
  const gDel = await boss('DELETE', '/api/admin/instance/appearance/glass');
  show('fx2：液态玻璃（默认 15；管理员改成 100 后匿名 /api/config 的 theme.glass 立即是 100；越界 / 非整数 400；恢复默认）',
    g0 === 15 && gPut.status === 200 && g1 === 100 && gBad.status === 400 && gFloat.status === 400 && gDel.status === 200 && (await cfg()).theme.glass === 15,
    `${g0} → ${g1}；越界 ${gBad.status}；小数 ${gFloat.status}`);

  // 服务名称：环境变量那一层没设；管理员改英文名，路径名立即跟着变（不重启）；恢复
  const s0 = (await cfg()).services.posts;
  const sPut = await boss('PUT', '/api/admin/instance/services', { json: { 'posts.name.en': 'Journal' } });
  const s1 = (await cfg()).services.posts;
  const sBad = await boss('PUT', '/api/admin/instance/services', { json: { 'posts.slug': 'admin' } });
  await boss('DELETE', '/api/admin/instance/services/posts.name.en');
  const s2 = (await cfg()).services.posts;
  show('0.6.6：服务名称（管理员把动态服务英文名改成 Journal，不重启 → /api/config 的名字与路径名 journal；保留字路径名 400；恢复后回到原样）',
    sPut.status === 200 && s1.slug === 'journal' && s1.names?.en === 'Journal' && sBad.status === 400 && s2.slug === s0.slug && s2.names?.en === s0.names?.en,
    `${s0.slug} → ${s1.slug} → ${s2.slug}`);

  // 密钥只写不读：用设置里的新令牌盖过环境变量里的通知令牌；旧的立即失效、新的立即可用；界面只有 已设置 / 来源；恢复后环境变量的令牌又能用
  const newTok = `smoke-notify-${Math.random().toString(36).slice(2)}-abcdef`;
  const before = (await notify(notifyToken)).status;
  const sec0 = (await boss('GET', '/api/admin/instance/assistant')).body?.secrets?.notifyToken;
  const kPut = await boss('PUT', '/api/admin/instance/assistant', { json: { notifyToken: newTok } });
  const after = [(await notify(notifyToken)).status, (await notify(newTok)).status];
  const kText = JSON.stringify([kPut.body, (await boss('GET', '/api/admin/instance/assistant')).body, (await boss('GET', '/api/admin/instance/schema')).body, await cfg()]);
  const kDel = await boss('DELETE', '/api/admin/instance/assistant/notifyToken');
  const back = [(await notify(notifyToken)).status, (await notify(newTok)).status];
  show('0.6.6：密钥只写不读（设置里的通知令牌盖过环境变量的：旧令牌 401、新令牌可用；响应里没有令牌明文，只有已设置与来源；恢复为环境变量值后旧令牌又可用）',
    before !== 401 && sec0?.source === 'env' && kPut.body?.secrets?.notifyToken?.source === 'settings' && after[0] === 401 && after[1] !== 401 && !kText.includes(newTok) && !kText.includes(notifyToken)
    && kDel.status === 200 && back[0] !== 401 && back[1] === 401,
    `盖过前 ${before}；盖过后 旧 ${after[0]} 新 ${after[1]}；恢复后 旧 ${back[0]} 新 ${back[1]}`);

  // 助手显示名 / 简介：进匿名 /api/config 的 chat.assistant
  const aPut = await boss('PUT', '/api/admin/instance/assistant', { json: { 'assistantName.en': 'Sora', 'assistantName.zh': '小空', 'assistantIntro.en': 'Our home helper' } });
  const a1 = (await cfg()).chat.assistant;
  await boss('DELETE', '/api/admin/instance/assistant/assistantName.en');
  await boss('DELETE', '/api/admin/instance/assistant/assistantName.zh');
  await boss('DELETE', '/api/admin/instance/assistant/assistantIntro.en');
  const a2 = (await cfg()).chat.assistant;
  show('0.6.6：助手显示名与简介（改成 Sora / 小空 → /api/config 的 chat.assistant.name；恢复后回到通用叫法）',
    aPut.status === 200 && a1.name.en === 'Sora' && a1.name.zh === '小空' && a1.intro.en === 'Our home helper' && a2.name.en !== 'Sora' && a2.intro.en === '' && a1.enabled === true,
    `${a1.name.en}/${a1.name.zh} → ${a2.name.en}`);

  // 0.6.10：成员空间叫法与服务顺序，沿用实例设置接口。
  const w0 = (await cfg()).workspace;
  const wPut = await boss('PUT', '/api/admin/instance/workspace', { json: { 'name.en': 'Teams', 'name.zh': '家族内', 'name.ja': '家族内' } });
  const w1 = (await cfg()).workspace;
  const wClear = await boss('PUT', '/api/admin/instance/workspace', { json: { 'name.zh': '' } });
  const w2 = (await cfg()).workspace;
  for (const l of ['en', 'zh', 'ja']) await boss('DELETE', `/api/admin/instance/workspace/name.${l}`);
  show('0.6.10：成员空间三语叫法公开、独立清空与恢复默认',
    w0?.name.en === '' && wPut.status === 200 && w1?.name.en === 'Teams' && w1?.name.zh === '家族内' && w1?.name.ja === '家族内'
    && wClear.status === 200 && w2?.name.zh === '' && w2?.name.en === 'Teams' && Object.values((await cfg()).workspace.name).every((v) => v === ''),
    `设置 ${wPut.status}；清空 ${wClear.status}`);
  const order = ['chat', 'videos', 'photos', 'posts'];
  const n0 = (await cfg()).nav;
  const nPut = await boss('PUT', '/api/admin/instance/nav', { json: { order } });
  const n1 = (await cfg()).nav;
  const nBad = await boss('PUT', '/api/admin/instance/nav', { json: { order: ['posts', 'photos', 'chat', 'chat'] } });
  const nDel = await boss('DELETE', '/api/admin/instance/nav/order');
  show('0.6.10：服务顺序默认动态首位、排序公开、重复键400与恢复默认',
    JSON.stringify(n0?.order) === '["posts","photos","videos","chat"]' && nPut.status === 200 && JSON.stringify(n1?.order) === JSON.stringify(order)
    && nBad.status === 400 && nBad.body?.error?.code === 'bad_setting' && nDel.status === 200 && JSON.stringify((await cfg()).nav.order) === JSON.stringify(n0.order),
    `排序 ${nPut.status}；重复 ${nBad.status}；恢复 ${nDel.status}`);

  // 日志里没有任何令牌
  show('0.6.6：服务日志里没有设置里写过的令牌', logs.every((l) => !l.includes(newTok) && !l.includes(agentToken)), `${logs.length} 行日志`);
}
