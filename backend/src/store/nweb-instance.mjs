// NWeb 自己的实例级开关（第四批，实例设置的 nweb 组）：0.26.2 没有这些项，所以不写进 Memos 的 system_setting
// （0.26.2 的 ListInstanceSettings 遇到不认识的 name 会出错），存在 nweb_instance_setting(key = 'instance.nweb')，值是一个 JSON 对象。
// 登记、校验、字典键在 src/instance-schema.mjs（group: 'nweb'）。读的时候补默认值；读的地方每次现读（改了立即生效）。

export const NWEB_INSTANCE_KEY = 'instance.nweb';
export const NWEB_INSTANCE_DEFAULTS = Object.freeze({
  rssEnabled: false, // RSS（/explore/rss.xml、/u/<用户名>/rss.xml）。产品决定 定：默认关，管理员可在实例设置里打开
  allowSearchIndexing: false, // robots.txt 与 X-Robots-Tag：家庭站点默认不让搜索引擎收录
  webhookAllowPrivateNetwork: false, // webhook 可以指向内网地址（回环、链路本地 / 云元数据仍然不行）
  ssoAllowPrivateNetwork: false, // SSO 身份提供方可以在内网（同上）
  autoParticipantsAuthor: '', // 默认全员参与的作者（用户名，空 = 不启用）：这个人发布的动态，自动把所有家庭成员加进参与者名单
  chatLiveLocation: true, // 0.6.5：聊天的实时定位共享（05-聊天.md §25）。关掉后接口 404、进行中的共享全部结束
});

// 0.6.6：除 nweb 组（key = 'instance.nweb'）外，全局变量的各组也存在这里：key = 'instance.<组>'（services / assistant / geo / stt / push / security / appearance / defaults）。
const keyOf = (group) => `instance.${group}`;

export function createNwebInstance(instanceSettings) {
  const rawOf = (group = 'nweb') => {
    const v = instanceSettings.get(keyOf(group))?.value;
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  };
  const raw = (group = 'nweb') => rawOf(group);
  const get = () => {
    const r = rawOf('nweb');
    const out = {};
    for (const [k, d] of Object.entries(NWEB_INSTANCE_DEFAULTS)) out[k] = typeof r[k] === typeof d ? r[k] : d;
    return out;
  };
  const put = (value, updatedBy = null) => instanceSettings.set(NWEB_INSTANCE_KEY, value, updatedBy);
  const putGroup = (group, value, updatedBy = null) => instanceSettings.set(keyOf(group), value, updatedBy);
  return { raw, get, put, putGroup };
}
