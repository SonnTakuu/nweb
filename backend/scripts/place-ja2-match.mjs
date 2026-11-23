/**
 * Precision-first matcher for the place-ja2 shop corpus.
 *
 * `venues.json` currently stores area-level coordinates. Therefore a normal
 * hit needs both a branch-specific result name and a result coordinate inside
 * `radiusM`. A brand-only result is allowed only when the venue explicitly
 * marks its coordinates as verified, and then only within 75 m.
 *
 * Address text never creates a hit. Missing or ambiguous evidence is labelled
 * `unknown` and is a non-hit through `matchesVenue`.
 */

const VERIFIED_DISTANCE_M = 75;
const MAX_APPROXIMATE_RADIUS_M = 1_500;

// Synthetic fixtures use stable alphanumeric IDs and explicit branch/name/coordinate evidence.
// No provider-specific identity exceptions are carried into the offline corpus.
export const PUBLIC_POI_ID_EXCEPTIONS = Object.freeze({});
export const MATCH_LABELS = Object.freeze({
  MATCH: 'match',
  NON_HIT: 'non-hit',
  UNKNOWN: 'unknown',
});

const VARIANT_CHARS = Object.freeze({
  澀: '渋',
  濱: '浜',
  滨: '浜',
  邊: '辺',
  邉: '辺',
  边: '辺',
  髙: '高',
  﨑: '崎',
  冈: '岡',
  戶: '戸',
  户: '戸',
});

const BRANCH_MARKER = /(?:店|館|てん|かん|カフェ|喫茶|本店|駅前|支店|フラッグシップ|センター|口|通り|街|市場|百貨店|ショッピング|mall|cafe|coffee|house)/iu;

function strings(value) {
  if (typeof value === 'string') return value.trim() ? [value] : [];
  if (Array.isArray(value)) return value.flatMap(strings);
  if (value && typeof value === 'object') return Object.values(value).flatMap(strings);
  return [];
}

function normalize(value) {
  return [...String(value ?? '').normalize('NFKC')]
    .map((character) => VARIANT_CHARS[character] ?? character)
    .join('')
    .toLocaleLowerCase('ja-JP')
    .trim();
}

function hiragana(value) {
  return [...value].map((character) => {
    const codePoint = character.codePointAt(0);
    return codePoint >= 0x30a1 && codePoint <= 0x30f6
      ? String.fromCodePoint(codePoint - 0x60)
      : character;
  }).join('');
}

function compact(value) {
  return hiragana(normalize(value)).replace(/[\s\u3000・·.,，。/\\\-‐‑–—_()[\]{}「」『』〈〉《》【】:：]/gu, '');
}

