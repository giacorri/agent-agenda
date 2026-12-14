---
name: recurring
description: |
  Add, change, test or debug a recurring check of agent-agenda: a fast script that
  runs on a weekly (or cron) schedule; when it fails, an agent is started to fix it
  and the outcome lands on an agenda card. Use for "add a recurring check", "a weekly
  check", "cron in the agenda", "run the recurring now", "why did the check not run",
  or when editing a recurring.toml / defaults.toml. Holds the reference of every key.
---

# recurring — checks that run on a schedule

A recurring check is a **folder in your own repository**, not a row you create in the
agenda. The agenda only keeps the run history and the card each check reports to.

```
<a folder listed in recurring.dirs>/
  defaults.toml            optional: defaults for every check in this folder
  weekly-images/           one folder = one recurring; its name is the id
    recurring.toml         the manifest (or recurring.json)
    check.sh               the fast check: exit 0 = fine
    prompt.md              what the agent gets when the check fails
```

How a run goes, every time the runner ticks (default every 15 minutes):

1. `agenda-cron` (in this plugin's `bin/`, started by launchd or cron on the host)
   scans the folders, syncs the manifests to the agenda and asks what is due.
2. The agenda answers from the schedule and the history: the latest slot not yet run
   (missed slots are caught up within `max_lateness`), retries waiting `retry_every`,
   and the page's **Run now** requests.
3. For each one: `precondition` (if set; not met → `retry`), then `check` with a timeout.
   Exit 0 → `ok`, nothing else happens (a green mark on the page only). Exit
   `retry_exit` → `retry`. Any other exit → failure.
4. On failure with `on_failure = "agent"`: a run folder is created, optionally a git
   worktree on a fresh branch, and the agent engine runs with the prompt and the check's
   output: headless, or visible in a terminal multiplexer (`launcher`, below). It writes
   `outcome.md` (`done <link>` or `blocked <reason>`).
5. A failure writes to **one agenda card per recurring**: created at the first failure,
   a note on each later one while the card is open; a closed card means the next
   failure opens a new one. Merging stays human.

One run at a time per recurring (a file lock on the host plus a check in the agenda).

## Add a check

1. Pick or create the folder, and list it once in the agenda setting
   `recurring.dirs` (`set-settings.sh recurring.dirs=/path/to/checks`; several folders:
   a JSON list or one per line). `$AGENDA_RECURRING_DIRS` (colon-separated) overrides
   it for one runner.
2. Create `<folder>/<id>/recurring.toml`, the check script and the prompt.
3. Make the check **fast and decisive**: print one plain line per problem, exit 1 when
   there is something to fix, exit `retry_exit` (75 by default) when it could not tell
   (network down, upstream still running): that run is retried, not reported.
4. `agenda-cron list` shows the effective definition and any error (unknown key, bad
   duration, no schedule). A definition with errors never runs.
5. Test it: `agenda-cron run --now <id> --no-agent` (only the check, a failure still
   writes the card), then `agenda-cron run --now <id>` for the full path.
6. Start the runner once per machine: `agenda-cron install` (macOS launchd; elsewhere
   `agenda-cron install --print` prints the cron line and the systemd user timer).
   The Recurring page then shows **Runner on** (green, last and next check); `agenda-cron
   status` prints the same. Commit the folder: editing a check is a commit in its repository.

```toml
# <folder>/weekly-images/recurring.toml
name = "Weekly image rebuild"
description = "The weekly rebuild passed and no scanner exception expires within 7 days."
why = "A failed rebuild leaves the runners on old images."
icon = "shield"
scope = "work"
days = ["mon"]
time = "09:00"
check = "./check.sh"
precondition = "./only-at-work.sh"

[agent]
prompt = "@prompt.md"
skill = "fix-runner-images"
worktree = "~/src/ci-fleet"
args = ["--permission-mode", "dontAsk", "--allowedTools", "Read", "Edit", "Bash(git:*)"]

[[upstream]]
name = "Image rebuild"
cron = "0 6 * * 1"
timezone = "UTC"
```

## Watch the agent: `launcher`

`launcher = "headless"` (the default) runs the agent with no terminal and keeps its
transcript in the run folder. `herdr`, `cmux`, `tmux` or `zellij` run it interactively
(the engine's `interactive` command, e.g. `claude <prompt>`) in a tab named after the
recurring, so you can read and steer it:

| Launcher | Where the agent opens | Started when not running (`launcher_start`) |
|---|---|---|
| `herdr` | a tab in the workspace `recurring` (created if missing) of session `launcher_session` (empty: the default session) | `herdr [--session S] server` |
| `cmux` | a new workspace named after the recurring | `open -a cmux` (macOS) |
| `tmux` | a window of session `launcher_session` (default `agenda`) | `tmux new-session -d -s S` |
| `zellij` | a pane of session `launcher_session` (default `agenda`) | `zellij attach --create-background S` |

- When nobody is looking at herdr, tmux or zellij (no client attached), the runner opens
  a terminal window on it with `launcher_open`: a command line where `{path}` (raw) or
  `{file}` (shell-quoted) is a script that attaches, and `{attach}` the attach command.
  Default on macOS: `open {file}` (the app that opens `.command` files, usually
  Terminal). For iTerm2, which runs a command only through AppleScript:
  `launcher_open = "osascript -e 'tell application \"iTerm\" to create window with default profile command \"{path}\"'"`
  (the first time, macOS asks to let the runner control iTerm). Elsewhere it is empty:
  the runner logs the attach command instead.
- The runner waits for `outcome.md`, the agent's exit, or `agent.timeout` (then it closes
  the tab). An interactive agent stays open after its outcome: the run is recorded, the
  tab stays for you, and the worktree is removed when the agent exits.
- The multiplexer cannot be started, or the agent does not come up in it: the agent runs
  headless and the run's reason (so the card's note) starts with why. Never silently.
