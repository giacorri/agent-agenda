# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.9.0] - 2026-12-14

### Added

- **The Recurring page shows whether the runner is on:** a green **Runner on** chip with
  the last and the next check, or a red **Runner off** with "not seen since …" or "never
  seen" and the command to turn it on. The runner reports a heartbeat at every tick (time,
  host, interval, version, scheduled or by hand); only a scheduled tick at most about two
  intervals old counts as on, so a run by hand never hides a stopped job. New
  `agenda-cron status` prints the same, plus whether the launchd job is loaded.

## [0.8.0] - 2026-12-14

### Added

- **Recurring checks open the agent where you can see it:** the new key `launcher`
  (`headless`, `herdr`, `cmux`, `tmux` or `zellij`; default `headless`) runs the agent
  interactively in a tab of your terminal multiplexer, named after the check, so you can
  watch and steer it. The runner starts the multiplexer when it is not running
  (`launcher_start`), opens a terminal window on it when nobody is attached
  (`launcher_open`), and still records the outcome from `outcome.md`, with the timeout
  and the lock. When the multiplexer cannot be started the agent runs headless and the
  run and the card say why; it never falls back silently.

### Changed

- **Clearer Details on a recurring card:** a few plain lines first (when it runs, what
  it checks, what happens on failure, the last run), then the settings grouped in
  collapsed sections with readable names, showing only what differs from the default,
  each with a small badge of where it comes from; **Show all settings** shows the rest.

### Fixed

- **Week grid of the Recurring page:** a slot whose day had a manual run showed
  "waiting" while the card showed that run's outcome; the slot now shows it too.

## [0.7.0] - 2026-12-14

### Added

- **Recurring checks:** a new **Recurring** page shows the week as a calendar (checks
  coloured by their last run, upstream events in grey, a "now" line) beside one card per
  check, with its effective settings and where each value comes from. A check is a
  folder with a `recurring.toml` in your own repository; the host runner `agenda-cron`
  (in `plugin/bin`, started by launchd via `agenda-cron install`) syncs the folders,
  runs what is due (missed slots caught up, preconditions retried), starts an agent
  when a check fails, and reports on one agenda card per check. Every behaviour is a
  key with folder and agenda-wide defaults; skill `recurring` documents them.

## [0.6.4] - 2026-11-30

### Removed

- **End-of-turn agenda reminder:** the Stop hook `agenda-reminder.sh` is gone. Blocking the
  stop always showed a "Stop hook feedback" line and often an extra reply from the agent;
  logging milestones stays the job of `note-progress`.

## [0.6.3] - 2026-11-30

### Changed

- **The end-of-turn agenda reminder fires once per session and task:** a session that
  merges PRs turn after turn was stopped on every turn, though most merges close no plan
  step. It re-arms when the agent writes to the agenda, or when another session or task
  takes over. Still opt-in with `AGENDA_CMUX_FOCUS=1`.
- **Lighter plugin install:** the plugin now lives in `plugin/` (skills, hooks, helpers
  and its manifest) and the marketplace points there, so an install copies under 1 MB
  instead of the whole repository with `frontend/` and `backend/` `node_modules`. The
  helpers moved from `scripts/` to `plugin/bin/`; `scripts/` keeps links to them, so a
  clone with `scripts/` on `PATH` works as before.

## [0.6.2] - 2026-11-24

### Fixed

- **Closed tasks are no longer flagged overdue:** the task detail shows no countdown chip
  for a done or shelved task.
- **Progress ring at 100%:** the label shrinks so "100%" stays inside the ring.

## [0.6.1] - 2026-11-19

### Changed

- **Lighter hooks:** `cmux-focus.sh` and `agenda-reminder.sh` filter the event with bash
  builtins only, so a Bash command or a turn end that does not concern them spawns no
  process (before: `cat` + `jq`, and more). Behavior for the right event is unchanged;
  `scripts/test-hooks.sh` covers both cases.

### Added

