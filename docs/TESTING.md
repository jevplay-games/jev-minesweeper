# Executed validation and remaining gates

Run date: September 22, 2026. This records measurements, not promises of production readiness.

## Automated Node suite (Workers port)

`npm test` (`node --test`, Node 22.16+) runs the whole suite on real SQLite through the D1-compatible wrapper; `tests/helpers.js` `direct()` drives the real Worker `handle()` with a controllable clock and provider stub, and `tests/api.test.js` / `activity.test.js` go over real HTTP through the local shim. `tests/startup.test.js` runs the real page modules on a small DOM (`tests/page.js`) against that handler; it checks behavior, not layout. Recorded output: `reports/tests.tap`, `reports/coverage.txt` (regenerated for this change).

Beyond the original rules, solver, replay, analytics, OAuth, Discord signature (now Web Crypto Ed25519) and HTTP ownership/CSRF/static coverage, the port adds: lazy scheduling (opponent moves stamped at their due instants however late the poll, steady cadence without scheduling misses, lazy abandonment/ready expiry freeing the slot); compare-and-swap (simultaneous commands cannot both apply); idempotency; resumable verification (persisted cursor, several steps, tamper rejection, database failures retried rather than rejected); the `cpu_guard` degradation path (flagged, unranked, still verifies); stale queued decisions; the model request carries only public observation and candidates; durable quotas and daily provider reservation; rank eligibility only for verified, live, signed-in matches; lazy housekeeping and retention; paged replay reassembling into a document the shared verifier accepts; and `workers-compat.test.js` (the Worker's import graph has no `node:` module or Node global, `wrangler.jsonc` has the Free-plan shape, the migration applies).

`tests/reporting.test.js` covers the Reports routes: counts against the stored journal, scope and ownership refusals, naming rules, limits on the compound statements D1 accepts, the per-move log, older records, and the Jagged file's rules and allowlist. `tests/reports-page.test.js` runs the Reports view in the real page modules. The Reports steps in `tests/browser_smoke.py` were written with it and have **not been run**: no browser was available, so layout, contrast and touch behavior of the new view are unchecked, as are D1 query times.

The coverage percentages and the historical benchmark commentary describe the 1.0.0 standalone build. The Chromium suite (`tests/browser_smoke.py`) was re-run for the jevplay.games rebrand on 2026-10-14 against the local Worker shim in **native browser HTTP/SSE mode** (no DOM bridge): all five workflows below passed with no uncaught page errors, and `reports/browser/` holds that run's screenshots and results. Two harness fixes made that possible: the browser context sets `bypass_csp` because Playwright's string-evaluated waits are blocked by the app's `script-src 'self'` CSP (the app's CSP is unchanged), and the test waits for the opponent's first move instead of asserting it at a fixed instant, since the Worker applies opponent moves lazily on the 600 ms polls. The final pre-merge review re-ran it on 2026-10-15 after its layout fixes (same mode, 5/5, no page errors); full-page screenshots now scroll to the top first, so the sticky header is no longer frozen across the boards.

## Chromium UI checks

Five workflows passed with no uncaught JavaScript errors in the recorded run:

| Workflow | Checked |
|---|---|
| Desktop play | Both boards, protected opening, opponent progress, explicit flag/unflag, keyboard focus |
| Post-game analysis | Sealed dashboard, detailed action data, JSON download, replay slider |
| History and standings | Own-history panel and public standings empty state |
| Mobile layout | 390px viewport; no document-level horizontal overflow |
| Offline practice | Explicit local-only race and local analytic report |

The recorded run used Playwright's Chromium 140 at viewports 1440×1100 and 390×844. Screenshots and structured results are in `reports/browser/`.

**Environment limitation of the original 1.0.0 recording:** that runner's administrator Chromium policy blocked URL navigation, including localhost. The test did not change that policy. Instead it loaded the actual app DOM/CSS and modules using a documented test bridge, routing its requests to the real local HTTP server and replacing browser EventSource transport with polling. This exercised rendering and interactions, but did **not** certify browser-native cookie/CSP enforcement, normal navigation, OAuth redirects, browser-native SSE reconnection, or public HTTPS. Separate Node integration tests did exercise real HTTP/SSE server responses, authentication ownership, CSRF and security headers.

The script normally uses direct navigation on a machine without that environment restriction:

```sh
python -m pip install playwright
python -m playwright install chromium
# Start npm start in a separate terminal.
python tests/browser_smoke.py --base http://localhost:3000
```

The special runner fallback is explicit:

```sh
python tests/browser_smoke.py --base http://localhost:3000 --dom-bridge
```

Playwright/Python are development-only and are unnecessary to run the game. The test script uses an available system Chromium when present. Screenshots are observations of the implementation, not independently certified accessibility results. Keyboard/touch primitives and contrast choices were checked visually/functionally; no screen-reader-user study was performed.

## CPU budget evidence

`npm run bench:cpu` writes `reports/cpu/report.md` and `cpu.json`: per-request CPU of every hot path (start, polls that apply or prepare opponent moves, commands, verification steps, replay pages, leaderboard, Discord interaction) per preset and level, plus first-invocation samples from fresh processes. Read its caveats: it is Node's V8 not workerd, local SQLite time is included, and Workers clocks do not advance during CPU work, so production cannot self-time and uses static budgets instead.

## Benchmark evidence

`reports/benchmark/report.md` (regenerated under policy `ms-policy-1.1.0`; beginner clear rates are unchanged from 1.0.0) records 100 board seeds × 5 local policies = 500 game runs. `reports/benchmark-expert/` adds 40 expert boards, zero invalid moves and zero live provider calls. Paired independent-board races also swap seed assignments. Raw records and traces are included. Clear percentages describe that deterministic seed corpus and those local policies only. They are not measured remote Jev capability, human skill estimates, or a claim that difficulty labels produce statistically distinct remote strength. `--remote` is available only after explicit key configuration.

## Replay and backup checks

The synthetic two-scripted-player sample produced 24 events and verified from its released seeds and journal. It is labeled synthetic and excluded from ranking. CSV/JSON/JSONL examples are included. The replay verifier returns a compact result and does not need external services.

The backup script ran successfully against the local live SQLite database and its destination passed integrity_check. The private database and backup are deliberately excluded from the deliverable. Full production restore, OS/service setup, TLS certificate issuance and Docker image build were not performed.

## Static footprint

`reports/static-footprint.json` sums separately gzip-compressed public/shared files. At measurement, all included static modules—including optional offline/replay/analytics modules—totaled 41,434 gzip bytes. This is a reproducible asset-size measurement, not actual transfer size under every proxy or a measured first-contentful-paint result. No frontend framework or external font is loaded.

## Remaining deployment validation

Run on the target Node version and through normally navigating browsers. Supply authorized TypeSafe/Discord credentials and test real provider schema/latency, signed launch, exact OAuth callbacks, guild/channel grants, unavailable-provider outcomes, private exports, SSE reconnects and real secure cookies. Exercise worker/database/report load at the intended concurrency, validate expert boards and real mobile touch devices, review retention/licensing/security, and conduct a backup restore drill. None of these live gates should be represented as completed by the bundled mocks, screenshots or local benchmark.
