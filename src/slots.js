// Turns your weekly availability (UK time) into bookable slots.
const TZ = "Europe/London";

function offsetMin(ms) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", { timeZone: TZ, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })
      .formatToParts(new Date(ms)).map((x) => [x.type, x.value])
  );
  return (Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute) - ms) / 6e4;
}
// UK wall-clock time -> epoch ms (handles British Summer Time)
function ukToMs(y, m, d, hh, mm) {
  const u = Date.UTC(y, m, d, hh, mm);
  const guess = u - offsetMin(u) * 6e4;
  return u - offsetMin(guess) * 6e4;
}
function ukDate(ms) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", { timeZone: TZ, weekday: "short", year: "numeric", month: "2-digit", day: "2-digit" })
      .formatToParts(new Date(ms)).map((x) => [x.type, x.value])
  );
  return { y: +p.year, m: +p.month - 1, d: +p.day, wd: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(p.weekday) };
}
const hm = (t) => String(t || "0:0").split(":").map((n) => +n || 0);
const overlaps = (s, e, list) => list.some(([a, b]) => s < b && e > a);

const MIN_NOTICE_MS = 2 * 3600e3; // no bookings less than 2 hours ahead

/** All free start times for a session of `lenMin` minutes. busy = [[startMs, endMs], ...] */
function freeSlots(avail, lenMin, busy) {
  const out = [];
  const step = (lenMin <= 30 ? 30 : 60) * 6e4;
  const lenMs = lenMin * 6e4;
  const earliest = Date.now() + MIN_NOTICE_MS;
  const [fh, fm] = hm(avail.from), [th, tm] = hm(avail.to);
  for (let i = 0; i <= (avail.ahead || 14); i++) {
    const day = ukDate(Date.now() + i * 864e5);
    if (!(avail.days || []).includes(day.wd)) continue;
    const dayEnd = ukToMs(day.y, day.m, day.d, th, tm);
    for (let t = ukToMs(day.y, day.m, day.d, fh, fm); t + lenMs <= dayEnd; t += step) {
      if (t >= earliest && !overlaps(t, t + lenMs, busy)) out.push(t);
    }
  }
  return out;
}

module.exports = { TZ, freeSlots, overlaps };
