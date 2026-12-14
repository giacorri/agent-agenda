// Effective settings of a recurring check. Every key resolves, in order, from the
// recurring's own manifest, the defaults file of its folder, the agenda-wide
// `recurring.defaults` setting, and finally BUILTIN below; the source of each value is
// kept so the page can show where it came from. The plugin skill `recurring` documents
// every key: keep the two in step.
import { daysTimeToCron, parseCron, parseDuration, systemTimezone, validTimezone } from './schedule';

export type Source = 'manifest' | 'folder' | 'global' | 'builtin';
type Obj = Record<string, unknown>;

const OUTCOME_INSTRUCTIONS = [
  'When you are done, write {run_dir}/outcome.md. Its first line is exactly one of:',
  '- `done <link to the pull request or change>`',
  '- `blocked <the reason, in one sentence>`',
  'From the second line: what you did, in three or four plain lines.',
].join('\n');

export const BUILTIN: Obj = {
  description: '',
  why: '',
  icon: 'clock',
  enabled: true,
  scope: '',
  days: [],
  time: '',
  cron: '',
  timezone: '',
  workdir: '.',
  check: './check.sh',
  check_timeout: '10m',
  retry_exit: 75,
  precondition: '',
  precondition_timeout: '1m',
  retry_every: '1h',
  retry_for: '12h',
  catch_up: true,
  max_lateness: '3d',
  on_failure: 'agent',
  pass_note: false,
  history_keep: 50,
  output_lines: 40,
  runs_dir: '~/.local/state/agent-agenda/recurring',
  launcher: 'headless',
  launcher_session: '',
  launcher_start: '',
  launcher_open: '',
  'agent.engine': 'claude',
  'agent.engines': {
    claude: { command: ['claude', '-p', '{prompt}', '--output-format', 'stream-json', '--verbose'], interactive: ['claude', '{prompt}'], model_flag: '--model' },
    codex: { command: ['codex', 'exec', '{prompt}'], interactive: ['codex', '{prompt}'], model_flag: '-m' },
  },
  'agent.command': [],
  'agent.args': [],
  'agent.model': '',
  'agent.prompt': '@prompt.md',
  'agent.skill': '',
  'agent.skill_line': 'Follow the skill `{skill}`.',
  'agent.instructions': OUTCOME_INSTRUCTIONS,
  'agent.timeout': '4h',
  'agent.worktree': '',
  'agent.worktree_base': 'origin/HEAD',
  'agent.branch': 'recurring/{id}-{date}',
  'card.title': '{name}',
  'card.scope': '',
  'card.category': [],
  'card.tags': ['recurring'],
  'card.priority': 2,
  'card.summary': 'The recurring check {name} failed ({outcome}): {reason}',
  'card.note': '{name}, run of {slot}: {outcome}. {reason}\n\n{output}',
  'card.pass_note': '{name}, run of {slot}: passed.',
  'card.step_review': 'Review and merge {link}',
  'card.step_read': 'Read the diagnosis in {run_dir}/outcome.md',
  upstream: [],
};

export const KEYS = Object.keys(BUILTIN);
const DURATIONS = ['check_timeout', 'precondition_timeout', 'retry_every', 'retry_for', 'max_lateness', 'agent.timeout'];
// Lists that add up across the layers instead of replacing each other, so a folder can
// hold a deny list every check shares while each manifest adds its own flags.
const CONCAT = new Set(['agent.args']);
export const ON_FAILURE = ['agent', 'card', 'nothing'];
// Where the agent runs: headless (no terminal), or visible in a terminal multiplexer.
export const LAUNCHERS = ['headless', 'herdr', 'cmux', 'tmux', 'zellij'];

function read(o: Obj | undefined, key: string): unknown {
  if (!o) return undefined;
  const [a, b] = key.split('.');
  if (b === undefined) return o[a];
  const sub = o[a];
  return sub && typeof sub === 'object' && !Array.isArray(sub) ? (sub as Obj)[b] : undefined;
}

/** Keys of a manifest or defaults file that no setting reads (typos, mostly). */
export function unknownKeys(o: Obj, allowName: boolean): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(o)) {
    if (k === 'name' && allowName) continue;
    if ((k === 'agent' || k === 'card') && v && typeof v === 'object' && !Array.isArray(v)) {
      for (const sub of Object.keys(v as Obj)) if (!KEYS.includes(`${k}.${sub}`)) out.push(`${k}.${sub}`);
    } else if (!KEYS.includes(k)) out.push(k);
  }
  return out;
}

