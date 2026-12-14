<script lang="ts">
  // Recurring checks: the week as a calendar (slots coloured by their run, upstream events
  // in grey, a "now" line) beside one card per recurring. Definitions are read-only here:
  // they live as files in the user's repositories and the host runner syncs them.
  import { onMount } from 'svelte';
  import { api } from '$lib/api';
  import { onWs } from '$lib/ws';
  import { fmt, fmtDayTimeNum } from '$lib/format';
  import { scopes } from '$lib/stores/config';
  import { selectedTaskId } from '$lib/stores/tasks';
  import * as m from '$lib/paraglide/messages';
  import Icon from './Icon.svelte';
  import ScopeIcon from './ScopeIcon.svelte';
  import {
    addDays, dayIndex, hourRange, itemState, offset, place, showValue, slotState, startOfWeek, tone,
    SHOWN_KEYS, STATE_ICON, type RecurringItem, type RecurringRun, type RecurringSettings, type State, type WeekEvent,
  } from '$lib/recurring';

  const HOUR_PX = 72;
  const BLOCK_PX = 66;

  let weekStart = $state(startOfWeek(new Date()));
  let now = $state(new Date());
  let items = $state<RecurringItem[]>([]);
  let settings = $state<RecurringSettings | null>(null);
  let events = $state<WeekEvent[]>([]);
  let history = $state<Record<string, RecurringRun[]>>({});
  let selected = $state<string | null>(null);
  let loaded = $state(false);
  let cardEls: Record<string, HTMLElement> = {};

  const days = $derived(Array.from({ length: 7 }, (_, i) => addDays(weekStart, i)));
  const thisWeek = $derived(startOfWeek(now).getTime() === weekStart.getTime());
  const range = $derived(hourRange(events, thisWeek ? now : null));
  const hours = $derived(Array.from({ length: range.to - range.from - 1 }, (_, i) => range.from + i + 1));
  const byDay = $derived(days.map((_, i) => place(events.filter((e) => dayIndex(new Date(e.at)) === i
    && new Date(e.at) >= weekStart && new Date(e.at) < addDays(weekStart, 7)), range.from, HOUR_PX, BLOCK_PX)));
  // Blocks pushed down past the last hour still fit.
  const height = $derived(Math.max((range.to - range.from) * HOUR_PX, ...byDay.flat().map((x) => x.top + BLOCK_PX + 4)));
  const itemById = $derived(Object.fromEntries(items.map((it) => [it.id, it])));

  async function load() {
    const [list, week] = await Promise.all([api.recurring(), api.recurringWeek(weekStart, addDays(weekStart, 7))]);
    items = list.items;
    settings = list.settings;
    events = week;
    const runs = await Promise.all(list.items.map((it) => api.recurringOne(it.id).then((r) => [it.id, r.runs ?? []] as const)));
    history = Object.fromEntries(runs);
    loaded = true;
  }

  onMount(() => {
    load();
    const off = onWs((msg) => { if (msg.type === 'recurring.updated') load(); });
    const tick = setInterval(() => { now = new Date(); }, 60_000);
    return () => { off(); clearInterval(tick); };
  });

  function shift(n: number) { weekStart = addDays(weekStart, n * 7); load(); }
  function toToday() { weekStart = startOfWeek(new Date()); load(); }

  function pick(id: string) {
    selected = selected === id ? null : id;
    if (selected) cardEls[id]?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  async function runNow(id: string, noAgent: boolean) {
    const it = await api.recurringRunNow(id, noAgent);
    items = items.map((x) => (x.id === id ? { ...x, run_request: it.run_request } : x));
  }

  const stateLabel = (s: State): string => ({
    ok: m.rc_state_ok, failed: m.rc_state_failed, running: m.rc_state_running, agent_running: m.rc_state_agent_running,
    agent_done: m.rc_state_agent_done, agent_blocked: m.rc_state_agent_blocked, agent_error: m.rc_state_agent_error,
    retry: m.rc_state_retry, skipped: m.rc_state_skipped, waiting: m.rc_state_waiting, planned: m.rc_state_planned,
    disabled: m.rc_state_disabled, error: m.rc_state_error,
  }[s])();
  const sourceLabel = (s: string): string => s.split('+').map((x) => ({
    manifest: m.rc_src_manifest, folder: m.rc_src_folder, global: m.rc_src_global, builtin: m.rc_src_builtin,
  }[x]?.() ?? x)).join(' + ');
  const onFailure = (it: RecurringItem): string => {
    const v = it.effective.values;
    if (v.on_failure === 'agent') return m.rc_onfail_agent({ engine: String(v['agent.command'] && (v['agent.command'] as unknown[]).length ? (v['agent.command'] as unknown[])[0] : v['agent.engine']) });
    return v.on_failure === 'card' ? m.rc_onfail_card() : m.rc_onfail_nothing();
  };
  const scopeOf = (key: unknown) => $scopes.find((s) => s.key === key);
  const hhmm = (d: Date) => fmt(d, { hour: '2-digit', minute: '2-digit' });
  const slotsOf = (id: string) => events.filter((e) => e.kind === 'check' && e.recurring_id === id);
  const upstreamOf = (id: string) => events.filter((e) => e.kind === 'upstream' && e.recurring_id === id);
  const whenText = (id: string): string => {
    const slots = slotsOf(id);
    if (!slots.length) return itemById[id]?.effective.cron ?? '—';
    return slots.map((e) => fmt(e.at, { weekday: 'short', hour: '2-digit', minute: '2-digit' })).join(', ');
  };
  // The folders the runner last synced (its own env can override the agenda setting).
  const folderCount = $derived(new Set(items.map((it) => it.dir)).size);
  const counts = $derived(Object.entries(items.reduce<Record<string, number>>((acc, it) => {
    const s = itemState(it); acc[s] = (acc[s] ?? 0) + 1; return acc;
  }, {})) as Array<[State, number]>);
</script>

<div class="rc">
  <header class="head">
    <div class="titles">
      <h1><Icon name="repeat" size={18} /> {m.rc_title()}</h1>
      <p class="sub">{m.rc_subtitle({ from: fmt(weekStart, { day: '2-digit', month: '2-digit' }), to: fmt(addDays(weekStart, 6), { day: '2-digit', month: '2-digit' }) })}</p>
    </div>
    <div class="weeknav">
      <button onclick={() => shift(-1)} aria-label={m.rc_prev_week()} title={m.rc_prev_week()}>‹</button>
      <button class="today" class:on={thisWeek} onclick={toToday}>{m.rc_this_week()}</button>
      <button onclick={() => shift(1)} aria-label={m.rc_next_week()} title={m.rc_next_week()}>›</button>
    </div>
  </header>

  {#if items.length}
    <div class="chips">
      {#each counts as [s, n] (s)}
        <span class="chip t-{tone(s)}"><Icon name={STATE_ICON[s]} size={13} /><b>{n}</b>{stateLabel(s)}</span>
      {/each}
      {#if settings}
        <span class="chip meta" title={[...new Set(items.map((it) => it.dir))].join('\n')}><Icon name="file" size={13} />{m.rc_folders()}: {folderCount} · {m.rc_runner_tick({ tick: settings.tick })}</span>
      {/if}
    </div>
  {/if}

  {#if loaded && !items.length}
    <p class="empty glass">{m.rc_empty()}</p>
  {:else}
    <div class="layout">
      <div class="calendar glass" style="--h:{height}px;--hr:{HOUR_PX}px;--block:{BLOCK_PX}px">
        <div class="corner"></div>
        {#each days as d, i (d.toISOString())}
          <div class="dayhead" class:today={thisWeek && i === dayIndex(now)}>
            {fmt(d, { weekday: 'short' })}<small>{fmt(d, { day: '2-digit', month: '2-digit' })}</small>
          </div>
        {/each}
        <div class="axis">
          {#each hours as h (h)}<span style="top:{(h - range.from) * HOUR_PX}px">{String(h).padStart(2, '0')}</span>{/each}
        </div>
        {#each days as _d, i (i)}
          <div class="col" class:today={thisWeek && i === dayIndex(now)}>
            {#each byDay[i] as { ev, top } (ev.recurring_id + ev.kind + ev.at + ev.name)}
              {@const at = new Date(ev.at)}
              {@const st = ev.kind === 'check' ? slotState(ev, now) : null}
              <button
                class="ev {ev.kind === 'upstream' ? 'up' : `t-${tone(st!)}`}"
                class:sel={selected === ev.recurring_id}
                class:dim={selected !== null && selected !== ev.recurring_id}
                style="top:{top}px"
                title="{hhmm(at)} · {ev.name}{st ? ` · ${stateLabel(st)}` : ` · ${m.rc_upstream()}`}"
                onclick={() => pick(ev.recurring_id)}
              >
                <span class="time">{hhmm(at)}</span>
                <span class="name"><Icon name={ev.kind === 'upstream' ? ev.icon || 'clock' : itemById[ev.recurring_id]?.effective.values.icon as string || 'clock'} size={12} />{ev.name}</span>
                {#if st}<span class="pill"><Icon name={STATE_ICON[st]} size={11} />{stateLabel(st)}</span>{/if}
              </button>
            {/each}
            {#if thisWeek && i === dayIndex(now) && now.getHours() >= range.from && now.getHours() < range.to}
              <div class="now" style="top:{offset(now, range.from, HOUR_PX)}px" title="{m.rc_now()} {hhmm(now)}"></div>
            {/if}
          </div>
        {/each}
      </div>

      <aside class="cards">
        {#each items as it (it.id)}
          {@const s = itemState(it)}
          {@const v = it.effective.values}
          {@const scope = scopeOf(v.scope)}
          <section class="card glass t-{tone(s)}" class:sel={selected === it.id} bind:this={cardEls[it.id]}>
            <button class="cardhead" onclick={() => pick(it.id)}>
              <span class="badge"><Icon name={(v.icon as string) || 'clock'} size={16} /></span>
              <span class="cname">{it.effective.name}</span>
              <span class="state"><Icon name={STATE_ICON[s]} size={12} />{stateLabel(s)}</span>
            </button>
            <div class="cmeta">
              {#if scope}<span class="scope">{#if scope.icon}<ScopeIcon icon={scope.icon} size={12} />{/if}{scope.label}</span>{/if}
              <span><Icon name="calendar" size={12} /> {whenText(it.id)}</span>
              {#if it.last_run}<span class="muted">{fmtDayTimeNum(it.last_run.started_at)}</span>{/if}
            </div>
            {#if it.card_id}
              <button class="link" onclick={() => selectedTaskId.set(it.card_id)}><Icon name="note" size={12} /> {m.rc_open_card()}</button>
            {/if}
            <details>
              <summary>{m.rc_details()}</summary>
              <dl>
                {#if v.description}<dt>{m.rc_what()}</dt><dd>{v.description}</dd>{/if}
                {#if v.why}<dt>{m.rc_why()}</dt><dd>{v.why}</dd>{/if}
                <dt>{m.rc_on_failure()}</dt><dd>{onFailure(it)}</dd>
                {#if upstreamOf(it.id).length}
                  <dt>{m.rc_upstream_events()}</dt>
                  <dd><ul class="ups">{#each upstreamOf(it.id) as u (u.at + u.name)}<li><span class="tm">{fmt(u.at, { weekday: 'short', hour: '2-digit', minute: '2-digit' })}</span>{u.name}</li>{/each}</ul></dd>
                {/if}
                {#if it.effective.errors.length}
                  <dt class="bad">{m.rc_errors()}</dt><dd><ul class="errs">{#each it.effective.errors as e (e)}<li>{e}</li>{/each}</ul></dd>
                {/if}
                <dt>{m.rc_history()}</dt>
                <dd class="hist">
                  {#each (history[it.id] ?? []).slice(0, 12) as r (r.id)}
                    {#if r.link}
                      <a class="b t-{tone(r.outcome)}" href={r.link} target="_blank" rel="noopener" title={r.reason ?? ''}><Icon name={STATE_ICON[r.outcome]} size={11} />{fmtDayTimeNum(r.started_at)}</a>
                    {:else}
                      <span class="b t-{tone(r.outcome)}" title="{stateLabel(r.outcome)}{r.reason ? ` · ${r.reason}` : ''}"><Icon name={STATE_ICON[r.outcome]} size={11} />{fmtDayTimeNum(r.started_at)}</span>
                    {/if}
                  {:else}<span class="muted">{m.rc_no_runs()}</span>{/each}
                </dd>
                {#if it.last_run?.reason || it.last_run?.output_tail}
                  <dt>{m.rc_last_output()}</dt>
                  <dd>{#if it.last_run.reason}<p class="reason">{it.last_run.reason}</p>{/if}{#if it.last_run.output_tail}<pre>{it.last_run.output_tail}</pre>{/if}</dd>
                {/if}
                {#if it.last_run?.run_dir}<dt>{m.rc_run_dir()}</dt><dd><code>{it.last_run.run_dir}</code></dd>{/if}
                <dt>{m.rc_folder()}</dt><dd><code>{it.path}</code> <span class="muted">{m.rc_synced({ when: fmtDayTimeNum(it.synced_at) })}</span></dd>
              </dl>
              <table class="eff">
                <caption>{m.rc_effective()}</caption>
                <thead><tr><th>{m.rc_key()}</th><th>{m.rc_value()}</th><th>{m.rc_source()}</th></tr></thead>
                <tbody>
                  {#each SHOWN_KEYS as k (k)}
                    <tr class:own={it.effective.sources[k] !== 'builtin'}>
                      <td><code>{k}</code></td>
                      <td>{k === 'timezone' ? it.effective.timezone : k === 'cron' ? (it.effective.cron ?? '—') : showValue(v[k])}</td>
                      <td class="src">{sourceLabel(it.effective.sources[k] ?? 'builtin')}</td>
                    </tr>
                  {/each}
                </tbody>
              </table>
              <div class="actions">
                <button onclick={() => runNow(it.id, false)} disabled={!!it.effective.errors.length}><Icon name="rocket" size={12} /> {m.rc_run_now()}</button>
                <button onclick={() => runNow(it.id, true)} disabled={!!it.effective.errors.length}><Icon name="check" size={12} /> {m.rc_run_check_only()}</button>
              </div>
              {#if it.run_request}<p class="muted req">{m.rc_run_requested({ when: fmtDayTimeNum(it.run_request.at) })}</p>{/if}
            </details>
          </section>
        {/each}
      </aside>
    </div>
  {/if}
</div>

<style>
  .rc { display: flex; flex-direction: column; gap: 12px; overflow-y: auto; height: 100%; padding-right: 4px; }
  .head { display: flex; align-items: flex-end; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
  h1 { font-size: 20px; display: flex; align-items: center; gap: 8px; letter-spacing: -0.01em; }
  .sub { color: var(--text-muted); font-size: 13px; }
  .weeknav { display: inline-flex; gap: 4px; }
  .weeknav button { background: var(--bg-glass); border: 1px solid var(--border-glass); color: var(--text-primary); padding: 4px 10px; border-radius: 6px; cursor: pointer; font: inherit; font-size: 13px; }
  .weeknav button.today.on { background: var(--accent-dim); border-color: var(--accent-border); color: var(--accent); }

  /* Outcome tones shared by events, cards, chips and history badges. */
  .t-ok { --c: var(--green); --cd: var(--green-dim); }
  .t-bad { --c: var(--red); --cd: var(--red-dim); }
  .t-busy { --c: var(--amber); --cd: var(--amber-dim); }
  .t-done { --c: var(--link); --cd: rgba(125, 211, 252, 0.13); }
  .t-wait { --c: var(--orange); --cd: rgba(251, 146, 60, 0.12); }
  .t-idle { --c: var(--text-muted); --cd: var(--bg-glass); }

  .chips { display: flex; gap: 8px; flex-wrap: wrap; }
  .chip { display: inline-flex; align-items: center; gap: 6px; font-size: 12.5px; padding: 4px 10px; border-radius: 99px; background: var(--cd, var(--bg-glass)); color: var(--c, var(--text-secondary)); border: 1px solid var(--border-glass); }
  .chip b { color: var(--text-primary); }
  .chip.meta { color: var(--text-secondary); }
  .empty { padding: 16px; color: var(--text-secondary); font-size: 14px; }

  .layout { display: grid; grid-template-columns: minmax(0, 1fr) 420px; gap: 14px; align-items: start; }
  .calendar { display: grid; grid-template-columns: 48px repeat(7, minmax(0, 1fr)); overflow: hidden; }
  .corner, .dayhead { border-bottom: 1px solid var(--border-glass); }
  .dayhead { padding: 8px 4px; text-align: center; font-size: 12px; font-weight: 600; color: var(--text-secondary); text-transform: capitalize; }
  .dayhead small { display: block; font-weight: 400; color: var(--text-muted); }
  .dayhead.today { color: var(--accent); background: var(--accent-dim); }
  .axis, .col { position: relative; height: var(--h); }
  .axis span { position: absolute; right: 6px; transform: translateY(-50%); font-size: 11px; color: var(--text-muted); font-variant-numeric: tabular-nums; }
  /* Hour lines run the full height of every column, events or not. */
  .col { border-left: 1px solid var(--border-glass); background: repeating-linear-gradient(to bottom, rgba(255,255,255,0.06) 0, rgba(255,255,255,0.06) 1px, transparent 1px, transparent var(--hr)); }
  .col.today { background-color: rgba(167, 139, 250, 0.05); }
  .ev {
    position: absolute; left: 3px; right: 3px; height: var(--block); display: flex; flex-direction: column; align-items: flex-start; justify-content: flex-start;
    gap: 2px; padding: 4px 6px; border-radius: 7px; font: inherit; font-size: 11.5px; line-height: 1.2; text-align: left; cursor: pointer; overflow: hidden;
    background: var(--cd); color: var(--text-primary); border: 1px solid var(--c); border-left-width: 3px; transition: opacity 0.15s, box-shadow 0.15s;
  }
  .ev.up { --c: rgba(148, 163, 184, 0.45); --cd: rgba(148, 163, 184, 0.08); color: var(--text-muted); border-style: dashed; border-left-style: solid; }
  .ev .time { font-size: 10.5px; font-weight: 700; color: var(--c); font-variant-numeric: tabular-nums; }
  .ev.up .time { color: var(--text-muted); }
  .ev .name { display: -webkit-box; -webkit-line-clamp: 2; line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; overflow-wrap: anywhere; }
  .ev .name :global(svg) { vertical-align: -2px; margin-right: 3px; }
  .ev .pill { display: inline-flex; align-items: center; gap: 3px; font-size: 10.5px; font-weight: 600; color: var(--c); }
  .ev.sel { box-shadow: 0 0 0 2px var(--accent); z-index: 2; }
  .ev.dim { opacity: 0.35; }
  .now { position: absolute; left: 0; right: 0; border-top: 2px solid var(--red); z-index: 3; pointer-events: none; }
  .now::before { content: ''; position: absolute; left: -4px; top: -5px; width: 8px; height: 8px; border-radius: 50%; background: var(--red); }

  .cards { position: sticky; top: 0; display: flex; flex-direction: column; gap: 10px; max-height: calc(100vh - 140px); overflow-y: auto; }
  .card { padding: 10px 12px; border-left: 4px solid var(--c); display: flex; flex-direction: column; gap: 6px; transition: box-shadow 0.15s; }
  .card.sel { box-shadow: 0 0 0 2px var(--accent); }
  .cardhead { display: flex; align-items: center; gap: 8px; background: none; border: none; color: inherit; font: inherit; cursor: pointer; text-align: left; padding: 0; }
  .badge { width: 28px; height: 28px; border-radius: 8px; display: grid; place-items: center; background: var(--cd); color: var(--c); flex: none; }
  .cname { flex: 1; font-weight: 600; font-size: 14px; }
  .state { display: inline-flex; align-items: center; gap: 4px; font-size: 11.5px; font-weight: 600; color: var(--c); background: var(--cd); padding: 2px 8px; border-radius: 99px; white-space: nowrap; }
  .cmeta { display: flex; flex-wrap: wrap; gap: 6px 12px; font-size: 12px; color: var(--text-secondary); }
  .cmeta span { display: inline-flex; align-items: center; gap: 4px; }
  .scope { background: var(--bg-glass); border: 1px solid var(--border-glass); border-radius: 99px; padding: 0 7px; }
  .muted { color: var(--text-muted); font-size: 12px; }
  .link { align-self: flex-start; display: inline-flex; align-items: center; gap: 4px; background: none; border: none; color: var(--link); font: inherit; font-size: 12px; cursor: pointer; padding: 0; }
  .link:hover { color: var(--link-hover); }
  details summary { cursor: pointer; font-size: 12px; color: var(--text-secondary); }
  details[open] summary { margin-bottom: 8px; }
  dl { display: grid; grid-template-columns: 110px 1fr; gap: 6px 10px; font-size: 12.5px; }
  dt { color: var(--text-muted); }
  dt.bad { color: var(--red); }
  dd { min-width: 0; overflow-wrap: anywhere; }
  .ups, .errs { list-style: none; display: flex; flex-direction: column; gap: 3px; }
  .errs li { color: var(--red); }
  .tm { font-size: 11px; font-weight: 700; background: var(--bg-glass); border-radius: 4px; padding: 0 5px; margin-right: 6px; font-variant-numeric: tabular-nums; }
  .hist { display: flex; flex-wrap: wrap; gap: 4px; }
  .b { display: inline-flex; align-items: center; gap: 3px; font-size: 11px; padding: 1px 6px; border-radius: 5px; background: var(--cd); color: var(--c); border: 1px solid var(--c); text-decoration: none; }
  .reason { white-space: pre-wrap; margin-bottom: 4px; }
  pre { white-space: pre-wrap; font: 11.5px/1.4 ui-monospace, Menlo, monospace; background: rgba(0,0,0,0.25); border: 1px solid var(--border-glass); border-radius: 6px; padding: 6px 8px; max-height: 220px; overflow: auto; }
  code { font: 11.5px ui-monospace, Menlo, monospace; overflow-wrap: anywhere; }
  .eff { width: 100%; border-collapse: collapse; font-size: 11.5px; margin-top: 10px; }
  .eff caption { text-align: left; font-size: 12px; color: var(--text-muted); margin-bottom: 4px; }
  .eff th { text-align: left; font-weight: 600; color: var(--text-muted); border-bottom: 1px solid var(--border-glass); padding: 3px 4px; }
  .eff td { padding: 2px 4px; border-bottom: 1px solid rgba(255,255,255,0.04); vertical-align: top; overflow-wrap: anywhere; }
  .eff tr:not(.own) td { color: var(--text-muted); }
  .eff .src { white-space: nowrap; }
  .actions { display: flex; gap: 6px; margin-top: 10px; }
  .actions button { display: inline-flex; align-items: center; gap: 4px; background: var(--bg-glass); border: 1px solid var(--border-glass); color: var(--text-primary); padding: 4px 10px; border-radius: 6px; cursor: pointer; font: inherit; font-size: 12px; }
  .actions button:hover:not(:disabled) { background: var(--accent-dim); border-color: var(--accent-border); }
  .actions button:disabled { opacity: 0.4; cursor: default; }
  .req { margin-top: 6px; }

  @media (max-width: 1100px) {
    .layout { grid-template-columns: 1fr; }
    .cards { position: static; max-height: none; overflow: visible; }
  }
</style>
