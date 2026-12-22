# HTTP API

All browser routes are same-origin. JSON mutation bodies require `Content-Type: application/json`, the current HttpOnly session cookie, `Origin: APP_ORIGIN`, and `X-CSRF-Token` from `/api/me`. Never copy a session or CSRF token into a URL. UUID request IDs provide idempotency, not authentication.

## Session and community

| Method/path | Contract |
|---|---|
| GET `/api/health` | Non-secret liveness information |
| GET `/api/me` | Establish guest session if absent; returns profile, CSRF token, presets/features, active match and context |
| GET `/api/auth/discord` | Stores session-bound OAuth state and redirects to Discord |
| GET `/api/auth/discord/callback` | Validates code/state, exchanges server-side, rotates session, redirects home |
| POST `/api/logout` | Requires CSRF; invalidates session |
| POST `/api/discord/interactions` | Raw JSON body; Discord Ed25519 signature and timestamp headers, not browser session/CSRF |

Login identity and launch context are different. No route accepts browser assertions of Discord identity, guild membership, or channel association. `/jev play` returns a fragment-based opaque ticket, redeemed by the correct authenticated user's match-creation POST.

## Create a match

`POST /api/matches` accepts only:

```json
{
  "requestId": "a-generated-uuid",
  "boardPreset": "beginner",
  "aiDifficulty": "normal",
  "mode": "practice",
  "context": "world"
}
```

Presets: beginner/intermediate/expert. Difficulty: easy/normal/hard/jev. Mode: practice/ranked. Context: world/current. A new Discord launch can include `launchTicket`. The server resolves and consumes it transactionally. `current` uses an existing valid grant. The response is a covered public match snapshot with commitments, config, identity-derived eligibility, and ID. One active match per owner. First create is 201; identical retries return the original match without consuming another ticket. A changed body for the same request ID conflicts.

## Commands

`POST /api/matches/:id/actions`:

```json
{"requestId":"a-generated-uuid","action":{"type":"start","cell":40}}
```

```json
{
  "requestId":"another-generated-uuid",
  "expectedBoardRevision":1,
  "action":{"type":"reveal","cell":12}
}
```

Other board actions: `{"type":"setFlag","cell":12,"value":true}`, the same with false, and `{"type":"chord","cell":40}`. `{"type":"resign"}` is a lifecycle command. Board revisions apply to the **human board only**. The server determines actor and time. A valid mine reveal is accepted, then explodes; it is not filtered using private truth.

Accepted response contains `acceptedSeq`, `idempotent`, and `snapshot`. Identical retries return the original acceptance sequence with the current snapshot. Changed duplicate bodies conflict. Unknown fields, forged actor/score, invalid cells, stale revisions and actions after terminal are rejected.

## Snapshots (polling)

`GET /api/matches/:id` returns the owner's public current snapshot. There is no event stream: the server has no long-lived connections, so the browser polls (600 ms while running, 3 s while ready, 350 ms while a finished match is being verified). Every poll also applies whatever the schedule made due (opponent moves at their due instants, adjudication, expiry, abandonment), refreshes the owner-contact time used by the 30 s abandonment rule, and may start opponent-decision or verification work in the background. A finished match reports `eligibility.verification` as `pending` until the resumable verification completes, then `verified` or `rejected`. Another owner receives 404, not the match's existence/details.

## Analysis and exports

| GET path | Response / restrictions |
|---|---|
| `/api/matches/:id/replay?from=N` | One page (up to 24 events / about 600 KB) of the sealed replay: `{page:{from,count,total,next},header,events}`; `header` is the replay document without `events`. Concatenate `events` while `page.next` is non-null (`public/api.js` `fetchReplay`). Sealed, owner-only, 410 after event retention |
| `/api/matches/:id/operations` | Server-side audit rows for the match; verified matches only, owner-only |
| `/api/matches/:id/export?format=jsonl&from=N` | Accepted event journal as JSON lines, paged; the next page is named in the `X-Next-Seq` header (empty when done) |
| `/api/analytics/profile` | Own history, aggregates, filter metadata and pagination |
| `/api/exports/history.csv` | Own retained non-secret match rows |
| `/api/exports/me.json` | Own profile/summary/matches, never tokens or active layouts |

