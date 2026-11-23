// 视频推荐（R1）测试用的影库：形状照 Emby 的 BaseItemDto，元数据照 TMDB 提供方会写进 Emby 的那些字段
// （Genres、Tags = TMDB 关键词、People 带 Type、Studios、ProductionLocations、CommunityRating、OfficialRating、ProviderIds、Status）。
// 片名、人名都是虚构的。also: 合集（BoxSet）、剧集（多季多集）。

const T = (min) => min * 60 * 10_000_000;
const GB = 1024 * 1024 * 1024;
const MB = 1024 * 1024;
const person = (Name, Type, Role) => ({ Name, Type, ...(Role ? { Role } : {}) });

// [id, 片名, 年份, 类型, 关键词, 导演, 主演, 制作公司, 国家, 评分, 片长（分）, 入库距今（天）]
export const RECO_MOVIES = [
  ['rm-01', 'Starfall Harbor', 2019, ['Science Fiction', 'Drama'], ['space', 'first contact', 'based on novel'], 'Aiko Mori', ['Ken Ito', 'Mia Clarke'], ['Blue Tide'], ['Japan'], 8.1, 128, 300],
  ['rm-02', 'Starfall Harbor II', 2022, ['Science Fiction', 'Adventure'], ['space', 'sequel'], 'Aiko Mori', ['Ken Ito', 'Mia Clarke'], ['Blue Tide'], ['Japan'], 7.6, 134, 200],
  ['rm-03', 'Orbit of Glass', 2021, ['Science Fiction', 'Thriller'], ['space', 'artificial intelligence'], 'Aiko Mori', ['Rena Sato'], ['Blue Tide'], ['Japan'], 7.9, 117, 150],
  ['rm-04', 'The Quiet Signal', 2018, ['Science Fiction', 'Mystery'], ['first contact', 'radio'], 'Tom Hale', ['Mia Clarke'], ['North Lights'], ['United States'], 7.2, 109, 400],
  ['rm-05', 'Paper Lanterns', 2016, ['Drama', 'Romance'], ['small town', 'coming of age'], 'Rowan Park', ['Hana Kudo'], ['Maple'], ['Japan'], 7.4, 112, 500],
  ['rm-06', 'Laughing at Midnight', 2020, ['Comedy'], ['stand-up', 'friendship'], 'Joe Park', ['Sam Rivers'], ['Funhouse'], ['United States'], 6.9, 92, 120],
  ['rm-07', 'Kitchen Chaos', 2023, ['Comedy', 'Family'], ['cooking', 'family'], 'Joe Park', ['Lily Chen'], ['Funhouse'], ['United States'], 7.0, 88, 20],
  ['rm-08', 'The Last Heist', 2017, ['Crime', 'Thriller'], ['heist', 'betrayal'], 'Marc Duval', ['Jean Roux'], ['Noir Films'], ['France'], 7.3, 121, 600],
  ['rm-09', 'Midnight Express Line', 2015, ['Crime', 'Drama'], ['train', 'detective'], 'Marc Duval', ['Jean Roux'], ['Noir Films'], ['France'], 7.1, 116, 700],
  ['rm-10', 'Forest Spirits', 2014, ['Animation', 'Fantasy', 'Family'], ['spirits', 'forest', 'coming of age'], 'Hiro Sakai', ['Mei Ota'], ['Studio Leaf'], ['Japan'], 8.4, 101, 800],
  ['rm-11', 'Sky Whale', 2020, ['Animation', 'Fantasy'], ['flying', 'friendship'], 'Hiro Sakai', ['Mei Ota'], ['Studio Leaf'], ['Japan'], 8.0, 98, 90],
  ['rm-12', 'Old Stone Bridge', 2012, ['Documentary', 'History'], ['architecture'], 'Ann Gray', [], ['Doc House'], ['United Kingdom'], 7.8, 75, 900],
  ['rm-13', 'Deep Blue Archive', 2024, ['Documentary', 'Science Fiction'], ['ocean', 'science'], 'Ann Gray', [], ['Doc House'], ['United Kingdom'], 7.5, 84, 10],
  ['rm-14', 'Love in Seoul', 2019, ['Romance', 'Comedy'], ['romantic comedy'], 'Min Lee', ['Jae Kim'], ['Han River'], ['South Korea'], 6.8, 105, 350],
  ['rm-15', 'The Long Winter Road', 2011, ['Drama', 'War'], ['war', 'based on novel'], 'Ivan Petrov', ['Oleg Sokol'], ['Steppe'], ['Russia'], 7.7, 162, 1000],
  ['rm-16', 'Neon Rain', 2022, ['Science Fiction', 'Crime'], ['cyberpunk', 'detective'], 'Tom Hale', ['Rena Sato'], ['North Lights'], ['United States'], 6.5, 119, 60],
  ['rm-17', 'Garden of Small Things', 2021, ['Drama'], ['family', 'small town'], 'Rowan Park', ['Hana Kudo'], ['Maple'], ['Japan'], 7.9, 99, 250],
  ['rm-18', 'Brass Monkeys', 2010, ['Comedy', 'Action'], ['buddy cop'], 'Joe Park', ['Sam Rivers'], ['Funhouse'], ['United States'], 5.9, 97, 1100],
];

