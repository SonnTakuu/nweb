// 许愿池（T-373）：数据只在 Home 一份。接口约定见 kit-staging/handover/T-373-许愿池/接口约定.md。
export { WISHPOOL_DEFAULTS } from './config.mjs';
export { WISHPOOL_TABLE_SQL, WISHPOOL_TABLES, wishpoolMigration, ensureWishpoolSchema } from './schema.mjs';
export { createWishpool } from './service.mjs';
export { wishpoolRoutes, WISHPOOL_CONNECT_V1 } from './routes.mjs';
export { createWishpoolClient } from './client.mjs';
