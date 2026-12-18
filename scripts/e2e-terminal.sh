#!/usr/bin/env bash
# Terminal end-to-end test: real Claude Code in a terminal emulator on a virtual display (Xvfb), a fake GitLab
# and a fake model API (no model credits needed). Checks that the band appears, the hotkey toggles autofix,
# and real GitLab events wake the agent. Screenshots go to docs/screens/.
#   xvfb-run -a bash scripts/e2e-terminal.sh        (re-executes itself under xvfb-run if DISPLAY is unset)
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
if [ -z "${DISPLAY:-}" ]; then exec xvfb-run -a -s "-screen 0 1400x900x24" bash "$0" "$@"; fi

WORK="$(mktemp -d)"
SCREENS="$ROOT/docs/screens"
mkdir -p "$SCREENS"
SESSION="gla-e2e-$$"
cleanup() {
  tmux kill-session -t "$SESSION" 2>/dev/null || true
  [ -n "${XTERM_PID:-}" ] && kill "$XTERM_PID" 2>/dev/null || true
  [ -n "${STACK_PID:-}" ] && kill "$STACK_PID" 2>/dev/null || true
  sleep 1
  rm -rf "$WORK" 2>/dev/null || true
}
trap cleanup EXIT

fail() { echo "E2E FAIL: $*" >&2; tmux capture-pane -t "$SESSION" -p -S -200 >&2 || true; exit 1; }
pane() { tmux capture-pane -t "$SESSION" -p -S -300; }
wait_for() { # <regex> <seconds> <description>
  local end=$((SECONDS + $2))
  while [ $SECONDS -lt $end ]; do
    if pane | grep -Eq "$1"; then return 0; fi
    sleep 1
  done
  fail "timed out waiting for: $3"
}
shot() { import -window root "$SCREENS/$1.png" 2>/dev/null || true; }
requests() { [ -f "$WORK/model-requests.jsonl" ] && wc -l < "$WORK/model-requests.jsonl" || echo 0; }

node --experimental-strip-types "$ROOT/test/e2e/stack.ts" "$WORK" >"$WORK/stack.log" 2>&1 &
STACK_PID=$!
for _ in $(seq 1 50); do [ -f "$WORK/ports.json" ] && break; sleep 0.2; done
[ -f "$WORK/ports.json" ] || fail "stack did not start: $(cat "$WORK/stack.log")"
GL=$(node -e "console.log(require('$WORK/ports.json').gitlab)")
MODEL=$(node -e "console.log(require('$WORK/ports.json').model)")
CTL=$(node -e "console.log(require('$WORK/ports.json').control)")

mkdir -p "$WORK/repo" "$WORK/cfg"
(cd "$WORK/repo" && git init -q -b feat && git remote add origin "$GL/g/p.git" && git -c user.email=e2e@example.com -c user.name=e2e commit -q --allow-empty -m init)
cat > "$WORK/cfg/settings.json" <<JSON
{"apiKeyHelper":"echo sk-ant-api03-e2e-dummy","pluginConfigs":{"gitlab-autofix@inline":{"options":{"hosts":["$GL auth=token token_env=GL_TOKEN"],"pollIntervalSeconds":10}}}}
JSON
echo "{\"hasCompletedOnboarding\":true,\"theme\":\"dark\",\"numStartups\":5,\"projects\":{\"$WORK/repo\":{\"hasTrustDialogAccepted\":true}}}" > "$WORK/cfg/.claude.json"

tmux new-session -d -s "$SESSION" -x 140 -y 45 -c "$WORK/repo" \
  "env CLAUDE_CONFIG_DIR=$WORK/cfg GL_TOKEN=e2e-token ANTHROPIC_BASE_URL=http://127.0.0.1:$MODEL DISABLE_AUTOUPDATER=1 CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 claude --plugin-dir $ROOT"
xterm -geometry 140x45+0+0 -fa Monospace -fs 10 -bg black -fg white -e tmux attach -t "$SESSION" &
XTERM_PID=$!

# 1. The band appears with the branch's MR, autofix off.
wait_for 'g/p!1 .*Rename foo to bar' 60 "the band with the MR"
pane | grep -q '\[ \] Auto-fix CI & address comments' || fail "autofix should start off"
[ "$(requests)" = 0 ] || fail "nothing may be sent before autofix is on"
sleep 1; shot 01-band-autofix-off

# 2. The hotkey toggles autofix; the outstanding thread is delivered and the agent answers.
sleep 3
tmux send-keys -t "$SESSION" C-x Tab; sleep 1; tmux send-keys -t "$SESSION" 1
wait_for 'Acknowledged: looking at the GitLab event' 40 "the first wake-up to be answered"
pane | grep -q '\[x\] Auto-fix CI & address comments' || fail "checkbox should be ticked"
pane | grep -q 'please rename foo to bar in a.ts' || fail "the outstanding thread should be in the delivered message"
sleep 1; shot 02-toggled-outstanding-delivered
[ "$(requests)" = 1 ] || fail "expected exactly 1 model request, got $(requests)"

# 3. A new reviewer comment on GitLab wakes the agent within one poll.
curl -fsS -X POST "http://127.0.0.1:$CTL/comment" -d '{"body":"second reviewer comment: also update the docs"}' >/dev/null
wait_for 'second reviewer comment: also update the docs' 60 "the comment event"
for _ in $(seq 1 30); do [ "$(requests)" = 2 ] && break; sleep 1; done
[ "$(requests)" = 2 ] || fail "expected 2 model requests after the comment, got $(requests)"
sleep 1; shot 03-comment-woke-agent

# 4. A failed pipeline wakes it again, with the job log.
curl -fsS -X POST "http://127.0.0.1:$CTL/pipeline-fail" -d '{"trace":"AssertionError: e2e failure line"}' >/dev/null
wait_for 'AssertionError: e2e failure line' 60 "the pipeline failure event"
for _ in $(seq 1 30); do [ "$(requests)" = 3 ] && break; sleep 1; done
[ "$(requests)" = 3 ] || fail "expected 3 model requests after the pipeline failure, got $(requests)"
sleep 1; shot 04-pipeline-failure-woke-agent

# 5. The delivered text reached the model (not only the screen), and no event was replayed.
grep -q 'second reviewer comment' "$WORK/model-requests.jsonl" || fail "the model never received the comment"
sleep 25
[ "$(requests)" = 3 ] || fail "events were replayed: $(requests) model requests"
echo "E2E OK: band shown, toggle works, 3 real GitLab events woke the agent exactly once each"
