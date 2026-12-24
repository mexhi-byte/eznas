#!/bin/sh
#
# Make /data writable by the console, then run as the console.
#
# The image runs its process as an unprivileged user. A bind mount, though,
# takes its ownership from the host — so without this the container started,
# could not write its own accounts file, and stopped with an error that read
# like a crash. Earlier images asked install.sh to chown the directory first,
# which TrueNAS's Custom App button gives nobody the chance to do.
#
# So the container starts as root for exactly as long as it takes to fix the
# ownership, then drops to PUID:PGID (1000:1000 unless told otherwise) with
# su-exec, which replaces this shell rather than wrapping it: the console is
# PID 1 and receives the stop signal directly. Started with --user already,
# there is nothing to fix and nothing to drop, and this just runs the command.
#
# What that needs from the container, for anyone starting it with
# --cap-drop=ALL (install.sh and the Custom App file both do):
#   CHOWN         to hand /data to the console's user
#   DAC_OVERRIDE  to look inside a /data that already belongs to someone else
#   SETUID/SETGID for su-exec to become that user
# Nothing else, and none of them survive the switch: the console runs with no
# capabilities at all. su-exec is not a setuid program, so no-new-privileges
# does not get in its way.
set -eu

if [ "$(id -u)" = "0" ]; then
  PUID="${PUID:-1000}"
  PGID="${PGID:-1000}"
  DATA="${DATA_DIR:-/data}"
  mkdir -p "$DATA"
  # Only when it is wrong. A recursive chown over a large preview cache on
  # every start would make restarts slow for no reason.
  if [ "$(stat -c '%u:%g' "$DATA")" != "${PUID}:${PGID}" ]; then
    # Only a folder that is this console's, or empty. The volume line is typed
    # by hand, and "/mnt/tank:/data" instead of "/mnt/tank/eznas:/data" would
    # otherwise hand every file on the pool to this user, recursively.
    if [ -n "$(ls -A "$DATA" 2>/dev/null)" ] && [ ! -e "$DATA/accounts.json" ] && [ ! -e "$DATA/settings.json" ]; then
      echo "[eznas] $DATA is not empty and does not look like this console's data folder, so its" >&2
      echo "[eznas] ownership was left alone and the console did not start. Mount a folder of its own" >&2
      echo "[eznas] at /data — for example /mnt/tank/eznas — or set PUID/PGID to the folder's owner." >&2
      exit 1
    fi
    chown -R -h "${PUID}:${PGID}" "$DATA"
  fi
  exec su-exec "${PUID}:${PGID}" "$@"
fi

exec "$@"
