import { expect, test, beforeEach, describe } from 'bun:test';
import { openDb, getTask, listNotes } from '../src/db';
import { patchSettings, upsertScope } from '../src/config-db';
import { daysTimeToCron, occurrences, parseCron, parseDuration, previousSlot } from '../src/recurring/schedule';
import { resolve } from '../src/recurring/config';
import { claimDue, finishRun, getItem, listRuns, recordHeartbeat, requestRun, runnerStatus, startRun, syncDefinitions, weekEvents } from '../src/recurring/store';
import { handleRecurringRequest } from '../src/api/recurring';

let db: ReturnType<typeof openDb>;
beforeEach(() => { db = openDb(':memory:'); });
const noop = () => {};

const sync = (manifest: Record<string, unknown>, defaults: Record<string, unknown> = {}, id = 'images') =>
  syncDefinitions(db, [{ path: '/repo/checks', defaults, items: [{ id, path: `/repo/checks/${id}`, manifest }] }], new Date().toISOString());

describe('schedule', () => {
  test('weekdays and a time become a cron expression', () => {
    expect(daysTimeToCron(['mon', 'Thursday'], '09:05')).toBe('5 9 * * 1,4');
    expect(() => daysTimeToCron(['funday'], '09:00')).toThrow();
    expect(() => daysTimeToCron(['mon'], '25:00')).toThrow();
  });

  test('a local 09:00 slot keeps its wall-clock time across the summer-time change', () => {
    const c = parseCron('0 9 * * 1');
    const winter = occurrences(c, 'Europe/Rome', new Date('2026-03-23T00:00:00Z'), new Date('2026-03-24T00:00:00Z'));
    const summer = occurrences(c, 'Europe/Rome', new Date('2026-03-30T00:00:00Z'), new Date('2026-03-31T00:00:00Z'));
    expect(winter.map((d) => d.toISOString())).toEqual(['2026-03-23T08:00:00.000Z']);
    expect(summer.map((d) => d.toISOString())).toEqual(['2026-03-30T07:00:00.000Z']);
  });

  test('cron lists, ranges and steps', () => {
    const c = parseCron('*/30 8-9 * * mon-fri');
    const day = occurrences(c, 'UTC', new Date('2026-12-14T00:00:00Z'), new Date('2026-12-15T00:00:00Z'));
    expect(day.map((d) => d.toISOString().slice(11, 16))).toEqual(['08:00', '08:30', '09:00', '09:30']);
    expect(occurrences(c, 'UTC', new Date('2026-12-19T00:00:00Z'), new Date('2026-12-21T00:00:00Z'))).toEqual([]);
  });

  test('previous slot looks back to the last occurrence', () => {
    const s = previousSlot(parseCron('0 9 * * 1'), 'UTC', new Date('2026-12-16T12:00:00Z'), 8 * 86_400_000);
    expect(s?.toISOString()).toBe('2026-12-14T09:00:00.000Z');
  });

  test('durations', () => {
    expect(parseDuration('90s')).toBe(90_000);
    expect(parseDuration('4h')).toBe(4 * 3_600_000);
    expect(parseDuration(30)).toBe(30_000);
    expect(() => parseDuration('soon')).toThrow();
  });
});

