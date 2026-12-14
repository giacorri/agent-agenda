import type { Database } from 'bun:sqlite';
import type { WsMessage } from '../types';
import { KEYS, BUILTIN } from '../recurring/config';
import {
  OUTCOMES, claimDue, finishRun, getItem, getRun, globalSettings, listItems, listRuns, recordHeartbeat, requestRun,
  runnerStatus, startRun, syncDefinitions, weekEvents, type Outcome, type SyncDir,
} from '../recurring/store';

type Broadcast = (m: WsMessage) => void;
const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { 'Content-Type': 'application/json' } });

async function body(req: Request): Promise<Record<string, unknown> | null> {
  try { const b = await req.json(); return b && typeof b === 'object' ? b as Record<string, unknown> : null; }
  catch { return null; }
}

/** Last run of each recurring, for the list. */
function summary(db: Database) {
  return listItems(db).map((it) => ({ ...it, last_run: listRuns(db, it.id, 1)[0] ?? null }));
}

/**
 * /api/recurring                      GET  definitions (effective values + sources), global settings, runner heartbeats
 * /api/recurring/heartbeat            PUT  the runner reports a tick (scheduled or by hand)
 * /api/recurring/sync                 PUT  the runner's scan of the folders (replaces the definitions)
 * /api/recurring/due                  POST what the runner should run now (closes missed slots)
 * /api/recurring/week?from&to         GET  slots and upstream events in [from, to)
 * /api/recurring/:id                  GET  one definition with its run history
 * /api/recurring/:id/run-now          POST ask the runner to run it at its next tick
 * /api/recurring/:id/runs             POST start a run (409 while another is in progress)
 * /api/recurring/:id/runs/:runId      PATCH record its outcome
 */
export async function handleRecurringRequest(req: Request, url: URL, db: Database, broadcast: Broadcast): Promise<Response> {
  const parts = url.pathname.replace(/^\/api\/recurring\/?/, '').split('/').filter(Boolean).map(decodeURIComponent);
  const changed = () => broadcast({ type: 'recurring.updated' });
  const now = new Date();

  if (parts.length === 0 && req.method === 'GET') {
    return json({ settings: globalSettings(db), keys: KEYS, builtin: BUILTIN, items: summary(db), runner: runnerStatus(db) });
  }
  if (parts[0] === 'heartbeat' && parts.length === 1 && req.method === 'PUT') {
    const b = await body(req);
    if (!b) return json({ error: 'invalid JSON' }, 400);
    const str = (k: string) => (typeof b[k] === 'string' ? (b[k] as string).slice(0, 200) : '');
    recordHeartbeat(db, { scheduled: b.scheduled === true, host: str('host'), interval: str('interval'), version: str('version') }, now.toISOString());
    changed();
    return json(runnerStatus(db));
  }
  if (parts[0] === 'sync' && parts.length === 1 && req.method === 'PUT') {
    const b = await body(req);
    if (!b || !Array.isArray(b.dirs)) return json({ error: 'dirs (array) required' }, 400);
    const res = syncDefinitions(db, b.dirs as SyncDir[], now.toISOString());
    changed();
    return json({ ...res, items: summary(db) });
  }
  if (parts[0] === 'due' && parts.length === 1 && req.method === 'POST') {
    const res = claimDue(db, now);
    if (res.skipped.length) changed();
    return json(res);
  }
  if (parts[0] === 'week' && parts.length === 1 && req.method === 'GET') {
    const from = new Date(url.searchParams.get('from') ?? '');
    const to = new Date(url.searchParams.get('to') ?? '');
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || to <= from || to.getTime() - from.getTime() > 32 * 86_400_000) {
      return json({ error: 'from and to (ISO, at most 32 days apart) required' }, 400);
    }
    return json(weekEvents(db, from, to));
  }

  const id = parts[0];
  if (!id) return json({ error: 'not found' }, 404);
  if (parts.length === 1 && req.method === 'GET') {
    const item = getItem(db, id);
    return item ? json({ ...item, runs: listRuns(db, id) }) : json({ error: 'not found' }, 404);
  }
  if (parts[1] === 'run-now' && parts.length === 2 && req.method === 'POST') {
    const b = (await body(req)) ?? {};
    if (!requestRun(db, id, b.no_agent === true, now.toISOString())) return json({ error: 'not found' }, 404);
    changed();
    return json(getItem(db, id));
  }
  if (parts[1] === 'runs' && parts.length === 2 && req.method === 'POST') {
    const b = (await body(req)) ?? {};
    const res = startRun(db, id, {
      slot: typeof b.slot === 'string' ? b.slot : null, manual: b.manual === true, no_agent: b.no_agent === true,
    }, now);
    if (!res.ok) return json({ error: res.error }, res.status);
    changed();
    return json(res.run, 201);
  }
  if (parts[1] === 'runs' && parts.length === 3 && req.method === 'PATCH') {
    const b = await body(req);
    if (!b) return json({ error: 'invalid JSON' }, 400);
    const run = getRun(db, parts[2]);
    if (!run || run.recurring_id !== id) return json({ error: 'not found' }, 404);
    if (b.outcome !== undefined && !OUTCOMES.includes(b.outcome as Outcome)) {
      return json({ error: `outcome must be one of ${OUTCOMES.join(', ')}` }, 400);
    }
    const str = (k: string) => (b[k] === undefined ? undefined : b[k] === null ? null : String(b[k]));
    const next = finishRun(db, run.id, {
      outcome: b.outcome as Outcome | undefined, reason: str('reason'), output_tail: str('output_tail'),
      link: str('link'), run_dir: str('run_dir'),
    }, now,
    (task, created) => broadcast({ type: created ? 'task.created' : 'task.updated', task }),
    (note) => broadcast({ type: 'note.added', task_id: note.task_id, note }));
    changed();
    return json(next);
  }
  return json({ error: 'not found' }, 404);
}
