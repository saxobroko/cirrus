#!/usr/bin/env bash
# Build + deploy Cirrus to a TrueNAS host. Copy docker/deploy-nas.env.example
# to docker/deploy-nas.env (gitignored) and fill in your LAN values.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
PROJECT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
if [[ -f "$SCRIPT_DIR/deploy-nas.env" ]]; then
  set -a
  # shellcheck disable=SC1091
  source "$SCRIPT_DIR/deploy-nas.env"
  set +a
fi

IMAGE_NAME="${CIRRUS_IMAGE_NAME:-cirrus}"
NAS_USER="${CIRRUS_NAS_USER:?Set CIRRUS_NAS_USER in docker/deploy-nas.env}"
NAS_HOST="${CIRRUS_NAS_HOST:?Set CIRRUS_NAS_HOST in docker/deploy-nas.env}"
SSH_OPTS=(-o BatchMode=yes -o StrictHostKeyChecking=yes)
NAS_APP_ROOT="${CIRRUS_NAS_APP_ROOT:?Set CIRRUS_NAS_APP_ROOT in docker/deploy-nas.env}"
NAS_DATA_DIR="$NAS_APP_ROOT/data"
NAS_MUSIC="${CIRRUS_NAS_MUSIC:?Set CIRRUS_NAS_MUSIC in docker/deploy-nas.env}"
TRUENAS_APP_NAME="${CIRRUS_TRUENAS_APP_NAME:-cirrus}"
CIRRUS_PORT="${CIRRUS_PORT:-9180}"
LRCLIB_URL="${CIRRUS_LRCLIB_URL:-https://lrclib.net}"
PUBLIC_HOST="${CIRRUS_PUBLIC_HOST:-}"
# DLNA receivers to probe directly — SSDP multicast can't leave the bridged container
RENDERERS="${CIRRUS_RENDERERS:-}"
# Optional local MusicBrainz mirror (enable in Admin or set CIRRUS_MUSICBRAINZ_URL)
MUSICBRAINZ_URL="${CIRRUS_MUSICBRAINZ_URL:-}"
LIDARR_URL="${CIRRUS_LIDARR_URL:-}"
SLSKD_URL="${CIRRUS_SLSKD_URL:-}"
SLSKD_DOWNLOAD_HOST="${CIRRUS_SLSKD_DOWNLOAD_HOST:-}"
LIDARR_DOWNLOAD_DIR="${CIRRUS_LIDARR_DOWNLOAD_DIR:-}"
SOULARR_CONFIG="${CIRRUS_SOULARR_CONFIG:-}"
LRCSMITH_IMAGE="${LRCSMITH_IMAGE:-lrcsmith:xpu}"
LRCSMITH_ROOT="${CIRRUS_LRCSMITH_ROOT:-$NAS_APP_ROOT/lrcsmith}"
CIRRUS_TZ="${CIRRUS_TZ:-UTC}"

info() { echo "[INFO] $*"; }
err() { echo "[ERROR] $*" >&2; }

ssh_cmd() {
  ssh "${SSH_OPTS[@]}" "$NAS_USER@$NAS_HOST" "$@"
}

info "Creating NAS directories..."
ssh_cmd "sudo mkdir -p '$NAS_DATA_DIR' '$NAS_APP_ROOT' && sudo chown -R '$NAS_USER:root' '$NAS_APP_ROOT'"

info "Uploading project sources..."
tar -C "$PROJECT_DIR" \
  --exclude='.git' \
  --exclude='node_modules' \
  --exclude='server/node_modules' \
  --exclude='dist' \
  --exclude='server/dist' \
  --exclude='data' \
  --exclude='tmp' \
  --exclude='ios' \
  --exclude='android' \
  --exclude='build' \
  --exclude='.env' \
  -czf - \
  Dockerfile \
  docker-compose.yml \
  package.json \
  package-lock.json \
  index.html \
  vite.config.ts \
  tsconfig.json \
  tsconfig.app.json \
  tsconfig.node.json \
  PRIVACY.md \
  public \
  src \
  server \
  nginx.conf \
  | ssh_cmd "rm -rf /tmp/cirrus-build && mkdir -p /tmp/cirrus-build && tar -xzf - -C /tmp/cirrus-build && cp -a /tmp/cirrus-build/. '$NAS_APP_ROOT/'"

