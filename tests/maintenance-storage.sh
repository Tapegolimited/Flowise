#!/usr/bin/env bash
# Local image tags only. Never touch a default database, volume, queue or network.
set -euo pipefail
cd "$(dirname "$0")/.."
candidate=${1:?Supply a built tt-local/flowise image}
control=${2:-$candidate}
for name in "$candidate" "$control"; do
    [[ $name =~ ^tt-local/flowise:[a-zA-Z0-9_.-]+$ ]] || exit 64
done
candidate=$(docker image inspect --format '{{.Id}}' "$candidate")
control=$(docker image inspect --format '{{.Id}}' "$control")
echo "candidate=$candidate control=$control"
pg=''
redis=''
cleanup() {
    if [[ -n "$pg" ]]; then docker stop --timeout=8 "$pg" >/dev/null || true; fi
    if [[ -n "$redis" ]]; then docker stop --timeout=8 "$redis" >/dev/null || true; fi
}
trap cleanup EXIT
trap 'exit 130' INT TERM
common=(--rm --read-only --security-opt=no-new-privileges --pids-limit=128)
app=("${common[@]}" --tmpfs /tmp:rw,mode=1777,size=192m --memory=1300m --cap-drop ALL
     -e HOME=/tmp -e LOG_PATH=/tmp -e DISABLE_FLOWISE_TELEMETRY=true
     -v "$PWD/tests:/usr/src/flowise/tests:ro")
pg=$(docker run -d "${common[@]}" --network=none --tmpfs /tmp:rw,mode=1777,size=256m \
    --tmpfs /var/lib/postgresql/data:rw,mode=0700,size=128m --volume /var/run/postgresql --memory=400m \
    -e PGDATA=/tmp/memory -e POSTGRES_USER=memory_fixture -e POSTGRES_DB=memory_fixture -e POSTGRES_PASSWORD=local-only \
    postgres@sha256:cf78e76683b9ca8c5733cbbdce6c9262b45b6767934dd0a95e671f9a0fc20685 -c 'listen_addresses=' -c shared_buffers=32MB)
pg_ready() {
    docker exec "$pg" sh -c 'test "$(cat /proc/1/comm)" = postgres && pg_isready -q -d memory_fixture -U memory_fixture'
}
for _ in {1..120}; do if pg_ready; then break; fi; sleep 0.2; done
pg_ready
postgres=("${app[@]}" --network=none --volumes-from "$pg":ro -e TT_PG_FIXTURE=1)
for step in seed advance revert restart; do
    case "$step" in seed|revert) image=$control ;; *) image=$candidate ;; esac
    docker run "${postgres[@]}" "$image" node tests/maintenance-database.cjs "$step"
done
docker run "${postgres[@]}" "$candidate" node tests/maintenance-postgres.cjs
docker stop --timeout=8 "$pg" >/dev/null
pg=''
redis=$(docker run -d "${common[@]}" --network=none --tmpfs /tmp:rw,mode=1777,size=48m --tmpfs /data:rw,mode=1777,size=32m \
     --user 999:999 --cap-drop ALL --memory=192m \
     redis@sha256:7c001f908c1ff6b7cb87fabf75dce17abea4de0f4a4a1e26d94a43a7c2a4ddb2 \
     redis-server --bind 127.0.0.1 --save '' --appendonly no)
redis_ready() { docker exec "$redis" redis-cli ping | grep -q PONG; }
for _ in {1..60}; do if redis_ready; then break; fi; sleep 0.2; done
redis_ready
for step in seed upgrade revert restart; do
    case "$step" in seed|revert) image=$control ;; *) image=$candidate ;; esac
    docker run "${app[@]}" --network=container:"$redis" -e TT_QUEUE_FIXTURE=1 -e REDIS_HOST=127.0.0.1 -e REDIS_PORT=6379 \
        "$image" node tests/maintenance-queue.cjs "$step"
done
docker run "${app[@]}" --network=none -e TZ=UTC "$candidate" node tests/maintenance-schedules.cjs
