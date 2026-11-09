#!/bin/sh
# Same offered load as spike.sh, but prints peak ops/s so Redis and Dragonfly can be compared on this machine.
# usage: load/bench.sh [container] [host]      e.g. load/bench.sh ticketdrop-redis redis
C="${1:-ticketdrop-redis}"; H="${2:-redis}"
V=$(head -c 200 /dev/zero | tr '\0' 'x')
docker exec "$C" redis-benchmark -h "$H" ${REDIS_PASSWORD:+-a "$REDIS_PASSWORD"} -c 200 -P 16 --threads 4 -n 6000000 -r 1500000 -q -t get,set,incr 2>&1 | tr '\r' '\n' | grep "requests per second" | tail -3
