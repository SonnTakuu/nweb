// 上游分类 → NWeb 的 12 种分类（06-定位.md §6.3）。前端按它选图标，文字走字典。纯函数。

export const CATEGORIES = Object.freeze(['food', 'cafe', 'bar', 'shop', 'station', 'transit', 'park', 'sight', 'worship', 'lodging', 'public', 'other']);

// 没意义的类别（06 §6.2）：附近列表里直接去掉。
export const OSM_DROP_AMENITY = new Set(['parking', 'bench', 'waste_basket', 'vending_machine', 'toilets', 'bicycle_parking',
  'parking_entrance', 'parking_space', 'motorcycle_parking', 'waste_disposal', 'recycling', 'drinking_water', 'shelter', 'atm', 'telephone', 'post_box']);
// 车站附属的点（站台、停车位置、出入口）和铁路设施：同名的站会刷屏，去掉，只留车站本体。
const OSM_DROP_RAILWAY = new Set(['platform', 'stop', 'subway_entrance', 'train_station_entrance', 'switch', 'level_crossing', 'crossing',
  'signal', 'buffer_stop', 'milestone', 'rail', 'crossover', 'border', 'owner_change', 'yard', 'service_station']);
const OSM_DROP_PT = new Set(['stop_position', 'stop_area']);
// 兴趣点类的键（只有 building 而没有这些的，06 §6.2 说去掉）。
export const OSM_POI_KEYS = Object.freeze(['amenity', 'shop', 'tourism', 'leisure', 'railway', 'public_transport', 'historic', 'office', 'craft']);

const FOOD = new Set(['restaurant', 'fast_food', 'food_court', 'ice_cream', 'bbq']);
const BAR = new Set(['bar', 'pub', 'biergarten', 'nightclub']);
const PUBLIC = new Set(['school', 'university', 'college', 'kindergarten', 'hospital', 'clinic', 'doctors', 'dentist', 'townhall', 'library',
  'police', 'post_office', 'fire_station', 'courthouse', 'community_centre', 'social_facility', 'public_building', 'prison', 'embassy']);
const SIGHT_AMENITY = new Set(['theatre', 'arts_centre', 'planetarium', 'fountain', 'clock']);
const TRANSIT_AMENITY = new Set(['bus_station', 'ferry_terminal', 'taxi']);
const LODGING = new Set(['hotel', 'hostel', 'motel', 'guest_house', 'apartment', 'chalet', 'camp_site', 'caravan_site', 'alpine_hut']);
const SIGHT_TOURISM = new Set(['attraction', 'museum', 'gallery', 'viewpoint', 'zoo', 'aquarium', 'theme_park', 'artwork']);
const PARK = new Set(['park', 'garden', 'nature_reserve', 'playground', 'dog_park', 'common']);
const WORSHIP_BUILDING = new Set(['temple', 'shrine', 'church', 'cathedral', 'chapel', 'mosque', 'synagogue', 'religious']);

// OSM 标签是否该从附近列表里去掉（06 §6.2 的过滤）。
export function osmDropped(tags) {
  if (!tags || typeof tags !== 'object') return true;
  if (OSM_DROP_AMENITY.has(tags.amenity)) return true;
  if (tags.railway && OSM_DROP_RAILWAY.has(tags.railway) && !tags.amenity && !tags.shop) return true;
  if (tags.public_transport && OSM_DROP_PT.has(tags.public_transport) && !tags.amenity && !tags.shop) return true;
  if (tags.building && !WORSHIP_BUILDING.has(tags.building) && !OSM_POI_KEYS.some((k) => tags[k])) return true;
  return false;
}

// OSM 标签（Overpass 的 tags，或 Photon 的 osm_key / osm_value 拼成的 {key: value}）→ 分类。按优先级判断。
export function osmCategory(tags) {
  const t = tags && typeof tags === 'object' ? tags : {};
  const { amenity, shop, tourism, leisure, railway, historic, building } = t;
  const pt = t.public_transport;
  if (amenity === 'place_of_worship' || WORSHIP_BUILDING.has(building) || historic === 'wayside_shrine') return 'worship';
  if (railway === 'station' || railway === 'halt' || (pt === 'station' && (t.train === 'yes' || t.subway === 'yes' || t.railway || t.station))) return 'station';
  if (amenity === 'cafe' || shop === 'coffee' || t.cuisine === 'coffee_shop') return 'cafe';
  if (FOOD.has(amenity)) return 'food';
  if (BAR.has(amenity)) return 'bar';
  if (LODGING.has(tourism)) return 'lodging';
  if (SIGHT_TOURISM.has(tourism) || historic || SIGHT_AMENITY.has(amenity)) return 'sight';
  if (PARK.has(leisure)) return 'park';
  if (railway === 'tram_stop' || pt || TRANSIT_AMENITY.has(amenity) || t.highway === 'bus_stop' || t.aeroway === 'aerodrome' || t.aeroway === 'terminal') return 'transit';
  if (PUBLIC.has(amenity) || t.office === 'government') return 'public';
  if (shop || amenity === 'pharmacy' || amenity === 'marketplace') return 'shop';
  return 'other';
}

// Geoapify 的 categories（例如 ["catering","catering.cafe"]）→ 分类。取最具体、优先级最高的。
// 分类名照 https://apidocs.geoapify.com/docs/places/ 的列表写，未对真实服务逐个核对（见 06 实现说明「未验证」）。
const GEOAPIFY_RULES = [
  ['religion', 'worship'],
  ['public_transport.train', 'station'], ['public_transport.subway', 'station'], ['railway.train', 'station'], ['railway.subway', 'station'],
  ['catering.cafe', 'cafe'],
  ['catering.bar', 'bar'], ['catering.pub', 'bar'], ['catering.biergarten', 'bar'], ['adult.nightclub', 'bar'], ['entertainment.nightclub', 'bar'],
  ['catering', 'food'],
  ['accommodation', 'lodging'],
  ['tourism', 'sight'], ['heritage', 'sight'], ['entertainment.museum', 'sight'], ['entertainment.culture', 'sight'], ['entertainment.zoo', 'sight'],
  ['entertainment.aquarium', 'sight'], ['entertainment.theme_park', 'sight'], ['building.historic', 'sight'],
  ['leisure.park', 'park'], ['national_park', 'park'], ['natural', 'park'],
  ['public_transport', 'transit'], ['airport', 'transit'],
  ['education', 'public'], ['healthcare', 'public'], ['office.government', 'public'], ['service.police', 'public'], ['service.post', 'public'],
  ['commercial', 'shop'],
];
export function geoapifyCategory(categories) {
  const list = Array.isArray(categories) ? categories.filter((x) => typeof x === 'string') : [];
  for (const [prefix, cat] of GEOAPIFY_RULES) {
    if (list.some((c) => c === prefix || c.startsWith(`${prefix}.`))) return cat;
  }
  return 'other';
}

export const isCategory = (c) => CATEGORIES.includes(c);
