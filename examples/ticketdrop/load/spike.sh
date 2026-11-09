#!/bin/sh
# The "on-sale at 10:00" spike: many clients, pipelined, mixed reads and writes, for N seconds.
# Runs redis-benchmark from INSIDE the compose network so the laptop's port forwarding is not the bottleneck.
# usage: load/spike.sh [seconds] [container] [host]    default: 90 ticketdrop-redis redis
SECS="${1:-90}"; C="${2:-ticketdrop-redis}"; H="${3:-redis}"
V=$(head -c 200 /dev/zero | tr '\0' 'x')
run() { docker exec "$C" timeout "$SECS" redis-benchmark -h "$H" ${REDIS_PASSWORD:+-a "$REDIS_PASSWORD"} -c 100 -P 16 --threads 2 -n 2000000000 -r 1500000 -q "$@" >/dev/null 2>&1 & }
run GET   "cache:event:__rand_int__"          # event page reads (the bulk)
run GET   "cache:event:__rand_int__"
run SET   "cache:event:__rand_int__" "$V"     # cache fills
run INCR  "rl:__rand_int__"                   # rate limiter
run ZADD  leaderboard:1 __rand_int__ "m__rand_int__"
run HSET  "stock:h:__rand_int__" qty 1
echo "spike running for ${SECS}s against $H ..."
wait
