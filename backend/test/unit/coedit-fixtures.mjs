// T-055 单测 fixture：旧版 T-011 的“家人默认可编辑”已改成显式参与者。
// 这里直接写 store 的参与者集合，避免每个历史回归用例都依赖参与者管理路由；
// 参与者增删路由本身在 coedit.test.mjs 里单独覆盖。
export function authorizeParticipants(nweb, postId, ...users) {
  const ids = users.flat(Infinity).map((user) => typeof user === 'object' ? user.id : user);
  nweb.store.coedit.setParticipants(postId, [...new Set(ids)]);
}