if [[ -z "${CIRRUS_SECRET:-}" ]]; then
  if ssh_cmd "test -f '$NAS_APP_ROOT/.env' && grep -q '^CIRRUS_SECRET=' '$NAS_APP_ROOT/.env'"; then
    info "Reusing existing CIRRUS_SECRET from NAS .env"
  else
    CIRRUS_SECRET="cirrus-$(openssl rand -hex 24)"
    info "Generated new CIRRUS_SECRET"
  fi
fi

info "Writing .env on NAS..."
SECRET_FOR_ENV="${CIRRUS_SECRET:-}"
ssh_cmd "APP_ROOT='$NAS_APP_ROOT' LRCLIB_URL='$LRCLIB_URL' CIRRUS_PORT='$CIRRUS_PORT' SECRET_FOR_ENV='$SECRET_FOR_ENV' RENDERERS='$RENDERERS' LAN_URL='http://$NAS_HOST:$CIRRUS_PORT' MUSICBRAINZ_URL='$MUSICBRAINZ_URL' LIDARR_URL='$LIDARR_URL' SLSKD_URL='$SLSKD_URL' SLSKD_DOWNLOAD_HOST='$SLSKD_DOWNLOAD_HOST' LIDARR_DOWNLOAD_DIR='$LIDARR_DOWNLOAD_DIR' SOULARR_CONFIG='$SOULARR_CONFIG' CIRRUS_TZ='$CIRRUS_TZ' python3 -" <<'PY'
import configparser, os, secrets
from pathlib import Path

env_path = Path(os.environ["APP_ROOT"]) / ".env"
existing = {}
if env_path.exists():
    for line in env_path.read_text().splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        existing[k.strip()] = v.strip()

secret = os.environ.get("SECRET_FOR_ENV") or existing.get("CIRRUS_SECRET") or f"cirrus-{secrets.token_hex(24)}"
# Keep a previously cleared CIRRUS_MUSICBRAINZ_URL empty; otherwise seed LAN mirror default
mb = existing.get("CIRRUS_MUSICBRAINZ_URL")
if mb is None:
    mb = os.environ.get("MUSICBRAINZ_URL", "")

def soularr_cfg():
    candidates = [
        os.environ.get("SOULARR_CONFIG") or "",
        "/mnt/HDDs/Morpheus/Apps/soularr/config.ini",
    ]
    for path in candidates:
        if path and Path(path).is_file():
            cfg = configparser.ConfigParser()
            cfg.read(path)
            return cfg
    return None

cfg = soularr_cfg()
lidarr_url = os.environ.get("LIDARR_URL") or existing.get("CIRRUS_LIDARR_URL") or (cfg.get("Lidarr", "host_url", fallback="") if cfg else "")
lidarr_key = existing.get("CIRRUS_LIDARR_API_KEY") or (cfg.get("Lidarr", "api_key", fallback="") if cfg else "")
slskd_url = os.environ.get("SLSKD_URL") or existing.get("CIRRUS_SLSKD_URL") or (cfg.get("Slskd", "host_url", fallback="") if cfg else "")
slskd_key = existing.get("CIRRUS_SLSKD_API_KEY") or (cfg.get("Slskd", "api_key", fallback="") if cfg else "")
download_host = os.environ.get("SLSKD_DOWNLOAD_HOST") or existing.get("CIRRUS_SLSKD_DOWNLOAD_HOST") or ""
if not download_host:
    for guess in ("/mnt/HDDs/Morpheus/Media/Downloads/slskd",):
        if Path(guess).is_dir():
            download_host = guess
            break
lidarr_dl = os.environ.get("LIDARR_DOWNLOAD_DIR") or existing.get("CIRRUS_LIDARR_DOWNLOAD_DIR") or (
    cfg.get("Lidarr", "download_dir", fallback="") if cfg else ""
)
lines = [
    f"CIRRUS_SECRET={secret}",
    "CIRRUS_ALLOW_REGISTER=false",
    "CIRRUS_MUSIC_PATH=/music",
    f"CIRRUS_LRCLIB_URL={os.environ['LRCLIB_URL']}",
    f"PORT={os.environ['CIRRUS_PORT']}",
    f"CIRRUS_RENDERERS={os.environ['RENDERERS']}",
    f"CIRRUS_LAN_URL={os.environ['LAN_URL']}",
    f"CIRRUS_MUSICBRAINZ_URL={mb}",
    f"CIRRUS_LIDARR_URL={lidarr_url}",
    f"CIRRUS_LIDARR_API_KEY={lidarr_key}",
    f"CIRRUS_SLSKD_URL={slskd_url}",
    f"CIRRUS_SLSKD_API_KEY={slskd_key}",
    f"CIRRUS_SLSKD_DOWNLOAD_HOST={download_host}",
    "CIRRUS_SLSKD_DOWNLOAD_DIR=/downloads" if download_host else "CIRRUS_SLSKD_DOWNLOAD_DIR=",
    f"CIRRUS_LIDARR_DOWNLOAD_DIR={lidarr_dl}",
    f"TZ={os.environ.get('CIRRUS_TZ', 'UTC')}",
]
env_path.write_text("\n".join(lines) + "\n")
env_path.chmod(0o600)
print("wrote", env_path, "secret_len=", len(secret), "mb=", mb or "(public)", "lidarr=", lidarr_url or "(unset)")
PY

