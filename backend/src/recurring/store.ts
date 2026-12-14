// Recurring checks in the database. The definitions themselves live as files in the
// user's own repositories; the host runner (`agenda-cron`) scans them and syncs the raw
// manifests here. This file keeps those raw manifests, the run history, the open run
// requests and the agenda card each recurring reports to. The effective settings are
// resolved at read time, so a change of the global defaults shows at once.
import type { Database } from 'bun:sqlite';
import { newId } from '../ids';
import { getTask, insertNote, insertTask } from '../db';
import { getScope, getSettings } from '../config-db';
import type { Note, Task } from '../types';
import { fill, ms, resolve, type Effective } from './config';
import { daysTimeToCron, localDate, occurrences, parseCron, parseDuration, previousSlot } from './schedule';

type Obj = Record<string, unknown>;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS recurring (
  id          TEXT PRIMARY KEY,
  dir         TEXT NOT NULL,
  path        TEXT NOT NULL,
  manifest    TEXT NOT NULL DEFAULT '{}',
  folder      TEXT NOT NULL DEFAULT '{}',
  load_error  TEXT,
  synced_at   TEXT NOT NULL,
  card_id     TEXT,
  run_request TEXT
);
CREATE TABLE IF NOT EXISTS recurring_runs (
  id           TEXT PRIMARY KEY,
  recurring_id TEXT NOT NULL REFERENCES recurring(id) ON DELETE CASCADE,
  slot         TEXT,
  manual       INTEGER NOT NULL DEFAULT 0,
  no_agent     INTEGER NOT NULL DEFAULT 0,
  started_at   TEXT NOT NULL,
  ended_at     TEXT,
  outcome      TEXT NOT NULL,
  reason       TEXT,
  output_tail  TEXT,
  link         TEXT,
  run_dir      TEXT,
  card_id      TEXT
);
CREATE INDEX IF NOT EXISTS idx_rruns_rec ON recurring_runs(recurring_id, started_at);
CREATE TABLE IF NOT EXISTS recurring_runner (
  kind     TEXT PRIMARY KEY,
  at       TEXT NOT NULL,
  host     TEXT NOT NULL DEFAULT '',
  interval TEXT NOT NULL DEFAULT '',
  version  TEXT NOT NULL DEFAULT ''
);
`;

export function ensureRecurringTables(db: Database): void { db.exec(SCHEMA); }

/** Outcomes. `running` and `agent_running` are in progress; `retry` leaves the slot open. */
export const OUTCOMES = ['running', 'ok', 'failed', 'agent_running', 'agent_done', 'agent_blocked', 'agent_error', 'retry', 'skipped'] as const;
export type Outcome = typeof OUTCOMES[number];
const IN_PROGRESS = new Set<Outcome>(['running', 'agent_running']);
const FAILURES = new Set<Outcome>(['failed', 'agent_done', 'agent_blocked', 'agent_error']);

export interface Run {
  id: string; recurring_id: string; slot: string | null; manual: boolean; no_agent: boolean;
  started_at: string; ended_at: string | null; outcome: Outcome; reason: string | null;
  output_tail: string | null; link: string | null; run_dir: string | null; card_id: string | null;
}

interface Row { id: string; dir: string; path: string; manifest: string; folder: string; load_error: string | null; synced_at: string; card_id: string | null; run_request: string | null }

export interface Item {
  id: string; dir: string; path: string; synced_at: string; card_id: string | null;
  run_request: { at: string; no_agent: boolean } | null;
  effective: Effective; runnable: boolean;
}

// ---- global settings -------------------------------------------------------

export const GLOBAL_BUILTIN = { dirs: [] as string[], tick: '15m' };

export interface GlobalSettings {
  dirs: string[]; tick: string; defaults: Obj;
  sources: { dirs: string; tick: string; defaults: string };
  errors: string[];
}

export function globalSettings(db: Database): GlobalSettings {
  const s = getSettings(db);
  const errors: string[] = [];
  let defaults: Obj = {};
  if (s['recurring.defaults']) {
    try {
      const v = JSON.parse(s['recurring.defaults']);
      if (v && typeof v === 'object' && !Array.isArray(v)) defaults = v; else errors.push('recurring.defaults must be a JSON object');
    } catch { errors.push('recurring.defaults is not valid JSON'); }
  }
  let dirs = GLOBAL_BUILTIN.dirs;
  const rawDirs = s['recurring.dirs'];
  if (rawDirs) {
    try { const v = JSON.parse(rawDirs); dirs = Array.isArray(v) ? v.map(String) : [String(v)]; }
    catch { dirs = rawDirs.split(/[\n,]/).map((d) => d.trim()).filter(Boolean); }
  }
  return {
    dirs, tick: s['recurring.tick'] || GLOBAL_BUILTIN.tick, defaults,
    sources: { dirs: rawDirs ? 'global' : 'builtin', tick: s['recurring.tick'] ? 'global' : 'builtin', defaults: s['recurring.defaults'] ? 'global' : 'builtin' },
    errors,
  };
}

// ---- runner heartbeat ------------------------------------------------------

export interface Heartbeat { at: string; host: string; interval: string; version: string }
export interface RunnerStatus { scheduled: Heartbeat | null; manual: Heartbeat | null }

/** The runner reports itself at every tick. A scheduled tick (launchd, cron, a systemd
 *  timer) and one started by hand are kept apart: only the first proves the automatic
 *  runs are on. `at` is the agenda's clock, so a host with a wrong clock cannot fake it. */
export function recordHeartbeat(db: Database, hb: { scheduled: boolean; host: string; interval: string; version: string }, nowIso: string): void {
  db.run(`INSERT INTO recurring_runner (kind,at,host,interval,version) VALUES (?,?,?,?,?)
          ON CONFLICT(kind) DO UPDATE SET at=excluded.at, host=excluded.host, interval=excluded.interval, version=excluded.version`,
    [hb.scheduled ? 'scheduled' : 'manual', nowIso, hb.host, hb.interval, hb.version]);
}

export function runnerStatus(db: Database): RunnerStatus {
  const rows = db.query('SELECT * FROM recurring_runner').all() as Array<Heartbeat & { kind: string }>;
  const get = (k: string): Heartbeat | null => {
    const r = rows.find((x) => x.kind === k);
    return r ? { at: r.at, host: r.host, interval: r.interval, version: r.version } : null;
  };
  return { scheduled: get('scheduled'), manual: get('manual') };
}

// ---- definitions -----------------------------------------------------------

function toItem(db: Database, r: Row, g = globalSettings(db)): Item {
  const eff = resolve(r.id, JSON.parse(r.manifest), JSON.parse(r.folder), g.defaults);
  if (r.load_error) eff.errors.unshift(r.load_error);
  return {
    id: r.id, dir: r.dir, path: r.path, synced_at: r.synced_at, card_id: r.card_id,
    run_request: r.run_request ? JSON.parse(r.run_request) : null,
    effective: eff, runnable: eff.errors.length === 0 && eff.values.enabled === true,
  };
}

export function listItems(db: Database): Item[] {
  const g = globalSettings(db);
  return (db.query('SELECT * FROM recurring ORDER BY id').all() as Row[]).map((r) => toItem(db, r, g));
}

export function getItem(db: Database, id: string): Item | null {
  const r = db.query('SELECT * FROM recurring WHERE id = ?').get(id) as Row | undefined;
  return r ? toItem(db, r) : null;
}

export interface SyncDir { path: string; defaults?: Obj; error?: string; items?: Array<{ id: string; path: string; manifest?: Obj; error?: string }> }

/** Replace the definitions with what the runner found on disk. History of a
 *  recurring whose folder is gone goes with it. */
export function syncDefinitions(db: Database, dirs: SyncDir[], nowIso: string): { ids: string[]; errors: string[] } {
  const seen = new Set<string>(), errors: string[] = [];
  db.transaction(() => {
    for (const d of dirs) {
      if (d.error) errors.push(`${d.path}: ${d.error}`);
      for (const it of d.items ?? []) {
        if (!/^[A-Za-z0-9._-]+$/.test(it.id)) { errors.push(`${it.path}: folder name "${it.id}" is not a valid id`); continue; }
        if (seen.has(it.id)) { errors.push(`${it.path}: id "${it.id}" already used in another folder, skipped`); continue; }
        seen.add(it.id);
        db.run(
          `INSERT INTO recurring (id,dir,path,manifest,folder,load_error,synced_at) VALUES (?,?,?,?,?,?,?)
           ON CONFLICT(id) DO UPDATE SET dir=excluded.dir, path=excluded.path, manifest=excluded.manifest,
             folder=excluded.folder, load_error=excluded.load_error, synced_at=excluded.synced_at`,
          [it.id, d.path, it.path, JSON.stringify(it.manifest ?? {}), JSON.stringify(d.defaults ?? {}),
           it.error ?? d.error ?? null, nowIso]);
      }
    }
    const gone = (db.query('SELECT id FROM recurring').all() as Array<{ id: string }>).filter((r) => !seen.has(r.id));
    for (const r of gone) db.run('DELETE FROM recurring WHERE id = ?', [r.id]);
  })();
  return { ids: [...seen], errors };
}

export function requestRun(db: Database, id: string, noAgent: boolean, nowIso: string): boolean {
  return db.run('UPDATE recurring SET run_request = ? WHERE id = ?', [JSON.stringify({ at: nowIso, no_agent: noAgent }), id]).changes > 0;
}

// ---- runs ------------------------------------------------------------------

type RunRow = Omit<Run, 'manual' | 'no_agent'> & { manual: number; no_agent: number };
const toRun = (r: RunRow): Run => ({ ...r, manual: !!r.manual, no_agent: !!r.no_agent });

export function listRuns(db: Database, id: string, limit = 200): Run[] {
  return (db.query('SELECT * FROM recurring_runs WHERE recurring_id = ? ORDER BY started_at DESC, rowid DESC LIMIT ?')
    .all(id, limit) as RunRow[]).map(toRun);
}

export function getRun(db: Database, runId: string): Run | null {
  const r = db.query('SELECT * FROM recurring_runs WHERE id = ?').get(runId) as RunRow | undefined;
  return r ? toRun(r) : null;
}

export function runsBetween(db: Database, fromIso: string, toIso: string): Run[] {
  return (db.query(`SELECT * FROM recurring_runs WHERE (slot >= ? AND slot < ?) OR (slot IS NULL AND started_at >= ? AND started_at < ?)
                    ORDER BY started_at`).all(fromIso, toIso, fromIso, toIso) as RunRow[]).map(toRun);
}

/** How long a run may stay in progress before it counts as abandoned (runner killed, Mac off). */
function staleAfter(item: Item, g: GlobalSettings): number {
  const e = item.effective;
  return ms(e, 'precondition_timeout') + ms(e, 'check_timeout') + ms(e, 'agent.timeout') + parseDurationSafe(g.tick) + 600_000;
}
function parseDurationSafe(v: string): number { try { return parseDuration(v); } catch { return parseDuration(GLOBAL_BUILTIN.tick); } }

function closeStale(db: Database, item: Item, g: GlobalSettings, now: Date): void {
  const limit = staleAfter(item, g);
  for (const r of listRuns(db, item.id, 20)) {
    if (IN_PROGRESS.has(r.outcome) && now.getTime() - Date.parse(r.started_at) > limit) {
      db.run(`UPDATE recurring_runs SET outcome='agent_error', ended_at=?, reason=? WHERE id=?`,
        [now.toISOString(), 'the runner stopped before this run ended', r.id]);
    }
  }
}

export type StartResult = { ok: true; run: Run } | { ok: false; status: number; error: string };

export function startRun(db: Database, id: string, f: { slot?: string | null; manual?: boolean; no_agent?: boolean; outcome?: Outcome; reason?: string }, now: Date): StartResult {
  const item = getItem(db, id);
  if (!item) return { ok: false, status: 404, error: `no recurring "${id}"` };
  const g = globalSettings(db);
  closeStale(db, item, g, now);
  const outcome = f.outcome ?? 'running';
  if (IN_PROGRESS.has(outcome) && listRuns(db, id, 20).some((r) => IN_PROGRESS.has(r.outcome))) {
    return { ok: false, status: 409, error: 'a run of this recurring is already in progress' };
  }
  const run: Run = {
    id: newId(), recurring_id: id, slot: f.slot ?? null, manual: !!f.manual, no_agent: !!f.no_agent,
    started_at: now.toISOString(), ended_at: IN_PROGRESS.has(outcome) ? null : now.toISOString(),
    outcome, reason: f.reason ?? null, output_tail: null, link: null, run_dir: null, card_id: null,
  };
  db.run(`INSERT INTO recurring_runs (id,recurring_id,slot,manual,no_agent,started_at,ended_at,outcome,reason)
          VALUES (?,?,?,?,?,?,?,?,?)`,
    [run.id, id, run.slot, run.manual ? 1 : 0, run.no_agent ? 1 : 0, run.started_at, run.ended_at, outcome, run.reason]);
  if (f.manual) db.run('UPDATE recurring SET run_request = NULL WHERE id = ?', [id]);
  prune(db, item);
  return { ok: true, run };
}

function prune(db: Database, item: Item): void {
  const keep = Math.max(1, Number(item.effective.values.history_keep) || 1);
  db.run(`DELETE FROM recurring_runs WHERE recurring_id = ? AND id NOT IN
          (SELECT id FROM recurring_runs WHERE recurring_id = ? ORDER BY started_at DESC, rowid DESC LIMIT ?)`,
    [item.id, item.id, keep]);
}

export interface RunPatch { outcome?: Outcome; reason?: string | null; output_tail?: string | null; link?: string | null; run_dir?: string | null }

/** Record what a run did; a final failure also writes to the recurring's agenda card. */
export function finishRun(db: Database, runId: string, p: RunPatch, now: Date, broadcastTask: (t: Task, created: boolean) => void, broadcastNote: (n: Note) => void): Run | null {
  const run = getRun(db, runId);
  if (!run) return null;
  const outcome = p.outcome ?? run.outcome;
  const next: Run = {
    ...run, outcome,
    reason: p.reason !== undefined ? p.reason : run.reason,
    output_tail: p.output_tail !== undefined ? p.output_tail : run.output_tail,
    link: p.link !== undefined ? p.link : run.link,
    run_dir: p.run_dir !== undefined ? p.run_dir : run.run_dir,
    ended_at: IN_PROGRESS.has(outcome) ? null : now.toISOString(),
  };
  const item = getItem(db, run.recurring_id);
  if (item && !IN_PROGRESS.has(outcome) && IN_PROGRESS.has(run.outcome)) {
    next.card_id = reportToCard(db, item, next, broadcastTask, broadcastNote);
  }
  db.run(`UPDATE recurring_runs SET outcome=?, reason=?, output_tail=?, link=?, run_dir=?, ended_at=?, card_id=? WHERE id=?`,
    [next.outcome, next.reason, next.output_tail, next.link, next.run_dir, next.ended_at, next.card_id, runId]);
  return next;
}

const isOpen = (t: Task | null) => !!t && t.status !== 'done' && t.status !== 'shelved';

function reportToCard(db: Database, item: Item, run: Run, broadcastTask: (t: Task, created: boolean) => void, broadcastNote: (n: Note) => void): string | null {
  const v = item.effective.values;
  const failure = FAILURES.has(run.outcome);
  if (failure && v.on_failure === 'nothing') return null;
  if (!failure && !(run.outcome === 'ok' && v.pass_note === true)) return null;
  const vars: Record<string, string> = {
    id: item.id, name: item.effective.name, outcome: run.outcome, reason: run.reason ?? '',
    link: run.link ?? '', run_dir: run.run_dir ?? '', slot: run.slot ?? run.started_at,
    output: run.output_tail ? '```\n' + run.output_tail + '\n```' : '',
  };
  const existing = item.card_id ? getTask(db, item.card_id) : null;
  const nowIso = new Date().toISOString();
  const addNote = (taskId: string, body: string) => {
    const note: Note = { id: newId(), task_id: taskId, body: body.trim(), kind: 'text', created_at: nowIso, agent_session: null };
    insertNote(db, note);
    broadcastNote(note);
  };
  if (!failure) {
    if (!isOpen(existing)) return null;
    addNote(existing!.id, fill(v['card.pass_note'] as string, vars));
    return existing!.id;
  }
  if (isOpen(existing)) {
    addNote(existing!.id, fill(v['card.note'] as string, vars));
    return existing!.id;
  }
  const scopeKey = (v['card.scope'] as string) || (v.scope as string);
  const scopeTag = scopeKey ? getScope(db, scopeKey)?.tag : '';
  const tags = [...(v['card.tags'] as string[])];
  if (scopeTag && !tags.includes(scopeTag)) tags.push(scopeTag);
  const steps = [run.outcome === 'agent_done' && run.link ? fill(v['card.step_review'] as string, vars)
    : run.run_dir ? fill(v['card.step_read'] as string, vars) : ''].filter(Boolean);
  const t: Task = {
    id: newId(), title: fill(v['card.title'] as string, vars), summary: fill(v['card.summary'] as string, vars),
    due_at: '', remind_at: '', status: 'pending', priority: Number(v['card.priority']) || 2,
    services: v['card.category'] as string[], tags, source: 'agent', requester: null, people: [], client: null,
    closing: null, agent_session: null, agent_cwd: item.path, created_at: nowIso, completed_at: null, notified_at: null, steps,
  };
  insertTask(db, t);
  broadcastTask(t, true);
  addNote(t.id, fill(v['card.note'] as string, vars));
  db.run('UPDATE recurring SET card_id = ? WHERE id = ?', [t.id, item.id]);
  return t.id;
}

// ---- what is due -----------------------------------------------------------

export interface DueEntry { id: string; slot: string | null; manual: boolean; no_agent: boolean; effective: Effective; path: string; dir: string }

/** What the runner should run now. Slots too late to run, or retried for too long, are
 *  closed here as `skipped` so they stop coming back. */
export function claimDue(db: Database, now: Date): { due: DueEntry[]; skipped: Run[] } {
  const g = globalSettings(db);
  const tickMs = parseDurationSafe(g.tick);
  const due: DueEntry[] = [], skipped: Run[] = [];
  for (const item of listItems(db)) {
    closeStale(db, item, g, now);
    const runs = listRuns(db, item.id, 50);
    if (runs.some((r) => IN_PROGRESS.has(r.outcome))) continue;
    const base = { id: item.id, effective: item.effective, path: item.path, dir: item.dir };
    if (item.run_request && item.effective.errors.length === 0) {
      due.push({ ...base, slot: null, manual: true, no_agent: item.run_request.no_agent });
      continue;
    }
    const e = item.effective;
    if (!item.runnable || !e.cron) continue;
    const lateMax = e.values.catch_up === true ? ms(e, 'max_lateness') : tickMs;
    const lookback = Math.max(lateMax, ms(e, 'retry_for')) + 8 * 86_400_000;
    const slot = previousSlot(parseCron(e.cron), e.timezone, now, lookback);
    if (!slot) continue;
    const slotIso = slot.toISOString();
    const forSlot = runs.filter((r) => r.slot === slotIso);
    if (forSlot.some((r) => r.outcome !== 'retry')) continue;
    const late = now.getTime() - slot.getTime();
    const skip = (reason: string) => {
      const res = startRun(db, item.id, { slot: slotIso, outcome: 'skipped', reason }, now);
      if (res.ok) skipped.push(res.run);
    };
    if (!forSlot.length) {
      if (late > lateMax) {
        skip(e.values.catch_up === true ? `missed by more than max_lateness (${e.values.max_lateness})` : 'missed and catch_up is off');
        continue;
      }
    } else {
      if (late > ms(e, 'retry_for')) { skip(`still not runnable after retry_for (${e.values.retry_for}): ${forSlot[0].reason ?? ''}`.trim()); continue; }
      if (now.getTime() - Date.parse(forSlot[0].started_at) < ms(e, 'retry_every')) continue;
    }
    due.push({ ...base, slot: slotIso, manual: false, no_agent: false });
  }
  return { due, skipped };
}

// ---- the week ----------------------------------------------------------------

export interface WeekEvent { recurring_id: string; kind: 'check' | 'upstream'; at: string; name: string; icon: string; run: Run | null }

/** Slots and upstream events of every recurring in [from, to), each slot with its last run. */
export function weekEvents(db: Database, from: Date, to: Date): WeekEvent[] {
  const out: WeekEvent[] = [];
  const runs = runsBetween(db, from.toISOString(), to.toISOString());
  for (const item of listItems(db)) {
    const e = item.effective;
    if (e.cron && e.values.enabled === true) {
      for (const at of occurrences(parseCron(e.cron), e.timezone, from, to)) {
        const iso = at.toISOString();
        // A manual run (no slot) counts for the slot of its own local day, so the grid
        // shows the same latest outcome as the card instead of "waiting".
        const day = localDate(at, e.timezone);
        const mine = runs.filter((r) => r.recurring_id === item.id
          && (r.slot === iso || (r.slot === null && localDate(new Date(r.started_at), e.timezone) === day)));
        out.push({ recurring_id: item.id, kind: 'check', at: iso, name: e.name, icon: e.values.icon as string, run: mine.at(-1) ?? null });
      }
    }
    for (const u of e.values.upstream as Obj[]) {
      try {
        const expr = typeof u.cron === 'string' ? u.cron : daysTimeToCron(u.days as string[], String(u.time));
        const tz = typeof u.timezone === 'string' ? u.timezone : e.timezone;
        for (const at of occurrences(parseCron(expr), tz, from, to)) {
          out.push({ recurring_id: item.id, kind: 'upstream', at: at.toISOString(), name: String(u.name), icon: String(u.icon ?? 'clock'), run: null });
        }
      } catch { /* reported in the definition's errors */ }
    }
  }
  return out.sort((a, b) => a.at.localeCompare(b.at));
}

export { localDate };
