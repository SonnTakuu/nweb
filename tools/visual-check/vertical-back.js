// Evaluate in the WK page while the native Back button is visible. For a baseline
// shell without the field, supply its XCUITest frame in web viewport coordinates.
(nativeRect) => {
  const rect = nativeRect ?? (typeof NC !== 'undefined' ? NC.layout?.verticalBackRect : null);
  if (!rect) return null; // No geometry means not sampled, not passed.
  const { x, y, width, height } = rect;
  if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0)
    throw new Error('Invalid native Back rectangle');
  const issues = [];
  const bar = document.querySelector('html.dqcb.natchrome #pv:not(.q) .pbar');
  if (bar && bar.checkVisibility({opacityProperty: true, visibilityProperty: true})) {
    const r = bar.getBoundingClientRect(), gap = r.top - (y + height);
    if (gap < 16) issues.push({kind: 'vertical-back-spacing', severity: 'error',
      msg: `Photo toolbar gap ${gap.toFixed(2)}px < 16px`, rects: [r.toJSON()]});
  }
  for (const button of document.querySelectorAll('button,[role="button"]')) {
    if (button.matches(':disabled,[aria-disabled="true"]') || button.closest('[inert]')) continue;
    const r = button.getBoundingClientRect();
    const left = Math.max(r.left, x), top = Math.max(r.top, y);
    const right = Math.min(r.right, x + width), bottom = Math.min(r.bottom, y + height);
    if (left >= right || top >= bottom) continue;
    // WK hit testing excludes hidden buttons, clipped toolbar children and web overlays.
    // The native button is outside the DOM, so it cannot mask a hit here.
    const fractions = [0.1, 0.5, 0.9];
    if (fractions.some(a => fractions.some(b => button.contains(document.elementFromPoint(
      left + a * (right - left), top + b * (bottom - top)))))) {
      issues.push({kind: 'vertical-back-overlap', severity: 'error',
        msg: button.getAttribute('aria-label') || button.id || button.textContent.trim(),
        rects: [r.toJSON()], focus: {x: left, y: top, width: right - left, height: bottom - top}});
    }
  }
  return {rect, issues};
}