const kind = (v: unknown) => (Array.isArray(v) ? 'array' : v === null ? 'null' : typeof v);

export interface Effective {
  id: string;
  name: string;
  values: Obj;
  sources: Record<string, Source | string>;
  cron: string | null;
  timezone: string;
  errors: string[];
}

export function resolve(id: string, manifest: Obj, folder: Obj, global: Obj): Effective {
  const values: Obj = {}, sources: Record<string, string> = {}, errors: string[] = [];
  const layers: Array<[Source, Obj]> = [['manifest', manifest], ['folder', folder], ['global', global]];
  for (const key of KEYS) {
    const want = kind(BUILTIN[key]);
    const found: Array<[Source, unknown]> = [];
    for (const [src, o] of layers) {
      const v = read(o, key);
      if (v === undefined) continue;
      if (kind(v) !== want) { errors.push(`${key} (${src}) must be ${want === 'object' ? 'a table' : `a ${want}`}`); continue; }
      found.push([src, v]);
    }
    if (CONCAT.has(key)) {
      const parts = found.slice().reverse();
      values[key] = parts.flatMap(([, v]) => v as unknown[]);
      sources[key] = parts.length ? parts.map(([s]) => s).join('+') : 'builtin';
    } else if (found.length) {
      [sources[key], values[key]] = [found[0][0], found[0][1]];
    } else {
      [sources[key], values[key]] = ['builtin', BUILTIN[key]];
    }
  }
  for (const [src, o] of layers.slice(0, 2)) {
    for (const k of unknownKeys(o, src === 'manifest')) errors.push(`unknown key ${k} (${src})`);
  }

  for (const key of DURATIONS) {
    try { parseDuration(values[key]); } catch (e) { errors.push(`${key}: ${(e as Error).message}`); }
  }
  if (!ON_FAILURE.includes(values.on_failure as string)) errors.push(`on_failure must be one of ${ON_FAILURE.join(', ')}`);
  if (!LAUNCHERS.includes(values.launcher as string)) errors.push(`launcher must be one of ${LAUNCHERS.join(', ')}`);
  const engines = values['agent.engines'] as Obj;
  const command = values['agent.command'] as unknown[];
  if (!command.length && !(engines[values['agent.engine'] as string])) {
    errors.push(`agent.engine "${values['agent.engine']}" is not in agent.engines (${Object.keys(engines).join(', ')})`);
  }

  let timezone = values.timezone as string;
  if (!timezone) { timezone = systemTimezone(); sources.timezone = 'builtin'; }
  if (!validTimezone(timezone)) errors.push(`timezone "${timezone}" is not an IANA timezone`);

  let cron: string | null = null;
  try {
    if (values.cron) cron = values.cron as string;
    else if ((values.days as unknown[]).length || values.time) cron = daysTimeToCron(values.days as string[], values.time as string);
    if (cron) parseCron(cron);
  } catch (e) { errors.push(`schedule: ${(e as Error).message}`); cron = null; }
  if (!cron && !errors.some((e) => e.startsWith('schedule'))) errors.push('schedule: set cron, or days and time');

  for (const [i, u] of (values.upstream as unknown[]).entries()) {
    const up = u as Obj;
    if (!up || typeof up !== 'object' || typeof up.name !== 'string') { errors.push(`upstream[${i}] needs a name`); continue; }
    try {
      parseCron(typeof up.cron === 'string' ? up.cron : daysTimeToCron((up.days as string[]) ?? [], String(up.time ?? '')));
    } catch (e) { errors.push(`upstream[${i}] ${up.name}: ${(e as Error).message}`); }
    if (up.timezone !== undefined && !validTimezone(String(up.timezone))) errors.push(`upstream[${i}] timezone is not valid`);
  }

  const name = typeof manifest.name === 'string' && manifest.name.trim() ? manifest.name.trim() : id;
  return { id, name, values, sources, cron, timezone, errors };
}

/** Durations of an effective definition, in ms (callers only use valid definitions). */
export function ms(e: Effective, key: string): number { return parseDuration(e.values[key]); }

/** Replace {placeholders}; unknown ones stay as written. */
export function fill(template: string, vars: Record<string, string>): string {
  return template.replace(/\{(\w+)\}/g, (all, k) => (k in vars ? vars[k] : all));
}