- To use it everywhere, set it in the agenda: `set-settings.sh 'recurring.defaults={"launcher":"herdr"}'`
  (merge it with any defaults you already have); a folder's `defaults.toml` or a manifest
  can still choose another.

## Where each value comes from

Every key resolves from, in order: the **manifest**, the folder's **defaults.toml**,
the agenda setting **`recurring.defaults`** (a JSON object with the same shape), and
the **built-in** default. The page's *Details* shows each effective value with its
source. Lists replace each other, except `agent.args`, which adds up
(global + folder + manifest), so a folder can hold a deny list every check shares.

Durations are `90s`, `10m`, `4h`, `2d` or a number of seconds. Command lines run with
`bash -c` in `workdir`, with `AGENDA_RECURRING_ID` and `AGENDA_RECURRING_DIR` set.
Paths are relative to the recurring's folder; `~` works.

## Every key

| Key | Default | Meaning |
|---|---|---|
| `name` | folder name | Title on the page and the card (manifest only). |
| `description`, `why` | `""` | What it checks and why it matters, shown in *Details*. |
| `icon` | `clock` | Icon name of the web app. |
| `enabled` | `true` | `false` keeps it on the page but never runs it. |
| `scope` | `""` | Agenda scope key (e.g. `work`): shown on the page; the card gets that scope's tag. |
| `days`, `time` | — | Weekdays (`mon`…`sun`) and `HH:MM`. |
| `cron` | — | 5-field cron expression instead of `days` + `time` (lists, ranges, steps, day names). |
| `timezone` | the agenda's `TZ` | IANA zone the schedule is read in; summer time is handled. |
| `workdir` | `.` | Where precondition, check and (without worktree) the agent run. |
| `check` | `./check.sh` | The check command line. |
| `check_timeout` | `10m` | A check running longer is killed and counts as failed. |
| `retry_exit` | `75` | Exit code meaning "could not check, retry later". |
| `precondition` | `""` | Command that must succeed first (e.g. "only while at work"); else `retry`. |
| `precondition_timeout` | `1m` | Timeout of the precondition. |
| `retry_every` | `1h` | Wait between attempts of a slot that ended in `retry`. |
| `retry_for` | `12h` | Past this time after the slot, a slot still in `retry` is `skipped`. |
| `catch_up` | `true` | Run a slot missed while the machine slept. `false`: only within one runner tick. |
| `max_lateness` | `3d` | With `catch_up`, a slot older than this is `skipped` instead of run. |
| `on_failure` | `agent` | `agent`: start the agent and report on the card; `card`: only the card; `nothing`: history only. |
| `pass_note` | `false` | A pass adds a note to the open card, if any. |
| `history_keep` | `50` | Runs kept per recurring. |
| `output_lines` | `40` | Lines of check output kept with a run (the agent always gets all of it). |
| `runs_dir` | `~/.local/state/agent-agenda/recurring` | Where agent runs keep `prompt.md`, `transcript.jsonl`, `outcome.md`. |
| `launcher` | `headless` | Where the agent runs: `headless`, `herdr`, `cmux`, `tmux`, `zellij` (see above). |
| `launcher_session` | `""` | Session of the multiplexer (herdr: empty = default session; tmux, zellij: `agenda`). |
| `launcher_start` | per multiplexer | Command line that starts the multiplexer when it is not running (`{session}` allowed). |
| `launcher_open` | `open {file}` on macOS | Command line that opens a terminal window on it when no client is attached. |
| `agent.engine` | `claude` | Key of `agent.engines`. |
| `agent.engines` | `claude`, `codex` | Table of engines: `{ command = [...], interactive = [...], model_flag = "--model" }`; `{prompt}` is replaced; `interactive` is what a launcher runs. Add your own. |
| `agent.command` | `[]` | A full command line instead of the engine's (placeholders allowed). |
| `agent.model` | `""` | Passed with the engine's `model_flag` when set. |
| `agent.args` | `[]` | Extra arguments (tool permissions, flags); adds up across layers. |
| `agent.prompt` | `@prompt.md` | Prompt text, or `@file` relative to the recurring's folder. |
| `agent.skill` | `""` | A skill the agent should follow; adds `agent.skill_line` to the prompt. |
| `agent.skill_line` | ``Follow the skill `{skill}`.`` | Template of that line. |
| `agent.instructions` | how to write `outcome.md` | Appended to every prompt; keep the `done` / `blocked` first line. |
| `agent.timeout` | `4h` | The agent is stopped after this; the run ends as `agent_error`. |
| `agent.worktree` | `""` | Path of a git clone: the agent gets a worktree of it in `{run_dir}/repo` and runs in `{run_dir}`; removed afterwards. |
| `agent.worktree_base` | `origin/HEAD` | What the worktree branch starts from (fetched first). |
| `agent.branch` | `recurring/{id}-{date}` | Name of that branch. |
| `card.title` | `{name}` | Title of the card. |
| `card.scope` | `scope` | Scope of the card, if different from the check's. |
| `card.category` | `[]` | Category keys of the card. |
| `card.tags` | `["recurring"]` | Tags of the card. |
| `card.priority` | `2` | Priority of the card. |
| `card.summary` | English sentence | Card summary template. |
| `card.note` | run summary + output | Note added at each failure. |
| `card.pass_note` | short line | Note added on a pass when `pass_note` is on. |
| `card.step_review`, `card.step_read` | English | Next step of a new card: review `{link}`, or read `{run_dir}/outcome.md`. |
| `upstream` | `[]` | Read-only events drawn in grey on the week (things your check runs after): `name`, `icon`, `cron` or `days` + `time`, `timezone`. |

