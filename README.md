# Hikari Board — みんなの授業

Anonymous class Q&A board. Live at https://ai.system.dev.phyowaisoe.com

## Files

- `web/index.html` — the page students open
- `server/server.js` — the API (Node 22+, no dependencies, uses `node:sqlite`)
- `server/task-summary.js` — AI grouping of similar assignment posts
- `server/post-summary.js` — AI summary of filtered class posts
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

## AI summaries

The 課題 page can group similar upcoming assignment posts and summarize their shared instructions. It calls the configured AI provider only when a student presses the summary button. The API key stays on the server; assignment titles, notes, subjects and due dates are sent to that provider for the request. Original posts remain visible, and differing deadlines are flagged.

Set `GROQ_API_KEY` or `OPENAI_API_KEY` for local runs. For deployment, place a key in `~/.hikari/groq-key` or `~/.hikari/openai-key` (one line, readable only by you) before running `tools/deploy.sh`. The deploy script installs it as a root-only systemd environment file. Groq is used when both keys are present. Without a key, the summary button is disabled. The default models are Groq's `openai/gpt-oss-20b` and OpenAI's `gpt-5-mini`; override them with `GROQ_SUMMARY_MODEL` or `OPENAI_SUMMARY_MODEL`. Groq's free tier has usage limits. Check the provider's current data policy before enabling it for classroom content.

The 授業 page also summarizes the posts shown by the current subject, date, status and sort controls. It sends post text, subject, date, status and bulb count to the configured provider when the summary button is pressed. The result shows the source posts under each point. On Groq, it analyzes up to 12 posts and uses at most the first 500 characters of each post; the page says when it has to limit the input.
