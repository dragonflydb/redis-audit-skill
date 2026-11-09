#!/bin/sh
# Fill the target with ~1.5M cache keys (no TTL, like the app writes them) plus counters and a leaderboard.
# usage: load/seed.sh [container] [host]    default: ticketdrop-redis redis
C="${1:-ticketdrop-redis}"; H="${2:-redis}"
V=$(head -c 200 /dev/zero | tr '\0' 'x')
docker exec "$C" redis-benchmark -h "$H" ${REDIS_PASSWORD:+-a "$REDIS_PASSWORD"} -n 1500000 -r 1500000 -P 200 -q SET "cache:event:__rand_int__" "$V" >/dev/null
docker exec "$C" redis-benchmark -h "$H" ${REDIS_PASSWORD:+-a "$REDIS_PASSWORD"} -n 200000 -r 200000 -P 200 -q SETEX "session:__rand_int__" 3600 "$V" >/dev/null
docker exec "$C" redis-benchmark -h "$H" ${REDIS_PASSWORD:+-a "$REDIS_PASSWORD"} -n 100000 -r 5000 -P 200 -q ZADD leaderboard:1 __rand_int__ m__rand_int__ >/dev/null
echo "seeded $(docker exec "$C" redis-cli -h "$H" ${REDIS_PASSWORD:+-a "$REDIS_PASSWORD" --no-auth-warning} dbsize) keys"
