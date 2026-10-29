#!/bin/sh
# AWS emulator (moto) with two ElastiCache replication groups and 14 days of hourly metrics.
# dfly-rg: an oversized r7g.large. hot-rg: a pressured m6g.large. Needs docker, the aws CLI and `npm i` (SDK dev deps).
set -e
docker rm -f dfly-moto >/dev/null 2>&1 || true
docker run -d --name dfly-moto -p 15000:5000 motoserver/moto:latest >/dev/null
sleep 3
export AWS_ACCESS_KEY_ID=test AWS_SECRET_ACCESS_KEY=test AWS_DEFAULT_REGION=us-east-1 AWS_PAGER=""
E=--endpoint-url=http://localhost:15000
for spec in "dfly-rg cache.r7g.large oversized" "hot-rg cache.m6g.large pressured"; do
  set -- $spec
  aws $E elasticache create-replication-group --replication-group-id "$1" --replication-group-description t --engine redis --cache-node-type "$2" --num-cache-clusters 1 >/dev/null
  aws $E elasticache create-cache-cluster --cache-cluster-id "$1-001" --engine redis --cache-node-type "$2" --num-cache-nodes 1 >/dev/null
  node "$(dirname "$0")/seed-moto-metrics.mjs" http://localhost:15000 "$1-001" "$3" >/dev/null
done
echo "export DFLY_TEST_MOTO=http://localhost:15000"
