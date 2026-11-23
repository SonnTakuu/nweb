// Fold width and kana for spelling comparisons, without modifying the displayed POI.
export const foldJapanese = value => String(value ?? '').normalize('NFKC').toLowerCase()
  .replace(/[ァ-ヶ]/gu, c => String.fromCharCode(c.charCodeAt(0) - 0x60)).replace(/\s+/gu, '');

const fuglen = { text: 'Fuglen Tokyo' };
const madrague = { text: 'マドラグ 京都', prefer: 'マドラグ' };
const aliases = new Map([
  ['ふぐれん', fuglen], ['ふぐれん東京', fuglen], ['ふぐれんとうきょう', fuglen],
  ['かふぇどらんぶる', { text: 'カフェ・ド・ランブル' }],
  ['喫茶まどらぐ', madrague], ['きっさまどらぐ', madrague],
]);
export const japaneseSearchAlias = query => aliases.get(foldJapanese(query));

function itemNames(item) {
  return [item.name, item.nameLocal, ...Object.values(item.names ?? {})].filter(Boolean).map(foldJapanese);
}

// 同一条街上多家店都可能叫「… 渋谷店」。同时匹配店名和分店或街区才提权，其余沿用原顺序。
export function rankJapaneseBranch(items, query) {
  const normalized = query.normalize('NFKC').trim();
  if (!/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(normalized)) return items;
  const [shop, ...details] = normalized.split(/\s+/u);
  if (!details.length) return items;
  const brand = foldJapanese(shop);
  const full = foldJapanese(normalized);
  const branch = details.map(word => foldJapanese(word).replace(/(?:本店|支店|店|てん)$/u, '')).filter(Boolean);
  function score(item) {
    const names = itemNames(item);
    if (names.some(name => name.includes(full))) return 2;
    if (!branch.length || !names.some(name => name.includes(brand))) return 0;
    const address = foldJapanese(item.address);
    return Number(branch.every(part => address.includes(part) || names.some(name => name.includes(part))));
  }
  return items.map(item => ({ item, score: score(item) }))
    .sort((a, b) => b.score - a.score).map(row => row.item);
}

export function japaneseShopTerm(query, lat, lng) {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  const [shop, ...details] = query.normalize('NFKC').trim().split(/\s+/u);
  if (!details.length || [...shop].length < 2 || !/[\p{Script=Katakana}\p{Script=Hiragana}\p{Script=Han}]/u.test(shop)) return null;
  // 「キッサ マドラグ」首词只是类别，放宽时保留专名。
  const category = /^(?:喫茶|きっさ|居酒屋|いざかや|麺屋|めんや|らーめん|ぱん屋|かふぇ)$/u.test(foldJapanese(shop));
  return category ? details.join(' ') : shop;
}

const localRangeM = 12_000;
const shopCategories = new Set(['food', 'cafe', 'shop', 'bar']);
export const isKanaPhrase = query => /^[ぁ-ゖァ-ヶー\s]+$/u.test(query.normalize('NFKC'));
export function localBrand(item, term) {
  return item.distance != null && item.distance <= localRangeM && itemNames(item).some(name => name.includes(foldJapanese(term)));
}

export function localShopCandidate(item, term) {
  return item.distance != null && item.distance <= localRangeM && (shopCategories.has(item.category) || localBrand(item, term));
}

export function japaneseRetryTerm(query, lat, lng, items) {
  // 至少有一个假名才追加请求，避免把一般中文多词查询也拆成店名。
  if (!/[ぁ-ゖァ-ヶ]/u.test(query.normalize('NFKC'))) return null;
  const term = japaneseShopTerm(query, lat, lng);
  return term && !items.some(item => localBrand(item, term)) ? term : null;
}
