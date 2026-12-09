// 冒烟脚本的聊天部分（scripts/smoke.mjs 在最后调用）。对真进程走一遍：
// 第一轮：两人单聊互发文字与图片 → 已读 → 群聊 → 发语音并标已听 → 系统发通知卡片并回复 → SSE 收到全部事件；
// 第二轮：「人」一块的虚拟单聊 → 首条消息才建会话 → 资料页 → 从单聊加人建新群 → 「Agent」一块的多个助手会话与自动标题 →
//         使用权限 → 参考适配器（scripts/agent-echo-client.mjs，子进程）经 Agent 通道收消息、下载附件、回文字（流式编辑）/ 图片尺寸 / 语音。
// 进程以 NWEB_ASSISTANT_BRIDGE=channel、NWEB_AGENT_TOKEN、NWEB_NOTIFY_TOKEN 启动（smoke.mjs 里设）。

import { spawn } from 'node:child_process';
import { join } from 'node:path';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 用 fetch 读 SSE（带 Cookie），把事件收进数组。
async function openSse(base, cookie) {
  const ac = new AbortController();
  const res = await fetch(`${base}/api/chat/events`, { headers: { cookie }, signal: ac.signal });
  const events = [];
  (async () => {
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let i;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const ev = {};
          for (const line of block.split('\n')) {
            if (line.startsWith('event: ')) ev.type = line.slice(7);
            else if (line.startsWith('data: ')) ev.data = JSON.parse(line.slice(6));
            else if (line.startsWith('id: ')) ev.id = line.slice(4);
          }
          if (ev.type) events.push(ev);
        }
      }
    } catch {}
  })();
  return { status: res.status, headers: res.headers, events, close: () => ac.abort() };
}

async function until(fn, ms = 5000) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) return null;
    await sleep(40);
  }
}