describe('effective settings', () => {
  test('manifest beats folder beats global beats builtin, each with its source', () => {
    const e = resolve('x', { days: ['mon'], time: '09:00', check_timeout: '5m' },
      { check_timeout: '20m', retry_every: '30m', agent: { engine: 'codex' } },
      { retry_every: '2h', retry_for: '6h' });
    expect([e.values.check_timeout, e.sources.check_timeout]).toEqual(['5m', 'manifest']);
    expect([e.values.retry_every, e.sources.retry_every]).toEqual(['30m', 'folder']);
    expect([e.values.retry_for, e.sources.retry_for]).toEqual(['6h', 'global']);
    expect([e.values.max_lateness, e.sources.max_lateness]).toEqual(['3d', 'builtin']);
    expect([e.values['agent.engine'], e.sources['agent.engine']]).toEqual(['codex', 'folder']);
    expect(e.errors).toEqual([]);
  });

  test('agent.args add up from global, folder and manifest', () => {
    const e = resolve('x', { cron: '0 9 * * 1', agent: { args: ['--m'] } }, { agent: { args: ['--f'] } }, { agent: { args: ['--g'] } });
    expect(e.values['agent.args']).toEqual(['--g', '--f', '--m']);
    expect(e.sources['agent.args']).toBe('global+folder+manifest');
  });

  test('the launcher is headless by default and resolves like any key', () => {
    const cron = { cron: '0 9 * * 1' };
    expect([resolve('x', cron, {}, {}).values.launcher, resolve('x', cron, {}, {}).sources.launcher]).toEqual(['headless', 'builtin']);
    const g = resolve('x', cron, {}, { launcher: 'herdr', launcher_open: 'open -a iTerm {file}' });
    expect([g.values.launcher, g.sources.launcher, g.sources.launcher_open]).toEqual(['herdr', 'global', 'global']);
    expect(resolve('x', cron, { launcher: 'cmux' }, { launcher: 'herdr' }).values.launcher).toBe('cmux');
    expect(resolve('x', { ...cron, launcher: 'screen' }, {}, {}).errors.some((x) => x.startsWith('launcher must be one of'))).toBe(true);
  });

  test('typos, wrong types and a missing schedule are reported, not ignored', () => {
    const e = resolve('x', { chek: './c.sh', retry_exit: 'two', on_failure: 'panic', agent: { modle: 'x' } }, {}, {});
    expect(e.errors).toContain('unknown key chek (manifest)');
    expect(e.errors).toContain('unknown key agent.modle (manifest)');
    expect(e.errors).toContain('retry_exit (manifest) must be a number');
    expect(e.errors.some((x) => x.startsWith('on_failure'))).toBe(true);
    expect(e.errors).toContain('schedule: set cron, or days and time');
  });
});

describe('due and runs', () => {
  const monday10 = new Date('2026-12-14T10:00:00Z');

  test('a slot passed within max_lateness is due once; a finished run closes it', () => {
    sync({ days: ['mon'], time: '09:00', timezone: 'UTC' });
    const { due } = claimDue(db, monday10);
    expect(due.map((d) => [d.id, d.slot])).toEqual([['images', '2026-12-14T09:00:00.000Z']]);
    const started = startRun(db, 'images', { slot: due[0].slot }, monday10);
    expect(started.ok).toBe(true);
    expect(claimDue(db, monday10).due).toEqual([]); // in progress
    if (started.ok) finishRun(db, started.run.id, { outcome: 'ok' }, monday10, noop, noop);
    expect(claimDue(db, new Date('2026-12-14T11:00:00Z')).due).toEqual([]);
  });

  test('one run at a time per recurring', () => {
    sync({ cron: '0 9 * * 1', timezone: 'UTC' });
    expect(startRun(db, 'images', {}, monday10).ok).toBe(true);
    const second = startRun(db, 'images', {}, monday10);
    expect(second.ok ? 0 : second.status).toBe(409);
  });

  test('a retry waits retry_every, then gives up after retry_for', () => {
    sync({ cron: '0 9 * * 1', timezone: 'UTC', retry_every: '1h', retry_for: '3h' });
    const slot = '2026-12-14T09:00:00.000Z';
    const r = startRun(db, 'images', { slot }, new Date('2026-12-14T09:05:00Z'));
    if (r.ok) finishRun(db, r.run.id, { outcome: 'retry', reason: 'precondition failed' }, new Date('2026-12-14T09:05:00Z'), noop, noop);
    expect(claimDue(db, new Date('2026-12-14T09:30:00Z')).due).toEqual([]);
    expect(claimDue(db, new Date('2026-12-14T10:10:00Z')).due.length).toBe(1);
    const late = claimDue(db, new Date('2026-12-14T12:30:00Z'));
    expect(late.due).toEqual([]);
    expect(late.skipped[0].outcome).toBe('skipped');
    expect(claimDue(db, new Date('2026-12-14T13:30:00Z')).skipped).toEqual([]);
  });

  test('a slot missed beyond max_lateness is skipped; catch_up off skips after one tick', () => {
    sync({ cron: '0 9 * * 1', timezone: 'UTC', max_lateness: '2h' });
    expect(claimDue(db, new Date('2026-12-14T12:00:00Z')).skipped.length).toBe(1);
    db = openDb(':memory:');
    sync({ cron: '0 9 * * 1', timezone: 'UTC', catch_up: false });
    patchSettings(db, { 'recurring.tick': '15m' });
    expect(claimDue(db, new Date('2026-12-14T09:10:00Z')).due.length).toBe(1);
    db = openDb(':memory:');
    sync({ cron: '0 9 * * 1', timezone: 'UTC', catch_up: false });
    expect(claimDue(db, new Date('2026-12-14T09:40:00Z')).skipped[0].reason).toContain('catch_up');
  });

  test('disabled or broken definitions never run; run-now does, once', () => {
    sync({ cron: '0 9 * * 1', timezone: 'UTC', enabled: false });
    expect(claimDue(db, monday10).due).toEqual([]);
    requestRun(db, 'images', true, monday10.toISOString());
    const { due } = claimDue(db, monday10);
    expect(due.map((d) => [d.manual, d.no_agent])).toEqual([[true, true]]);
    startRun(db, 'images', { manual: true, no_agent: true }, monday10);
    expect(getItem(db, 'images')?.run_request).toBeNull();
  });

  test('history keeps only history_keep runs', () => {
    sync({ cron: '0 9 * * 1', timezone: 'UTC', history_keep: 2 });
    for (let i = 0; i < 4; i++) {
      const r = startRun(db, 'images', {}, new Date(monday10.getTime() + i * 60_000));
      if (r.ok) finishRun(db, r.run.id, { outcome: 'ok' }, monday10, noop, noop);
    }
    expect(listRuns(db, 'images').length).toBe(2);
  });

  test('removing a folder removes the definition', () => {
    sync({ cron: '0 9 * * 1' });
    syncDefinitions(db, [{ path: '/repo/checks', items: [] }], new Date().toISOString());
    expect(getItem(db, 'images')).toBeNull();
  });
});