info "Building image on NAS (this may take a few minutes)..."
ssh_cmd "cd '$NAS_APP_ROOT' && sudo docker build -t '$IMAGE_NAME:latest' -f Dockerfile ."

info "Creating / updating TrueNAS Custom App..."
ssh_cmd "APP_NAME='$TRUENAS_APP_NAME' APP_ROOT='$NAS_APP_ROOT' MUSIC_HOST='$NAS_MUSIC' CIRRUS_PORT='$CIRRUS_PORT' PUBLIC_HOST='$PUBLIC_HOST' NAS_HOST='$NAS_HOST' python3 -" <<'EOF'
import json, os, subprocess, time
from pathlib import Path

app_name = os.environ["APP_NAME"]
app_root = Path(os.environ["APP_ROOT"])
music_host = os.environ["MUSIC_HOST"]
port = os.environ["CIRRUS_PORT"]
public_host = os.environ["PUBLIC_HOST"]
nas_host = os.environ["NAS_HOST"]

env = {}
for line in (app_root / ".env").read_text().splitlines():
    line = line.strip()
    if not line or line.startswith("#") or "=" not in line:
        continue
    k, v = line.split("=", 1)
    env[k] = v

compose = {
    "services": {
        "cirrus": {
            "image": "cirrus:latest",
            "container_name": "cirrus",
            "restart": "unless-stopped",
            "ports": [f"{port}:{port}"],
            "volumes": [
                f"{app_root / 'data'}:/app/data",
                # Writable: Library tools (beets) tags and moves files here
                f"{music_host}:/music",
            ] + ([f"{env['CIRRUS_SLSKD_DOWNLOAD_HOST']}:/downloads"] if env.get("CIRRUS_SLSKD_DOWNLOAD_HOST") else []),
            "environment": {
                "PORT": port,
                "CIRRUS_DATA": "/app/data",
                "CIRRUS_SECRET": env.get("CIRRUS_SECRET", "change-me"),
                "CIRRUS_ALLOW_REGISTER": env.get("CIRRUS_ALLOW_REGISTER", "false"),
                "CIRRUS_MUSIC_PATH": "/music",
                "CIRRUS_LRCLIB_URL": env.get("CIRRUS_LRCLIB_URL", "https://lrclib.net"),
                "CIRRUS_RENDERERS": env.get("CIRRUS_RENDERERS", ""),
                "CIRRUS_LAN_URL": env.get("CIRRUS_LAN_URL", f"http://{nas_host}:{port}"),
                "CIRRUS_MUSICBRAINZ_URL": env.get("CIRRUS_MUSICBRAINZ_URL", ""),
                "CIRRUS_LIDARR_URL": env.get("CIRRUS_LIDARR_URL", ""),
                "CIRRUS_LIDARR_API_KEY": env.get("CIRRUS_LIDARR_API_KEY", ""),
                "CIRRUS_SLSKD_URL": env.get("CIRRUS_SLSKD_URL", ""),
                "CIRRUS_SLSKD_API_KEY": env.get("CIRRUS_SLSKD_API_KEY", ""),
                "CIRRUS_SLSKD_DOWNLOAD_DIR": env.get("CIRRUS_SLSKD_DOWNLOAD_DIR", ""),
                "CIRRUS_LIDARR_DOWNLOAD_DIR": env.get("CIRRUS_LIDARR_DOWNLOAD_DIR", ""),
                # Drained by the lrcsmith-worker container (see below)
                "CIRRUS_LRCSMITH_QUEUE_DIR": "/app/data/lrcsmith",
                "TZ": env.get("TZ", "UTC"),
                "NODE_ENV": "production",
            },
            "labels": {
                "cloudflare.tunnel.enable": "true",
                "cloudflare.tunnel.hostname": public_host,
                "cloudflare.tunnel.service": f"http://{nas_host}:{port}",
                "cirrus.role": "server",
                "cirrus.build.id": str(int(time.time())),
            },
            "healthcheck": {
                "test": [
                    "CMD",
                    "node",
                    "-e",
                    f"fetch('http://127.0.0.1:{port}/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))",
                ],
                "interval": "30s",
                "timeout": "10s",
                "retries": 5,
                "start_period": "60s",
            },
        }
    }
}

