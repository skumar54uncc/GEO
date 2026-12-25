# Wave 9 report: optional Bright Data series for Perplexity

Date: 2026-12-25. Branch `feat/brightdata-perplexity`, based on `main` at `438dc94` (PR 3 merged; contains `ac01f55`).
No paid call was made. Every provider and Fireworks call was mocked.

**Read this first.** Bright Data's docs say its Perplexity scraper has been [unavailable since 2026-11-10](https://docs.brightdata.com/release-notes.md) and that requests return no successful results. No restoration was listed as of 2026-12-24. The code is built and off by default. It has never been run against the live service, and there is nothing to turn on until Bright Data restores it.

## 1. Items

| ID | Status | Commit | Tests |
|---|---|---|---|
| A1 docs: approval recorded, ban wording removed | Done. Approval date is a `[DATE]` placeholder | `3c2cf01` | none (docs) |
| A2 scope test | Done | `820df57` | `tests/capture/brightdataScope.test.ts` |
| B1 adapter restored | Done | `e69d18f` | `tests/capture/brightdataAdapter.test.ts` |
| B2 checked against official docs | **Needs confirmation**, see section 2 | `00c852c` | none (research) |
| B3 flag, off by default | Done | `53b4958` | `tests/capture/brightdataFlag.test.ts` |
| B4 region honesty | Done. Pages not viewed in a browser | `c861b19` | `tests/capture/brightdataRegion.test.ts` |
| B5 safety on every call | Done | `bd7a5cc`, `137f926` | `tests/capture/brightdataSafety.test.ts` (12 tests) |
| B6 canary | Done. Existing behaviour already did this, so the test was checked by breaking the canary: 3 of 3 failed | `c4e0374` | `tests/capture/brightdataCanary.test.ts` |
| B7 price | Done. Shows PRICE NEEDED and blocks approval | `9a52926` | `tests/capture/brightdataPrice.test.ts` |
| B8 smoke script | Done, **not run** | `f0c7fda` | `tests/scripts/brightdataSmoke.test.ts` |
| C readiness check | Done, see sections 4 and 5 | this commit | full suite |
| D docs | Done | `00c852c` | none (docs) |

No npm dependency was added.

## 2. B2: what the official docs confirm

