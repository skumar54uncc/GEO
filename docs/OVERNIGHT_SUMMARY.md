# Overnight summary, 2026-12-25

**1. Base.** PR #3 was merged into `main` (`438dc94`) and pulled. `feat/brightdata-perplexity` starts there. `feat/scout-exchange` starts from its last commit (`4e652c8`). Both are pushed. Nothing else was merged, and there are no new pull requests.

**2. Status**

| Part | Status |
|---|---|
| 1. Bright Data for Perplexity | Built, off by default, never run live. **Needs confirmation:** the docs list the scraper as unavailable since 2026-11-10, and the dataset id, field names and price are not published |
| 2. Scout Exchange | All items built, off by default. Not tested with real Google Drive sync. Nothing blocked |

No paid call was made and no dependency was added.

**3. Tests**

| | Step 0 baseline | After Part 1 | After Part 2 |
|---|---|---|---|
| Test files | 118 | 125 | 136 |
| Passed | 639 | 686 | 849 |
| Failed | 0 | 0 | 0 |
| Skipped | 0 | 1 | 1 |

The skipped test needs the private `data/tracker.db`, which the clean clones used after Parts 1 and 2 don't have.

**4. Frozen code** (`lib/capture`, `lib/judge`, `lib/metrics`)

- `feat/brightdata-perplexity` against `v1.0-rc3`: 12 files, +243 −6, `lib/judge` untouched. With the flag off, routes and estimates are byte-identical to the tag. It is more than one adapter file, so please review it.
- `feat/scout-exchange` against its base: empty.

**5. Worse than baseline**

- No check got worse.
- The new branch needs a migration. Until you run it, the Visibility page fails.
- Found, not caused tonight: production dependency advisories are at 31, up from 14 in the V1 audit. One is critical (Next.js).

**6. Look at these first**

1. **Schedules can spend without your click.** A schedule made in Settings starts paid runs by itself within its cap. That conflicts with your rule. I left it alone; the runbook shows how to make each run wait for you.
2. `docs/SCOUT_EXCHANGE_CONTRACT.md`, before building the bot. Check one point above all: `outbox/latest` holds only the campaign scanned last.
3. The Part 1 frozen code diff, and whether Bright Data is worth keeping while its scraper is down.

**7. Manual steps**

1. `npm run db:backup`, then `npm run db:migrate` (0018 to 0020).
2. Your 12 credential lines are in `~/.scout-keys.env`. To put them back: `cat ~/.scout-keys.env >> .env.local`.
3. Put the IT approval date in place of `[DATE]` in `docs/PROVIDERS.md` (two places).
4. Exchange: create the Drive folder, set `SCOUT_EXCHANGE_ENABLED` and `SCOUT_EXCHANGE_DIR` in `.env.local`, fill in `config/exchange.allowlist`, restart the app and worker, then `npm run exchange:publish -- <scan id>` for the first pack.
5. Optional: start at login with `scripts/launchd/README.md`.
6. Bright Data: nothing until they restore the scraper and confirm the open facts. Then set the flag, key and price, and run `npm run brightdata:smoke -- --approve`.

Details: `docs/WAVE_9_REPORT.md`, `docs/WAVE_10_REPORT.md`.