describe('agenda card', () => {
  const t0 = new Date('2026-12-14T09:01:00Z');
  const fail = (outcome: 'failed' | 'agent_done', extra: Record<string, string> = {}) => {
    const r = startRun(db, 'images', { slot: '2026-12-14T09:00:00.000Z' }, t0);
    if (!r.ok) throw new Error(r.error);
    return finishRun(db, r.run.id, { outcome, reason: 'image rebuild red', output_tail: 'line', ...extra }, t0, noop, noop)!;
  };

  test('the first failure creates one card in the configured scope; the next adds a note to it', () => {
    upsertScope(db, { key: 'work', label: 'Work', tag: 'work', sort: 0, icon: '', type: 'generic' });
    sync({ name: 'Runner images', cron: '0 9 * * 1', scope: 'work', card: { tags: ['ops'] } });
    const first = fail('failed');
    const card = getTask(db, first.card_id!)!;
    expect(card.title).toBe('Runner images');
    expect(card.tags).toEqual(['ops', 'work']);
    expect(card.summary).toContain('image rebuild red');
    const second = fail('agent_done', { link: 'https://example.test/pr/1' });
    expect(second.card_id).toBe(first.card_id);
    expect(listNotes(db, card.id).length).toBe(2);
  });

  test('a card that was closed is not reused; on_failure nothing writes no card', () => {
    sync({ cron: '0 9 * * 1' });
    const first = fail('failed');
    db.run("UPDATE tasks SET status = 'done' WHERE id = ?", [first.card_id]);
    expect(fail('failed').card_id).not.toBe(first.card_id);
    db = openDb(':memory:');
    sync({ cron: '0 9 * * 1', on_failure: 'nothing' });
    expect(fail('failed').card_id).toBeNull();
  });

  test('card texts are templates the folder defaults can translate', () => {
    sync({ cron: '0 9 * * 1' }, { card: { summary: 'Controllo {name} fallito: {reason}' } });
    expect(getTask(db, fail('failed').card_id!)!.summary).toBe('Controllo images fallito: image rebuild red');
  });
});

