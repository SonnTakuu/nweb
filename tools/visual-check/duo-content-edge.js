// Run in the simulator's real WKWebView on each named screen (including feed as control).
// Usage: Runtime.evaluate this function with the current scene name; !ok is a failure.
(scene => {
  const column = window.NWEB_NATIVE?.column;
  if (innerWidth !== 466 || innerHeight !== 678 || window.NWEB_NATIVE?.platform !== 'ios' ||
      column?.side !== 'right' || +column.width !== 84 ||
      !document.documentElement.matches('html.dqcb.natchrome:not(.coll)')) {
    return {ok: false, issue: 'Duo outer native right column was not reached'};
  }
  // Measure full-width groups/rows and grid tracks, not their labels, bubbles or tiles.
  const anchors = {
    feed: '#view .post',
    settings: '#sx .sxs .grp',
    notifications: '#sx .sxs .grp',
    'chat-list': '#chat .imrows .imr',
    'chat-thread': '#chat .imms .imrow',
    albums: '#view .pxal',
    people: '#view .pplg',
    timeline: '#view #tl',
    search: '#phxpg[data-phxpg="search"] .phsi',
    'search-results': '#phxpg[data-phxpg="search"] .phsg',
    memory: '#memviewer > :is(.memhead,.memstage,.meminfo,.memnav,.memactions)',
    backup: '#phxpg[data-phxpg="backup"] .b62card',
  };
  const expected = innerWidth - column.width - 16;
  if (!Object.hasOwn(anchors, scene)) return {ok: false, scene, issue: 'Unknown screen'};
  const selector = anchors[scene];
  // The search panels span the screen; their padding reserves the native column.
  const contentBox = scene === 'search' || scene === 'search-results';
  const boxes = [...document.querySelectorAll(selector)].flatMap((el, i) => {
    const box = el.getBoundingClientRect(), style = getComputedStyle(el);
    if (!box.width || !box.height || !el.checkVisibility({opacityProperty: true, visibilityProperty: true}) ||
        box.bottom <= 0 || box.top >= innerHeight) return [];
    const right = box.right - (contentBox ? parseFloat(style.paddingRight) + parseFloat(style.borderRightWidth) : 0);
    return [{index: i + 1, right, ok: Math.abs(right - expected) <= 1}];
  });
  if (!boxes.length) return {ok: false, scene, selector, expected, boxes, issue: 'Content was not reached'};
  const ok = boxes.every(box => box.ok);
  return {ok, scene, selector, expected, boxes, ...(!ok && {issue: 'Content edge differs from the feed gutter'})};
})
