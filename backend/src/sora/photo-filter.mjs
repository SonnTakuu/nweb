// 两种来源的线索都只在本机使用：Immich 的元数据和已绑定照片的设备分类。
const DOCUMENT_TYPES = [
  ['screenshot', /screen[ _-]?shot|截屏|截图|スクリーンショット|スクショ/i],
  ['receipt', /receipt|boarding[ _-]?pass|invoice|voucher|ticket|\bbill\b|收据|小票|票据|发票|登机牌|车票|机票|凭证|レシート|領収書|チケット/i],
  ['identity', /passport|identity[ _-]?card|id[ _-]?card|driver.?s?[ _-]?licen[cs]e|residence[ _-]?card|身份证|证件|护照|驾照|在留カード|マイナンバー|免許証/i],
];

export function documentReasons(asset, intel) {
  const labels = intel?.labels?.map(label => label[0]) ?? [];
  const text = [asset.name, asset.originalFileName, asset.description, asset.exifInfo?.description,
    ...(asset.tags ?? []), ...(intel?.subtypes ?? []), ...labels].filter(Boolean).join(' ');
  const reasons = DOCUMENT_TYPES.filter(([, pattern]) => pattern.test(text)).map(([reason]) => reason);
  // 无明确分类的屏幕截图通常保留 PNG 格式、没有快门或光圈。无法证实为拍摄
  // 照片的 PNG 跳过自动推荐，成员仍可在普通编辑器里手动选它。
  const png = asset.mime === 'image/png' || /\.png$/i.test(asset.name ?? asset.originalFileName ?? '');
  const exposure = asset.camera?.exposure || asset.camera?.aperture || asset.exifInfo?.exposureTime || asset.exifInfo?.fNumber;
  if (!reasons.length && png && !exposure) reasons.push('unclassified_png');
  return reasons;
}
