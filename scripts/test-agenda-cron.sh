#!/usr/bin/env bash
# test-agenda-cron — the host runner against a real backend on a throwaway database:
# a passing check, a failing one without agent (writes the card), a failing one with a
# stand-in agent in a git worktree (outcome.md read back), the retry exit code, and a
# precondition that is not met. Needs bun and python3 >= 3.11.
set -euo pipefail
root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
tmp=$(mktemp -d)
port=$((20000 + RANDOM % 20000))
(cd "$root/backend" && PORT=$port DB_PATH="$tmp/test.db" exec bun run src/index.ts >"$tmp/backend.log" 2>&1) &
backend=$!
trap 'set +e; kill $backend 2>/dev/null; wait $backend 2>/dev/null; rm -rf "$tmp"' EXIT
export AGENDA_URL=http://localhost:$port AGENDA_RECURRING_DIRS="$tmp/checks"
for _ in $(seq 50); do curl -fs "$AGENDA_URL/api/health" >/dev/null && break; sleep 0.1; done

mkdir -p "$tmp/checks"/{pass,fail,agent,later,closed}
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
check "list shows every definition" "$("$root/plugin/bin/agenda-cron" list | grep -c '^- ')" 5
exit $fail
