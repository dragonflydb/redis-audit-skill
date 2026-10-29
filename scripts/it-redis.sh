#!/bin/sh
# Starts a password-protected Redis/Valkey with secret-looking keys for the integration tests.
# usage: scripts/it-redis.sh [image]   (default redis:7)  — prints the DFLY_TEST_URL to export.
set -e
IMAGE="${1:-redis:7}"
NAME="dfly-it-$(echo "$IMAGE" | tr ':/' '--')"
PORT="${DFLY_IT_PORT:-16379}"
SERVER=redis-server
CLI=redis-cli
case "$IMAGE" in
  valkey*) SERVER=valkey-server; CLI=valkey-cli ;;
esac
docker rm -f "$NAME" >/dev/null 2>&1 || true
docker run -d --name "$NAME" -p "$PORT:6379" "$IMAGE" "$SERVER" \
  --requirepass s3cretPassw0rd --maxmemory 64mb --maxmemory-policy allkeys-lru >/dev/null
sleep 2
docker exec "$NAME" "$CLI" -a s3cretPassw0rd --no-auth-warning SET user:alice:session TOPSECRETVALUE EX 300 >/dev/null
docker exec "$NAME" "$CLI" -a s3cretPassw0rd --no-auth-warning SET cache:invoice:ACME-9912 v >/dev/null
echo "export DFLY_TEST_URL=redis://:s3cretPassw0rd@127.0.0.1:$PORT"
