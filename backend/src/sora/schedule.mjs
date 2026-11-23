// 按服务器当地时间排班。每次重算下一档，使夏令时切换后的夜间扫描仍在当地凌晨。
export function nextSoraScan(timestamp) {
  for (const hour of [3, 9, 15, 21, 27]) {
    const next = new Date(timestamp);
    next.setHours(hour, 0, 0, 0);
    if (next.getTime() > timestamp) return { at: next.getTime(), full: hour % 24 === 3 };
  }
}

export function scheduleSora(runOnce, log, now = Date.now) {
  let timer;
  function start() {
    if (timer) return;
    const current = now();
    const next = nextSoraScan(current);
    timer = setTimeout(async () => {
      timer = undefined;
      start();
      try {
        const counts = await runOnce({ full: next.full });
        log(JSON.stringify({ event: 'sora_scan', full: next.full, ...counts }));
      } catch {
        // 上游异常可能含地点、人物或文件名。
        log(JSON.stringify({ event: 'sora_scan_failed', full: next.full }));
      }
    }, next.at - current);
    timer.unref();
  }
  function stop() {
    clearTimeout(timer);
    timer = undefined;
  }
  return { start, stop };
}
