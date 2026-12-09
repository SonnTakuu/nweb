// 冒烟（0.6.12，由 scripts/smoke.mjs 最后调用）：Immich 作照片来源 + 0.6.11 的「动态里按引用附图库照片」接在一起（docs/19-后端合并-0.6.12.md）。
// Immich 替身（test/unit/immich-double.mjs）和 Emby 替身一样监听在本机的非回环地址上（NWeb 进程用的是默认地址守卫）。
// 放在最后：它把照片来源切到 Immich，之后不再有依赖 Emby 照片库的步骤。

import { startImmichDouble } from '../test/unit/immich-double.mjs';

export async function immichSmoke({ boss, carol, show, lan, logs }) {
  const im = await startImmichDouble({ host: lan });
  try {
    const pw = 'immich-carol-smoke-pw';
    const carolIm = im.addUser({ email: 'carol@smoke.test', password: pw, name: 'Carol' });
    const photo = im.addAsset(carolIm, { fileCreatedAt: '2026-11-12T02:00:00.000Z' });

    let r = await boss('PUT', '/api/admin/media/immich', { json: { url: im.url } });
    const r2 = await boss('PUT', '/api/admin/media/photos', { json: { source: 'immich' } });
    show('0.6.12：管理员连上 Immich（替身 3.4.1）并把照片来源切到 Immich', r.status === 200 && r2.status === 200, `${r.status} / ${r2.status} ${r2.body?.error?.code ?? ''}`);

    r = await carol('PUT', '/api/immich/binding', { json: { email: 'carol@smoke.test', password: pw } });
    const cfg = await carol('GET', '/api/media/config');
    show('0.6.12：成员用邮箱密码绑定自己的 Immich；/api/media/config 的照片来源是 immich、可以看', r.status === 200 && cfg.body?.photos?.source === 'immich' && cfg.body.photos.enabled === true,
      `${r.status} source=${cfg.body?.photos?.source} enabled=${cfg.body?.photos?.enabled}`);

    const f = new FormData();
    f.append('visibility', 'workspace');
    f.append('content', 'Immich 的照片');
    f.append('libraryMedia', JSON.stringify([{ source: 'library', id: photo.id, type: 'photo' }]));
    r = await carol('POST', '/api/posts', { form: f });
    const post = r.body?.post;
    const ref = post?.libraryMedia?.[0];
    show('0.6.12：动态按引用附 Immich 照片（没写 provider = 现在的照片来源）；发出时评分写成 5；响应里没有 Immich 地址',
      r.status === 201 && ref?.provider === 'immich' && im.state.assets.get(photo.id).exif.rating === 5 && !JSON.stringify(r.body).includes(im.url),
      `${r.status} provider=${ref?.provider} rating=${im.state.assets.get(photo.id).exif.rating}`);

    const th = ref ? await boss('GET', ref.thumbUrl) : { status: 0, bytes: Buffer.alloc(0) };
    show('0.6.12：没绑定 Immich 的管理员经动态看到这张照片（后端用发帖人的绑定代取，给预览图）', th.status === 200 && th.bytes.toString() === `preview:${photo.id}`, `${th.status} ${th.bytes.length} 字节`);

    const del = post ? await carol('DELETE', `/api/posts/${post.id}`) : { status: 0 };
    const after = ref ? await boss('GET', ref.thumbUrl) : { status: 0 };
    show('0.6.12：删动态后引用取不到（404）；评分 5 不撤', del.status === 200 && after.status === 404 && im.state.assets.get(photo.id).exif.rating === 5, `${del.status} → ${after.status}`);

    // 0.6.16（BI2）：搜索、相册、批量归档；移入回收站默认关
    const found = await carol('POST', '/api/photos/search', { json: { filters: { kind: 'photo' }, limit: 50 } });
    show('0.6.16：照片纯筛选搜索（只按种类）能找到自己的照片', found.status === 200 && found.body?.items?.some((x) => x.id === photo.id), `${found.status} ${found.body?.items?.length} 张`);
    const alb = await carol('POST', '/api/photos/albums', { json: { name: '冒烟相册', ids: [photo.id] } });
    const mine = await carol('GET', '/api/photos/albums?scope=mine');
    show('0.6.16：建相册并放进一张；「我的相册」里有它', alb.status === 201 && alb.body?.count === 1 && mine.body?.items?.some((a) => a.id === alb.body?.id),
      `${alb.status} count=${alb.body?.count}；列表 ${mine.body?.items?.length} 个`);
    const arch = await carol('PUT', '/api/photos/batch', { json: { ids: [photo.id], archived: true } });
    const trashOff = await carol('DELETE', '/api/photos', { json: { ids: [photo.id] } });
    // T-386：软删除（进回收站、可找回）不再受管理员 allowTrash 管；已归档的照片删除也是 200 并进回收站
    show('0.6.16/T-386：批量归档自己的照片；没开 allowTrash 时删除也是进回收站（200、isTrashed）', arch.status === 200 && arch.body?.updated?.includes(photo.id) && trashOff.status === 200 && im.state.assets.get(photo.id).isTrashed === true,
      `归档 ${arch.status}；删除 ${trashOff.status} ${trashOff.body?.error?.code ?? ''}`);

    const leaked = logs.filter((l) => [...im.state.secrets].some((s) => l.includes(s)) || l.includes(im.url));
    show('0.6.12：服务日志里没有 Immich 的密码、登录令牌、API Key 和地址', leaked.length === 0, `${logs.length} 行日志`);
  } finally {
    await im.close();
  }
}
