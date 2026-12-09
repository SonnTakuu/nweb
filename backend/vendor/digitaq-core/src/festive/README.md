# digitaq-core/festive：成员动物形象＋今日装扮（T-368）

Home（TYDD／NWEB 后端）与 SDGs（原 Sora App）共用。皮肤编号、日期窗口、优先级以 `kit-staging/handover/T-368/festive-skins.md`（proto 方案第 2 版）为准；本页是后端契约。Developer 不接。

引用：`import { resolveSkin, ANIMALS, isAnimal, parseBirthday, fetchTodaySkin } from '#digitaq-core/festive/index.mjs'`（npm 写法 `digitaq-core/festive`）。

## 1. 成员字段（主人：Home 后端）

| 字段 | 类型 | 说明 |
|---|---|---|
| `animal` | 字符串，`ANIMALS` 之一 | 动物形象编号，如 `animal.bear`。**新成员注册必填**；老成员可以是 `null`（未设）。 |
| `birthday` | `'MM-DD'` ／ `'YYYY-MM-DD'` ／ `null` | 生日，年份可省；现在全部留空也照常跑。`02-29` 只在闰年当天算生日。 |

`ANIMALS`（24 个）：12 生肖 `animal.rat ox tiger rabbit dragon snake horse goat monkey rooster dog pig`，常见动物 `animal.bear cat panda fox koala penguin owl hamster deer duck frog whale`（`animal.` 前缀省写）。

初始：产品负责人＝`animal.bear`、妻子＝`animal.rabbit`；猫 Sora 不是账号，作为家庭固定形象 `mascot = { name: 'Sora', animal: 'animal.cat' }` 放在 Home 的家庭设置里。

## 2. 纯函数

```js
resolveSkin(date, tz, members) → Skin
//   date：Date（某一时刻，按 tz 换成当地日期）或 'YYYY-MM-DD'（就当作 tz 里的那一天）
//   tz：家庭时区，Home 固定 'Asia/Tokyo'
//   members：[{ id, animal, birthday }]，顺序＝同日多人生日的先后（宿主把「看的人」排第一，其余按登记顺序）
Skin =
  | { kind: 'birthday', id: 'birthday:<animal 去前缀>', memberId, animal, members: [{ memberId, animal }, ...] }
  | { kind: 'holiday',  id: 'xmas' | 'cny' | 'halloween' | 'jp-holiday' }
  | { kind: 'none',     id: 'none' }
```

- 生日：`members` 里所有当天生日的人（没填生日或没有动物形象的不算），`id`／`memberId`／`animal` 取第一位；`members` 给全部（前端头像最多并排 3 个）。
- 其余：`holidayOf('YYYY-MM-DD')`、`jpHolidays(year)`（Map 日期→名称）、`localDate(date, tz)`、`isAnimal`、`parseBirthday`、`CNY_DAY1`。

## 3. 皮肤编号与日期窗口（家庭时区，含首尾）

| 编号 | 窗口 | 算法 |
|---|---|---|
| `birthday:<animal>` | 本人生日当天 | 按 `birthday` 的月-日 |
| `xmas` | 12-01 ～ 12-25 | 固定 |
| `cny` | 农历除夕 ～ 正月初七 | **年份表** `CNY_DAY1`（2024–2050，香港天文台公历农历对照表）。不用 ICU 中国历：它把 2027 算成 02-07、2030 算成 02-02，比官方晚／早一天。表外年份不出 cny。 |
| `halloween` | 10-25 ～ 10-31 | 固定 |
| `jp-holiday` | 国民の祝日＋「休日」（振替休日、国民の休日） | 按祝日法现行规则现算（含春分・秋分近似式、2020 起天皇誕生日 2-23）；2022–2027 与内阁府 syukujitsu.csv 逐日核过（108 天，名称一致）。2019–2021 的奥运特例挪动不覆盖。 |
| `none` | 其余日子 | |

同日只用一套：**生日 ＞ xmas ＞ cny ＞ halloween ＞ jp-holiday ＞ none**。

## 4. Home 接口：`GET /api/family/today-skin`

鉴权：Home 的登录会话，或 Bearer 令牌（TYDD／宇点 OpenID 访问令牌、个人访问令牌，任意范围都可读）。按登录的这个家庭（本实例启用的家人）取成员，时区 `Asia/Tokyo`。

查询参数：`at=YYYY-MM-DD`（**仅团队测试用**的日期覆盖，截图验收用；正式界面不出入口）。不给就用服务器当前时刻。

```json
200 {
  "date": "2026-12-25",
  "tz": "Asia/Tokyo",
  "skin": { "kind": "holiday", "id": "xmas" },
  "members": [ { "id": 1, "displayName": "产品负责人", "animal": "animal.bear", "birthday": null }, ... ],
  "mascot": { "name": "Sora", "animal": "animal.cat" }
}
```

`members` 顺序：看的人第一，其余按账号登记顺序（同 `skin.members` 的排法）；`mascot` 没配时为 `null`。

## 5. 成员资料的写入（Home 管理员接口，NWEB 后端）

- `POST /api/admin/users`：原有字段＋`animal`（必填）＋`birthday`（可选）。
- `PATCH /api/admin/users/:id`：可改 `animal`、`birthday`（`birthday: null` 清空）。
- `GET /api/admin/users`：每人多带 `animal`、`birthday`。
- 家庭固定形象：`mascot` 存在 Home 的实例设置 `family.mascot`（`{ name, animal }`）；`PUT /api/admin/family/mascot`（管理员）写入，`null` 清除。

## 6. 错误码（前端以 code 为准；message 是可直接显示的一句中文）

| HTTP | code | 话术 | 何时 |
|---|---|---|---|
| 401 | `unauthenticated` | 请先登录 | 没登录、没带令牌 |
| 401 | `bad_token` | 访问令牌无效、已过期或已撤销 | Bearer 令牌不对 |
| 400 | `bad_date` | 日期要写成 YYYY-MM-DD | `?at=` 格式不对或不存在的日期 |
| 400 | `bad_animal` | 请选一个动物形象 | 注册缺 `animal`，或不在 `ANIMALS` 里 |
| 400 | `bad_birthday` | 生日要写成 月-日（MM-DD）或 年-月-日 | `birthday` 格式不对 |

today-skin 只有上面前三种错；前端遇到任何错误或连不上都按 `none` 处理（一切照旧）。

## 7. SDGs 经 Home 读

```js
await fetchTodaySkin({ homeUrl, token, at? })  // → 上面的 200 响应体；Home 没配、连不上、非 2xx → { skin: { kind: 'none', id: 'none' }, members: [], mascot: null }
```

`token` 用 SDGs 已有的 TYDD 访问令牌（`connect` 的 `tokenFor(userId)`）。超时 5 秒。