function unique(values) {
  const output = [];
  const seen = new Set();
  for (const value of values) {
    const key = compact(value);
    if (key && !seen.has(key)) {
      seen.add(key);
      output.push(value);
    }
  }
  return output;
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Japanese/Kana may be embedded in a branch name; Latin uses word bounds. */
function containsPhrase(text, candidate) {
  const textValue = normalize(text);
  const candidateValue = normalize(candidate);
  const textValueCompact = compact(textValue);
  const candidateValueCompact = compact(candidateValue);
  if (!textValueCompact || !candidateValueCompact || !textValueCompact.includes(candidateValueCompact)) return false;
  if (!/[a-z0-9]/iu.test(candidateValue)) return true;
  if (textValueCompact === candidateValueCompact) return true;
  return new RegExp(`(?:^|[^\\p{L}\\p{N}])${escapeRegExp(candidateValue)}(?:$|[^\\p{L}\\p{N}])`, 'iu').test(textValue);
}

function exactName(text, candidate) {
  return Boolean(compact(text) && compact(text) === compact(candidate));
}

function coordinates(value) {
  const latitude = Number(value?.lat);
  const longitude = Number(value?.lng);
  return Number.isFinite(latitude) && Number.isFinite(longitude)
    && latitude >= -90 && latitude <= 90
    && longitude >= -180 && longitude <= 180
    ? { lat: latitude, lng: longitude }
    : null;
}

function distanceMetres(first, second) {
  if (!first || !second) return null;
  const radians = Math.PI / 180;
  const latitudeDelta = (second.lat - first.lat) * radians;
  const longitudeDelta = (second.lng - first.lng) * radians;
  const firstLatitude = first.lat * radians;
  const secondLatitude = second.lat * radians;
  const haversine = Math.sin(latitudeDelta / 2) ** 2
    + Math.cos(firstLatitude) * Math.cos(secondLatitude) * Math.sin(longitudeDelta / 2) ** 2;
  return 6_371_000 * 2 * Math.asin(Math.sqrt(Math.min(1, haversine)));
}

function itemNames(item) {
  return unique([
    ...strings(item.name),
    ...strings(item.nameLocal),
    ...strings(item.names),
  ]);
}

function venueBranches(venue) {
  // `name` is a fallback for a future corpus row that omits branchAliases.
  return unique([...strings(venue.branchAliases), ...strings(venue.name)]);
}

function venueBrands(venue, branches) {
  const brands = [...strings(venue.aliases)];
  const venueName = compact(venue.name);
  for (const branch of branches) {
    const branchName = compact(branch);
    const index = venueName.indexOf(branchName);
    if (index > 0) brands.push(venueName.slice(0, index));
  }
  return unique(brands);
}

function isSpecificBranch(branch, brands) {
  const branchName = compact(branch);
  if (!branchName || brands.some((brand) => compact(brand) === branchName)) return false;
  if (BRANCH_MARKER.test(normalize(branch))) return true;
  // Latin aliases such as `Ichiran Shibuya` contain the branch in two words.
  return normalize(branch).split(/[\s\-_/]+/u).filter(Boolean).length >= 2;
}

function nameEvidence(venue, item) {
  const names = itemNames(item);
  const allBranches = venueBranches(venue);
  const initialBrands = venueBrands(venue, []);
  const branches = allBranches.filter((branch) => isSpecificBranch(branch, initialBrands));
  const brands = venueBrands(venue, branches.length ? branches : allBranches);
  const matchedBranches = branches.filter((branch) => names.some((name) => containsPhrase(name, branch)));
  const branchMatch = matchedBranches.length > 0;
  const exactBrand = names.some((name) => brands.some((brand) => exactName(name, brand)));
  const brandPhrase = names.some((name) => brands.some((brand) => containsPhrase(name, brand)));

  // A short branch suffix is not an identity. It must be accompanied by the
  // brand in the same result name (or the matched branch alias must contain it).
  const matchedBranchCarriesBrand = matchedBranches.some((branch) => brands.some((brand) => containsPhrase(branch, brand)));
  const brandMatch = exactBrand || (branchMatch && brandPhrase) || matchedBranchCarriesBrand;

  // If the item names this brand but not this branch, nearby sibling branches
  // must not win on distance alone (e.g. 錦店 vs 栄店).
  const explicitBranchMismatch = names.some((name) => {
    const hasBrand = brands.some((brand) => containsPhrase(name, brand));
    const isExactBrand = brands.some((brand) => exactName(name, brand));
    const hasTargetBranch = branches.some((branch) => containsPhrase(name, branch));
    return hasBrand && !isExactBrand && !hasTargetBranch;
  });
  return { names, branchMatch, brandMatch, explicitBranchMismatch };
}

function venueCoordinatesVerified(venue) {
  return venue.coordinatesVerified === true;
}

function result(label, reason, details = {}) {
  return { matched: label === MATCH_LABELS.MATCH, label, reason, ...details };
}

function exceptionFor(venue, item) {
  const exception = PUBLIC_POI_ID_EXCEPTIONS[String(item.id ?? '')];
  if (!exception) return null;
  const ids = strings(exception.venueIds ?? exception.venueId);
  return ids.includes(String(venue.id ?? '')) ? exception : null;
}

/** `unknown` is intentionally false; the label is available for audits. */
export function classifyVenueMatch(venue, item) {
  if (!venue || typeof venue !== 'object' || !item || typeof item !== 'object') {
    return result(MATCH_LABELS.UNKNOWN, 'invalid-input');
  }
  const exception = exceptionFor(venue, item);
  if (exception) return result(MATCH_LABELS.MATCH, 'public-poi-id-exception', { exception });

  const evidence = nameEvidence(venue, item);
  if (!evidence.names.length) return result(MATCH_LABELS.UNKNOWN, 'item-name-missing');
  if (!evidence.brandMatch) {
    return result(evidence.explicitBranchMismatch ? MATCH_LABELS.NON_HIT : MATCH_LABELS.UNKNOWN,
      evidence.explicitBranchMismatch ? 'brand-or-branch-mismatch' : 'brand-not-proven');
  }
  if (evidence.explicitBranchMismatch) return result(MATCH_LABELS.NON_HIT, 'branch-mismatch');

  const distanceM = distanceMetres(coordinates(venue), coordinates(item));
  if (venueCoordinatesVerified(venue)) {
    if (distanceM == null) return result(MATCH_LABELS.UNKNOWN, 'verified-coordinate-missing-item-coordinate');
    return distanceM <= VERIFIED_DISTANCE_M
      ? result(MATCH_LABELS.MATCH, 'verified-brand-within-75m', { distanceM })
      : result(MATCH_LABELS.NON_HIT, 'outside-verified-75m', { distanceM });
  }

  // Approximate coordinates cannot promote a generic brand result. A branch
  // name and a bounded distance are both mandatory; addresses are not used.
  if (!evidence.branchMatch) return result(MATCH_LABELS.UNKNOWN, 'approximate-coordinate-requires-branch-name', { distanceM });
  const radius = Number(venue.radiusM);
  if (!Number.isFinite(radius) || radius <= 0 || distanceM == null) {
    return result(MATCH_LABELS.UNKNOWN, 'approximate-radius-or-item-coordinate-missing', { distanceM });
  }
  const radiusM = Math.min(radius, MAX_APPROXIMATE_RADIUS_M);
  return distanceM <= radiusM
    ? result(MATCH_LABELS.MATCH, 'branch-name-within-approximate-radius', { distanceM, radiusM })
    : result(MATCH_LABELS.NON_HIT, 'outside-approximate-radius', { distanceM, radiusM });
}

export function matchesVenue(venue, item) {
  return classifyVenueMatch(venue, item).matched;
}

export default matchesVenue;
