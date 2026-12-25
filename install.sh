#!/usr/bin/env bash
#
# Install or update EzNAS on a TrueNAS SCALE box.
#
# Run it once to install. Run it again to update: it pulls the newest release
# image and restarts, keeping everything under the data directory. Nothing is
# built on the NAS unless you ask with --build.
#
# From a release, checked before it is run (replace X.Y.Z):
#
#   curl -fsSLO https://github.com/mexhi-byte/eznas/releases/download/vX.Y.Z/install.sh
#   curl -fsSLO https://github.com/mexhi-byte/eznas/releases/download/vX.Y.Z/install.sh.sha256
#   sha256sum -c install.sh.sha256 && sudo bash install.sh --pool tank
#
# or, from a clone:
#
#   sudo bash install.sh --pool tank
#
# Everything it writes lives under /mnt/<pool>/eznas. That is deliberate: /mnt
# is the only place on a TrueNAS box that survives a system update, so an
# install anywhere else is one upgrade away from being gone.
#
# The whole script is functions, and the only line that does anything is the
# last one. A download that stops half way is then a file that does nothing,
# rather than one that removed the running console and stopped there.

set -euo pipefail

REPO_URL="${EZNAS_REPO:-https://github.com/mexhi-byte/eznas.git}"
# owner/name on GitHub: where the newest release and its image digest are read.
GITHUB_REPO="${EZNAS_GITHUB:-mexhi-byte/eznas}"
REGISTRY_IMAGE="${EZNAS_IMAGE:-ghcr.io/mexhi-byte/eznas}"
LOCAL_IMAGE="eznas:local"
CONTAINER="eznas"
# The console that was running, kept stopped under this name until the new one
# has answered. If the new one does not, this one is put back.
PREVIOUS="eznas-previous"

BUILD="no"
POOL=""
PORT=""
REF=""
BASE=""
USERNAME="admin"
PASSWORD=""
ASSUME_YES="no"
UNINSTALL="no"

# ---------------------------------------------------------------- output

# Colour only when a terminal is watching. Piped into a log, escape codes are
# noise that makes the log harder to read, not easier.
if [ -t 1 ]; then
  BOLD=$'\033[1m'; DIM=$'\033[2m'; RED=$'\033[31m'; GREEN=$'\033[32m'; YELLOW=$'\033[33m'; OFF=$'\033[0m'
else
  BOLD=""; DIM=""; RED=""; GREEN=""; YELLOW=""; OFF=""
fi

say()  { printf '%s\n' "${BOLD}==>${OFF} $*"; }
note() { printf '%s\n' "    ${DIM}$*${OFF}"; }
warn() { printf '%s\n' "${YELLOW}    ! $*${OFF}"; }
die()  { printf '%s\n' "${RED}==> $*${OFF}" >&2; exit 1; }

# How to run this again, as the person would have to type it. Piped from curl,
# $0 is "bash", and "sudo bash" on its own is not a command that updates
# anything.
rerun_hint() {
  case "$0" in
    bash|-bash|sh|-sh|*/bash|*/sh|"") printf '%s' "sudo bash install.sh   (download it again from the release page)" ;;
    *) printf 'sudo bash %s' "$0" ;;
  esac
}

# Whether there is a person to ask. /dev/tty exists as a name on every Linux
# box, terminal or not, so the test is whether it can be opened.
have_tty() {
  [ "$ASSUME_YES" != "yes" ] && { : < /dev/tty; } 2>/dev/null
}

# Which pool to install into, asked of the person rather than assumed.
#
# Piped through curl, stdin is the script itself, so the question has to go to
# the terminal directly. With no terminal — a cron job, a CI runner, --yes — it
# prints the pools it can see and leaves the caller to pass --pool.
ask_pool() {
  local pools choice=""
  pools="$(ls -1 /mnt 2>/dev/null | grep -v '^\.' || true)"
  if [ -z "$pools" ]; then
    warn "No pools are mounted under /mnt. Create one in TrueNAS first." >&2
    return 0
  fi
  {
    echo "Pools on this machine:"
    printf '%s\n' "$pools" | sed 's/^/  /'
  } >&2
  have_tty || return 0
  if [ "$(printf '%s\n' "$pools" | wc -l)" -eq 1 ]; then
    printf '%s' "Install into ${BOLD}${pools}${OFF}? [Y/n] " >&2
    read -r choice < /dev/tty || true
    case "$choice" in
      ""|y|Y|yes|YES) printf '%s' "$pools" ;;
    esac
    return 0
  fi
  printf '%s' "Which pool? " >&2
  read -r choice < /dev/tty || true
  if [ -n "$choice" ] && printf '%s\n' "$pools" | grep -qx -- "$choice"; then
    printf '%s' "$choice"
  elif [ -n "$choice" ]; then
    warn "There is no pool called ${choice} under /mnt." >&2
  fi
}

