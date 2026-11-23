// Immich 接入的建表迁移（13-Immich接入-架构与接口约定.md §1.4、§4.2）。SQL 的使用方在 store/immich-binding.mjs。
// 这个文件不能 import db.mjs（db.mjs 引用它）。
// v50：0.6.12 合并时保留原号（v48 = 0.6.11 视频线，v49 = 视频推荐线，0.6.13 合入）。
// v51：0.6.12 合并时加的，给 0.6.11 的引用表 nweb_post_media_ref 加 server_id（docs/19-后端合并-0.6.12.md）。

export const IMMICH_MIGRATION = Object.freeze({
  version: 50,
  statements: [
    `CREATE TABLE nweb_immich_binding (
      user_id INTEGER PRIMARY KEY,
      server_id TEXT NOT NULL,
      immich_user_id TEXT NOT NULL,
      immich_user_name TEXT NOT NULL DEFAULT '',
      immich_email TEXT NOT NULL DEFAULT '',
      key_id TEXT NOT NULL DEFAULT '',
      key_enc TEXT NOT NULL,
      key_perms_json TEXT NOT NULL DEFAULT '[]',
      source TEXT NOT NULL DEFAULT 'login',
      status TEXT NOT NULL DEFAULT 'ok',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )`,
    // rating_user_id：该由谁的绑定去把评分写成 5（= 发帖人，且照片的主人是他自己）；NULL = 别人的照片，写不了，只靠名单。
    // rating_written：1 = 已写成 5（或本来就是 5）。0 且 rating_user_id 非空 = 还没写成，后台重试。
    `CREATE TABLE nweb_photo_protect (
      provider TEXT NOT NULL,
      server_id TEXT NOT NULL,
      asset_id TEXT NOT NULL,
      reason TEXT NOT NULL DEFAULT 'post',
      post_id TEXT,
      by_user_id INTEGER,
      rating_user_id INTEGER,
      rating_written INTEGER NOT NULL DEFAULT 0,
      attempts INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (provider, server_id, asset_id)
    )`,
    `CREATE INDEX nweb_photo_protect_pending ON nweb_photo_protect (rating_written, rating_user_id)`,
    `CREATE TABLE nweb_photo_post_ref (
      provider TEXT NOT NULL,
      server_id TEXT NOT NULL,
      asset_id TEXT NOT NULL,
      post_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (provider, server_id, asset_id, post_id)
    )`,
    `CREATE INDEX nweb_photo_post_ref_post ON nweb_photo_post_ref (post_id)`,
  ],
});


// v51（0.6.12 合并，15-Immich接入-BI1交付说明.md §5「serverId」一行）：动态里按引用附的图库媒体，存下发布时钉住的服务器。
// immich 的引用：发布时写当时照片来源的 serverId；取图时要求它和现在的一致（换了 Immich 服务器，旧引用一律「不可用」，不会被当成新服务器的同号照片）。
// emby 的引用：为空（0.6.11 起取图只认当前的 Emby，行为不变）。0.6.11 存下的旧行都是 emby，不用回填。
export const IMMICH_MIGRATION_2 = Object.freeze({
  version: 51,
  statements: [
    `ALTER TABLE nweb_post_media_ref ADD COLUMN server_id TEXT`,
  ],
});