// 剧：[id, 名字, 年份, 类型, 关键词, 主演, 状态, 季数, 每季集数, 每集分钟, 评分]
export const RECO_SERIES = [
  ['rs-1', 'Station Zero', 2020, ['Science Fiction', 'Drama'], ['space', 'survival'], ['Ken Ito'], 'Ended', 2, 4, 48, 8.2],
  ['rs-2', 'Family Dinner', 2021, ['Comedy', 'Family'], ['family', 'cooking'], ['Lily Chen'], 'Continuing', 1, 6, 24, 7.1],
  ['rs-3', 'Cold Case Paris', 2018, ['Crime', 'Mystery'], ['detective'], ['Jean Roux'], 'Ended', 1, 5, 52, 7.6],
];

export function seedRecoLibrary(emby, { now = Date.now() } = {}) {
  emby.addLib({ id: 'lib-movies', name: '电影', type: 'movies' });
  emby.addLib({ id: 'lib-tv', name: '剧集', type: 'tvshows' });
  emby.addLib({ id: 'lib-secret', name: '私密', type: 'movies' });
  const day = 86400_000;
  for (const [Id, Name, year, Genres, Tags, director, actors, studios, countries, rating, minutes, addedDaysAgo] of RECO_MOVIES) {
    emby.addItem({
      Id, Name, Type: 'Movie', MediaType: 'Video', ParentId: 'lib-movies', ProductionYear: year, RunTimeTicks: T(minutes), Container: 'mkv', Size: 4 * GB,
      Genres, Tags, TagItems: Tags.map((x) => ({ Name: x })), Studios: studios.map((x) => ({ Name: x })), ProductionLocations: countries,
      People: [person(director, 'Director'), ...actors.map((a, i) => person(a, 'Actor', `Role ${i + 1}`)), person('Script Person', 'Writer')],
      CommunityRating: rating, OfficialRating: 'PG-13', ProviderIds: { Tmdb: String(1000 + Number(Id.slice(3))) },
      DateCreated: new Date(now - addedDaysAgo * day).toISOString(), PremiereDate: `${year}-06-01T00:00:00.0000000Z`,
    });
  }
  for (const [Id, Name, year, Genres, Tags, actors, Status, seasons, perSeason, minutes, rating] of RECO_SERIES) {
    emby.addItem({
      Id, Name, Type: 'Series', IsFolder: true, ParentId: 'lib-tv', ProductionYear: year, Genres, Tags, TagItems: Tags.map((x) => ({ Name: x })),
      People: actors.map((a) => person(a, 'Actor')), Studios: [{ Name: 'TV Net' }], ProductionLocations: ['Japan'], CommunityRating: rating, Status,
      DateCreated: new Date(now - 400 * day).toISOString(), RunTimeTicks: T(minutes),
    });
    for (let s = 1; s <= seasons; s++) {
      emby.addItem({ Id: `${Id}-s${s}`, Name: `Season ${s}`, Type: 'Season', IsFolder: true, ParentId: Id, IndexNumber: s, SeriesId: Id, SeriesName: Name });
      for (let e = 1; e <= perSeason; e++) {
        emby.addItem({
          Id: `${Id}-s${s}e${e}`, Name: `${Name} ${s}x${e}`, Type: 'Episode', MediaType: 'Video', ParentId: `${Id}-s${s}`, SeasonId: `${Id}-s${s}`, SeriesId: Id, SeriesName: Name,
          ParentIndexNumber: s, IndexNumber: e, RunTimeTicks: T(minutes), Container: 'mp4', Size: 600 * MB,
        });
      }
    }
  }
  emby.addItem({ Id: 'rm-secret', Name: 'Hidden Film', Type: 'Movie', MediaType: 'Video', ParentId: 'lib-secret', RunTimeTicks: T(90), Genres: ['Science Fiction'] });
  // 合集：Starfall Harbor 两部
  emby.state.boxsets.set('bs-starfall', { name: 'Starfall Harbor Collection', ids: ['rm-01', 'rm-02'] });
}