Analytics JSON, the action CSV and the timeline CSV are not server routes any more: the browser derives them from the verified replay plus `/operations` with the same `public/shared/analytics.js` (`ms-analytics-1.1.0`). The old `/analytics` route and `format=json|csv|timeline` are gone (404 / 422).

Profile query values: `preset`, `difficulty`, `period=all|week`, `mode=all|ranked|practice`, and returned numeric cursor. CSV uses formula-safe string escaping.

## Reports

Read-only, at most 60 requests a minute per player. `scope=me|world|server|channel` (default `me`). `server` and `channel` need the signed-in session's verified launch context and answer 403 without it. Shared filters: `period=all|day|week|month|quarter` (rolling), `preset`, `difficulty`, `opponent=all|jev|fallback|local`, `mode=all|ranked|practice`, `outcome=all|win|loss|draw|void`, and a numeric `cursor`. An unknown value is a 422.

| Method/path | Response / restrictions |
|---|---|
| GET `/api/reports/overview` | Totals, rates with counts and 95% ranges, clear-time spread, groups, days, endings, and decision figures with `jev.matchesRead`. Shared scopes may be up to a minute old. `player=<ref>` narrows to one named player |
| GET `/api/reports/players` | Players with verified ranked results: name, counts and a `ref`. No Discord id |
| GET `/api/reports/matches` | `me`: own matches with ids. Other scopes: verified ranked results with names; an `id` only on the caller's own rows. `sort=newest|oldest|fastest|longest` |
| GET `/api/reports/log` | Owner only, finished matches only. `match`, `source=all|jev|forced|local|fallback`, `issue=all|override|mine_hit|low_confidence|retry|error` |
| GET `/api/reports/log/:matchId/:seq` | One opponent decision in full. 404 for anyone else's match, 409 while it runs, 410 once its journal is removed |
| POST `/api/reports/log/:matchId/:seq/evidence` | CSRF. `{expectedMove, reason, about}`, where `about` is `choice` or `safety_forecast`. Returns the Jagged file; stores and sends nothing. 409 when Jev did not decide the move |

`ref` is an opaque, encrypted filter value. It is bound to the scope it was issued in (world, one server, or one channel), is refused with a 404 anywhere else, and opens nothing. It stops working if `RATE_LIMIT_SALT` changes.

## Standings

`GET /api/leaderboard?scope=world&preset=beginner&difficulty=normal&period=all`

Scope world is public. Server/channel need a valid context grant and ignore browser-supplied alternative scope IDs. Results expose aggregate standings, qualification threshold, exact competition key, UTC week convention, total players, and `nextCursor`. Request subsequent pages only when a cursor is returned. Page size fifty. An entry carries the display name and `you` (true on the caller's own row), never a Discord or match id. The current configuration's model/policy key is not silently combined with historical versions.

## Read-only operational endpoint

`GET /api/admin/analytics` requires `Authorization: Bearer ANALYTICS_ADMIN_TOKEN`. It is disabled when the token is blank. Output is aggregated JSON (result populations, active and pending-verification counts, recent audits/rejections, applied decisions, successful applied usage), with no active layouts or user secrets. Do not expose this token in browser code, screenshots or query strings.

## Errors and limits

Errors are JSON with `error.code` and a safe message. Common statuses: 400 malformed request; 401 missing identity/signature; 403 CSRF/context/admin denial; 404 unowned/unknown resource; 409 stale or conflicting operation/active export (`match_busy` when a concurrent invocation won the commit; retry); 410 journal removed by retention; 413 oversized body; 422 invalid options/action; 429 rate, daily-capacity or admission limit; 503 service/configuration unavailable. Only files under `public/` are served.

HTTP tests against the local shim and direct Worker calls exercise success and rejection paths. Discord/TypeSafe contracts were tested with controlled responses and signature fixtures; validate against live credentials before deployment. There is deliberately no endpoint to accept an authoritative client winning score, a mine bitmap, an arbitrary Jev inference request, or another player's actor ID.
