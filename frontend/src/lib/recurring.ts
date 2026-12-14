// Pure logic of the recurring-checks page: which week, which hours to draw, where each
// event sits, and how a run outcome looks. No stores, no Svelte: tested in recurring.test.ts.

export type Outcome = 'running' | 'ok' | 'failed' | 'agent_running' | 'agent_done' | 'agent_blocked' | 'agent_error' | 'retry' | 'skipped';
export type Source = 'manifest' | 'folder' | 'global' | 'builtin' | string;

export interface RecurringRun {
  id: string; recurring_id: string; slot: string | null; manual: boolean; no_agent: boolean;
  started_at: string; ended_at: string | null; outcome: Outcome; reason: string | null;
  output_tail: string | null; link: string | null; run_dir: string | null; card_id: string | null;
}

export interface Effective {
  id: string; name: string; values: Record<string, unknown>; sources: Record<string, Source>;
  cron: string | null; timezone: string; errors: string[];
}

export interface RecurringItem {
  id: string; dir: string; path: string; synced_at: string; card_id: string | null;
  run_request: { at: string; no_agent: boolean } | null;
  effective: Effective; runnable: boolean; last_run: RecurringRun | null; runs?: RecurringRun[];
}

export interface RecurringSettings {
  dirs: string[]; tick: string; defaults: Record<string, unknown>;
  sources: { dirs: string; tick: string; defaults: string }; errors: string[];
}

export interface WeekEvent {
  recurring_id: string; kind: 'check' | 'upstream'; at: string; name: string; icon: string; run: RecurringRun | null;
}

export interface Heartbeat { at: string; host: string; interval: string; version: string }
export interface RunnerInfo { scheduled: Heartbeat | null; manual: Heartbeat | null }

function durationMs(v: string): number | null {
  const m = /^\s*(\d+(?:\.\d+)?)\s*([smhd]?)\s*$/.exec(v);
  return m ? Number(m[1]) * { '': 1, s: 1, m: 60, h: 3600, d: 86400 }[m[2] as '' | 's' | 'm' | 'h' | 'd'] * 1000 : null;
}

/** Whether the automatic runs are on: the last scheduled tick is at most about two
 *  intervals old (one late tick is tolerated). A tick started by hand never counts. */
export function runnerState(r: RunnerInfo | null | undefined, now: Date, tick: string): { on: boolean; last: Date | null; next: Date | null } {
  const hb = r?.scheduled;
  if (!hb) return { on: false, last: null, next: null };
  const every = durationMs(hb.interval) ?? durationMs(tick) ?? 15 * 60_000;
  const last = new Date(hb.at);
  const on = now.getTime() - last.getTime() <= 2 * every + 60_000;
  return { on, last, next: on ? new Date(last.getTime() + every) : null };
}

/** State shown for a slot or a card: a run outcome, or where the slot stands without one. */
export type State = Outcome | 'waiting' | 'planned' | 'disabled' | 'error';

export function startOfWeek(d: Date): Date {
  const x = new Date(d);
  x.setDate(x.getDate() - ((x.getDay() + 6) % 7));
  x.setHours(0, 0, 0, 0);
  return x;
}

export function addDays(d: Date, n: number): Date {
  const x = new Date(d);
  x.setDate(x.getDate() + n);
  return x;
}

/** Monday-based day index (0 = Monday) of an instant, in local time. */
export const dayIndex = (d: Date): number => (d.getDay() + 6) % 7;

/** Hours to draw: an hour before the first event to two after the last (and around now). */
export function hourRange(events: WeekEvent[], now: Date | null): { from: number; to: number } {
  const hours = events.map((e) => new Date(e.at).getHours());
  if (now) hours.push(now.getHours());
  if (!hours.length) return { from: 8, to: 18 };
  return { from: Math.max(0, Math.min(...hours) - 1), to: Math.min(24, Math.max(...hours) + 2) };
}

/** Vertical offset of an instant inside the drawn hour range. */
export const offset = (d: Date, from: number, hourPx: number): number =>
  (d.getHours() - from + d.getMinutes() / 60) * hourPx;

