# Hikari Board — みんなの授業

Anonymous class Q&A board. Live at https://ai.system.dev.phyowaisoe.com

## Files

- `web/index.html` — the page students open
- `server/server.js` — the API (Node 22+, no dependencies, uses `node:sqlite`)
- `server/timetable.json` — class timetable
- `deploy/` — systemd and nginx config for the server
- `tools/deploy.sh` — deploy script (owner only; needs the server's SSH access)

## Run the API on your own computer

```sh
HIKARI_CLASS_CODE=test HIKARI_TEACHER_KEY=teacher node server/server.js
```

It listens on http://127.0.0.1:8097/api/. The page calls `api/...` on the same site, so in production
nginx serves `web/` and forwards `/api/` to the server (see `deploy/nginx-hikari.conf`).

Pick your own class code and teacher key; the real ones are not in this repo.
