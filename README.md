# Personal AI Assistant (Telegram + Cloudflare Workers + Gemini 2.5 Flash)

A 24/7 serverless Personal AI Assistant built with **JavaScript**, **Cloudflare Workers**, **Cloudflare D1**, **Google Gemini 2.5 Flash**, and the **Telegram Bot API**, paired with a live **Web Command Center** synced to the same cloud database.

---

## Features

- **Natural-Language & Voice Task Management:** Create single or multiple tasks from one message (text or Telegram voice note), edit, reschedule, cancel, complete, and search tasks in `Asia/Kolkata` (IST).
- **Schedule Conflict Detection:** Duration-aware overlap detection prompts for confirmation (`Keep both` / `Cancel`) before double-booking.
- **Recurring Activities:** Daily, weekly (selected weekdays), and monthly schedules (preserving original month-end dates like the 31st across February & leap years) with optional end dates.
- **Smart Reminders & Cron Engine (`* * * * *`):** Configurable lead times, `notification_log` atomic claims, exponential retry backoff, and dead-letter handling.
- **Personal Daily Planner & Analytics:** Morning schedule briefings, post-task completion follow-ups, 11 PM tomorrow-planning prompts, and daily/weekly/monthly productivity reports.
- **Long-Term Memory:** Remembers user preferences (`/remember`, `/memory`, `/forget`) and automatically filters out passwords, tokens, and API keys.
- **Authenticated Web Dashboard (`/dashboard/`):** Jet-black responsive UI with live countdown timers, Pending/Ongoing/Completed/Rejected lifecycle views, interactive **Accept / Reject / Snooze** alerts, Windows desktop notifications, and Telegram-verified one-time token login.

---

## Architecture

```text
Telegram App (Phone) ──▶ POST /telegram ──▶ Cloudflare Worker (src/)
                                                ├── Gemini 2.5 Flash (NLU, Voice STT, Memory)
                                                ├── Cloudflare D1 (13-table SQLite DB)
                                                └── Cron Trigger (* * * * *)
Web Browser (Desktop) ◀── /dashboard/ & /api/* ─┘
```

### Project Structure

```text
personal-ai-worker/
├── src/
│   ├── index.js                 # Worker fetch & scheduled entrypoint
│   ├── router.js                # HTTP router (/, /health, /telegram, /api/*, /dashboard)
│   ├── ai/                      # Gemini 2.5 Flash client, prompts, NLU validation, memory
│   ├── telegram/                # Webhook handler, slash commands, NLU messages, voice STT
│   ├── tasks/                   # Task service, recurring scheduler, conflict detection
│   ├── reminders/               # Reminder queueing & retry/dead-letter delivery
│   ├── planner/                 # 11 PM planner, morning summary, follow-ups, weekly reports
│   ├── database/                # Parameterized D1 data access layer
│   ├── security/                # Webhook secret check, session auth, chat isolation, validation
│   ├── dashboard/               # Authenticated REST API (/api/*)
│   └── utils/                   # IST/UTC timezone math, Telegram API client, logging, crypto
├── public/dashboard/            # Responsive Web Dashboard (HTML/CSS/JS + Service Worker)
├── migrations/                  # Sequential D1 SQL migrations
├── test/                        # Vitest suite (16 tests with in-memory SQLite D1 harness)
└── wrangler.jsonc               # Cloudflare Workers, D1, Assets, and Cron configuration
```

---

## Setup & Deployment

1. **Install dependencies:**
   ```powershell
   npm install
   ```
2. **Run automated tests:**
   ```powershell
   npx vitest run
   ```
3. **Configure Cloudflare Secrets:**
   ```powershell
   npx wrangler secret put GEMINI_API_KEY
   npx wrangler secret put TELEGRAM_BOT_TOKEN
   npx wrangler secret put TELEGRAM_WEBHOOK_SECRET
   npx wrangler secret put ALLOWED_CHAT_IDS
   ```
4. **Apply D1 migrations & deploy:**
   ```powershell
   npx wrangler d1 execute personal-ai-db --remote --file=migrations/0002_assistant_foundation.sql
   npx wrangler d1 execute personal-ai-db --remote --file=migrations/0003_assistant_features.sql
   npx wrangler deploy
   ```
5. **Open Web Dashboard:** Send `/dashboard` to your Telegram bot to receive a one-time login link.
