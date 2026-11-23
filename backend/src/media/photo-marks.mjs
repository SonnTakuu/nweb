// 照片的「收藏 / 已读 / 受保护」到底记在哪里——唯一的一处（13-Immich接入-架构与接口约定.md §2.3、12 §12 冲突 1）。
// 路由、时间线、套图都只调这里选出来的方案，不自己判断；换方案 = 改实例设置 media.photos.readState，不动别的代码。
//
// 两个方案（Owner 还没有回答要哪一个；默认 local）：
//   local   设计默认：收藏 = Immich 的心形（isFavorite，和 Immich App 互通，只有主人能点）；
//           已读 = NWeb 自己的表 nweb_media_state，每人一份，对伙伴的照片也能记；评分 5 = 留着别清（受保护）。
//   rating  产品决定 的旧方案：评分 3 = 已读、评分 5 = 收藏（也就等于受保护）。评分是照片自己的属性：
//           全家共用一份，只有主人能改（别人的照片标不了已读也收藏不了），在 Immich App 里会看到 3 星 / 5 星。
//           v3 起评分不能写 0，「未读」写成空（null）。
// 两个方案共同的规则（产品决定）：发进动态的照片评分写成 5；套图的随机 / 惊喜未读部分排除收藏、评分 5、保护名单。
//
// 条目 it 是适配器给的中性条目（immich.mjs normAsset）：it.user.fav = Immich 的心形，it.rating = 评分（null 或 1–5；旧 -1 读回为 null）。

export const PHOTO_MARK_SCHEMES = Object.freeze(['local', 'rating']);
export const DEFAULT_PHOTO_MARK_SCHEME = 'local';
export const PROTECTED_RATING = 5;   // 评分 5 = 受保护（两个方案都是）
export const READ_RATING = 3;        // rating 方案：评分 3 = 已读

const local = Object.freeze({
  name: 'local',
  // 时间线的一桶里没有评分；这个方案画网格不需要评分。
  gridNeedsRatings: false,
  favOf: (it) => it.user?.fav === true,
  // 已读：查本地表。reads = Map(id → bool)（调用方先批量查好）。
  readOf: (it, reads) => reads.get(it.id) === true,
  usesLocalReads: true,
  // 改收藏 / 已读要做什么：{ patch } = 要写给 Immich 的；{ local } = 要写本地表的；ownerOnly = 只有主人能做。
  favPlan: (it, fav) => ({ ownerOnly: true, patch: { isFavorite: fav } }),
  readPlan: (it, read) => ({ ownerOnly: false, local: read }),
  // 网格里一行（没有评分）的收藏。
  gridFav: (row) => row.fav === true,
  // 套图：「收藏」那一档怎么向来源要；「未读」那一档的来源条件。
  sampleFav: () => ({ favorite: true }),
  sampleNotFav: () => ({ favorite: false }),
});

const rating = Object.freeze({
  name: 'rating',
  gridNeedsRatings: true,
  favOf: (it) => it.rating === PROTECTED_RATING,
  readOf: (it) => Number.isInteger(it.rating) && it.rating >= READ_RATING,
  usesLocalReads: false,
  // 收藏 = 5；取消收藏回到 3（看过了才会收藏，所以仍算已读）。
  favPlan: (it, fav) => ({ ownerOnly: true, patch: fav ? { rating: PROTECTED_RATING } : (it.rating === PROTECTED_RATING ? { rating: READ_RATING } : null) }),
  // 已读 = 至少 3（已经是 3–5 的不动，绝不把 5 降下来）；未读 = 把 3、4 清成空（5 是收藏，不动）。
  readPlan: (it, read) => {
    const r = Number.isInteger(it.rating) ? it.rating : null;
    if (read) return { ownerOnly: true, patch: r !== null && r >= READ_RATING ? null : { rating: READ_RATING } };
    return { ownerOnly: true, patch: r !== null && r >= READ_RATING && r < PROTECTED_RATING ? { rating: null } : null };
  },
  gridFav: (row) => row.rating === PROTECTED_RATING,
  // Immich 的评分筛选只有「等于」：收藏档要评分 5；「非收藏」没法让服务器筛，全抽回来本地滤。
  sampleFav: () => ({ rating: PROTECTED_RATING }),
  sampleNotFav: () => ({}),
});

const SCHEMES = { local, rating };

export function photoMarkScheme(name) {
  return SCHEMES[name] ?? SCHEMES[DEFAULT_PHOTO_MARK_SCHEME];
}

// 受保护 = 评分 5，或在保护名单上（protectedIds：Set）。两个方案相同。
export const isProtected = (it, protectedIds) => it.rating === PROTECTED_RATING || protectedIds?.has(it.id) === true;

// 发进动态时要不要写评分：已经是 5 的不动；其余（空、-1、1–4）都写成 5（13 §4.2 第 3 条，只升不降）。
export const needsPostRating = (it) => it.rating !== PROTECTED_RATING;
