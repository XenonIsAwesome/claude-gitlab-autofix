#!/usr/bin/env bash
# Starts a throwaway GitLab CE (and a shell-executor runner) in Docker for the integration tests.
#   scripts/gitlab-ce.sh up <image-tag>   e.g. 16.0.10-ce.0 | 17.5.5-ce.0 | latest
#   scripts/gitlab-ce.sh down
# Prints `export GITLAB_CE_URL=... GITLAB_CE_TOKEN=...` lines on success (eval them).
set -euo pipefail

NET=gla-net
NAME=gla-gitlab
RUNNER=gla-runner
PORT="${GITLAB_CE_PORT:-8929}"
TOKEN='glpat-gla0test0token0123456789'
PASSWORD='Gla-Test-Passw0rd-1'

down() {
  docker rm -f "$RUNNER" "$NAME" >/dev/null 2>&1 || true
  docker network rm "$NET" >/dev/null 2>&1 || true
}

setup() {
  # Root token (the create_runner scope does not exist on every version, so it is optional).
  docker exec "$NAME" gitlab-rails runner "
    u = User.find_by_username('root')
    [[:api, :read_user, :create_runner], [:api, :read_user]].each do |scopes|
      t = u.personal_access_tokens.build(name: 'gla-test', scopes: scopes, expires_at: 30.days.from_now)
      t.set_token('${TOKEN}')
      break if t.save
    end
    ApplicationSetting.current.update!(signup_enabled: false, default_branch_protection: 0)
  " >&2

  # A shell-executor runner so a tiny pipeline really runs: the new create-runner API where it exists, else the legacy registration token.
  docker rm -f "$RUNNER" >/dev/null 2>&1 || true
  docker run -d --name "$RUNNER" --network "$NET" gitlab/gitlab-runner:latest >/dev/null
  local rt
  if rt=$(curl -fsS -X POST -H "PRIVATE-TOKEN: ${TOKEN}" --data "runner_type=instance_type&description=gla&run_untagged=true" \
        "http://127.0.0.1:${PORT}/api/v4/user/runners" 2>/dev/null | python3 -c 'import sys,json; print(json.load(sys.stdin)["token"])' 2>/dev/null) && [ -n "$rt" ]; then
    docker exec "$RUNNER" gitlab-runner register --non-interactive --url http://gitlab --clone-url http://gitlab --token "$rt" --executor shell >&2
  else
    rt=$(docker exec "$NAME" gitlab-rails runner 'puts Gitlab::CurrentSettings.runners_registration_token' | tail -1)
    docker exec "$RUNNER" gitlab-runner register --non-interactive --url http://gitlab --clone-url http://gitlab --registration-token "$rt" --executor shell --run-untagged=true --locked=false --description gla >&2
  fi
}

up() {
  local tag="${1:?image tag required}"
  down
  docker network create "$NET" >/dev/null
  docker run -d --name "$NAME" --hostname gitlab --network "$NET" --network-alias gitlab -p "127.0.0.1:${PORT}:80" --shm-size 512m \
    -e GITLAB_ROOT_PASSWORD="$PASSWORD" \
    -e GITLAB_OMNIBUS_CONFIG="external_url 'http://localhost:${PORT}'; nginx['listen_port']=80; nginx['listen_https']=false; puma['worker_processes']=0; sidekiq['concurrency']=5; prometheus_monitoring['enable']=false; gitlab_rails['usage_ping_enabled']=false; gitlab_rails['gitlab_default_projects_features_container_registry']=false; registry['enable']=false; gitlab_pages['enable']=false; gitlab_kas['enable']=false; letsencrypt['enable']=false" \
    "gitlab/gitlab-ce:${tag}" >/dev/null

  echo "waiting for GitLab ${tag} (this takes a few minutes)..." >&2
  for i in $(seq 1 120); do
    if curl -fsS "http://127.0.0.1:${PORT}/users/sign_in" -o /dev/null 2>/dev/null; then break; fi
    sleep 5
    [ "$i" = 120 ] && { docker logs --tail 50 "$NAME" >&2; echo "GitLab did not become ready" >&2; exit 1; }
  done

  setup
  echo "export GITLAB_CE_URL=http://127.0.0.1:${PORT} GITLAB_CE_TOKEN=${TOKEN}"
}

case "${1:-}" in
  up) shift; up "$@" ;;
  setup) setup; echo "export GITLAB_CE_URL=http://127.0.0.1:${PORT} GITLAB_CE_TOKEN=${TOKEN}" ;;
  down) down ;;
  *) echo "usage: $0 up <tag> | down" >&2; exit 2 ;;
esac
