#!/bin/sh
# Starts a password-protected Redis, Valkey or Dragonfly with secret-looking keys for the integration tests.
# usage: scripts/it-redis.sh [image]   (default redis:7)  — prints the exports for test/integration.test.ts.
set -e
IMAGE="${1:-redis:7}"
NAME="dfly-it-$(echo "$IMAGE" | tr ':/.' '---')"
PORT="${DFLY_IT_PORT:-16379}"
PW=s3cretPassw0rd
MAXMB=64
docker rm -f "$NAME" >/dev/null 2>&1 || true
case "$IMAGE" in
  *dragonfly*)
    MAXMB=2048   # Dragonfly needs 256 MB per thread
    docker run -d --name "$NAME" -p "$PORT:6379" --ulimit memlock=-1 "$IMAGE" \
      dragonfly --requirepass "$PW" --maxmemory "${MAXMB}mb" --proactor_threads 8 >/dev/null ;;
  valkey*)
    docker run -d --name "$NAME" -p "$PORT:6379" "$IMAGE" valkey-server \
      --requirepass "$PW" --maxmemory "${MAXMB}mb" --maxmemory-policy allkeys-lru >/dev/null ;;
  *)
    docker run -d --name "$NAME" -p "$PORT:6379" "$IMAGE" redis-server \
      --requirepass "$PW" --maxmemory "${MAXMB}mb" --maxmemory-policy allkeys-lru >/dev/null ;;
esac
sleep 3
# The keys go in through a throwaway redis-cli container on the server's network (the Dragonfly image has no CLI).
cli() { docker run --rm --network "container:$NAME" redis:7 redis-cli -a "$PW" --no-auth-warning "$@" >/dev/null; }
cli SET user:alice:session TOPSECRETVALUE EX 300
cli SET cache:invoice:ACME-9912 v
echo "export DFLY_TEST_URL=redis://:$PW@127.0.0.1:$PORT"
echo "export DFLY_TEST_MAXMEMORY_MB=$MAXMB"
