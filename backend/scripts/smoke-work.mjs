// 冒烟（0.6.14，由 scripts/smoke.mjs 调用）：聊天里的「项目」（docs/18、18b）在真进程里能用：第二个 bot（PM）的令牌、使用名单、
// 项目会话、连接器推快照 → 看板窗口。进程启动时带 NWEB_PM_AGENT=pm 和两个随机令牌（smoke.mjs 的 env）；默认名单里没有人。

export async function workSmoke({ base, boss, carol, show, pmToken, connectorToken, logs }) {
  const bearer = (token) => async (method, path, json) => {
    const res = await fetch(base + path, { method, headers: { authorization: `Bearer ${token}`, ...(json !== undefined ? { 'content-type': 'application/json' } : {}) }, body: json === undefined ? undefined : JSON.stringify(json) });
    let body = null; try { body = await res.json(); } catch {}
    return { status: res.status, body };
  };
  const pm = bearer(pmToken);
  const conn = bearer(connectorToken);

  // 名单：默认没有人（管理员也不自动有）；管理员把 carol 加进去
  const before = await carol('GET', '/api/work');
  const carolId = (await carol('GET', '/api/auth/me')).body?.user?.id;
  const allow = await boss('PUT', '/api/admin/work/pm-allow', { json: { allow: [carolId] } });
  const proj = await carol('POST', '/api/chat/conversations', { json: { type: 'project', title: 'NWEB' } });
  const bossWork = await boss('GET', '/api/work');
  show('0.6.14：项目功能默认谁都用不了；管理员把成员加进名单后他能建项目会话（PM 的会话），名单外的人（含管理员）看来这功能不存在',
    before.status === 404 && allow.status === 200 && proj.status === 201 && proj.body?.conversation?.agentKind === 'project' && bossWork.status === 404,
    `之前 ${before.status} → 名单 ${allow.status}、新建 ${proj.status} agentKind=${proj.body?.conversation?.agentKind}、管理员 ${bossWork.status}`);

  // PM 的令牌：认出是 pm；看得到这条项目会话；碰不到主助手的推荐读写口
  const pmMe = await pm('GET', '/api/agent/me');
  const pmReco = await pm('GET', '/api/agent/reco/members');
  show('0.6.14：PM 的令牌认出是 pm 这个 bot；它碰不到 Sora 的推荐读写口', pmMe.status === 200 && pmMe.body?.bot?.id === 'pm' && pmReco.status !== 200,
    `me ${pmMe.status} bot=${pmMe.body?.bot?.id}；推荐读写口 ${pmReco.status}`);

  // 连接器：取名单 → 推全量（含这个项目）→ 成员在看板窗口看到
  const list = await conn('GET', '/api/work/connector/projects');
  const pid = proj.body?.conversation?.id;
  const now = new Date().toISOString();
  const snap = {
    generatedAt: now,
    counts: { waiting: 0, answered: 0, done: 0, notDone: 1, running: 0 },
    blocks: { waiting: [], answered: { items: [], older: 0 }, done: { items: [], older: 0 },
      notDone: [{ id: 't_00smoke1', title: 'NWEB：冒烟用的卡', status: 'todo', statusText: '待做', waitingOn: '等派工', since: now, kind: 'work', running: null }] },
    cardIds: ['t_00smoke1'],
  };
  const full = await conn('PUT', '/api/work/connector/snapshot', { schema: 1, generatedAt: now, connector: { version: 'smoke' }, hermes: 'ok', boardReadAt: now,
    projects: { [pid]: snap, all: snap }, cards: { t_00smoke1: { id: 't_00smoke1', title: 'NWEB：冒烟用的卡', body: '只是冒烟', status: 'todo' } } });
  const ov = await carol('GET', '/api/work');
  const board = await carol('GET', `/api/work/projects/${pid}/board`);
  const sora = await conn('GET', '/api/agent/me');
  show('0.6.14：连接器取名单、推全量；成员的看板窗口显示连接器在线和这个项目的「没做完」；连接器令牌不是 bot 令牌',
    list.status === 200 && list.body?.projects?.some((p) => p.id === pid) && full.status === 200 && ov.body?.connector?.online === true
      && board.status === 200 && board.body?.board?.blocks?.notDone?.length === 1 && sora.status === 401,
    `名单 ${list.status}、全量 ${full.status}、在线 ${ov.body?.connector?.online}、没做完 ${board.body?.board?.blocks?.notDone?.length}、当 bot 用 ${sora.status}`);

  const leaked = logs.filter((l) => l.includes(pmToken) || l.includes(connectorToken) || l.includes('冒烟用的卡'));
  show('0.6.14：服务日志里没有 PM / 连接器的令牌和卡的内容', leaked.length === 0, `${logs.length} 行日志`);
}
