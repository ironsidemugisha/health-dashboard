# Readiness

A private training-readiness score, 0 to 100, from Apple Health data. This repository holds code only. No health data, tokens or private keys belong here.

- `docs/`: the web app, served by GitHub Pages. The key in `app.js` is Supabase's publishable key, which gives no access without the owner's login.
- `supabase/migrations/`: tables, score, workout merging, alerts, schedule.
- `supabase/functions/ingest`: receives PulsHealth batches (Sync Protocol v1) and the daily Apple Shortcut.
- `supabase/functions/app`: first login, alert keys, push delivery.
- `tools/build_shortcut.py`: builds the Apple Shortcut. It holds no token; the token is asked for on import.
- `tests/`: run against a local Postgres 16 on port 5499 (socket in `/tmp`), on made-up data.

```
npm install
bash tests/reset.sh && node --test tests/pipeline.test.js
bash tests/reset.sh && node tests/app.e2e.mjs
```