- **`workaround` status** (Italian label *pezzottato*): a temporary fix holds but the real
  fix is still pending. It is an open status like `in_progress` — listed among open tasks,
  matched by keyword, counted by the duplicate check and by `agenda-check.sh` — and stays
  open until the real fix lands, then the task goes to `done`. Orange wrench in the UI;
  `set-status.sh <id> workaround`.
- **`AGENDA_CMUX_PROFILE`**: pins the cmux browser profile of the focus pane, so it keeps
  its language and cookies instead of following whichever profile was used last.

## [0.6.0] - 2026-11-05

### Added

- **Possible-duplicate check:** creating a task while an open one looks like the same
  topic (similar title, or many words of title and summary in common, or shared tags)
  returns `409` with the similar tasks and creates nothing. `add-task.sh` lists them
  and exits `3`; `--new` (API: `force: true`) creates it anyway. Tasks for different
  clients and closed tasks never count; the web form is not checked.

## [0.5.1] - 2026-11-05

### Fixed

- **Hook paths with spaces:** the plugin hooks quote `${CLAUDE_PLUGIN_ROOT}`, so they
  still run when the plugin is installed under a path that contains a space.

## [0.5.0] - 2026-11-05

### Added

- **Versioned plugin:** `plugin.json` and the marketplace entry carry the release
  version, so installs follow releases instead of every commit; with marketplace
  auto-update on, a release reaches new sessions without manual commands.
- **One release command:** `scripts/release.sh <version>` bumps every version spot,
  dates the changelog, tags, pushes, creates the GitHub release and rebuilds a running
  local Docker stack. CI checks that the versions agree (`scripts/check-versions.sh`).

### Changed

- **Agenda reminder:** the end-of-turn reminder is a single line; the criteria for
  what deserves a note stay in the `note-progress` skill.

## [0.4.0] - 2026-11-02

### Added

- **No date in note text:** `add-note.sh` and `edit-note.sh` refuse a body that starts
  with a date (`2/11:`, `31/10 evening,`, `2026-11-02 —`), since the agenda already shows
  it; `strip-note-dates.sh` removes such prefixes from existing notes (preview first,
  redates the note when the text named another day). Covered by `scripts/test-note-guards.sh` in CI.
- **Agenda reminder (cmux focus pane):** a Stop hook asks the agent, once per turn, to log
  the step and update the plan when it merged a PR, closed an issue or cut a release on
  the followed task without writing back.
- **Status icons** across the task drawer and the focus view, with a spinner for
  in-progress tasks.
- **Dated notes:** a note can carry the date it happened (`created_at` on create and
  edit, `--at` in `add-note.sh` / `edit-note.sh`), so rewritten or backfilled notes
  keep their place in the timeline.

### Changed

- **Note style:** `note-progress` and `tidy-agenda` now keep one note per fact; no more
  bulleted notes that collect several steps.
- **Milestones only:** notes are written only when a plan step closes, a decision changes
  the plan, or a blocker appears or clears; agents launched, PRs opened, review rounds
  and CI no longer get a note.

## [0.3.0] - 2026-10-26

### Added

- **Focus view:** `/focus/<id>`, a read-only, phone-width page for one task: notes as a
  live journal, the first next step pinned at the bottom and struck off when done.
- **cmux focus pane (opt-in):** with `AGENDA_CMUX_FOCUS=1`, a plugin hook opens the focus
  view in a narrow cmux browser pane next to the agent and follows the task it works on.

## [0.2.0] - 2026-10-26

### Added

- **People on a task:** tag people besides the requester; a person's page lists the
  tasks they asked for or are tagged on.
- **Gantt timeline:** a second timeline mode that plots open work on a time axis
  around due days, with zoom, closed tasks on demand and a resizable task column.
- **Updating:** README and self-hosting guide explain how to update an existing install.

### Changed

- **Timeline:** redesigned as a day-by-day list of open work.
- **Sidebar:** the requesters heading is now "People".
- **Claude Code plugin:** the skills and helper scripts ship as the `agent-agenda`
  plugin from this repository's marketplace (`claude plugin marketplace add` +
  `claude plugin install`). Skills moved from `.claude/skills/` to `skills/`, with
  shorter descriptions. `scripts/install-claude-skills.sh` is removed.

