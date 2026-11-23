// 权限规则集中在这里（02 规格 §1「可见性规则 V」「作者或管理员」，按 NWeb 的安全做法收紧，见 04 说明文档）。
//
// viewer：null（未登录）或 { userId, isAdmin }。memo：库里的一行（creator_id、visibility、row_status）。
//
// 看（详情、附件、收藏、列表）：
//   - 未登录：只能看 PUBLIC 且 NORMAL 的；
//   - 作者：自己的全部（含归档、含 PRIVATE）；
//   - 其他登录用户：PROTECTED / PUBLIC 且 NORMAL 的；
//   - 管理员：在「其他登录用户」之外，还能看别人已归档的 PROTECTED / PUBLIC（便于管理）；**看不到别人的 PRIVATE**。
// 作者可改可见范围；参与者的正文与媒体编辑授权统一在 store/coedit.mjs 判断。
// 置顶、归档 / 恢复：作者；管理员对自己看得到的动态也可以。
// 删除：作者；管理员可以删任何人的（包括看不到内容的 PRIVATE，按 ID 删）。

// 隔离账号（示例账号）：只收不放，两个方向都隔开。隔离账号只看得到隔离账号的东西，其他人（含管理员）看不到隔离账号的东西。
// viewer.isoIds：隔离账号 id 的集合，由鉴权层（routes/auth.mjs resolveViewer）在每个请求里带上；没带（单测手工构造的 viewer、匿名）按「没有隔离账号」处理，
// 匿名一侧另靠 SQL 条件和「隔离账号不能发 public」两道关兜住。
export const sameSide = (viewer, otherId) => {
  const iso = viewer?.isoIds;
  return !iso || iso.has(viewer.userId) === iso.has(otherId);
};
const ISO_COUNT = 'SELECT count(*) FROM nweb_isolated_user WHERE user_id';
// SQL 版：viewer 与 ownerExpr（用户 id 的列或表达式）在同一侧。
export function sameSideSql(viewer, ownerExpr) {
  if (!viewer) return { sql: `${ownerExpr} NOT IN (SELECT user_id FROM nweb_isolated_user)`, args: [] };
  return { sql: `((${ISO_COUNT} = ?) = (${ISO_COUNT} = ${ownerExpr}))`, args: [viewer.userId] };
}

export function canView(m, viewer) {
  if (!m) return false;
  if (viewer && !sameSide(viewer, m.creator_id)) return false;
  if (!viewer) return m.visibility === 'PUBLIC' && m.row_status === 'NORMAL';
  if (m.creator_id === viewer.userId) return true;
  if (m.visibility === 'PRIVATE') return false;
  return m.row_status === 'NORMAL' || viewer.isAdmin === true;
}

export const canEdit = (m, viewer) => Boolean(viewer && m && m.creator_id === viewer.userId);
export const canEditAll = canEdit;

export const canPinOrArchive = (m, viewer) => Boolean(viewer && m && (m.creator_id === viewer.userId || (viewer.isAdmin && canView(m, viewer))));
export const canDelete = (m, viewer) => Boolean(viewer && m && (m.creator_id === viewer.userId || viewer.isAdmin));

// 同一条规则的 SQL 版（列表用）。alias 是 memo 表的别名（默认 m）。返回 { sql, args }。
export function viewSql(viewer, alias = 'm') {
  const a = alias;
  const side = sameSideSql(viewer, `${a}.creator_id`);
  if (!viewer) return { sql: `(${a}.visibility = 'PUBLIC' AND ${a}.row_status = 'NORMAL' AND ${side.sql})`, args: [] };
  return {
    sql: `((${a}.creator_id = ? OR (${a}.visibility IN ('PROTECTED','PUBLIC') AND (${a}.row_status = 'NORMAL' OR ? = 1))) AND ${side.sql})`,
    args: [viewer.userId, viewer.isAdmin ? 1 : 0, ...side.args],
  };
}

// ---- 评论（第二批）----
// 评论本身是一条 memo，经 memo_relation(type='COMMENT') 挂在所属动态上（0.26.2 的存法）。
// 看评论 = 看得到所属动态 **并且** 按同一条规则看得到评论这一行（NWeb 新发的评论可见范围跟着动态走，两者一致；
// 迁移来的旧评论可能有自己的可见范围，比如别人在公开动态下发的 private 评论只有评论者自己看得到，照 0.26.2 的过滤）。
// parent 为 null 表示这条 memo 不是评论。
export function canViewMemo(m, parent, viewer) {
  if (!canView(m, viewer)) return false;
  return parent ? canView(parent, viewer) : true;
}

// 发评论：看得到动态、动态没归档、动态本身不是评论（只有一层）。
export const canComment = (post, viewer) => Boolean(viewer && post && canView(post, viewer) && post.row_status === 'NORMAL');
// 改评论：只有评论者（和「改正文只限作者」一致）。
export const canEditComment = (comment, viewer) => Boolean(viewer && comment && comment.creator_id === viewer.userId);
// 删评论：评论者；所属动态的作者（管自己动态下的评论）；管理员。
export const canDeleteComment = (comment, post, viewer) => Boolean(viewer && comment
  && (comment.creator_id === viewer.userId || (post && post.creator_id === viewer.userId) || viewer.isAdmin));

// 回应（reaction）：登录、看得到（评论要连所属动态一起看得到）、动态和所属动态都没归档。不能替别人点或取消（接口只操作自己的行）。
export const canReact = (m, parent, viewer) => Boolean(viewer && canViewMemo(m, parent, viewer)
  && m.row_status === 'NORMAL' && (!parent || parent.row_status === 'NORMAL'));

// 附件：挂在动态（或评论）上 → 跟着那条 memo 的可见性（评论要连所属动态一起看得到）；没挂上（刚上传、或被解绑）→ 只有上传者自己。
export function canViewAttachment(att, memo, viewer, parent = null) {
  if (!att) return false;
  if (att.memo_id === null || att.memo_id === undefined) return Boolean(viewer && viewer.userId === att.creator_id);
  return Boolean(memo) && canViewMemo(memo, parent, viewer);
}
