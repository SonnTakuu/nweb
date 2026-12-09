// 许愿池（T-373）的三项待产品负责人确认的规则开关：只在这里定默认，服务里不再写这三个判断的常量。
// 宿主传 createWishpool({ config: { ...WISHPOOL_DEFAULTS, ...覆盖 } }) 改。
export const WISHPOOL_DEFAULTS = Object.freeze({
  shareToSponsors: true,       // a：兑换时把池里的券按各赞助人开价分给赞助人（写 dq_wish_share 待领）；false＝券兑换即消耗
  withdrawBeforeRedeem: true,  // b：兑换前存的券可以取回；兑换后一律不退
  capLastSponsorship: true,    // c：最后一笔超出还差的金额时只记到刚好凑满（开价照填的记）；false＝超出就拒
});
