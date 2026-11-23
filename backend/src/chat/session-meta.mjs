import { AppError } from '../errors.mjs';

// Curated from the icon assets shipped by kit.
export const SESSION_ICONS = Object.freeze([
  'calendar', 'clock', 'list-todo', 'shopping-bag', 'shopping-cart', 'coffee',
  'utensils', 'cooking-pot', 'plane', 'train', 'car', 'map',
  'compass', 'book', 'book-open', 'graduation-cap', 'wallet', 'piggy-bank',
  'house', 'washing-machine', 'sprout', 'heart', 'heart-pulse', 'baby',
  'paw-print', 'cat', 'dog', 'code', 'terminal', 'pencil',
  'notebook-pen', 'music', 'headphones', 'film', 'camera', 'image',
  'sun', 'cloud', 'gift', 'lightbulb', 'sparkles', 'star',
  'briefcase', 'dumbbell', 'palette', 'gamepad-2', 'globe', 'leaf',
]);
export const ICON_COLORS = Object.freeze(['rose', 'orange', 'amber', 'green', 'teal', 'blue', 'indigo', 'violet']);

export function iconColor(uid) {
  let hash = 2166136261;
  for (const ch of String(uid)) hash = Math.imul(hash ^ ch.codePointAt(0), 16777619);
  return ICON_COLORS[(hash >>> 0) % ICON_COLORS.length];
}

export function checkIcon(raw, uid, { nullable = false } = {}) {
  if (raw === null && nullable) return null;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) ||
      Object.keys(raw).some(key => key !== 'name' && key !== 'color') ||
      !SESSION_ICONS.includes(raw.name) ||
      (Object.hasOwn(raw, 'color') && !ICON_COLORS.includes(raw.color))) {
    throw new AppError(400, 'bad_icon', '图标或颜色不在可选清单里');
  }
  return { name: raw.name, color: Object.hasOwn(raw, 'color') ? raw.color : iconColor(uid) };
}
