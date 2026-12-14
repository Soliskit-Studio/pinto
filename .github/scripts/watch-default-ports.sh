#!/usr/bin/env bash
# A CI-only sampler. No bind probes while the tests are running.
set -eu
capture_dir=$1
while [[ ! -e "$capture_dir/stop" ]]; do
  timeout -k 1s 4s /usr/bin/python3 -I test/port-snapshot.py \
    --stage periodic --observe-only --privileged-owners || true
  sleep 5
done
