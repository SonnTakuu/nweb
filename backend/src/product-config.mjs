// 实例级产品形态只告诉前端；不改变后端路由或后台任务。
import { ConfigError } from './config.mjs';

const MODULES = ['photos', 'videos', 'moments', 'chat', 'collab'];

export function parseProductConfig(env, collabEnabled) {
  const home = env.NWEB_PRODUCT_HOME === undefined ? null : String(env.NWEB_PRODUCT_HOME).trim();
  if (home !== null && home !== 'collab') throw new ConfigError('环境变量 NWEB_PRODUCT_HOME 只能是 collab 或不设');
  if (env.NWEB_PRODUCT_MODULES === undefined) {
    if (home !== null) throw new ConfigError('环境变量 NWEB_PRODUCT_HOME 需要 NWEB_PRODUCT_MODULES 包含 collab');
    return null;
  }
  const parts = String(env.NWEB_PRODUCT_MODULES).split(',').map((s) => s.trim());
  for (const [i, part] of parts.entries()) {
    if (part && !MODULES.includes(part)) {
      throw new ConfigError(`环境变量 NWEB_PRODUCT_MODULES 第 ${i + 1} 段是未知模块，只能是 ${MODULES.join('、')}`);
    }
  }
  const modules = [...new Set(parts.filter(Boolean))];
  if (!modules.length) throw new ConfigError('环境变量 NWEB_PRODUCT_MODULES 不能是空集；不限制模块请取消设置该键');
  if (home === 'collab' && !modules.includes('collab')) throw new ConfigError('环境变量 NWEB_PRODUCT_HOME 需要 NWEB_PRODUCT_MODULES 包含 collab');
  if (modules.includes('collab') && !collabEnabled) throw new ConfigError('环境变量 NWEB_PRODUCT_MODULES 包含 collab 时必须设置 NWEB_COLLAB=on');
  return Object.freeze({ modules: Object.freeze(modules), home });
}
