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

/** Keys shown in a card's effective-settings table, in this order. */
export const SHOWN_KEYS = [
  'enabled', 'scope', 'cron', 'days', 'time', 'timezone', 'workdir', 'check', 'check_timeout', 'retry_exit',
  'precondition', 'precondition_timeout', 'retry_every', 'retry_for', 'catch_up', 'max_lateness',
  'on_failure', 'pass_note', 'history_keep', 'output_lines', 'runs_dir',
  'agent.engine', 'agent.command', 'agent.model', 'agent.args', 'agent.prompt', 'agent.skill', 'agent.timeout',
  'agent.worktree', 'agent.worktree_base', 'agent.branch',
  'card.title', 'card.scope', 'card.category', 'card.tags', 'card.priority',
];

export function showValue(v: unknown): string {
  if (Array.isArray(v)) return v.length ? v.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ') : '—';
  if (v === '' || v === null || v === undefined) return '—';
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}
