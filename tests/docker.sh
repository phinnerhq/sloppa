#!/usr/bin/env bash
set -euo pipefail

image=${1:?Pass the image to test}
version=${2:?Pass the expected version}
actual=$(docker run --rm --entrypoint /sloppa "$image" --version)
if [[ "$actual" != "$version" ]]; then
  echo "Expected Sloppa $version in $image, got $actual" >&2
  exit 1
fi

base=http://127.0.0.1:4100
jar=$(mktemp)
cleanup() {
  rm -f "$jar"
  if [[ -n ${container:-} ]]; then
    docker logs "$container" || true
    docker rm --force --volumes "$container" >/dev/null
  fi
}
trap cleanup EXIT
container=$(docker run --detach --health-interval=1s --publish 127.0.0.1::4100 \
  --env BOOTSTRAP_USERNAME=smoke --env BOOTSTRAP_PASSWORD=smoke-test "$image")
# Connect through Docker's assigned port while preserving the configured HTTP origin.
address=$(docker port "$container" 4100/tcp)

for _ in {1..30}; do
  status=$(docker inspect --format '{{.State.Status}}:{{.State.Health.Status}}' "$container")
  [[ $status == running:starting ]] || break
  sleep 1
done
[[ $status == running:healthy ]] || { echo "Container status: $status" >&2; exit 1; }

request() {
  curl --fail --silent --show-error --max-time 10 --connect-to "127.0.0.1:4100:$address" "$@"
}
for path in /healthz / /app.js; do
  request --output /dev/null "$base$path"
done

# Only a write exercises the embedded publication worker.
request -c "$jar" --json '{"username":"smoke","password":"smoke-test"}' "$base/api/login"
hash=$(printf smoke | shasum -a 256 | cut -d' ' -f1)
request -b "$jar" -H "Origin: $base" -X PUT --data-binary smoke "$base/api/blobs/$hash"
manifest=$(printf '{"base":null,"collection":"","entries":[{"path":"index.txt","hash":"%s","size":5,"type":"text/plain"}]}' "$hash")
request -b "$jar" -H "Origin: $base" --json "$manifest" "$base/api/publications/check" >/dev/null
request "$base/p/check/index.txt" | cmp - <(printf smoke)
