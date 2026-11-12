#!/bin/sh
# Starts a TLS-only Redis whose certificate is valid ONLY for the DNS name redis.test.internal,
# so connecting to 127.0.0.1 reproduces the port-forward/tunnel case. Prints exports for the TLS integration test.
set -e
DIR="${DFLY_IT_TLS_DIR:-$(mktemp -d)}"
PORT="${DFLY_IT_TLS_PORT:-16390}"
cd "$DIR"
openssl req -x509 -newkey rsa:2048 -nodes -keyout ca.key -out ca.crt -days 2 -subj "/CN=dfly-test-ca" 2>/dev/null
openssl req -newkey rsa:2048 -nodes -keyout srv.key -out srv.csr -subj "/CN=redis.test.internal" 2>/dev/null
printf "subjectAltName=DNS:redis.test.internal\n" > ext.cnf
openssl x509 -req -in srv.csr -CA ca.crt -CAkey ca.key -CAcreateserial -out srv.crt -days 2 -extfile ext.cnf 2>/dev/null
chmod 644 ./*.key ./*.crt
docker rm -f dfly-it-tls >/dev/null 2>&1 || true
docker run -d --name dfly-it-tls -p "$PORT:6379" -v "$DIR:/tls:ro" redis:7 redis-server --port 0 --tls-port 6379 \
  --tls-cert-file /tls/srv.crt --tls-key-file /tls/srv.key --tls-ca-cert-file /tls/ca.crt --tls-auth-clients no --requirepass tlspw >/dev/null
sleep 2
echo "export DFLY_TEST_TLS_URL=rediss://:tlspw@127.0.0.1:$PORT DFLY_TEST_TLS_CA=$DIR/ca.crt"