usage() {
  cat <<'USAGE'
Install or update EzNAS on TrueNAS SCALE.

  --pool NAME        ZFS pool to install into. Everything lives in
                     /mnt/NAME/eznas. Required on a first install; remembered
                     afterwards.
  --port N           Port to serve on (default 8080). Remembered afterwards.
  --dir PATH         Install somewhere other than /mnt/<pool>/eznas. It must
                     still be under /mnt to survive a TrueNAS update.
  --ref TAG          Install a particular release instead of the newest —
                     "1.1.0" or "v1.1.0". Useful for going back to one that
                     worked. "latest" follows the registry's moving tag
                     instead of a named release. With --build, any git tag or
                     branch.
  --build            Build the image from source on this machine instead of
                     pulling the published one. Needs git and a few minutes.
  --username NAME    First admin account (default "admin"). First install only.
  --password PASS    Its password. If not given, the console generates one,
                     this script prints it, and the console makes you replace
                     it at the first sign-in.
  --yes              Do not ask anything; take the defaults.
  --uninstall        Stop and remove the container and the image. Leaves the
                     data directory alone.
  -h, --help         This.
USAGE
}

# ---------------------------------------------------------------- docker

# One field of the installed container, or nothing if there is none.
inspect() {
  local out
  out="$(docker inspect -f "$1" "${2:-$CONTAINER}" 2>/dev/null || true)"
  [ "$out" = "<no value>" ] && out=""
  printf '%s' "$out"
}

container_exists() {
  docker inspect -f '{{ .Id }}' "$1" >/dev/null 2>&1
}

# The value an option was given, or a sentence saying it was given none.
# `shift 2` with nothing to shift used to end the script with no message at all.
need_value() {
  if [ $# -lt 2 ] || [ -z "$2" ]; then
    die "$1 needs a value (try --help)"
  fi
  case "$2" in
    --*) die "$1 needs a value, and was followed by $2 (try --help)" ;;
  esac
  printf '%s' "$2"
}

# Start the console. Extra arguments are passed to `docker run` before the
# image — the first password, when one was chosen, and only for the first start.
#
# The container starts as root for as long as it takes to hand /data to the
# console's user, and then has nothing: every capability dropped but the four
# that hand-over needs (see docker-entrypoint.sh), no way to gain more, and a
# filesystem it cannot write to outside /data and a /tmp held in memory.
start_container() {
  docker run --detach \
    --name "$CONTAINER" \
    --restart unless-stopped \
    --publish "${PORT}:8080" \
    --volume "${DATA}:/data" \
    --env-file "$ENV_FILE" \
    --env "EZNAS_HOST_DIR=${BASE}" \
    ${HOST_TZ:+--env "TZ=${HOST_TZ}"} \
    --cap-drop ALL \
    --cap-add CHOWN --cap-add DAC_OVERRIDE --cap-add SETUID --cap-add SETGID \
    --security-opt no-new-privileges \
    --read-only \
    --tmpfs /tmp \
    --label "eznas.version=${VERSION}" \
    --health-cmd "node -e \"fetch('http://127.0.0.1:8080/api/session').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))\"" \
    --health-interval 30s \
    "$@" \
    "$RUN_IMAGE" >/dev/null
}

wait_ready() {
  local _
  for _ in $(seq 1 30); do
    if curl -fsS -o /dev/null "http://127.0.0.1:${PORT}/api/session" 2>/dev/null; then
      return 0
    fi
    sleep "${EZNAS_WAIT_STEP:-1}"
  done
  return 1
}

# The password the console generated for the first account, read out of its
# log. It is printed there once, in a box, as "password:  xxxx-xxxx-…".
generated_password() {
  docker logs "$CONTAINER" 2>&1 | sed -n 's/^[[:space:]]*password:[[:space:]]*//p' | head -n1 || true
}

