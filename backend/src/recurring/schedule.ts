// Schedules of recurring checks: a 5-field cron expression (or weekdays + a time, turned
// into one) read as wall-clock time in an IANA timezone. No dependency: Intl does the
// timezone maths, so a slot stays at 09:00 local across summer-time changes.

export const DAY_KEYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;

export interface Cron { minute: Set<number>; hour: Set<number>; dom: Set<number>; month: Set<number>; dow: Set<number>; domAny: boolean; dowAny: boolean }

function field(src: string, min: number, max: number, names: readonly string[] = []): Set<number> {
  const out = new Set<number>();
  for (const part of src.toLowerCase().split(',')) {
    const [range, stepStr] = part.split('/');
    const step = stepStr === undefined ? 1 : Number(stepStr);
    if (!Number.isInteger(step) || step < 1) throw new Error(`bad step in "${src}"`);
    const val = (s: string): number => {
      const i = names.indexOf(s);
      if (i >= 0) return i + min;
      const n = Number(s);
      if (!/^\d+$/.test(s) || n < min || n > max) throw new Error(`"${s}" out of ${min}-${max}`);
      return n;
    };
    let lo: number, hi: number;
    if (range === '*') { lo = min; hi = max; }
    else if (range.includes('-')) { const [a, b] = range.split('-'); lo = val(a); hi = val(b); }
    else { lo = val(range); hi = stepStr === undefined ? lo : max; }
    if (lo > hi) throw new Error(`empty range "${range}"`);
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  return out;
}

export function parseCron(expr: string): Cron {
  const f = expr.trim().split(/\s+/);
  if (f.length !== 5) throw new Error(`cron needs 5 fields, got ${f.length}: "${expr}"`);
  const dow = field(f[4], 0, 7, DAY_KEYS);
  if (dow.has(7)) { dow.delete(7); dow.add(0); }
  return {
    minute: field(f[0], 0, 59), hour: field(f[1], 0, 23), dom: field(f[2], 1, 31),
    month: field(f[3], 1, 12), dow, domAny: f[2] === '*', dowAny: f[4] === '*',
  };
}

/** Weekdays + "HH:MM" as a cron expression. */
export function daysTimeToCron(days: string[], time: string): string {
  const m = /^(\d{1,2}):(\d{2})$/.exec(time.trim());
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) throw new Error(`time must be HH:MM, got "${time}"`);
  if (!days.length) throw new Error('days is empty');
  const nums = days.map((d) => {
    const i = DAY_KEYS.indexOf(d.toLowerCase().slice(0, 3) as typeof DAY_KEYS[number]);
    if (i < 0) throw new Error(`unknown day "${d}" (use ${DAY_KEYS.join(', ')})`);
    return i;
  });
  return `${Number(m[2])} ${Number(m[1])} * * ${[...new Set(nums)].sort().join(',')}`;
}

export function validTimezone(tz: string): boolean {
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
}

export function systemTimezone(): string {
  return process.env.TZ || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}

interface Wall { y: number; mo: number; d: number; h: number; mi: number }

const fmtCache = new Map<string, Intl.DateTimeFormat>();
function wall(at: Date, tz: string): Wall {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
    fmtCache.set(tz, f);
  }
  const p: Record<string, number> = {};
  for (const x of f.formatToParts(at)) if (x.type !== 'literal') p[x.type] = Number(x.value);
  return { y: p.year, mo: p.month, d: p.day, h: p.hour, mi: p.minute };
}

/** The instant a wall-clock time in `tz` happens (a skipped spring-forward time moves later). */
export function zonedToUtc(w: Wall, tz: string): Date {
  const target = Date.UTC(w.y, w.mo - 1, w.d, w.h, w.mi);
  let guess = target;
  for (let i = 0; i < 3; i++) {
    const g = wall(new Date(guess), tz);
    const diff = Date.UTC(g.y, g.mo - 1, g.d, g.h, g.mi) - target;
    if (diff === 0) break;
    guess -= diff;
  }
  return new Date(guess);
}

/** Local date (in tz) of an instant, as YYYY-MM-DD. */
export function localDate(at: Date, tz: string): string {
  const w = wall(at, tz);
  return `${w.y}-${String(w.mo).padStart(2, '0')}-${String(w.d).padStart(2, '0')}`;
}

function dayMatches(c: Cron, y: number, mo: number, d: number): boolean {
  if (!c.month.has(mo)) return false;
  const dow = new Date(Date.UTC(y, mo - 1, d)).getUTCDay();
  const domOk = c.dom.has(d), dowOk = c.dow.has(dow);
  // Standard cron: when both day fields are restricted, either one matching is enough.
  if (!c.domAny && !c.dowAny) return domOk || dowOk;
  return domOk && dowOk;
}

/** Every slot of `c` in [from, to), as instants, oldest first. */
export function occurrences(c: Cron, tz: string, from: Date, to: Date): Date[] {
  const out: Date[] = [];
  const start = wall(new Date(from.getTime() - 86_400_000), tz);
  const day = new Date(Date.UTC(start.y, start.mo - 1, start.d));
  const end = to.getTime() + 86_400_000;
  const hours = [...c.hour].sort((a, b) => a - b), minutes = [...c.minute].sort((a, b) => a - b);
  for (; day.getTime() <= end; day.setUTCDate(day.getUTCDate() + 1)) {
    const y = day.getUTCFullYear(), mo = day.getUTCMonth() + 1, d = day.getUTCDate();
    if (!dayMatches(c, y, mo, d)) continue;
    for (const h of hours) for (const mi of minutes) {
      const at = zonedToUtc({ y, mo, d, h, mi }, tz);
      if (at >= from && at < to) out.push(at);
    }
  }
  return out;
}

/** The latest slot at or before `now`, looking back at most `lookbackMs`. */
export function previousSlot(c: Cron, tz: string, now: Date, lookbackMs: number): Date | null {
  const list = occurrences(c, tz, new Date(now.getTime() - lookbackMs), new Date(now.getTime() + 1));
  return list.length ? list[list.length - 1] : null;
}

/** "90s", "10m", "4h", "2d" or a bare number of seconds → milliseconds. */
export function parseDuration(v: unknown): number {
  if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return v * 1000;
  const m = typeof v === 'string' ? /^\s*(\d+(?:\.\d+)?)\s*(s|m|h|d)?\s*$/.exec(v) : null;
  if (!m) throw new Error(`duration must look like 90s, 10m, 4h or 2d, got ${JSON.stringify(v)}`);
  const mult = { s: 1, m: 60, h: 3600, d: 86400 }[(m[2] ?? 's') as 's' | 'm' | 'h' | 'd'];
  return Math.round(Number(m[1]) * mult * 1000);
}