describe('week and API', () => {
  test('week events carry the slot, its run, and upstream events in their own timezone', () => {
    sync({ cron: '0 9 * * 1', timezone: 'Europe/Rome', upstream: [{ name: 'Image build', cron: '0 6 * * 1', timezone: 'UTC' }] });
    const r = startRun(db, 'images', { slot: '2026-12-14T08:00:00.000Z' }, new Date('2026-12-14T08:01:00Z'));
    if (r.ok) finishRun(db, r.run.id, { outcome: 'ok' }, new Date('2026-12-14T08:02:00Z'), noop, noop);
    const ev = weekEvents(db, new Date('2026-12-13T23:00:00Z'), new Date('2026-12-20T23:00:00Z'));
    expect(ev.map((e) => [e.kind, e.at, e.run?.outcome ?? null])).toEqual([
      ['upstream', '2026-12-14T06:00:00.000Z', null],
      ['check', '2026-12-14T08:00:00.000Z', 'ok'],
    ]);
  });

  test('a manual run of the same local day gives the slot its outcome, as on the card', () => {
    sync({ cron: '0 9 * * 1', timezone: 'Europe/Rome' });
    const r = startRun(db, 'images', { manual: true }, new Date('2026-12-14T14:19:00Z'));
    if (r.ok) finishRun(db, r.run.id, { outcome: 'failed', reason: 'check failed (exit 1)' }, new Date('2026-12-14T14:20:00Z'), noop, noop);
    // A manual run on another day leaves that day's slot alone.
    const other = startRun(db, 'images', { manual: true }, new Date('2026-12-16T10:00:00Z'));
    if (other.ok) finishRun(db, other.run.id, { outcome: 'ok' }, new Date('2026-12-16T10:01:00Z'), noop, noop);
    const ev = weekEvents(db, new Date('2026-12-13T23:00:00Z'), new Date('2026-12-27T23:00:00Z'));
    expect(ev.map((e) => [e.at, e.run?.outcome ?? null])).toEqual([
      ['2026-12-14T08:00:00.000Z', 'failed'],
      ['2026-12-21T08:00:00.000Z', null],
    ]);
  });

  test('the runner flow over HTTP: sync, due, start, finish', async () => {
    const call = (method: string, path: string, b?: unknown) =>
      handleRecurringRequest(new Request(`http://x${path}`, { method, body: b === undefined ? undefined : JSON.stringify(b) }), new URL(`http://x${path}`), db, noop);
    const s = await call('PUT', '/api/recurring/sync', { dirs: [{ path: '/r', items: [{ id: 'a', path: '/r/a', manifest: { cron: '* * * * *' } }] }] });
    expect(s.status).toBe(200);
    const due = await (await call('POST', '/api/recurring/due')).json();
    expect(due.due[0].id).toBe('a');
    const run = await (await call('POST', '/api/recurring/a/runs', { slot: due.due[0].slot })).json();
    expect((await call('POST', '/api/recurring/a/runs', {})).status).toBe(409);
    expect((await call('PATCH', `/api/recurring/a/runs/${run.id}`, { outcome: 'bogus' })).status).toBe(400);
    const done = await (await call('PATCH', `/api/recurring/a/runs/${run.id}`, { outcome: 'ok', output_tail: 'fine' })).json();
    expect(done.outcome).toBe('ok');
    const list = await (await call('GET', '/api/recurring')).json();
    expect(list.items[0].last_run.outcome).toBe('ok');
    expect(list.items[0].effective.sources.check).toBe('builtin');
    expect((await call('GET', '/api/recurring/week?from=bad&to=x')).status).toBe(400);
  });

  test('the runner reports itself: the last scheduled tick and the last manual one are kept apart', async () => {
    const call = (method: string, path: string, b?: unknown) =>
      handleRecurringRequest(new Request(`http://x${path}`, { method, body: b === undefined ? undefined : JSON.stringify(b) }), new URL(`http://x${path}`), db, noop);
    expect((await (await call('GET', '/api/recurring')).json()).runner).toEqual({ scheduled: null, manual: null });
    const r = await call('PUT', '/api/recurring/heartbeat', { scheduled: true, host: 'mac', interval: '15m', version: '0.9.0' });
    expect(r.status).toBe(200);
    await call('PUT', '/api/recurring/heartbeat', { scheduled: false, host: 'mac', interval: '15m', version: '0.9.0' });
    const runner = (await (await call('GET', '/api/recurring')).json()).runner;
    expect(runner.scheduled).toMatchObject({ host: 'mac', interval: '15m', version: '0.9.0' });
    expect(runner.manual).toMatchObject({ host: 'mac' });
    expect(Number.isNaN(Date.parse(runner.scheduled.at))).toBe(false);
    expect((await call('PUT', '/api/recurring/heartbeat', 'nope')).status).toBe(400);
  });

  test('a later heartbeat replaces the earlier one of the same kind', () => {
    recordHeartbeat(db, { scheduled: true, host: 'a', interval: '15m', version: '1' }, '2026-12-14T09:00:00.000Z');
    recordHeartbeat(db, { scheduled: true, host: 'b', interval: '5m', version: '2' }, '2026-12-14T09:15:00.000Z');
    expect(runnerStatus(db)).toEqual({
      scheduled: { at: '2026-12-14T09:15:00.000Z', host: 'b', interval: '5m', version: '2' }, manual: null,
    });
  });
});