### Fixed

- **Filtered pages:** the person, client, service and tag pages no longer crash on
  tasks with a due date, which left the previous page's cards on screen.
- **Date-only due dates** are read as a local calendar day everywhere.
- **In-progress status** is tracked, and cards without notes show their description.
- **Gantt hover card** renders markdown in the summary.
- **Skill descriptions** keep hyphenated skill names whole.

## [0.1.0] - 2026-09-29

Initial public release.

### Added

- **Tasks:** title, summary, due and reminder times, priority, categories, tags,
  requester, client, and statuses `pending`, `in_progress`, `snoozed`, `done` and
  `shelved`. Tasks without a deadline are kept as general items.
- **Notes, steps and closing:** a timeline of notes, an ordered list of next steps and
  a closing message for whoever asked for the work.
- **Dependencies:** blocking links between tasks, with cycle and duplicate checks.
  A blocked task fires no reminders until its prerequisites are done or shelved.
- **Agent API:** ingest endpoints matched by keyword or id (`/api/ingest`, `note`,
  `steps`, `closing`, `personal`, `link`), REST endpoints for tasks and notes, and
  natural-language dates parsed server-side (English plus a few Italian forms).
- **Shell helpers** in `scripts/` for every common call, and **Claude Code skills**
  (`agenda`, `add-to-agenda`, `note-progress`, `set-next-steps`, `handoff-recap`,
  `delegate-prompt`, `tidy-agenda`) with an installer. `AGENTS.md` for any other agent.
- **Configuration store:** categories (services, apps, subjects) with icons and
  colors, people with avatars, clients with logos, reference shorthands that link
  `repo#N` to issues and pull requests, scopes, and reminder defaults. The app ships
  empty.
- **Setup:** first-run screen, a four-step setup wizard, a Settings page, an
  idempotent bootstrap endpoint, and a guide for agent-driven setup with an example
  config.
- **Views:** dashboard with progress and a 14-day outlook, week board, month
  calendar, timeline, and pages per category, requester, client, tag and status.
- **Reminders:** a background scheduler, snooze presets, browser notifications and
  optional native macOS notifications.
- **Study mode:** exam subjects with study windows, countdowns, pace, a timeline per
  exam, topic distribution, and a one-click student preset.
- **Live updates** over WebSocket.
- **Internationalization:** English and Italian UI, language switcher, one JSON file
  per language.
- **Self-hosting:** Docker Compose with a Bun + SQLite backend and a SvelteKit
  frontend, bound to localhost by default, with a CORS allowlist.
- **Phone layout:** the sidebar moves below the agenda on narrow screens.
- **Project:** demo seed data, CI (backend tests, frontend build, Docker build),
  issue and pull request templates, security policy.

[Unreleased]: https://github.com/giacorri/agent-agenda/compare/v0.9.0...HEAD
[0.9.0]: https://github.com/giacorri/agent-agenda/compare/v0.8.0...v0.9.0
[0.8.0]: https://github.com/giacorri/agent-agenda/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/giacorri/agent-agenda/compare/v0.6.4...v0.7.0
[0.6.4]: https://github.com/giacorri/agent-agenda/compare/v0.6.3...v0.6.4
[0.6.3]: https://github.com/giacorri/agent-agenda/compare/v0.6.2...v0.6.3
[0.6.2]: https://github.com/giacorri/agent-agenda/compare/v0.6.1...v0.6.2
[0.6.1]: https://github.com/giacorri/agent-agenda/compare/v0.6.0...v0.6.1
[0.6.0]: https://github.com/giacorri/agent-agenda/compare/v0.5.1...v0.6.0
[0.5.1]: https://github.com/giacorri/agent-agenda/compare/v0.5.0...v0.5.1
[0.5.0]: https://github.com/giacorri/agent-agenda/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/giacorri/agent-agenda/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/giacorri/agent-agenda/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/giacorri/agent-agenda/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/giacorri/agent-agenda/releases/tag/v0.1.0
