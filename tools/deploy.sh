#!/bin/sh
# Deploy Hikari Board to the Lightsail host (ai.system.dev.phyowaisoe.com).
# Safe to re-run: the first run sets up the user, folders, service, backups and nginx site;
# later runs back up the old files, copy the new ones and restart.
# The class code and teacher key live only in ~/.hikari on this Mac and in a root-only file on the server.
set -eu
cd "$(dirname "$0")/.."
HOST=phyowaisoe-server
DOMAIN=ai.system.dev.phyowaisoe.com
STAMP=$(date -u +%Y%m%dT%H%M%SZ)
CODE_FILE="$HOME/.hikari/class-code"
KEY_FILE="$HOME/.hikari/teacher-key"
OPENAI_KEY_FILE="$HOME/.hikari/openai-key"
GROQ_KEY_FILE="$HOME/.hikari/groq-key"
WEB_FILE=${HIKARI_WEB_FILE:-web/index.html}
[ -s "$CODE_FILE" ] && [ -s "$KEY_FILE" ] || { echo "Missing $CODE_FILE or $KEY_FILE" >&2; exit 1; }

node --check server/server.js
node --check server/task-summary.js
node --check server/post-summary.js
python3 -c "import json,sys; json.load(open('server/timetable.json'))" || { echo "server/timetable.json is not valid JSON" >&2; exit 1; }
FILES="server.js task-summary.js post-summary.js timetable.json index.html nginx-hikari.conf hikari-api.service hikari-backup.service hikari-backup.timer secrets.conf ai.env"
ssh "$HOST" "mkdir -m 700 /tmp/hikari-$STAMP"
scp -q server/server.js server/task-summary.js server/post-summary.js server/timetable.json deploy/nginx-hikari.conf deploy/hikari-api.service deploy/hikari-backup.service deploy/hikari-backup.timer "$HOST:/tmp/hikari-$STAMP/"
scp -q "$WEB_FILE" "$HOST:/tmp/hikari-$STAMP/index.html"
printf '[Service]\nEnvironment=HIKARI_CLASS_CODE=%s\nEnvironment=HIKARI_TEACHER_KEY=%s\n' "$(cat "$CODE_FILE")" "$(cat "$KEY_FILE")" \
  | ssh "$HOST" "umask 077; cat > /tmp/hikari-$STAMP/secrets.conf"
if [ -s "$GROQ_KEY_FILE" ] || [ -s "$OPENAI_KEY_FILE" ]; then
  {
    if [ -s "$GROQ_KEY_FILE" ]; then printf 'GROQ_API_KEY=%s\n' "$(cat "$GROQ_KEY_FILE")"; fi
    if [ -s "$OPENAI_KEY_FILE" ]; then printf 'OPENAI_API_KEY=%s\n' "$(cat "$OPENAI_KEY_FILE")"; fi
  } | ssh "$HOST" "umask 077; cat > /tmp/hikari-$STAMP/ai.env"
fi

ssh "$HOST" "set -e
cd /tmp/hikari-$STAMP
id hikari >/dev/null 2>&1 || sudo useradd --system --no-create-home --shell /usr/sbin/nologin hikari
sudo mkdir -p /opt/hikari /var/www/hikari /var/lib/hikari/backups /etc/systemd/system/hikari-api.service.d
sudo chown -R hikari:hikari /var/lib/hikari
sudo chmod 700 /var/lib/hikari
# back up what is there
if [ -f /opt/hikari/server.js ]; then sudo cp -p /opt/hikari/server.js /opt/hikari/server.js.bak-$STAMP; fi
if [ -f /var/www/hikari/index.html ]; then sudo cp -p /var/www/hikari/index.html /opt/hikari/index.html.bak-$STAMP; fi
if [ -f /var/lib/hikari/hikari.db ]; then sudo -u hikari sqlite3 /var/lib/hikari/hikari.db '.backup /var/lib/hikari/backups/pre-deploy-$STAMP.db'; fi
sudo install -m 644 -o root -g root server.js /opt/hikari/server.js
sudo install -m 644 -o root -g root task-summary.js /opt/hikari/task-summary.js
sudo install -m 644 -o root -g root post-summary.js /opt/hikari/post-summary.js
sudo install -m 644 -o root -g root timetable.json /opt/hikari/timetable.json
sudo install -m 644 -o root -g root index.html /var/www/hikari/index.html
sudo install -m 644 -o root -g root hikari-api.service hikari-backup.service hikari-backup.timer /etc/systemd/system/
sudo install -m 600 -o root -g root secrets.conf /etc/systemd/system/hikari-api.service.d/secrets.conf
if [ -f ai.env ]; then sudo install -m 600 -o root -g root ai.env /etc/systemd/system/hikari-api.service.d/ai.env; fi
# nginx site: install once (certbot edits it afterwards, so never overwrite it)
if [ ! -f /etc/nginx/sites-available/$DOMAIN ]; then
  sudo install -m 644 nginx-hikari.conf /etc/nginx/sites-available/$DOMAIN
  sudo ln -sf /etc/nginx/sites-available/$DOMAIN /etc/nginx/sites-enabled/$DOMAIN
  if ! sudo nginx -t 2>/dev/null; then
    sudo rm -f /etc/nginx/sites-enabled/$DOMAIN /etc/nginx/sites-available/$DOMAIN
    echo 'nginx config test failed; the new site was removed again' >&2
    exit 1
  fi
  sudo systemctl reload nginx
fi
rm -f $FILES
cd /tmp
rmdir hikari-$STAMP
sudo systemctl daemon-reload
sudo systemctl enable --now hikari-backup.timer >/dev/null 2>&1
sudo systemctl enable hikari-api >/dev/null 2>&1
sudo systemctl restart hikari-api
sleep 2
echo \"service: \$(systemctl is-active hikari-api)\"
echo \"api: \$(curl -s http://127.0.0.1:8097/api/health)\"
echo \"nginx site: \$(curl -s -o /dev/null -w '%{http_code}' -H 'Host: $DOMAIN' http://127.0.0.1/)\""

for pair in server/server.js:/opt/hikari/server.js server/task-summary.js:/opt/hikari/task-summary.js server/post-summary.js:/opt/hikari/post-summary.js server/timetable.json:/opt/hikari/timetable.json "$WEB_FILE:/var/www/hikari/index.html"; do
  L=$(shasum -a 256 "${pair%%:*}" | awk '{print $1}')
  R=$(ssh "$HOST" "sha256sum ${pair#*:}" | awk '{print $1}')
  [ "$L" = "$R" ] || { echo "HASH MISMATCH ${pair#*:}" >&2; exit 1; }
done
echo "Deployed $STAMP (hashes verified). Backups: /opt/hikari/*.bak-$STAMP, /var/lib/hikari/backups/pre-deploy-$STAMP.db"

# HTTPS: once DNS points here, get a certificate (only once)
IP=$(dig +short A "$DOMAIN" | tail -1)
if [ "$IP" = "52.192.61.147" ]; then
  ssh "$HOST" "sudo test -d /etc/letsencrypt/live/$DOMAIN || sudo certbot --nginx -d $DOMAIN --non-interactive --redirect"
  echo "Live: https://$DOMAIN/"
else
  echo "DNS for $DOMAIN does not point to 52.192.61.147 yet (got '${IP:-nothing}')."
  echo "Add an A record: ai.system.dev -> 52.192.61.147, then run tools/deploy.sh again for HTTPS."
fi
