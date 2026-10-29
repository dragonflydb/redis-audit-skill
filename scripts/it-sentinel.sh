#!/bin/sh
# Redis master + Sentinel (with its own password). The master address Sentinel announces is host.docker.internal:<port>
# so it is reachable from the host machine. Prints exports for the Sentinel integration test.
set -e
MPORT="${DFLY_IT_MASTER_PORT:-16391}"
SPORT="${DFLY_IT_SENTINEL_PORT:-26391}"
docker rm -f dfly-sn-master dfly-sn-sentinel >/dev/null 2>&1 || true
docker run -d --name dfly-sn-master -p "$MPORT:$MPORT" redis:7 redis-server --port "$MPORT" --requirepass datapw >/dev/null
DIR="$(mktemp -d)"
cat > "$DIR/sentinel.conf" <<CONF
port $SPORT
requirepass sentinelpw
sentinel resolve-hostnames yes
sentinel announce-hostnames yes
sentinel monitor mymaster host.docker.internal $MPORT 1
sentinel auth-pass mymaster datapw
sentinel down-after-milliseconds mymaster 2000
CONF
chmod 666 "$DIR/sentinel.conf"
docker run -d --name dfly-sn-sentinel -p "$SPORT:$SPORT" -v "$DIR:/conf" redis:7 redis-server /conf/sentinel.conf --sentinel >/dev/null
sleep 3
echo "export DFLY_TEST_SENTINEL=127.0.0.1:$SPORT DFLY_TEST_SENTINEL_PW=sentinelpw DFLY_TEST_SENTINEL_DATA_URL=redis://:datapw@placeholder:$MPORT"
