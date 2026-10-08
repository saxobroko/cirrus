#!/bin/sh
# Drains Cirrus's lrcsmith queue (CIRRUS_LRCSMITH_QUEUE_DIR) one batch at a time.
# Runs inside the lrcsmith image with the queue dir at /queue and music at /music
# (same paths Cirrus sees, so queued paths resolve unchanged). Extra args are
# passed to lrcsmith, e.g. --demucs-device xpu --lrclib-url ...
set -u

QUEUE=/queue/queue.txt
BATCH=/queue/batch.txt
LOG=/queue/worker.log
POLL_S="${LRCSMITH_POLL_S:-20}"

# A batch interrupted by a restart is picked up again; lrcsmith skips files
# that already have a synced .lrc.
while :; do
  if [ ! -s "$BATCH" ] && [ -s "$QUEUE" ]; then
    mv "$QUEUE" "$BATCH"
  fi
  if [ -s "$BATCH" ]; then
    sort -u "$BATCH" -o "$BATCH"
    echo "$(date '+%F %T') batch of $(wc -l < "$BATCH") track(s)" >> "$LOG"
    lrcsmith --files "$BATCH" --report /queue/last-report.json "$@" 2>&1 \
      | grep --line-buffered -E '\[[0-9]+/[0-9]+\]|Done:|ERROR' >> "$LOG"
    rm -f "$BATCH"
  fi
  sleep "$POLL_S"
done
