// Runs under TZ=Europe/Rome (see package.json).
import { describe, expect, test } from 'bun:test';
import { GROUPS, hourRange, runnerState, isSet, itemState, offset, place, rowsOf, slotState, startOfWeek, tone, valueOf, type RecurringItem, type WeekEvent } from './recurring';

const ev = (at: string, extra: Partial<WeekEvent> = {}): WeekEvent =>
  ({ recurring_id: 'a', kind: 'check', at, name: 'A', icon: 'clock', run: null, ...extra });

describe('recurring page logic', () => {
  test('the week starts on Monday at local midnight', () => {
    const s = startOfWeek(new Date('2026-12-17T15:00:00+01:00'));
    expect(s.getDay()).toBe(1);
    expect(s.toISOString()).toBe('2026-12-13T23:00:00.000Z');
  });

  test('hour range spans the events and now, with margins', () => {
    const r = hourRange([ev('2026-12-14T08:00:00Z'), ev('2026-12-14T05:30:00Z')], new Date('2026-12-14T12:00:00Z'));
    expect(r).toEqual({ from: 5, to: 15 }); // 06:30 and 09:00 local, now 13:00
    expect(hourRange([], null)).toEqual({ from: 8, to: 18 });
  });

  test('offset places an instant inside the range', () => {
    expect(offset(new Date('2026-12-14T08:30:00Z'), 8, 60)).toBe(90); // 09:30 local
  });

  test('a block that would overlap the previous one is pushed just below it', () => {
    const p = place([ev('2026-12-14T08:10:00Z'), ev('2026-12-14T08:00:00Z'), ev('2026-12-14T11:00:00Z')], 8, 60, 50);
    expect(p.map((x) => x.top)).toEqual([60, 113, 240]); // 09:00, pushed 09:10, 12:00 local
  });

  test('a slot without a run is waiting once passed, planned before', () => {
    const now = new Date('2026-12-14T10:00:00Z');
    expect(slotState(ev('2026-12-14T08:00:00Z'), now)).toBe('waiting');
    expect(slotState(ev('2026-12-15T08:00:00Z'), now)).toBe('planned');
    expect(tone('agent_error')).toBe('bad');
    expect(tone('agent_done')).toBe('done');
  });

  test('a definition with errors or disabled shows that before its last run', () => {
    const base = { effective: { errors: [], values: { enabled: true } }, last_run: { outcome: 'ok' } } as unknown as RecurringItem;
    expect(itemState(base)).toBe('ok');
    expect(itemState({ ...base, effective: { ...base.effective, errors: ['x'] } })).toBe('error');
    expect(itemState({ ...base, effective: { ...base.effective, values: { enabled: false } } })).toBe('disabled');
  });
});

describe('details settings', () => {
  const it = {
    effective: {
      errors: [], cron: '0 9 * * 1', timezone: 'Europe/Rome',
      values: { enabled: true, check_timeout: '10m', launcher: 'herdr', 'agent.args': ['--a'], retry_every: '1h' },
      sources: { enabled: 'builtin', check_timeout: 'builtin', launcher: 'global', 'agent.args': 'folder+manifest', timezone: 'manifest' },
    },
  } as unknown as RecurringItem;

  test('only values set away from the code default are shown, unless all are asked for', () => {
    expect(rowsOf(it, ['enabled', 'check_timeout', 'launcher', 'agent.args'], false)).toEqual(['launcher', 'agent.args']);
    expect(rowsOf(it, ['enabled', 'launcher'], true)).toEqual(['enabled', 'launcher']);
    expect(isSet(it, 'retry_every')).toBe(false); // no source at all counts as the default
  });

  test('every shown key sits in exactly one group', () => {
    const keys = GROUPS.flatMap((g) => g.keys);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys).toContain('launcher');
  });

  test('schedule values come resolved', () => {
    expect(valueOf(it, 'cron')).toBe('0 9 * * 1');
    expect(valueOf(it, 'timezone')).toBe('Europe/Rome');
    expect(valueOf(it, 'agent.args')).toBe('--a');
  });
});

describe('runner state', () => {
  const hb = (at: string, interval = '15m') => ({ at, host: 'mac', interval, version: '0.9.0' });
  const now = new Date('2026-12-14T10:00:00Z');

  test('a scheduled tick within about two intervals means on, with the next one expected', () => {
    const s = runnerState({ scheduled: hb('2026-12-14T09:50:00Z'), manual: null }, now, '15m');
    expect(s.on).toBe(true);
    expect(s.last?.toISOString()).toBe('2026-12-14T09:50:00.000Z');
    expect(s.next?.toISOString()).toBe('2026-12-14T10:05:00.000Z');
  });

  test('a scheduled tick older than two intervals means off, since then', () => {
    const s = runnerState({ scheduled: hb('2026-12-14T09:20:00Z'), manual: null }, now, '15m');
    expect(s.on).toBe(false);
    expect(s.last?.toISOString()).toBe('2026-12-14T09:20:00.000Z');
    expect(runnerState({ scheduled: hb('2026-12-14T09:20:00Z', '30m'), manual: null }, now, '15m').on).toBe(true);
  });

  test('a manual run alone does not count as on', () => {
    const s = runnerState({ scheduled: null, manual: hb('2026-12-14T09:59:00Z') }, now, '15m');
    expect(s).toEqual({ on: false, last: null, next: null });
    expect(runnerState(undefined, now, '15m')).toEqual({ on: false, last: null, next: null });
  });

  test('a heartbeat without a readable interval falls back to the agenda tick', () => {
    expect(runnerState({ scheduled: hb('2026-12-14T09:35:00Z', '?'), manual: null }, now, '15m').on).toBe(true);
    expect(runnerState({ scheduled: hb('2026-12-14T09:25:00Z', '?'), manual: null }, now, '15m').on).toBe(false);
  });
});