export async function chatSmoke({ base, boss, client, show, PNG, notifyToken, agentToken, root, cookieOf, stt }) {
  let n = 0;
  const cid = () => `smoke-${Date.now().toString(36)}-${++n}`;
  for (const [u, name] of [['dave', '戴夫'], ['erin', '艾琳']]) await boss('POST', '/api/admin/users', { json: { animal: 'animal.bear', username: u, displayName: name, password: `${u}-pass-123`, lang: 'zh' } });
  const dave = client(base);
  const erin = client(base);
  await dave('POST', '/api/auth/signin', { json: { username: 'dave', password: 'dave-pass-123' } });
  const me = await erin('POST', '/api/auth/signin', { json: { username: 'erin', password: 'erin-pass-123' } });
  const erinId = me.body?.user?.id;
  const bossId = (await boss('GET', '/api/auth/me')).body?.user?.id;

  const sse = await openSse(base, cookieOf(erin));
  const sseDave = await openSse(base, cookieOf(dave));
  await until(() => sse.events.some((e) => e.type === 'ready'));
  show('聊天：erin 打开实时连接（SSE，不缓冲）', sse.status === 200 && sse.headers.get('content-type')?.startsWith('text/event-stream') && sse.headers.get('x-accel-buffering') === 'no',
    `${sse.status} ${sse.headers.get('content-type')}`);

  // ---- 第二轮：「人」这一块 ----
  let r = await dave('GET', '/api/chat/conversations?section=people&limit=100');
  const erinRow = r.body?.items?.find((x) => x.peerUserId === erinId);
  show('聊天：「人」一块列出所有启用的其他用户（还没聊过的是虚拟单聊行）', r.status === 200 && erinRow?.virtual === true && erinRow?.hasMessages === false && erinRow?.id === null,
    `${r.body?.items?.length} 行；erin：virtual=${erinRow?.virtual} hasMessages=${erinRow?.hasMessages}`);

  const t1 = await dave('POST', `/api/chat/dm/${erinId}/messages`, { json: { clientId: cid(), kind: 'text', text: '晚上吃什么？' } });
  const dmId = t1.body?.message?.conversationId;
  const materialized = await until(() => sse.events.find((e) => e.type === 'conversation.update' && e.data?.conversation?.id === dmId && e.data?.conversation?.peerUserId));
  show('聊天：对虚拟单聊发第一条消息才建会话，对方收到 conversation.update（带 peerUserId）', t1.status === 201 && Boolean(dmId) && Boolean(materialized),
    `${t1.status} 会话 ${dmId}`);

  const form = new FormData();
  form.set('kind', 'image');
  form.set('file', new File([PNG], 'menu.png', { type: 'image/png' }));
  const up = await erin('POST', `/api/chat/conversations/${dmId}/files`, { form });
  const img = await erin('POST', `/api/chat/conversations/${dmId}/messages`, { json: { clientId: cid(), kind: 'image', fileId: up.body?.file?.id, replyTo: t1.body?.message?.id } });
  const got = await dave('GET', img.body?.message?.file?.url ?? '/x');
  const outsider = await boss('GET', img.body?.message?.file?.url ?? '/x');
  show('聊天：dave ↔ erin 互发文字和图片（引用回复；管理员取不到图片）', img.status === 201 && got.status === 200 && outsider.status === 404
    && img.body?.message?.replyTo?.snippet === '晚上吃什么？', `图片 ${img.status}，dave 取图 ${got.status}，管理员 ${outsider.status}`);

  r = await erin('PUT', `/api/chat/conversations/${dmId}/read`, { json: { seq: img.body?.message?.seq ?? 0 } });
  const status = (await dave('GET', `/api/chat/conversations/${dmId}/messages`)).body?.items?.find((m) => m.id === t1.body?.message?.id)?.status;
  show('聊天：erin 标已读后 dave 看到「已读」', r.body?.readSeq === 2 && status === 'read', `readSeq=${r.body?.readSeq} 状态=${status}`);

  const prof = await dave('GET', `/api/chat/users/${erinId}/profile`);
  r = await dave('POST', '/api/chat/conversations', { json: { type: 'group', userIds: [erinId, bossId], title: '晚饭小组' } });
  const g = r.body?.conversation;
  const gm = await erin('POST', `/api/chat/conversations/${g?.id}/messages`, { json: { clientId: cid(), kind: 'text', text: '火锅！' } });
  const prof2 = await dave('GET', `/api/chat/users/${erinId}/profile`);
  const dmStill = (await dave('GET', `/api/chat/conversations/${dmId}`)).body?.conversation;
  show('聊天：资料页 → 从单聊加人建新群（原单聊不变）并发言', prof.body?.dm?.conversationId === dmId && r.status === 201 && g?.memberCount === 3 && gm.status === 201
    && prof2.body?.commonGroups?.[0]?.id === g?.id && dmStill?.type === 'dm' && dmStill?.memberCount === 2, `群 ${r.status} 成员 ${g?.memberCount}，共同群 ${prof2.body?.commonGroups?.length}`);

  const voice = Buffer.alloc(6000, 7);
  Buffer.from([0x1a, 0x45, 0xdf, 0xa3]).copy(voice, 0);
  voice.write('webm', 20, 'latin1');
  const voiceMsg = async (who, conv, durationMs = 2400) => {
    const vf = new FormData();
    vf.set('kind', 'voice');
    vf.set('file', new File([voice], 'rec.webm', { type: 'audio/webm;codecs=opus' }));
    const vup = await who('POST', `/api/chat/conversations/${conv}/files`, { form: vf });
    return who('POST', `/api/chat/conversations/${conv}/messages`, { json: { clientId: cid(), kind: 'voice', fileId: vup.body?.file?.id, voice: { durationMs, waveform: [3, 40, 120, 60, 9] } } });
  };
  const vm = await voiceMsg(dave, dmId);
  const before = (await erin('GET', `/api/chat/conversations/${dmId}/messages`)).body?.items?.find((m) => m.id === vm.body?.message?.id)?.voice?.heard;
  const audio = await erin('GET', vm.body?.message?.voice?.url ?? '/x', { headers: { range: 'bytes=0-99' } });
  await erin('PUT', `/api/chat/conversations/${dmId}/messages/${vm.body?.message?.id}/heard`);
  const played = (await dave('GET', `/api/chat/conversations/${dmId}/messages`)).body?.items?.find((m) => m.id === vm.body?.message?.id)?.voice?.playedByPeer;
  show('聊天：语音条 → 对方 Range 播放、标已听，发送者看到「已播放」', vm.status === 201 && before === false && audio.status === 206 && played === true,
    `语音 ${vm.status} ${vm.body?.message?.voice?.mime}，播放 ${audio.status}，已听前 ${before}，已播放 ${played}`);

  // ---- 0.6.2：语音自动转文字（转写替身见 smoke.mjs）----
  const cfg = (await fetch(`${base}/api/config`).then((x) => x.json()).catch(() => null))?.chat;
  const vmId = vm.body?.message?.id;
  const sttUpd = await until(() => sse.events.find((e) => e.type === 'message.update' && e.data?.message?.id === vmId && e.data?.message?.transcript?.state === 'done'));
  const sttReq = stt.requests[0];
  const daveSees = (await dave('GET', `/api/chat/conversations/${dmId}/messages`)).body?.items?.find((m) => m.id === vmId)?.transcript;
  show('聊天（0.6.2）：语音入库后自动转文字——multipart（file / model / verbose_json）+ Bearer 调转写服务，完成后 SSE message.update 带 transcript，双方都看得到',
    cfg?.transcription === true && vm.body?.message?.transcript?.state === 'pending' && Boolean(sttUpd) && sttReq?.auth === true && sttReq?.path === '/v1/audio/transcriptions'
    && sttReq?.model === 'whisper-1' && sttReq?.format === 'verbose_json' && sttReq?.fileType === 'audio/webm' && sttReq?.fileLen === 6000
    && daveSees?.text === '听到了 6000 字节的语音' && daveSees?.lang === 'zh',
    `发出时 ${vm.body?.message?.transcript?.state}；替身收到 ${JSON.stringify(sttReq)}；结果 ${JSON.stringify(daveSees)}`);

  stt.mode = 'deny';
  const fm = await voiceMsg(dave, dmId);
  const fmId = fm.body?.message?.id;
  const failedEv = await until(() => sse.events.find((e) => e.type === 'message.update' && e.data?.message?.id === fmId && e.data?.message?.transcript?.state === 'failed'));
  const outsiderRetry = await boss('POST', `/api/chat/messages/${fmId}/transcribe`);
  stt.mode = 'ok';
  const retry = await erin('POST', `/api/chat/messages/${fmId}/transcribe`);
  const retried = await until(() => sse.events.find((e) => e.type === 'message.update' && e.data?.message?.id === fmId && e.data?.message?.transcript?.state === 'done'));
  show('聊天（0.6.2）：转写服务拒绝（401）→ failed（stt_auth，不重试）；外人手动重试 404；成员手动重试 202 → 完成',
    failedEv?.data?.message?.transcript?.reason === 'stt_auth' && failedEv?.data?.message?.can?.transcribe === true && outsiderRetry.status === 404
    && retry.status === 202 && retry.body?.queued === true && Boolean(retried),
    `失败 ${failedEv?.data?.message?.transcript?.reason}；外人 ${outsiderRetry.status}；重试 ${retry.status} → ${retried?.data?.message?.transcript?.state}`);

  const nBefore = stt.requests.length;
  const lm = await voiceMsg(dave, dmId, 45_000);
  await sleep(300);
  show('聊天（0.6.2）：超过 NWEB_STT_MAX_SECONDS（冒烟设 30 秒）的语音不自动转（skipped / too_long），不调转写服务',
    lm.status === 201 && lm.body?.message?.transcript?.state === 'skipped' && lm.body?.message?.transcript?.reason === 'too_long' && stt.requests.length === nBefore,
    `${lm.status} ${JSON.stringify(lm.body?.message?.transcript)}；请求数 ${nBefore} → ${stt.requests.length}`);

  // ---- 「Agent」这一块：多个助手会话、自动标题、使用权限 ----
  const a1 = (await erin('POST', '/api/chat/conversations', { json: { type: 'assistant' } })).body?.conversation;
  const a2 = (await erin('POST', '/api/chat/conversations', { json: { type: 'assistant', title: '菜谱' } })).body?.conversation;
  const ask = await erin('POST', `/api/chat/conversations/${a1?.id}/messages`, { json: { clientId: cid(), kind: 'text', text: '你好 sora，帮我规划一下周末去京都的行程' } });
  const agents = await erin('GET', '/api/chat/conversations?section=agents');
  const types = agents.body?.items?.map((c) => c.type);
  const a1Row = agents.body?.items?.find((c) => c.id === a1?.id);
  const chatMe = (await erin('GET', '/api/chat/me')).body?.assistant;
  show('聊天：「Agent」一块（通知固定最前 + 多个助手会话），首条消息自动生成标题；助手离线时消息照常保存', ask.status === 201 && types?.[0] === 'notify' && types?.filter((t) => t === 'assistant').length === 2
    && a1Row?.title === '你好 sora，帮我规划一下周末去京都的行程' && a2?.title === '菜谱' && chatMe?.mode === 'channel' && chatMe?.online === false,
    `${JSON.stringify(types)}；标题「${a1Row?.title}」；online=${chatMe?.online}`);

  await boss('PUT', '/api/admin/chat/assistant', { json: { allow: 'admins' } });
  const forbidden = await erin('POST', `/api/chat/conversations/${a1?.id}/messages`, { json: { clientId: cid(), kind: 'text', text: 'x' } });
  const restore = await boss('PUT', '/api/admin/chat/assistant', { json: { allow: 'all' } });
  show('聊天：助手使用权限（默认 all；改成 admins 后普通用户 403 assistant_forbidden；改回 all）', forbidden.body?.error?.code === 'assistant_forbidden' && restore.body?.allow === 'all',
    `${forbidden.body?.error?.code} → ${restore.body?.allow}`);

  // 通知卡片：入站接口发 → erin 回复（之后由适配器回话）
  r = await fetch(`${base}/api/chat/notify`, {
    method: 'POST', headers: { authorization: `Bearer ${notifyToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ to: [erinId], clientId: cid(), card: { source: 'backup', title: '备份完成', body: '昨晚 3:00 的备份成功', action: { label: '查看', url: '/settings/' } } }),
  });
  const nb = await r.json().catch(() => null);
  const bad = await fetch(`${base}/api/chat/notify`, { method: 'POST', headers: { authorization: 'Bearer wrong-token-xxxxxxxxxx', 'content-type': 'application/json' }, body: '{}' });
  const card = (await erin('GET', '/api/chat/conversations/notify/messages')).body?.items?.find((m) => m.kind === 'card');
  const reply = await erin('POST', '/api/chat/conversations/notify/messages', { json: { clientId: cid(), kind: 'text', text: '收到', replyTo: card?.id } });
  show('聊天：同机服务用令牌发通知卡片（错令牌 401），erin 在通知会话里回复', r.status === 201 && nb?.delivered === 1 && bad.status === 401 && reply.status === 201,
    `入站 ${r.status} delivered=${nb?.delivered}，错令牌 ${bad.status}，回复 ${reply.status}`);

  // 再给助手发一张图、一段语音（助手还不在线：排队）
  const af = new FormData();
  af.set('kind', 'image');
  af.set('file', new File([PNG], 'photo.png', { type: 'image/png' }));
  const aup = await erin('POST', `/api/chat/conversations/${a2?.id}/files`, { form: af });
  await erin('POST', `/api/chat/conversations/${a2?.id}/messages`, { json: { clientId: cid(), kind: 'image', fileId: aup.body?.file?.id } });
  await voiceMsg(erin, a2?.id, 1800);

  const agentApi = (path) => fetch(`${base}/api/agent${path}`, { headers: { authorization: `Bearer ${agentToken}` } });
  const noTok = await fetch(`${base}/api/agent/me`);
  const meAgent = await (await agentApi('/me')).json();
  show('聊天：Agent 通道鉴权（不带令牌 401）；/api/agent/me 给出 bot 与上限；4 条更新在排队', noTok.status === 401 && meAgent?.bot?.id === 'sora' && meAgent?.pendingUpdates >= 4,
    `无令牌 ${noTok.status}；bot=${meAgent?.bot?.id} 待取 ${meAgent?.pendingUpdates}`);

  // 0.6.9：一次轮询标记在线，然后排队显式元数据请求，由下面的真实适配器子进程处理。
  await agentApi('/updates?timeout=0');
  const metaReq = await erin('POST', `/api/chat/conversations/${a1?.id}/suggest`, { json: { fields: ['title', 'icon'] } });
  const metaDuplicate = await erin('POST', `/api/chat/conversations/${a1?.id}/suggest`, { json: { fields: ['title'] } });
  show('聊天（0.6.9）：显式生成请求 202，同会话去重', metaReq.status === 202 && metaReq.body?.requestId === metaDuplicate.body?.requestId, `生成 ${metaReq.status}，去重 ${metaDuplicate.status}`);

  // 参考适配器：子进程，处理完 4 条消息（助手文字、通知回复、图片、语音）后退出
  const out = [];
  const adapter = spawn(process.execPath, ['--no-warnings', join(root, 'scripts', 'agent-echo-client.mjs'), '--exit-after', '4', '--timeout', '5'], {
    env: { PATH: process.env.PATH, NWEB_URL: base, NWEB_AGENT_TOKEN: agentToken }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  adapter.stdout.on('data', (d) => out.push(...String(d).trim().split('\n')));
  adapter.stderr.on('data', (d) => out.push(...String(d).trim().split('\n')));
  const exit = await Promise.race([new Promise((res) => adapter.once('exit', res)), sleep(30_000).then(() => 'timeout')]);
  if (exit === 'timeout') adapter.kill();
  const list = async (conv) => (await erin('GET', `/api/chat/conversations/${conv}/messages`)).body?.items ?? [];
  const textReply = (await list(a1?.id)).find((m) => m.sender?.type === 'assistant');
  const userAsk = (await list(a1?.id)).find((m) => m.id === ask.body?.message?.id);
  const notifyReply = (await list('notify')).find((m) => m.sender?.type === 'assistant');
  const a2msgs = await list(a2?.id);
  const imgReply = a2msgs.find((m) => m.sender?.type === 'assistant' && m.kind === 'text');
  const voiceReply = a2msgs.find((m) => m.sender?.type === 'assistant' && m.kind === 'voice');
  show('聊天：参考适配器经 Agent 通道往返——文字（先发后编辑成全文）、通知回复（带卡片）、图片尺寸、语音 + 转写；用户消息显示「已读」', exit === 0
    && textReply?.text === `echo: ${ask.body?.message?.text}` && textReply?.editCount === 1 && userAsk?.status === 'read'
    && notifyReply?.text === 'echo: 收到 (re: 备份完成)' && imgReply?.text === 'image 1×1, 70 bytes' && voiceReply?.transcript?.text?.startsWith('echo: voice 1.8s'),
    `退出码 ${exit}；文字 ${JSON.stringify(textReply?.text?.slice(0, 20))}…（改 ${textReply?.editCount} 次，已读 ${userAsk?.status}）；通知 ${JSON.stringify(notifyReply?.text)}；图片 ${JSON.stringify(imgReply?.text)}；语音 ${voiceReply?.voice?.mime} ${JSON.stringify(voiceReply?.transcript?.text)}`);
  if (exit !== 0) console.log(out.join('\n'));
  const metaView = (await erin('GET', `/api/chat/conversations/${a1?.id}`)).body?.conversation;
  const metaAuto = (await erin('GET', `/api/chat/conversations/${a2?.id}`)).body?.conversation;
  const metaDone = await until(() => sse.events.find((e) => e.type === 'conversation.suggest' && e.data?.requestId === metaReq.body?.requestId));
  show('聊天（0.6.9）：参考适配器显式生成标题和图标，SSE done；自动设置不覆盖用户标题', exit === 0
    && metaView?.title === '回声会话' && metaView?.titleSource === 'agent' && metaView?.icon?.name === 'calendar' && metaView?.iconSource === 'agent'
    && metaAuto?.title === '菜谱' && metaAuto?.titleSource === 'user' && metaAuto?.icon?.name === 'calendar' && metaDone?.data?.status === 'done',
    `显式 ${metaView?.titleSource}/${metaView?.iconSource}，自动 ${metaAuto?.titleSource}/${metaAuto?.iconSource}，事件 ${metaDone?.data?.status}`);
  // 0.5.0：适配器用 after + 显式确认（POST /updates/ack）——处理过的消息更新不再排队；回语音不给 durationSec（服务端从 WAV 头解析 0.6 秒）；
  // bot 能读助手会话的历史（GET /api/agent/conversations/:id/messages）。
  const left = await (await agentApi('/updates?timeout=0&after=0')).json();
  const hist = await (await agentApi(`/conversations/${a1?.id}/messages`)).json();
  show('聊天（0.5.0）：参考适配器显式确认后队列里没有已处理的消息；语音时长由服务端解析；bot 读得到助手会话历史（带发送者）', exit === 0
    && !left.updates?.some((u) => u.type === 'message') && voiceReply?.voice?.durationMs === 600
    && hist.messages?.some((m) => m.sender?.type === 'user' && m.text === ask.body?.message?.text) && hist.messages?.some((m) => m.sender?.type === 'assistant'),
    `剩 ${left.updates?.length} 条（${left.updates?.map((u) => u.type).join(',')}）；语音 ${voiceReply?.voice?.durationMs} ms；历史 ${hist.messages?.length} 条`);

  await dave('POST', `/api/chat/conversations/${dmId}/typing`);
  const want = ['ready', 'message.new', 'message.update', 'unread', 'read', 'conversation.update', 'voice.heard', 'typing', 'assistant.status'];
  await until(() => want.every((t) => sse.events.some((e) => e.type === t)));
  const typesSeen = new Set(sse.events.map((e) => e.type));
  const ids = sse.events.filter((e) => e.id).map((e) => Number(e.id.split('.')[1]));
  const ordered = ids.every((x, i) => i === 0 || x > ids[i - 1]);
  const assistantTyping = sse.events.some((e) => e.type === 'typing' && e.data?.sender?.type === 'assistant');
  show('聊天：erin 的 SSE 收到全部事件（新消息、编辑、未读、已读、会话变化、已听、正在输入（含助手）、助手状态），id 递增', want.every((t) => typesSeen.has(t)) && assistantTyping && ordered
    && sseDave.events.some((e) => e.type === 'read'), `类型 ${[...typesSeen].join(',')}；id 递增 ${ordered}`);

  // ---- 0.6.5：消息效果（05 §24）----
  const fx1 = await dave('POST', `/api/chat/conversations/${dmId}/messages`, { json: { clientId: cid(), kind: 'text', text: '生日快乐 🎉', effect: { kind: 'screen', name: 'confetti' } } });
  const fx2 = await dave('POST', `/api/chat/conversations/${dmId}/messages`, { json: { clientId: cid(), kind: 'text', text: '礼物在冰箱里', effect: { kind: 'bubble', name: 'invisible' } } });
  const fxSeen = (await erin('GET', `/api/chat/conversations/${dmId}/messages`)).body?.items?.filter((m) => m.effect).map((m) => `${m.effect.kind}:${m.effect.name}`);
  const fxRow = (await erin('GET', '/api/chat/conversations?section=people&limit=100')).body?.items?.find((c) => c.id === dmId)?.lastMessage;
  const fxBad = await dave('POST', `/api/chat/conversations/${dmId}/messages`, { json: { clientId: cid(), kind: 'text', text: 'x', effect: { kind: 'bubble', name: 'shake' } } });
  const fxForm = new FormData();
  fxForm.set('kind', 'image');
  fxForm.set('file', new File([PNG], 'fx.png', { type: 'image/png' }));
  const fxUp = await dave('POST', `/api/chat/conversations/${dmId}/files`, { form: fxForm });
  const fxImg = await dave('POST', `/api/chat/conversations/${dmId}/messages`, { json: { clientId: cid(), kind: 'image', fileId: fxUp.body?.file?.id, effect: { kind: 'screen', name: 'lasers' } } });
  show('聊天（0.6.5）：消息效果——文字带全屏 / 气泡效果原样返回；隐形墨水的会话摘要不给原文（preview 标记）；不认识的 400 bad_effect；图片带全屏效果 400 effect_not_allowed',
    fx1.status === 201 && fx1.body?.message?.effect?.name === 'confetti' && fx2.status === 201 && JSON.stringify(fxSeen?.slice(-2)) === '["screen:confetti","bubble:invisible"]'
    && fxRow?.snippet === null && fxRow?.preview?.kind === 'effect' && fxRow?.preview?.name === 'invisible' && !JSON.stringify(fxRow).includes('冰箱')
    && fxBad.body?.error?.code === 'bad_effect' && fxImg.body?.error?.code === 'effect_not_allowed',
    `效果 ${JSON.stringify(fxSeen?.slice(-2))}；摘要 snippet=${fxRow?.snippet} preview=${JSON.stringify(fxRow?.preview)}；${fxBad.body?.error?.code}；${fxImg.body?.error?.code}`);

  const fxRecall = await dave('DELETE', `/api/chat/conversations/${dmId}/messages/${fx2.body?.message?.id}?for=all`);
  const fxGone = (await erin('GET', `/api/chat/conversations/${dmId}/messages`)).body?.items?.find((m) => m.id === fx2.body?.message?.id);
  const fxOff = await erin('PUT', '/api/settings', { json: { 'chat.effects': false } });
  const fxOn = await erin('PUT', '/api/settings', { json: { 'chat.effects': true } });
  show('聊天（0.6.5）：撤回后 effect 为 null；用户设置 chat.effects 可关可开（只存开关）', fxRecall.status === 200 && fxGone?.recalled === true && fxGone?.effect === null
    && fxOff.body?.settings?.['chat.effects'] === false && fxOn.body?.settings?.['chat.effects'] === true, `撤回 ${fxRecall.status} effect=${fxGone?.effect}；设置 ${fxOff.body?.settings?.['chat.effects']} → ${fxOn.body?.settings?.['chat.effects']}`);

  const agentPost = (path, body) => fetch(`${base}/api/agent${path}`, { method: 'POST', headers: { authorization: `Bearer ${agentToken}`, 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(async (x) => ({ status: x.status, body: await x.json().catch(() => null) }));
  const maxId = Math.max(0, ...((await (await agentApi('/updates?timeout=0&after=0')).json()).updates ?? []).map((u) => u.update_id));
  const fxAsk = await erin('POST', `/api/chat/conversations/${a1?.id}/messages`, { json: { clientId: cid(), kind: 'text', text: '我考上了！', effect: { kind: 'bubble', name: 'slam' } } });
  const fxUpd = ((await (await agentApi(`/updates?timeout=0&after=${maxId}`)).json()).updates ?? []).find((u) => u.type === 'message' && u.message?.id === fxAsk.body?.message?.id);
  const fxBot = await agentPost('/messages', { conversationId: a1?.id, type: 'text', text: '恭喜！', clientId: cid(), effect: { kind: 'screen', name: 'celebration' } });
  const fxBotBad = await agentPost('/messages', { conversationId: a1?.id, type: 'text', text: 'x', clientId: cid(), effect: { kind: 'screen', name: 'nope' } });
  const fxBotSeen = (await erin('GET', `/api/chat/conversations/${a1?.id}/messages`)).body?.items?.find((m) => m.id === fxBot.body?.message?.id)?.effect;
  show('聊天（0.6.5）：Agent 通道往返——发给助手的消息更新带 effect；bot 发消息带 effect（同样校验），用户端原样看到',
    fxUpd?.message?.effect?.name === 'slam' && fxBot.status === 201 && fxBotSeen?.name === 'celebration' && fxBotBad.body?.error?.code === 'bad_effect',
    `更新 ${JSON.stringify(fxUpd?.message?.effect)}；bot ${fxBot.status} → ${JSON.stringify(fxBotSeen)}；坏值 ${fxBotBad.body?.error?.code}`);

  // ---- 0.6.5：实时定位共享（05 §25）----
  const HERE = { latitude: 34.702512, longitude: 135.495951, accuracy: 15 };
  const THERE = { latitude: 34.687315, longitude: 135.525894, accuracy: 25 };
  const LL = `/api/chat/conversations/${dmId}/live-location`;
  const llCfg = (await fetch(`${base}/api/config`).then((x) => x.json()).catch(() => null))?.chat;
  const llStart = await dave('POST', LL, { json: { location: HERE } });
  const llStartEv = await until(() => sse.events.find((e) => e.type === 'share.start' && e.data?.conversationId === dmId));
  const llLocked = await erin('GET', LL);
  const llConv = (await erin('GET', `/api/chat/conversations/${dmId}`)).body?.conversation?.liveLocation;
  const llOutsider = await boss('GET', LL);
  show('聊天（0.6.5）：实时定位共享——dave 点开即开始（201）；erin 没在共享：列表只有名单（locked、无坐标），SSE 的 share.start 不含坐标；会话带 {count, mine}；管理员 404；/api/config 有瓦片模板',
    llCfg?.liveLocation === true && Boolean(llCfg?.liveLocationMap?.tiles?.url) && llStart.status === 201 && llStartEv?.data?.share?.location === null
    && llLocked.body?.locked === true && llLocked.body?.count === 1 && llLocked.body?.items?.[0]?.location === null && llConv?.count === 1 && llConv?.mine === false && llOutsider.status === 404,
    `开始 ${llStart.status}；erin locked=${llLocked.body?.locked} count=${llLocked.body?.count}；会话 ${JSON.stringify(llConv)}；管理员 ${llOutsider.status}；瓦片 ${llCfg?.liveLocationMap?.tiles?.url}`);

  const llErin = await erin('POST', LL, { json: {} });
  const llOpen = await erin('GET', LL);
  await sleep(3100);
  const llRep = await dave('PUT', `${LL}/me`, { json: THERE });
  const llFast = await dave('PUT', `${LL}/me`, { json: THERE });
  const llUpd = await until(() => sse.events.find((e) => e.type === 'share.update' && e.data?.share?.location?.latitude === THERE.latitude));
  show('聊天（0.6.5）：erin 也开始共享后立即看到 dave 的位置；dave 上报 → erin 收到 share.update（带坐标）；3 秒内再报 429',
    llErin.status === 201 && llOpen.body?.locked === false && llOpen.body?.items?.find((x) => x.user?.id !== erinId)?.location?.latitude === HERE.latitude
    && llRep.status === 200 && llFast.status === 429 && Boolean(llUpd),
    `erin ${llErin.status} locked=${llOpen.body?.locked}；上报 ${llRep.status}，过快 ${llFast.status}；share.update ${Boolean(llUpd)}`);

  const llStop = await erin('DELETE', `${LL}/me`);
  await sleep(3100);
  const nUpd = sse.events.filter((e) => e.type === 'share.update').length;
  await dave('PUT', `${LL}/me`, { json: {} });
  await sleep(200);
  const llAfter = await erin('GET', LL);
  await dave('DELETE', `${LL}/me`);
  const llSys = (await erin('GET', `/api/chat/conversations/${dmId}/messages`)).body?.items?.filter((m) => m.kind === 'system' && m.system?.code?.startsWith('live_location')).map((m) => m.system.code);
  const llNone = await erin('GET', LL);
  show('聊天（0.6.5）：erin 停止后不再收到 dave 的位置、列表又锁上；两人都停止后没有进行中的共享；系统消息只记开始 / 结束（不含坐标）',
    llStop.body?.ended === true && sse.events.filter((e) => e.type === 'share.update').length === nUpd && llAfter.body?.locked === true && llAfter.body?.items?.[0]?.location === null
    && llNone.body?.count === 0 && JSON.stringify(llSys) === '["live_location_started","live_location_started","live_location_ended","live_location_ended"]',
    `停止 ${JSON.stringify(llStop.body)}；之后 locked=${llAfter.body?.locked}；系统消息 ${JSON.stringify(llSys)}；剩 ${llNone.body?.count}`);

  const llOff = await boss('PUT', '/api/admin/instance/nweb', { json: { chatLiveLocation: false } });
  const ll404 = await dave('POST', LL, { json: {} });
  const llCfgOff = (await fetch(`${base}/api/config`).then((x) => x.json()).catch(() => null))?.chat;
  const llOnAgain = await boss('PUT', '/api/admin/instance/nweb', { json: { chatLiveLocation: true } });
  show('聊天（0.6.5）：实例设置关掉实时定位共享 → 接口 404、/api/config.chat.liveLocation=false；再打开', llOff.status === 200 && ll404.status === 404 && llCfgOff?.liveLocation === false
    && llCfgOff?.liveLocationMap === null && llOnAgain.status === 200, `关 ${llOff.status} → ${ll404.status}；config ${llCfgOff?.liveLocation}`);

  // 删除助手会话 = 真删
  const del = await erin('DELETE', `/api/chat/conversations/${a2?.id}`);
  const gone = await erin('GET', `/api/chat/conversations/${a2?.id}/messages`);
  show('聊天：删除助手会话 = 真删（之后 404）', del.body?.purged === true && gone.status === 404, `${JSON.stringify(del.body)} → ${gone.status}`);
  sse.close();
  sseDave.close();
}