def midclt(method, *params, job=False):
    cmd = ["midclt", "call"]
    if job:
        cmd.append("-j")
    cmd.append(method)
    cmd.extend(json.dumps(p) for p in params)
    p = subprocess.run(cmd, capture_output=True, text=True)
    if p.returncode != 0:
        raise SystemExit(f"midclt {method} failed: {p.stderr or p.stdout}")
    out = (p.stdout or "").strip()
    return json.loads(out) if out else None

subprocess.run(["sudo", "docker", "rm", "-f", "cirrus"], capture_output=True, text=True)
existing = midclt("app.query", [["id", "=", app_name]]) or []
if existing:
    print(f"Updating TrueNAS app {app_name!r}...")
    result = midclt("app.update", app_name, {"custom_compose_config": compose}, job=True)
    try:
        midclt("app.start", app_name, job=True)
    except SystemExit as exc:
        print(f"app.start note: {exc}")
else:
    print(f"Creating TrueNAS Custom App {app_name!r}...")
    result = midclt(
        "app.create",
        {"app_name": app_name, "custom_app": True, "custom_compose_config": compose},
        job=True,
    )

print(f"App {app_name}: state={(result or {}).get('state')}")
for _ in range(60):
    p = subprocess.run(
        ["sudo", "docker", "inspect", "-f", "{{.State.Running}}", "cirrus"],
        capture_output=True,
        text=True,
    )
    if p.returncode == 0 and p.stdout.strip() == "true":
        print("container running")
        break
    time.sleep(1)
else:
    raise SystemExit("cirrus container did not start")
EOF

info "Waiting for health..."
for i in $(seq 1 40); do
  if ssh_cmd "curl -fsS http://127.0.0.1:${CIRRUS_PORT}/api/health" >/tmp/cirrus-health.json 2>/dev/null; then
    cat /tmp/cirrus-health.json; echo
    break
  fi
  sleep 2
done

info "Starting lrcsmith worker (generates lyrics for queued tracks)..."
if ssh_cmd "sudo docker image inspect '$LRCSMITH_IMAGE' >/dev/null 2>&1"; then
  ssh_cmd "mkdir -p '$NAS_DATA_DIR/lrcsmith' '$LRCSMITH_ROOT' && chmod 777 '$NAS_DATA_DIR/lrcsmith' && cat > '$LRCSMITH_ROOT/worker.sh' && chmod 755 '$LRCSMITH_ROOT/worker.sh'" \
    < "$SCRIPT_DIR/lrcsmith-worker.sh"
  ssh_cmd "sudo docker rm -f lrcsmith-worker >/dev/null 2>&1; sudo docker run -d --name lrcsmith-worker \
    --restart unless-stopped --user 3000:0 --network host --cpus 8 \
    --device /dev/dri/renderD129 --device /dev/dri/card1 --group-add 107 \
    -v '$NAS_MUSIC:/music' \
    -v '$LRCSMITH_ROOT/cache:/cache' \
    -v '$NAS_DATA_DIR/lrcsmith:/queue' \
    -v '$LRCSMITH_ROOT/worker.sh:/worker.sh:ro' \
    --entrypoint sh '$LRCSMITH_IMAGE' /worker.sh \
    --asr-fallback --demucs-device xpu \
    --asr-backend openvino --asr-device GPU --align-device xpu \
    --lrclib-url $LRCLIB_URL/api --lrclib-url https://lrclib.net/api"
else
  info "  $LRCSMITH_IMAGE not built on the NAS; skipping (lyrics requests will queue up)"
fi

info "Recent logs:"
ssh_cmd "sudo docker logs cirrus --tail 40" || true

info "Done."
info "  LAN:    http://${NAS_HOST}:${CIRRUS_PORT}"
if [[ -n "$PUBLIC_HOST" ]]; then
  info "  Public: https://${PUBLIC_HOST} (if Dockflare picks up the label)"
fi
info "  Phone:  set Cirrus URL to one of the above, create admin on first launch."