# Shown the moment it is known, and kept in a file only the owner can read
# until it has been replaced — a first run that dies after this point would
# otherwise leave an account nobody has the password to.
remember_first_password() {
  FIRST_PASSWORD="$(generated_password)"
  [ -n "$FIRST_PASSWORD" ] || return 0
  ( umask 077; printf '%s\n' "$FIRST_PASSWORD" > "$FIRST_FILE" )
  echo
  say "The console made its first account"
  note "Sign in as  ${USERNAME}"
  note "Password    ${FIRST_PASSWORD}"
  note "It will ask you to replace this at the first sign-in."
  echo
}

# Put back what was running, after a new container failed to start or answer.
restore_previous() {
  docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
  if [ "$HAD_PREVIOUS" = "yes" ]; then
    docker rename "$PREVIOUS" "$CONTAINER" >/dev/null 2>&1 || true
    if docker start "$CONTAINER" >/dev/null 2>&1; then
      warn "The console that was running before has been started again. Nothing was changed."
    else
      warn "The previous console could not be started again. It is still there: docker start ${CONTAINER}"
    fi
  fi
}

# ---------------------------------------------------------------- main

main() {
  local PORT_GIVEN="no"

  # -------------------------------------------------------------- arguments

  while [ $# -gt 0 ]; do
    case "$1" in
      --pool)      POOL="$(need_value "$@")"; shift 2 ;;
      --port)      PORT="$(need_value "$@")"; PORT_GIVEN="yes"; shift 2 ;;
      --dir)       BASE="$(need_value "$@")"; shift 2 ;;
      --ref)       REF="$(need_value "$@")"; shift 2 ;;
      --build)     BUILD="yes"; shift ;;
      --username)  USERNAME="$(need_value "$@")"; shift 2 ;;
      --password)  PASSWORD="$(need_value "$@")"; shift 2 ;;
      --yes|-y)    ASSUME_YES="yes"; shift ;;
      --uninstall) UNINSTALL="yes"; shift ;;
      -h|--help)   usage; exit 0 ;;
      *)           die "Unknown option: $1 (try --help)" ;;
    esac
  done

  if [ "$PORT_GIVEN" = "yes" ]; then
    case "$PORT" in
      *[!0-9]*) die "--port takes a number, such as 8080." ;;
    esac
    if [ "$PORT" -lt 1 ] || [ "$PORT" -gt 65535 ]; then die "--port must be between 1 and 65535."; fi
  fi

  # -------------------------------------------------------------- checks

  [ "$(id -u)" -eq 0 ] || die "Run this with sudo: it needs Docker and it writes to /mnt."

  command -v docker >/dev/null 2>&1 \
    || die "Docker is not on this machine. TrueNAS SCALE 25.04 and newer ship it; on 24.x apps ran under Kubernetes and this script will not work."

  docker info >/dev/null 2>&1 \
    || die "Docker is installed but not running. On TrueNAS, check that Apps are enabled and a pool is chosen for them."

  if [ "$BUILD" = "yes" ]; then
    command -v git >/dev/null 2>&1 || die "git is not on this machine, and --build needs it."
  fi

  # A console installed with TrueNAS's Custom App button belongs to TrueNAS: it
  # is a compose project TrueNAS starts, restarts and lists under Apps. This
  # script used to remove that container and start one of its own under the
  # same name, which left the Apps page describing an app that was no longer
  # the one running.
  local MANAGED
  MANAGED="$(inspect '{{ index .Config.Labels "com.docker.compose.project" }}')"
  if [ -n "$MANAGED" ]; then
    echo
    warn "The console on this machine was installed as a TrueNAS app (${MANAGED})."
    note "TrueNAS manages that container, so this script leaves it alone."
    note "To update it:   Apps → EzNAS → Edit, change the version in the image line, save."
    note "To remove it:   Apps → EzNAS → Delete. The data folder is kept."
    note "To move it under this script instead: delete the app in TrueNAS first, then run"
    note "this again with --dir pointing at the folder that contains its data folder."
    die "Nothing was changed."
  fi

  # -------------------------------------------------------------- where

  # A pool is a name, not a path. "--pool ../../usr" used to become
  # /mnt/../../usr/eznas, which passes a test for "/mnt/*" and is not under /mnt.
  case "$POOL" in
    */*|*..*) die "--pool takes a pool's name, such as tank — not a path. Use --dir for a path." ;;
  esac
  if [ -n "$POOL" ] && [ ! -d "/mnt/${POOL}" ]; then
    die "There is no pool mounted at /mnt/${POOL}."
  fi

  # Where the container that is running now keeps its data, if there is one.
  # Asked once, here, because it answers two questions: where an update goes,
  # and (further down) whose settings a data folder was written under.
  EXISTING="$(inspect '{{ range .Mounts }}{{ if eq .Destination "/data" }}{{ .Source }}{{ end }}{{ end }}')"

  if [ -z "$BASE" ]; then
    if [ -z "$POOL" ]; then
      # An existing install knows where it lives; only a new one has to be told.
      if [ -n "$EXISTING" ]; then
        BASE="$(dirname "$EXISTING")"
        [ "$UNINSTALL" = "yes" ] || note "Updating the install already at $BASE"
      elif [ "$UNINSTALL" = "yes" ]; then
        # Removing something is never a reason to ask where to install it.
        say "There is no EzNAS container on this machine. Nothing to remove."
        exit 0
      else
        POOL="$(ask_pool)"
        [ -n "$POOL" ] || die "Say which pool to install into: --pool NAME"
        BASE="/mnt/${POOL}/eznas"
      fi
    else
      BASE="/mnt/${POOL}/eznas"
    fi
  fi

  case "$BASE" in
    /mnt/*) : ;;
    *) [ "$UNINSTALL" = "yes" ] || warn "$BASE is not under /mnt. A TrueNAS system update can wipe anything outside it." ;;
  esac

  SRC="${BASE}/src"
  DATA="${BASE}/data"
  ENV_FILE="${BASE}/eznas.env"
  # What this script was told, for the next run: the port, so far.
  CONF_FILE="${BASE}/install.conf"
  FIRST_FILE="${BASE}/first-password"

  # -------------------------------------------------------------- uninstall

  if [ "$UNINSTALL" = "yes" ]; then
    say "Removing the container and the image"
    # Read before the container goes: afterwards nothing says which image it was.
    local OLD_IMAGE
    OLD_IMAGE="$(inspect '{{ .Image }}')"
    docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
    docker rm -f "$PREVIOUS" >/dev/null 2>&1 || true
    if [ -n "$OLD_IMAGE" ]; then docker rmi "$OLD_IMAGE" >/dev/null 2>&1 || true; fi
    say "Done."
    note "Your data is still at ${DATA}. Delete it by hand if you mean to."
    exit 0
  fi

  # -------------------------------------------------------------- port

  # Asked for now, or the one it was installed with — never silently 8080 over
  # an install that was put somewhere else. The update hint this script prints
  # has no --port in it, and following it used to move the console.
  if [ "$PORT_GIVEN" != "yes" ]; then
    if [ -f "$CONF_FILE" ]; then
      PORT="$(sed -n 's/^PORT=\([0-9][0-9]*\)$/\1/p' "$CONF_FILE" | head -n1)"
    fi
    if [ -z "$PORT" ]; then
      PORT="$(inspect '{{ with index .HostConfig.PortBindings "8080/tcp" }}{{ (index . 0).HostPort }}{{ end }}')"
      case "$PORT" in *[!0-9]*) PORT="" ;; esac
    fi
    [ -n "$PORT" ] || PORT="8080"
  fi

  # -------------------------------------------------------------- image

  mkdir -p "$BASE"

  local IMAGE TAG DIGEST=""
  if [ "$BUILD" = "yes" ]; then
    say "Fetching the source into ${SRC}"
    if [ -d "${SRC}/.git" ]; then
      git -C "$SRC" remote set-url origin "$REPO_URL"
      git -C "$SRC" fetch --tags --prune origin --quiet
    else
      # Only ever an empty folder or nothing. With --dir this path is the
      # caller's choice, and "src" is a common name for things worth keeping.
      if [ -e "$SRC" ] && [ -n "$(ls -A "$SRC" 2>/dev/null)" ]; then
        die "$SRC exists and is not a copy of EzNAS. Move it aside, or choose another --dir."
      fi
      rm -rf "$SRC"
      git clone --quiet "$REPO_URL" "$SRC"
    fi

    if [ -z "$REF" ]; then
      # The newest release tag, or the default branch if none has been cut yet.
      REF="$(git -C "$SRC" tag --list 'v*' --sort=-v:refname | head -n1)"
      if [ -z "$REF" ]; then
        REF="origin/HEAD"
        note "No release tags published yet; using the default branch."
      fi
    fi

    git -C "$SRC" checkout --force --quiet "$REF"
    VERSION="$(git -C "$SRC" describe --tags --always 2>/dev/null || echo unknown)"
    IMAGE="$LOCAL_IMAGE"
    say "Building ${VERSION} (this takes a few minutes on a NAS)"
    docker build --quiet --tag "$IMAGE" "$SRC" >/dev/null
  else
    # Published images are tagged without the v: 1.1.0, 1.1, latest.
    TAG="${REF#v}"

    # No version asked for means the newest release — by its number, not by
    # "latest". A tag called latest is whatever the registry says it is today;
    # a release has a number, notes, and (from 1.2) a published digest.
    if [ -z "$TAG" ]; then
      TAG="$(curl -fsSL --max-time 15 "https://api.github.com/repos/${GITHUB_REPO}/releases/latest" 2>/dev/null \
        | sed -n 's/.*"tag_name"[[:space:]]*:[[:space:]]*"v\{0,1\}\([^"]*\)".*/\1/p' | head -n1 || true)"
      case "$TAG" in
        ""|*[!0-9A-Za-z.+-]*)
          TAG="latest"
          warn "Could not ask GitHub which release is newest, so this pulls the tag \"latest\"."
          note "To choose a version yourself: --ref 1.1.0"
          ;;
      esac
    fi

    # The digest the release workflow recorded for that version. With it, what
    # is pulled is that exact image or nothing; without it (releases before
    # 1.2 did not publish one) the tag is trusted, and the script says so.
    if [ "$TAG" != "latest" ]; then
      DIGEST="$(curl -fsSL --max-time 15 "https://github.com/${GITHUB_REPO}/releases/download/v${TAG}/eznas-v${TAG}.image.digest" 2>/dev/null \
        | tr -d '[:space:]' || true)"
      case "$DIGEST" in
        sha256:*) [ "${#DIGEST}" -eq 71 ] || DIGEST="" ;;
        *) DIGEST="" ;;
      esac
    fi

    if [ -n "$DIGEST" ]; then
      IMAGE="${REGISTRY_IMAGE}@${DIGEST}"
      say "Pulling ${REGISTRY_IMAGE}:${TAG}"
      note "by the digest its release published: ${DIGEST}"
    else
      IMAGE="${REGISTRY_IMAGE}:${TAG}"
      say "Pulling ${IMAGE}"
      [ "$TAG" = "latest" ] || note "This release published no digest, so the tag is taken at its word."
    fi

    if ! docker pull --quiet "$IMAGE" >/dev/null; then
      echo
      warn "Could not pull ${IMAGE}."
      if [ "$TAG" = "latest" ]; then
        note "Either this machine cannot reach ghcr.io, or no image has been published yet."
      else
        note "Either this machine cannot reach ghcr.io, or no image exists for ${TAG}."
        note "Published versions: https://github.com/${GITHUB_REPO}/releases"
      fi
      die "Run again with --build to build from source on this machine instead."
    fi
    VERSION="$(docker image inspect --format '{{ index .Config.Labels "org.opencontainers.image.version" }}' "$IMAGE" 2>/dev/null || true)"
    [ -n "$VERSION" ] || VERSION="$TAG"
    note "Got ${VERSION}"
  fi

  # Run what was pulled, by its digest: the container then names one image for
  # good, whatever a tag is pointed at afterwards.
  RUN_IMAGE="$IMAGE"
  if [ "$BUILD" != "yes" ]; then
    local PINNED
    PINNED="$(docker image inspect --format '{{ if .RepoDigests }}{{ index .RepoDigests 0 }}{{ end }}' "$IMAGE" 2>/dev/null || true)"
    case "$PINNED" in
      *@sha256:*) RUN_IMAGE="$PINNED" ;;
    esac
  fi

  # -------------------------------------------------------------- settings

  # Written once and read on every later run. SESSION_SECRET in particular must
  # never be regenerated: the console derives the encryption key for stored API
  # keys and NAS passwords from it, so a new one does not just sign people out —
  # it makes every saved credential unreadable.
  #
  # "Once" has to mean once per data folder, not once per env file. A console
  # installed as a TrueNAS Custom App has no env file at all: it generated its
  # own secret and keeps it beside the data, as connections.json.key. This
  # script used to see no env file there, call it a new install and write a
  # fresh SESSION_SECRET — and one in the environment wins over the kept file,
  # so every stored API key stopped decrypting. It also printed a first password
  # for an account that already existed under a different one.
  #
  # So a data folder that has been used is adopted, not initialised:
  #   - no password, because the accounts are already there;
  #   - no new secret. If the container running on that folder was given one
  #     (the Custom App YAML allows it), that same one is carried over;
  #     otherwise none is written and the console goes on reading its key file.
  #
  # There is no password in this file in any case. The first account's
  # password is either generated by the console itself — printed once in its
  # log, read from there by this script, and replaced at the first sign-in —
  # or, with --password, handed to the very first start only.
  local NEW_INSTALL="no" ADOPTED="no" HAS_DATA="no" HAS_ACCOUNTS="no"
  if [ -e "${DATA}/accounts.json" ] || [ -e "${DATA}/connections.json" ] || [ -e "${DATA}/connections.json.key" ]; then
    HAS_DATA="yes"
  fi
  [ -e "${DATA}/accounts.json" ] && HAS_ACCOUNTS="yes"

  if [ ! -f "$ENV_FILE" ] && [ "$HAS_DATA" = "yes" ]; then
    ADOPTED="yes"
    say "Found a console's data already in ${DATA}"
    note "Keeping its accounts and its key. Sign in as you did before."
    [ -z "$PASSWORD" ] || warn "--password was ignored: the accounts already exist."
    [ "$USERNAME" = "admin" ] || warn "--username was ignored: the accounts already exist."
    PASSWORD=""

    # Only from a container that is running on this very folder. A secret taken
    # from one that keeps its data somewhere else would be the wrong one.
    local KEPT_SECRET=""
    if [ -n "$EXISTING" ] && [ "${EXISTING%/}" = "${DATA%/}" ]; then
      KEPT_SECRET="$(docker inspect -f '{{ range .Config.Env }}{{ println . }}{{ end }}' "$CONTAINER" 2>/dev/null | sed -n 's/^SESSION_SECRET=//p' | head -n1 || true)"
    fi
    if [ -z "$KEPT_SECRET" ] && [ ! -e "${DATA}/connections.json.key" ] && [ -e "${DATA}/connections.json" ]; then
      warn "There is no key file in ${DATA} and no running console to read a SESSION_SECRET from."
      warn "If the old one was started with a SESSION_SECRET, add that line to ${ENV_FILE}"
      warn "and run this again — without it the saved servers will need their API keys re-entered."
    fi

    (
      umask 077
      {
        echo "# EzNAS. Written by install.sh; edit if you like, it is not overwritten."
        echo "#"
        echo "# This install took over a data folder that was already in use, so there"
        echo "# is no first password here: the accounts are in the data folder."
        if [ -n "$KEPT_SECRET" ]; then
          echo "#"
          echo "# SESSION_SECRET is the one the console was already running with. Stored"
          echo "# API keys and NAS passwords are encrypted with it. Changing it signs"
          echo "# everyone out AND makes every saved credential unreadable."
          printf 'SESSION_SECRET=%s\n' "$KEPT_SECRET"
        else
          echo "#"
          echo "# There is no SESSION_SECRET either, on purpose: the console keeps its own"
          echo "# in data/connections.json.key. Adding one here would override that file"
          echo "# and make every saved credential unreadable."
        fi
        echo "RELEASE_CHANNEL=container"
      } > "$ENV_FILE"
    )
    chmod 600 "$ENV_FILE"
  elif [ ! -f "$ENV_FILE" ]; then
    NEW_INSTALL="yes"
    (
      umask 077
      cat > "$ENV_FILE" <<ENVFILE
# EzNAS. Written by install.sh; edit if you like, it is not overwritten.
#
# SESSION_SECRET is the key that stored API keys and NAS passwords are
# encrypted with. Changing it signs everyone out AND makes every saved
# credential unreadable. Keep it, and keep it private.
#
# There is no password in this file. The first account's password was shown by
# the installer and has to be replaced at the first sign-in.
SESSION_SECRET=$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')
UI_USERNAME=${USERNAME}
RELEASE_CHANNEL=container
ENVFILE
    )
    chmod 600 "$ENV_FILE"
  else
    note "Keeping the settings already in ${ENV_FILE}"
    [ -z "$PASSWORD" ] || [ "$HAS_ACCOUNTS" != "yes" ] || { warn "--password was ignored: the accounts already exist."; PASSWORD=""; }
    # What an earlier version of this script left behind when run over a Custom
    # App: a secret in the env file overriding the one the data was written under.
    if [ -e "${DATA}/connections.json.key" ] && grep -q '^SESSION_SECRET=.' "$ENV_FILE"; then
      warn "${ENV_FILE} sets SESSION_SECRET, and ${DATA} also holds a key of its own."
      warn "The env file wins. If saved servers stopped connecting after this script was"
      warn "first run here, remove the SESSION_SECRET line from the env file and run again."
    fi
    # What earlier versions left for good: the first password, in a file and in
    # `docker inspect`, long after it had done its one job. Once the accounts
    # exist the console never reads it again — except that it would become the
    # administrator's password once more if accounts.json were ever lost.
    if [ "$HAS_ACCOUNTS" = "yes" ] && grep -q '^UI_PASSWORD=' "$ENV_FILE"; then
      local tmp="${ENV_FILE}.tmp.$$"
      ( umask 077; grep -v '^UI_PASSWORD=' "$ENV_FILE" > "$tmp" ) || true
      mv "$tmp" "$ENV_FILE"
      chmod 600 "$ENV_FILE"
      note "Removed the first password from ${ENV_FILE}: the account exists and no longer needs it."
    fi
    # A first run that got as far as writing the env file and no further: the
    # console has not made its account yet, so this is still the first install.
    [ "$HAS_ACCOUNTS" = "yes" ] || NEW_INSTALL="yes"
  fi

  # A generated first password from an earlier run that has not been replaced
  # yet is shown again; one that has been replaced is forgotten.
  FIRST_PASSWORD=""
  if [ -f "$FIRST_FILE" ]; then
    if [ "$HAS_ACCOUNTS" = "yes" ] && grep -q '"mustChangePassword"[[:space:]]*:[[:space:]]*true' "${DATA}/accounts.json" 2>/dev/null; then
      FIRST_PASSWORD="$(head -n1 "$FIRST_FILE")"
    else
      rm -f "$FIRST_FILE"
    fi
  fi

  # -------------------------------------------------------------- data

  # Ownership is fixed by the container itself on start (see
  # docker-entrypoint.sh), so a directory made here as root is fine. The mode
  # is set only on a folder this run created: with --dir the path is the
  # caller's, and a "data" folder that was already there is theirs to keep as
  # it was.
  if [ ! -d "$DATA" ]; then
    mkdir -p "$DATA"
    chmod 700 "$DATA"
  fi

  ( umask 077; printf '# Written by install.sh: what it was told, for the next run.\nPORT=%s\n' "$PORT" > "$CONF_FILE" )

  # The household's own time zone, so notification timestamps read right.
  HOST_TZ="$(cat /etc/timezone 2>/dev/null || readlink /etc/localtime 2>/dev/null | sed 's|.*/zoneinfo/||' || true)"

  # -------------------------------------------------------------- run

  # The old console is stopped and set aside, not removed, until the new one
  # has answered. It has to be stopped — two containers cannot hold one port —
  # but if the new image does not start, the old one is one rename away.
  local OLD_IMAGE=""
  HAD_PREVIOUS="no"
  docker rm -f "$PREVIOUS" >/dev/null 2>&1 || true
  if container_exists "$CONTAINER"; then
    OLD_IMAGE="$(inspect '{{ .Image }}')"
    say "Setting the running console aside"
    docker stop "$CONTAINER" >/dev/null 2>&1 || true
    docker rename "$CONTAINER" "$PREVIOUS" >/dev/null
    HAD_PREVIOUS="yes"
  fi

  say "Starting it"
  local FIRST_ARGS=()
  if [ "$NEW_INSTALL" = "yes" ] && [ -n "$PASSWORD" ]; then
    FIRST_ARGS=(--env "UI_PASSWORD=${PASSWORD}")
  fi
  if ! start_container ${FIRST_ARGS[@]+"${FIRST_ARGS[@]}"}; then
    warn "Docker would not start it on port ${PORT}. If something else has that port, choose another with --port."
    restore_previous
    die "Not running. Fix the above, then run this again: $(rerun_hint)"
  fi

  say "Waiting for it to answer"
  if ! wait_ready; then
    warn "It did not answer within 30 seconds. What it said:"
    docker logs --tail 40 "$CONTAINER" 2>&1 | sed 's/^/    /'
    # It may have got as far as making the account. That password is in the
    # log of a container about to be removed, so it is read out first.
    if [ "$NEW_INSTALL" = "yes" ] && [ -z "$PASSWORD" ]; then remember_first_password; fi
    restore_previous
    die "Not running. Fix the above, then run this again: $(rerun_hint)"
  fi

  if [ "$NEW_INSTALL" = "yes" ] && [ -z "$PASSWORD" ]; then
    remember_first_password
  elif [ "$NEW_INSTALL" = "yes" ]; then
    # The chosen password has done its one job: the account exists. Start the
    # console again without it, so it is not in `docker inspect` for as long
    # as the container lives.
    docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
    if ! start_container || ! wait_ready; then
      warn "It started once and not the second time. What it said:"
      docker logs --tail 40 "$CONTAINER" 2>&1 | sed 's/^/    /'
      die "Not running. The account was created with the password you gave. Run this again: $(rerun_hint)"
    fi
  fi

  # The new one answered, so the old one can go — and its image with it, unless
  # it is the same one. Not forced: an image something else uses stays.
  if [ "$HAD_PREVIOUS" = "yes" ]; then
    docker rm -f "$PREVIOUS" >/dev/null 2>&1 || true
    local NEW_IMAGE
    NEW_IMAGE="$(inspect '{{ .Image }}')"
    if [ -n "$OLD_IMAGE" ] && [ "$OLD_IMAGE" != "$NEW_IMAGE" ]; then
      docker rmi "$OLD_IMAGE" >/dev/null 2>&1 || true
    fi
  fi

  # -------------------------------------------------------------- done

  local HOSTIP
  HOSTIP="$(ip route get 1.1.1.1 2>/dev/null | awk '{print $7; exit}' || true)"
  [ -n "$HOSTIP" ] || HOSTIP="$(hostname -I 2>/dev/null | awk '{print $1}' || echo localhost)"

  echo
  say "${GREEN}EzNAS ${VERSION} is running.${OFF}"
  echo
  note "Open        http://${HOSTIP}:${PORT}"
  if [ -n "$FIRST_PASSWORD" ]; then
    note "Sign in as  ${USERNAME}"
    note "Password    ${FIRST_PASSWORD}"
    echo
    warn "Write that password down now. The console will make you replace it at the"
    warn "first sign-in. Until then it is also in ${FIRST_FILE}, which only root can"
    warn "read and which the next run of this script removes once it has been replaced."
  elif [ "$NEW_INSTALL" = "yes" ] && [ -n "$PASSWORD" ]; then
    note "Sign in as  ${USERNAME}, with the password you gave."
    note "It is not kept anywhere: not in ${ENV_FILE}, not in the container."
  elif [ "$NEW_INSTALL" = "yes" ]; then
    warn "The console did not print a first password. Look for it in: docker logs ${CONTAINER}"
  elif [ "$ADOPTED" = "yes" ]; then
    note "Sign in with the account you already had. No password was changed."
  fi
  if [ "$NEW_INSTALL" = "yes" ]; then
    echo
    note "Then add your NAS under Settings → Servers, with an API key from"
    note "TrueNAS → Credentials → Local Users → API keys."
  fi
  echo
  note "Update    $(rerun_hint)"
  note "          (pulls the newest release; your data, port and settings are kept)"
  note "Logs      docker logs -f ${CONTAINER}"
  note "Stop      docker stop ${CONTAINER}"
  note "Remove    $(rerun_hint) --uninstall"
  echo
  warn "This console holds an API key with full control of your NAS. Do not put"
  warn "it on the internet behind a password alone — use a VPN or an identity proxy."
}

main "$@"