// 合成大影库（性能测试用）：n 部电影 + m 部剧，类型 / 关键词 / 人随机分布
export function seedSyntheticLibrary(emby, { movies = 5000, series = 0, now = Date.now(), seed = 7 } = {}) {
  let x = seed;
  const rnd = () => { x = (x * 1103515245 + 12345) % 2147483648; return x / 2147483648; };
  const pick = (arr, n) => { const out = new Set(); while (out.size < n) out.add(arr[Math.floor(rnd() * arr.length)]); return [...out]; };
  const GENRES = ['Action', 'Adventure', 'Animation', 'Comedy', 'Crime', 'Documentary', 'Drama', 'Family', 'Fantasy', 'History', 'Horror', 'Music', 'Mystery', 'Romance', 'Science Fiction', 'Thriller', 'War', 'Western'];
  const TAGS = Array.from({ length: 300 }, (_, i) => `keyword ${i}`);
  const PEOPLE = Array.from({ length: 1500 }, (_, i) => `Person ${i}`);
  const STUDIOS = Array.from({ length: 80 }, (_, i) => `Studio ${i}`);
  const COUNTRIES = ['Japan', 'United States', 'France', 'South Korea', 'United Kingdom', 'China', 'Germany', 'Italy', 'Spain', 'India'];
  emby.addLib({ id: 'lib-movies', name: '电影', type: 'movies' });
  if (series) emby.addLib({ id: 'lib-tv', name: '剧集', type: 'tvshows' });
  for (let i = 0; i < movies; i++) {
    const tags = pick(TAGS, 3 + Math.floor(rnd() * 6));
    emby.addItem({
      Id: `sm-${i}`, Name: `Synthetic ${i}`, Type: 'Movie', MediaType: 'Video', ParentId: 'lib-movies', ProductionYear: 1970 + Math.floor(rnd() * 56), RunTimeTicks: T(80 + Math.floor(rnd() * 90)),
      Genres: pick(GENRES, 1 + Math.floor(rnd() * 3)), Tags: tags, TagItems: tags.map((t) => ({ Name: t })), Studios: pick(STUDIOS, 1).map((Name) => ({ Name })), ProductionLocations: pick(COUNTRIES, 1),
      People: [person(pick(PEOPLE, 1)[0], 'Director'), ...pick(PEOPLE, 10).map((a) => person(a, 'Actor')), person(pick(PEOPLE, 1)[0], 'Writer')],
      CommunityRating: Math.round((4 + rnd() * 5) * 10) / 10, DateCreated: new Date(now - Math.floor(rnd() * 2000) * 86400_000).toISOString(), Size: 3 * 1024 * 1024 * 1024,
    });
  }
}
