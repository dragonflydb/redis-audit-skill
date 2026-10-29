#!/bin/sh
# 3-primary Redis cluster for --all-nodes tests. Nodes tell clients to connect to "localhost:<published port>"
# (cluster-preferred-endpoint-type hostname) while gossiping over the Docker network.
set -e
IMAGE="${1:-redis:7}"
BASE="${DFLY_IT_CLUSTER_PORT:-17001}"
docker network rm dfly-cl-net >/dev/null 2>&1 || true
for i in 1 2 3; do docker rm -f dfly-cl$i >/dev/null 2>&1 || true; done
docker network rm dfly-cl-net >/dev/null 2>&1 || true
docker network create dfly-cl-net >/dev/null
IPS=""
for i in 1 2 3; do
  P=$((BASE + i - 1))
  docker run -d --name dfly-cl$i --network dfly-cl-net -p "$P:6379" "$IMAGE" redis-server --cluster-enabled yes \
    --cluster-node-timeout 5000 --cluster-announce-hostname localhost --cluster-preferred-endpoint-type hostname \
    --cluster-announce-port "$P" --requirepass cpw --masterauth cpw --maxmemory 64mb >/dev/null
done
sleep 2
for i in 1 2 3; do IPS="$IPS $(docker inspect -f '{{(index .NetworkSettings.Networks "dfly-cl-net").IPAddress}}' dfly-cl$i):6379"; done
docker exec dfly-cl1 redis-cli -a cpw --no-auth-warning --cluster create $IPS --cluster-yes >/dev/null
sleep 4
echo "export DFLY_TEST_CLUSTER_URL=redis://:cpw@127.0.0.1:$BASE"
