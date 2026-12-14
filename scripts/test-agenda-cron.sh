#!/usr/bin/env bash
# test-agenda-cron — the host runner against a real backend on a throwaway database:
# a passing check, a failing one without agent (writes the card), a failing one with a
# stand-in agent in a git worktree (outcome.md read back), the retry exit code, and a
# precondition that is not met; with tmux installed, an agent opened visibly in a tmux
# window (the runner starts tmux and asks for a window on it); a launcher that
# cannot start falling back to headless with the reason recorded; and the heartbeat
# (a run by hand never counts as the runner being on, a scheduled tick does). Needs bun and
# python3 >= 3.11.
set -euo pipefail
root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
tmp=$(mktemp -d)
port=$((20000 + RANDOM % 20000))
(cd "$root/backend" && PORT=$port DB_PATH="$tmp/test.db" exec bun run src/index.ts >"$tmp/backend.log" 2>&1) &
backend=$!
export TMUX_TMPDIR="$tmp/tmux"
mkdir -p "$TMUX_TMPDIR"
trap 'set +e; command -v tmux >/dev/null && tmux kill-server 2>/dev/null; kill $backend 2>/dev/null; wait $backend 2>/dev/null; rm -rf "$tmp"' EXIT
export AGENDA_URL=http://localhost:$port AGENDA_RECURRING_DIRS="$tmp/checks"
for _ in $(seq 50); do curl -fs "$AGENDA_URL/api/health" >/dev/null && break; sleep 0.1; done

mkdir -p "$tmp/checks"/{pass,fail,agent,later,closed,fallback,visible}
cat >"$tmp/checks/defaults.toml" <<EOF
timezone = "UTC"
runs_dir = "$tmp/runs"
EOF
printf 'cron = "0 9 * * 1"\ncheck = "echo fine"\n' >"$tmp/checks/pass/recurring.toml"
printf 'cron = "0 9 * * 1"\ncheck = "echo broken; exit 1"\n' >"$tmp/checks/fail/recurring.toml"
printf 'cron = "0 9 * * 1"\ncheck = "exit 75"\n' >"$tmp/checks/later/recurring.toml"
printf 'cron = "0 9 * * 1"\ncheck = "echo fine"\nprecondition = "false"\n' >"$tmp/checks/closed/recurring.toml"
git init -q --bare "$tmp/origin.git"
git clone -q "$tmp/origin.git" "$tmp/clone" 2>/dev/null
git -C "$tmp/clone" -c user.name=t -c user.email=t@t commit -q --allow-empty -m init
git -C "$tmp/clone" push -q origin HEAD:main 2>/dev/null
cat >"$tmp/checks/agent/recurring.toml" <<EOF
cron = "0 9 * * 1"
check = "echo red; exit 1"
[agent]
prompt = "Fix {name}: {output}"
worktree = "$tmp/clone"
worktree_base = "origin/main"
command = ["sh", "-c", "test -d repo && grep -q 'Fix agent: red' {run_dir}/prompt.md && printf 'done https://example.test/pr/1\\\\nfixed\\\\n' > {run_dir}/outcome.md"]
EOF
# Stand-in agents: write outcome.md from the run folder they are given.
cat >"$tmp/blocked-agent.sh" <<'EOF'
printf 'blocked needs a person\n' > "$1/outcome.md"
EOF
cat >"$tmp/visible-agent.sh" <<'EOF'
# Interactive agents stay open after their outcome: the runner must not wait for the exit.
test -n "$AGENDA_URL" && grep -q 'Fix visible: red' "$1/prompt.md" && printf 'done https://example.test/pr/2\n' > "$1/outcome.md"
sleep 30
EOF
cat >"$tmp/checks/fallback/recurring.toml" <<EOF
cron = "0 9 * * 1"
check = "exit 1"
launcher = "herdr"
[agent]
prompt = "Fix it"
command = ["bash", "$tmp/blocked-agent.sh", "{run_dir}"]
EOF
cat >"$tmp/checks/visible/recurring.toml" <<EOF
cron = "0 9 * * 1"
check = "echo red; exit 1"
launcher = "tmux"
launcher_session = "agenda-test"
launcher_open = "cp {file} $tmp/opened.command"
[agent]
prompt = "Fix {name}: {output}"
command = ["bash", "$tmp/visible-agent.sh", "{run_dir}"]
EOF