/** Events of one day with their top offset. A block that would overlap the one above is
 *  pushed just below it: its label keeps the exact time, so nothing is hidden or squeezed. */
export function place(events: WeekEvent[], from: number, hourPx: number, blockPx: number): Array<{ ev: WeekEvent; top: number }> {
  const out: Array<{ ev: WeekEvent; top: number }> = [];
  let bottom = -Infinity;
  for (const ev of [...events].sort((a, b) => a.at.localeCompare(b.at))) {
    const top = Math.max(offset(new Date(ev.at), from, hourPx), bottom + 3);
    out.push({ ev, top });
    bottom = top + blockPx;
  }
  return out;
}

export function slotState(ev: WeekEvent, now: Date): State {
  if (ev.run) return ev.run.outcome;
  return Date.parse(ev.at) <= now.getTime() ? 'waiting' : 'planned';
}

export function itemState(it: RecurringItem): State {
  if (it.effective.errors.length) return 'error';
  if (it.effective.values.enabled !== true) return 'disabled';
  return it.last_run?.outcome ?? 'planned';
}

/** Colour family of a state, matching the CSS classes of the page. */
export function tone(s: State): 'ok' | 'bad' | 'busy' | 'done' | 'wait' | 'idle' {
  switch (s) {
    case 'ok': return 'ok';
    case 'failed': case 'agent_blocked': case 'agent_error': case 'error': return 'bad';
    case 'running': case 'agent_running': return 'busy';
    case 'agent_done': return 'done';
    case 'retry': case 'waiting': return 'wait';
    default: return 'idle';
  }
}

export const STATE_ICON: Record<State, string> = {
  ok: 'check', failed: 'alert', agent_running: 'bot', agent_done: 'link', agent_blocked: 'lock',
  agent_error: 'alert', running: 'clock', retry: 'clock', skipped: 'close', waiting: 'clock',
  planned: 'calendar', disabled: 'close', error: 'alert',
};

/** Settings of a card's Details, grouped as a person reads them. Each key's label is the
 *  message `rc_k_<key with dots as underscores>`. */
export const GROUPS: Array<{ key: 'schedule' | 'check' | 'failure' | 'card' | 'history'; keys: string[] }> = [
  { key: 'schedule', keys: ['enabled', 'cron', 'days', 'time', 'timezone', 'catch_up', 'max_lateness', 'retry_every', 'retry_for'] },
  { key: 'check', keys: ['workdir', 'check', 'check_timeout', 'retry_exit', 'precondition', 'precondition_timeout', 'output_lines'] },
  { key: 'failure', keys: ['on_failure', 'launcher', 'launcher_session', 'launcher_start', 'launcher_open', 'agent.engine', 'agent.model',
    'agent.command', 'agent.args', 'agent.prompt', 'agent.skill', 'agent.timeout', 'agent.worktree', 'agent.worktree_base', 'agent.branch'] },
  { key: 'card', keys: ['scope', 'card.title', 'card.scope', 'card.category', 'card.tags', 'card.priority', 'pass_note'] },
  { key: 'history', keys: ['history_keep', 'runs_dir'] },
];

/** A value set by the check, its folder or the agenda, rather than the code default. */
export const isSet = (it: RecurringItem, key: string): boolean => (it.effective.sources[key] ?? 'builtin') !== 'builtin';

/** Keys of a group to show: only the values that differ from the code default, or all. */
export const rowsOf = (it: RecurringItem, keys: string[], all: boolean): string[] => keys.filter((k) => all || isSet(it, k));

/** Effective value of a key as shown, with the schedule resolved by the backend. */
export function valueOf(it: RecurringItem, key: string): string {
  if (key === 'timezone') return it.effective.timezone;
  if (key === 'cron') return it.effective.cron ?? '—';
  return showValue(it.effective.values[key]);
}

export function showValue(v: unknown): string {
  if (Array.isArray(v)) return v.length ? v.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ') : '—';
  if (v === '' || v === null || v === undefined) return '—';
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}
