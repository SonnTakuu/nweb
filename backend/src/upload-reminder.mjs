const localPartsFormatter = new Map();
function localParts(at, timeZone) {
  let fmt = localPartsFormatter.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-CA', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
    localPartsFormatter.set(timeZone, fmt);
  }
  const values = Object.fromEntries(fmt.formatToParts(new Date(at)).filter((p) => p.type !== 'literal').map((p) => [p.type, p.value]));
  return {
    year: Number(values.year), month: Number(values.month), day: Number(values.day),
    date: `${values.year}-${values.month}-${values.day}`, minute: Number(values.hour) * 60 + Number(values.minute), second: Number(values.second),
  };
}

export function uploadReminderSlot(at, reminder) {
  if (!reminder || reminder.enabled !== true) return null;
  const local = localParts(at, reminder.timeZone);
  if (local.minute < reminder.startMinute || local.minute >= reminder.endMinute) return null;
  const slot = Math.floor((local.minute - reminder.startMinute) / 20);
  const slotStartMinute = reminder.startMinute + slot * 20;
  const minuteStart = Math.floor(at / 60_000) * 60_000;
  let expiration = minuteStart + 60_000;
  // Walk real minute boundaries rather than constructing an ambiguous local
  // wall time.  This gives 20:18:57 → 20:20:00 and handles DST jumps/folds.
  for (let i = 1; i <= 20; i++) {
    const probe = minuteStart + i * 60_000;
    const next = localParts(probe, reminder.timeZone);
    const nextSlotStart = next.minute >= reminder.startMinute && next.minute < reminder.endMinute
      ? reminder.startMinute + Math.floor((next.minute - reminder.startMinute) / 20) * 20 : null;
    if (next.date !== local.date || nextSlotStart === null || nextSlotStart !== slotStartMinute) { expiration = probe; break; }
  }
  return { date: local.date, slot: slotStartMinute, expiration: Math.max(Math.floor(at / 1000) + 1, Math.floor(expiration / 1000)) };
}