Placeholders in prompts, commands and card texts: `{id}`, `{name}`, `{output}`,
`{run_dir}`, `{workdir}`, `{worktree}`, `{branch}`, `{skill}`, `{date}`, `{slot}`,
`{prompt}` (commands); card texts also `{outcome}`, `{reason}`, `{link}`. Card texts
are templates so a folder can write them in its own language.

Agenda settings (`set-settings.sh` or the settings API): `recurring.dirs`,
`recurring.tick` (runner cadence used by `agenda-cron install`, default `15m`;
`$AGENDA_RECURRING_TICK` overrides it) and `recurring.defaults`.

## Outcomes

`ok` · `failed` (no agent) · `agent_running` · `agent_done` (link to the change) ·
`agent_blocked` · `agent_error` (timeout, no `outcome.md`, runner died) · `retry` ·
`skipped` (missed beyond `max_lateness`, retried past `retry_for`, or `catch_up` off).

## Debug

- **Is the runner on?** The Recurring page header says it: **Runner on** (green) when the
  last *scheduled* tick is at most about two intervals old, **Runner off** (red, "not seen
  since …" or "never seen") otherwise, with the command to turn it on. Every tick reports a
  heartbeat (time, host, interval, version, scheduled or by hand); a run by hand
  (`run --now`, `tick` typed in a shell) never counts as on. `agenda-cron status` prints
  whether the launchd job is loaded and the last ticks; it exits 0 when on, 3 when off.
  A job installed before the heartbeat existed is still recognised on macOS (launchd
  names it); on cron or systemd, run `agenda-cron install --print` again and replace the line.
- Nothing ran: `agenda-cron list` (errors? disabled?), then the runner log
  (`~/Library/Logs/agenda-cron.log` on macOS) and `launchctl print gui/$(id -u)/com.agent-agenda.cron`.
- A run stuck "in progress" is closed as `agent_error` once it is older than its
  timeouts plus one tick.
- The agent did something odd: read `<run_dir>/transcript.jsonl` (headless) and `prompt.md`;
  with a launcher, its tab, and `launch.sh` / `launcher.log` in the run folder.
- It ran headless although `launcher` is set: the run's reason says why (multiplexer not
  on the runner's `PATH`, not started within its wait, agent not up in the tab).
- API: `GET /api/recurring`, `GET /api/recurring/<id>` (history), see `docs/agent-api.md`.