| Fact | Status | Source |
|---|---|---|
| Service is up | **No. Unavailable since 2026-11-10** | [Release notes](https://docs.brightdata.com/release-notes.md), [AI scrapers](https://docs.brightdata.com/left-over/ai-scrapers.md) |
| Dataset id `gd_m7dhdot1vw9a7gc1n` | NEEDS CONFIRMATION. Not in the [scraper list](https://docs.brightdata.com/scrapers.json) or any docs page read | |
| Input fields `url`, `prompt`, `country`, `index` | NEEDS CONFIRMATION. Docs say only that each scraper takes a prompt | [AI scrapers](https://docs.brightdata.com/left-over/ai-scrapers.md) |
| Response fields `answer_text_markdown`, `answer_text`, `sources` | NEEDS CONFIRMATION | |
| Logged-out consumer web app | NEEDS CONFIRMATION. Not stated | |
| Location | CONFIRMED: a country list. No state or city option is stated | [Country codes](https://github.com/brightdata/answer-engines-country-codes/blob/main/perplexity_countries.csv) |
| Price per Perplexity record | NEEDS CONFIRMATION. The general Web Scraper API price is $1.50 per 1,000 records with 5,000 free a month, but the page does not name Perplexity | [Pricing](https://brightdata.com/pricing/web-scraper-api) |
| Failed deliveries are not charged | CONFIRMED for the product in general | [Error codes](https://docs.brightdata.com/products/scrapers/error-codes.md) |
| Trigger, progress and snapshot calls | CONFIRMED | [Asynchronous requests](https://docs.brightdata.com/api-reference/rest-api/scraper/asynchronous-requests.md), [Progress](https://docs.brightdata.com/api-reference/scrapers/management-apis/monitor-progress.md), [Download](https://docs.brightdata.com/api-reference/scrapers/delivery-apis/download-snapshot.md) |

## 3. Frozen code

`git diff v1.0-rc3 --stat -- lib/capture lib/judge lib/metrics`

```
 lib/capture/accounts.ts            |   2 +
 lib/capture/adapters/brightdata.ts | 154 +++++++++++++++++++++++++++++++++++++
 lib/capture/batch.ts               |   1 +
 lib/capture/countryOnly.ts         |   7 ++
 lib/capture/pricing.ts             |   7 ++
 lib/capture/registry.ts            |  17 +++-
 lib/capture/run.ts                 |   7 ++
 lib/capture/service.ts             |   4 +-
 lib/capture/triggerJournal.ts      |  23 ++++++
 lib/capture/types.ts               |  21 ++++-
 lib/metrics/competitorsTrend.ts    |   3 +-
 lib/metrics/rollup.ts              |   3 +-
 12 files changed, 243 insertions(+), 6 deletions(-)
```

`lib/judge` is unchanged. **This is more than "a new adapter file and registry entries", so please review it.**

- New files: the adapter, the trigger journal, and a one-line check for country-only series.
- `accounts`, `pricing`, `registry`, `types`, `service`: one more provider, an optional route, optional type fields.
- `run`: hands a journal to adapters that trigger paid jobs, and handles "price needed". Only Bright Data uses either.
- `batch`: one added refusal line for PRICE NEEDED.
- `rollup`, `competitorsTrend`: leave the new series out of numbers that combine engines. No other series matches the filter.

Proof with the flag off: `brightdataFlag.test.ts` compares routes and estimates with output generated by running the `v1.0-rc3` tag. They are byte-identical for flag values unset, empty, `off`, `true` and `Bright Data`.

## 4. Readiness checks

Run in a clean clone of `137f926`, Node 20.20.2.

| Command | Result |
|---|---|
| `npm ci` | exit 0 |
| `npm run typecheck` | exit 0 |
| `npm run lint` | exit 0, 1 warning (existing `useEffect` dependency) |
| `npm run build` | exit 0 |
| Full Vitest, including Playwright journeys | **125 files; 686 passed, 0 failed, 1 skipped** |
| `gitleaks detect --source . --log-opts="--all" -v --redact` | 136 commits, no leaks |
| `npm audit --omit=dev` | 31 (6 moderate, 24 high, 1 critical) |
| `npm audit` | 75 (35 moderate, 37 high, 3 critical) |
| `pilot:rehearse` | exit 0; 540 draws, rollups byte-identical |
| `--fault=errors25` | exit 0; stop-loss pause and alert |
| `--fault=cost30` | exit 0; cost pause |
| `--fault=kill-mid` | exit 0; 540 draws, 546 adapter calls (6 are canaries), none repeated |
| `--fault=sleep` | exit 0; stalled scan closed, no burst of jobs |
| Cross-org test over every route | passed (68 route files; Part 1 added none) |
| `NEXT_PUBLIC_` with a key or secret name in `app/`, `lib/`, `components/` | none |

How these were run:

- The suite ran as three parallel parts, each with its own database. The three counts add up to the full suite.
- The first full run had 1 failure: a new test relied on `CRAWLER_CONTACT_URL` from the local `.env.local`. Fixed in `137f926`, then the full suite was run again.
- The skipped test needs the private `data/tracker.db`. It passes in the main checkout (3 of 3).
- Rehearsals ran on scratch databases with Demo University only. They needed fake provider logins and a stubbed Fireworks model list, because keys are no longer in `.env.local`. A guard blocked every other outbound `fetch`; none was attempted.

## 5. AUDIT_V1 recheck

| ID | Now | Evidence |
|---|---|---|
| F01 gitleaks hits | CHANGED, fixed | 0 leaks; known false positives are listed in `.gitleaksignore` |
| F02 no boot-time env schema | STILL TRUE | no schema found; in BACKLOG |
| F03 `NEXT_PUBLIC_PLACEHOLDER` | STILL TRUE | `app/serpapi/page.tsx:173` |
| F04 default database password | STILL TRUE | `docker-compose.yml:8`; loopback only |
| F05 no Origin check | CHANGED, fixed | `lib/net/loopbackHost.ts`, used at `lib/auth.ts:237` |
| F06 worker has no port | STILL TRUE | no `listen(` in `worker/` |
| F07 viewers receive suppressed numbers in JSON | STILL TRUE | `app/api/overview/route.ts` and the dashboard route return full numbers; in BACKLOG |
| F08 model events are global | STILL TRUE | no `orgId` in `lib/modelEvents.ts` |
| F09 health is public | CHANGED | it now returns no counts, only ok and backend |
| F10 demand connections open to viewers | STILL TRUE | `app/api/demand/connections/route.ts` |
| F11 unsafe citation links | CHANGED, fixed | `safeHref` in the answers, citations, gaps and other pages |
| F12 judge validation is hand written | STILL TRUE | `lib/judge/v2.ts:82` |
| F13 `sql.raw` only in a helper and a script | STILL TRUE | same two places |
| F14 dependency advisories | CHANGED, worse | production 14 to 31; all 56 to 75 |
| F15 registry check of direct packages | Not rechecked | `npm ci` and `npm audit` both reached the registry |
| F16 worker ping retries | CHANGED, fixed | `retryLimit: 0` at `scripts/worker-ping.ts:16` |
| F17 `no-store` missing | CHANGED, fixed | `lib/fireworks.ts:77`, `lib/demand/fetchSource.ts:119` |
| F18 long-lived caches | STILL TRUE, not built | BACKLOG |
| F19 unstructured worker logs | STILL TRUE | BACKLOG |
| F20 no off-device backup | STILL TRUE | `docs/BACKUPS.md:21` and `:33` |
| F21 failing tests | CHANGED, fixed | 0 failures; CI installs Chromium |
| F22 rollup does not filter demo rows | STILL TRUE | no seed marker check in `lib/metrics` |

### New findings

No P0 or P1 found, so nothing was fixed under this part.

| Severity | Finding |
|---|---|
| P2 | Dependency advisories grew (F14). The critical one is Next 14.2.35 and needs a major upgrade. Several high ones are parsers in the crawler (`cheerio`, `parse5`, `domutils`), which read pages from the internet, so a hostile page could slow or crash a crawl. Loopback hosting lowers the Next risk but not the crawler one. |
| P2 | The existing ChatGPT and Gemini app series also send only a country, and are stored as region not honored, yet they appear in overall headlines without a US-level label. |
| P2 | A slow Bright Data scan could pass the 4 hour job limit: 90 draws at 8 minutes, two at a time, is 6 hours. |
| P3 | The campaign wizard's default Perplexity runner is `ui_provider`, while the primary route is `api_search` (`lib/campaigns.ts:30`). |
| P3 | `npm run pilot:rehearse` stops without real-looking provider and Fireworks keys, although it uses fixtures. |
| P3 | If a cap is reached between a crash and its resume, an already triggered Bright Data record is missing from the ledger. |

## 6. What you need to do by hand

1. Put the IT approval date in place of `[DATE]` in `docs/PROVIDERS.md` (two places).
2. Run `npm run db:backup`, then `npm run db:migrate`. This adds `provider_triggers`. Capture code works without it unless the flag is on.
3. Do nothing else until Bright Data restores the scraper. Then ask them to confirm every NEEDS CONFIRMATION row above, including the price.
4. After that, set `PERPLEXITY_UI_PROVIDER=brightdata` and `BRIGHTDATA_API_KEY`, set the price, and run:

```bash
npm run brightdata:smoke -- --approve
```

## 7. Not tested

- Anything against the live Bright Data API: field names, dataset id, timing and billing are assumptions.
- The changed pages in a real browser with a Bright Data series present.
- A real Fireworks preflight or judge call.
