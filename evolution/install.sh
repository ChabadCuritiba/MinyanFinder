#!/usr/bin/env bash
# One-step setup of an Evolution API server for the Minyan app.
# Run on a fresh Ubuntu server as root:   bash install.sh
# It installs Docker if needed, writes ~/evolution/{.env,docker-compose.yml},
# starts Evolution + Postgres + Redis + Caddy (HTTPS), and prints the API key.
set -euo pipefail

EVOLUTION_VERSION="2.3.8"

if [ -z "${DOMAIN:-}" ]; then
  read -rp "Domain for this server (e.g. whatsapp.chabadcuritiba.com): " DOMAIN
fi
DOMAIN="$(echo "$DOMAIN" | sed -E 's#^https?://##; s#/.*$##' | tr 'A-Z' 'a-z')"
[ -n "$DOMAIN" ] || { echo "A domain is required."; exit 1; }

if ! command -v docker >/dev/null 2>&1; then
  echo "Installing Docker…"
  curl -fsSL https://get.docker.com | sh
fi

mkdir -p ~/evolution
cd ~/evolution

if [ -f .env ]; then
  echo "~/evolution/.env already exists: keeping it (delete it to start over)."
else
  curl -fsSL "https://raw.githubusercontent.com/evolution-foundation/evolution-api/${EVOLUTION_VERSION}/.env.example" -o .env
  API_KEY="$(openssl rand -hex 24)"
  DB_PASS="$(openssl rand -hex 16)"
  set_env() {
    if grep -q "^$1=" .env; then sed -i "s|^$1=.*|$1=$2|" .env; else echo "$1=$2" >> .env; fi
  }
  set_env DOMAIN "$DOMAIN"
  set_env POSTGRES_PASSWORD "$DB_PASS"
  set_env AUTHENTICATION_API_KEY "$API_KEY"
  set_env SERVER_URL "https://$DOMAIN"
  set_env DATABASE_PROVIDER "postgresql"
  set_env DATABASE_CONNECTION_URI "postgresql://evolution:$DB_PASS@postgres:5432/evolution?schema=evolution_api"
  set_env CACHE_REDIS_ENABLED "true"
  set_env CACHE_REDIS_URI "redis://redis:6379/6"
  set_env CACHE_LOCAL_ENABLED "false"
  set_env TELEMETRY_ENABLED "false"
  set_env LOG_LEVEL "ERROR,WARN,INFO"
  set_env DATABASE_SAVE_DATA_HISTORIC "false"
  set_env CONFIG_SESSION_PHONE_CLIENT "Minyan"
  chmod 600 .env
fi

cat > docker-compose.yml <<EOF
services:
  api:
    image: evoapicloud/evolution-api:v${EVOLUTION_VERSION}
    restart: always
    env_file: .env
    depends_on: [postgres, redis]
    volumes:
      - evolution_instances:/evolution/instances

  postgres:
    image: postgres:15
    restart: always
    environment:
      POSTGRES_DB: evolution
      POSTGRES_USER: evolution
      POSTGRES_PASSWORD: \${POSTGRES_PASSWORD}
    volumes:
      - postgres_data:/var/lib/postgresql/data

  redis:
    image: redis:7
    restart: always
    command: redis-server --appendonly yes
    volumes:
      - redis_data:/data

  caddy:
    image: caddy:2
    restart: always
    ports: ["80:80", "443:443"]
    command: caddy reverse-proxy --from \${DOMAIN} --to api:8080
    volumes:
      - caddy_data:/data

volumes:
  evolution_instances:
  postgres_data:
  redis_data:
  caddy_data:
EOF

docker compose pull
docker compose up -d

echo
echo "Waiting for https://$DOMAIN to answer (getting an HTTPS certificate can take a minute)…"
for _ in $(seq 1 30); do
  if curl -fsS "https://$DOMAIN" >/dev/null 2>&1; then OK=1; break; fi
  sleep 5
done

echo
echo "────────────────────────────────────────────────────────"
if [ "${OK:-}" = 1 ]; then
  echo " ✅ Evolution API is running at https://$DOMAIN"
else
  echo " ⚠️  https://$DOMAIN is not answering yet."
  echo "    Check that the domain points to this server's IP and ports 80/443 are open,"
  echo "    then run:  cd ~/evolution && docker compose logs --tail=50"
fi
echo
echo " Paste these into the Minyan dashboard → Settings → WhatsApp:"
echo "   Server address: https://$DOMAIN"
echo "   API key:        $(grep '^AUTHENTICATION_API_KEY=' .env | cut -d= -f2-)"
echo "────────────────────────────────────────────────────────"