fail=0
check() { if [[ $2 == "$3" ]]; then echo "ok   $1"; else echo "FAIL $1: got '$2', want '$3'"; fail=1; fi; }
run() { "$root/plugin/bin/agenda-cron" run --now "$1" ${2:-} >/dev/null 2>&1 && echo 0 || echo 1; }
last() { curl -fs "$AGENDA_URL/api/recurring/$1" | python3 -c "import json,sys; r=json.load(sys.stdin)['runs'][0]; print(r['$2'])"; }

check "a passing check exits 0" "$(run pass)" 0
check "its run is ok" "$(last pass outcome)" ok
check "a failing check exits 1" "$(run fail --no-agent)" 1
check "its run is failed" "$(last fail outcome)" failed
check "the failure opened a card" "$(last fail card_id | grep -c .)" 1
check "the agent's outcome is read back" "$(run agent; last agent outcome)" "1
agent_done"
check "with its link" "$(last agent link)" https://example.test/pr/1
check "and the worktree is removed" "$(git -C "$tmp/clone" worktree list | wc -l | tr -d ' ')" 1
run later >/dev/null
check "exit 75 means retry" "$(last later outcome)" retry
run closed >/dev/null
check "an unmet precondition means retry" "$(last closed outcome)" retry
check "list shows every definition" "$("$root/plugin/bin/agenda-cron" list | grep -c '^- ')" 7

py=$(command -v python3)
# No herdr on this PATH: the run falls back to headless and says why.
PATH="/usr/bin:/bin" "$py" "$root/plugin/bin/agenda-cron" run --now fallback >/dev/null 2>&1 || true
check "a launcher that cannot start falls back to headless" "$(last fallback outcome)" agent_blocked
check "and the run says why" "$(last fallback reason | grep -c 'herdr is not on PATH): it ran headless instead')" 1

if command -v tmux >/dev/null; then
  check "tmux is not running before the run" "$(tmux has-session -t =agenda-test 2>/dev/null && echo yes || echo no)" no
  check "a visible agent's outcome is read back" "$(run visible; last visible outcome)" "1
agent_done"
  check "the runner started tmux with a window named after the recurring" \
    "$(tmux list-windows -t =agenda-test -F '#{window_name}' | grep -c '^visible$')" 1
  check "and asked for a window on it" "$(grep -cE '^exec /.*/tmux attach -t agenda-test$' "$tmp/opened.command")" 1
  check "the run says where the agent is" "$(last visible reason | grep -c '^Agent opened in tmux %')" 1
else
  echo "skip visible launcher (no tmux)"
fi

hb() { curl -fs "$AGENDA_URL/api/recurring" | python3 -c "import json,sys; h=json.load(sys.stdin)['runner']['$1']; print(h['$2'] if h else 'none')"; }
cron="$root/plugin/bin/agenda-cron"
check "a run by hand leaves a manual heartbeat" "$(hb manual host | grep -c .)" 1
check "but no scheduled one" "$(hb scheduled host)" none
check "status says off after runs by hand only" "$(env -u XPC_SERVICE_NAME "$cron" status | tail -1; echo "exit ${PIPESTATUS[0]}")" "runner: OFF (turn it on: agenda-cron install)
exit 3"
check "the job that install writes is marked as scheduled" "$("$cron" install --print --interval 5m | grep -c 'AGENDA_CRON_SCHEDULED=1 AGENDA_CRON_INTERVAL=5m')" 1
mkdir -p "$tmp/none"
AGENDA_RECURRING_DIRS="$tmp/none" AGENDA_CRON_SCHEDULED=1 AGENDA_CRON_INTERVAL=5m "$cron" tick >/dev/null
check "a scheduled tick leaves a scheduled heartbeat with its interval" "$(hb scheduled interval)" 5m
check "with the plugin version" "$(hb scheduled version)" "$(python3 -c "import json; print(json.load(open('$root/plugin/.claude-plugin/plugin.json'))['version'])")"
check "status says on" "$(env -u XPC_SERVICE_NAME "$cron" status | tail -1)" "runner: on"
exit $fail
