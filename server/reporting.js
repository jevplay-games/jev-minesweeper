/**
 * Read side of the Reports view: GET /api/reports/{overview,players,matches,log} and one decision's detail and evidence file.
 *
 * Who sees what is decided here, not in the page:
 *  - `me` is the signed-in player or guest session itself (owner_key). `server` and `channel` need the same verified Discord launch context
 *    as the leaderboards. `world` is open.
 *  - Outside `me`, totals count every finished match without naming anyone. Players are named only from verified ranked results, which is
 *    what the public leaderboards already show. No Discord id, match id or session key of another player is ever returned; a player is picked
 *    by an opaque reference that works only in the scope it was issued for (security.js playerRefs).
 *  - The per-turn Jev log, its detail and its evidence file are for the match owner only, and only once the match is over.
 *
 * Counting happens in D1 and is bounded, so a request costs the Worker little CPU however long the history is.
 */
import {PRESETS} from '../public/shared/engine.js';
import {ratio, wilson} from '../public/shared/analytics.js';
import {boardBefore, decisionDetail, jaggedEvidence, turnRow, REASON_MAX, SUBJECTS} from '../public/shared/jevlog.js';
import {httpError, ownerKey, playerRefs, refScope} from './security.js';
import {authorizeScope} from './discord.js';
import {loadOwned} from './matches.js';
const DAY = 86400000, PERIODS = {day: DAY, week: 7 * DAY, month: 30 * DAY, quarter: 90 * DAY, all: null};
/**
 * How far back the per-decision figures read: the newest finished matches, until either limit is reached. A journal entry can be 10 KB, and D1
 * serves live games from the same database, so the number of entries is what keeps one report from holding everyone else up. Every answer says
 * how many matches it covered.
 */
export const DECISION_MATCHES = 150, LOG_MATCHES = 25, DECISION_EVENTS = 2500;
const PAGE = 25, CACHE_MS = 60000, NOT_JEV = `%"jev_not_configured"%`;
const pick = (query, key, allowed, fallback) => { const v = query.get(key) || fallback; if (!allowed.includes(v)) throw httpError(422, 'invalid_filter', `Unknown value for ${key}.`); return v; };
export function readFilters(query) {
  const cursor = query.get('cursor') || '0'; if (!/^\d{1,6}$/.test(cursor)) throw httpError(422, 'invalid_cursor');
  const player = query.get('player') || null; if (player && !/^[A-Za-z0-9_-]{70}$/.test(player)) throw httpError(422, 'invalid_player');
  return {scope: pick(query, 'scope', ['me', 'world', 'server', 'channel'], 'me'), preset: pick(query, 'preset', ['all', ...Object.keys(PRESETS)], 'all'), difficulty: pick(query, 'difficulty', ['all', 'easy', 'normal', 'hard', 'jev'], 'all'),
    period: pick(query, 'period', Object.keys(PERIODS), 'all'), mode: pick(query, 'mode', ['all', 'ranked', 'practice'], 'all'), outcome: pick(query, 'outcome', ['all', 'win', 'loss', 'draw', 'void'], 'all'),
    opponent: pick(query, 'opponent', ['all', 'jev', 'local', 'fallback'], 'all'), player, cursor: Number(cursor)};
}
/** The WHERE clause (over `matches m`) for a scope and its filters. Throws 401/403 when the caller may not read that scope. */
async function selection(app, session, f, {ranked = false} = {}) {
  const now = app.now(), clauses = ["m.phase='complete'"], args = [];
  const add = (sql, ...values) => { clauses.push(sql); args.push(...values); };
  let context = null;
  if (f.scope === 'me') { if (!session) throw httpError(401, 'session_required'); add('m.owner_key=?', ownerKey(session)); }
  else { context = authorizeScope(session, f.scope, now); if (context) add('m.guild_id=?', context.guildId); if (f.scope === 'channel') add('m.channel_id=?', context.channelId); }
  let person = null;
  if (f.player) {
    if (f.scope === 'me') throw httpError(422, 'invalid_player');
    // The reference opens only for this very scope, and still names someone only if they have a verified ranked result in it.
    const id = await (await playerRefs(app.config.rateLimitSalt, refScope(f.scope, context))).open(f.player);
    if (id) person = await app.store.get(`SELECT m.user_id AS id,u.display_name AS name FROM matches m JOIN users u ON u.discord_id=m.user_id WHERE ${clauses.join(' AND ')} AND m.user_id=? AND m.eligible=1 AND m.verification='verified' LIMIT 1`, ...args, id);
    if (!person) throw httpError(404, 'player_not_found', 'That player has no verified ranked result in this scope.');
    add('m.user_id=?', person.id); ranked = true;
  }
  if (f.preset !== 'all') add('m.board_preset=?', f.preset);
  if (f.difficulty !== 'all') add('m.ai_difficulty=?', f.difficulty);
  if (PERIODS[f.period]) add('m.finished_at>=?', now - PERIODS[f.period]);
  if (ranked || f.mode === 'ranked') add("m.eligible=1 AND m.verification='verified'"); else if (f.mode === 'practice') add('m.eligible=0');
  if (f.outcome !== 'all') add('m.outcome=?', f.outcome);
  if (f.opponent === 'local') add('m.eligibility_reasons_json LIKE ?', NOT_JEV);
  if (f.opponent === 'jev') add('m.eligibility_reasons_json NOT LIKE ?', NOT_JEV);
  if (f.opponent === 'fallback') add('m.eligibility_reasons_json LIKE ?', '%"jev_fallback"%');
  return {where: clauses.join(' AND '), args, person, context};
}
const record = r => { const completed = r.wins + r.losses + r.draws; return {matches: r.matches, completed, voided: r.voided, wins: r.wins, losses: r.losses, draws: r.draws, winRate: ratio(r.wins, completed), winRateRange: wilson(r.wins, completed), clears: r.clears, clearRate: ratio(r.clears, completed), bestClearMs: r.best ?? null, meanClearMs: r.mean ?? null}; };
const TALLY = "count(*) AS matches,coalesce(sum(m.outcome='void'),0) AS voided,coalesce(sum(m.outcome='win'),0) AS wins,coalesce(sum(m.outcome='loss'),0) AS losses,coalesce(sum(m.outcome='draw'),0) AS draws,count(CASE WHEN m.outcome!='void' THEN m.human_clear_ms END) AS clears,min(CASE WHEN m.outcome!='void' THEN m.human_clear_ms END) AS best,avg(CASE WHEN m.outcome!='void' THEN m.human_clear_ms END) AS mean";
// Nearest-rank percentiles, computed in SQL so the values themselves never have to reach the Worker.
const at = p => `max(CASE WHEN rn=(n*${p}+99)/100 THEN v END)`;
const SPREAD = `max(n) AS n,min(v) AS min,max(v) AS max,avg(v) AS mean,${at(50)} AS p50,${at(90)} AS p90,${at(95)} AS p95,${at(99)} AS p99`;
const ranked = (value, from) => `SELECT v,row_number() OVER(ORDER BY v) AS rn,count(*) OVER() AS n FROM (SELECT ${value} AS v FROM ${from}) WHERE v IS NOT NULL`;
const spread = r => ({count: r?.n ?? 0, min: r?.min ?? null, max: r?.max ?? null, mean: r?.mean ?? null, p50: r?.p50 ?? null, p90: r?.p90 ?? null, p95: r?.p95 ?? null, p99: r?.p99 ?? null});
/** The opponent's recorded decisions for the matches in `scoped` (id, width, finished_at, jev_status), one flat row each. */
const DECISIONS = `SELECT e.match_id,s.width,s.finished_at,s.ai_difficulty,e.seq,row_number() OVER(PARTITION BY e.match_id ORDER BY e.seq) AS turn,json_extract(e.event_json,'$.atMs') AS atMs,
  json_extract(e.event_json,'$.decision.source') AS source,json_extract(e.event_json,'$.decision.fallback') AS fallback,json_extract(e.event_json,'$.decision.errorCode') AS errorCode,json_extract(e.event_json,'$.decision.selected.id') AS actionId,
  json_extract(e.event_json,'$.decision.response.answers.preferred_action.choice') AS choice,json_extract(e.event_json,'$.decision.response.answers.preferred_action.confidence') AS confidence,
  json_extract(e.event_json,'$.decision.selected.evaluatedRisk.value') AS riskValue,json_extract(e.event_json,'$.decision.selected.evaluatedRisk.source') AS riskSource,json_array_length(e.event_json,'$.decision.candidates') AS candidates,
  json_extract(e.event_json,'$.decision.legalCount') AS legalActions,json_extract(e.event_json,'$.decision.latencyMs') AS latencyMs,json_array_length(e.event_json,'$.decision.attempts') AS attempts,json_extract(e.event_json,'$.decision.schedulingLagMs') AS lagMs,
  json_extract(e.event_json,'$.decision.response.usage.input_tokens') AS inputTokens,json_extract(e.event_json,'$.decision.response.usage.output_tokens') AS outputTokens,
  (s.jev_status IS 'exploded' AND e.seq=max(e.seq) OVER(PARTITION BY e.match_id)) AS mineHit
  FROM scoped s JOIN match_events e ON e.match_id=s.id WHERE json_extract(e.event_json,'$.actor')='jev' AND json_extract(e.event_json,'$.type')='action'`;
const scopedMatches = (where, limit) => `SELECT * FROM (SELECT m.id,json_extract(m.config_json,'$.width') AS width,m.finished_at,m.ai_difficulty,json_extract(m.result_json,'$.jevStatus') AS jev_status,
  row_number() OVER(ORDER BY m.finished_at DESC,m.id) AS place,sum(m.event_count) OVER(ORDER BY m.finished_at DESC,m.id) AS entries FROM matches m WHERE ${where} AND m.events_pruned_at IS NULL) WHERE place=1 OR place<=${limit} AND entries<=${DECISION_EVENTS}`;
const BAND = v => `min(9,CAST(${v}*10 AS INTEGER))`;
/**
 * Everything about the opponent's decisions from one scan of the journal. Each column is one small table packed as JSON, because D1 allows only
 * five terms in a UNION and a separate query per table would read the journal again each time.
 */
async function decisionFigures(store, where, args) {
  const reveal = "(actionId LIKE 'reveal%' OR actionId LIKE 'chord%')", jev = "source='jev'";
  const pack = (columns, from) => `(SELECT json_group_array(json_object(${Object.keys(columns).map(k => `'${k}',${k}`).join(',')})) FROM (SELECT ${Object.entries(columns).map(([k, v]) => `${v} AS ${k}`).join(',')} FROM ${from}))`;
  const packSpread = (value, from) => `(SELECT json_object('n',n,'min',min,'max',max,'mean',mean,'p50',p50,'p90',p90,'p95',p95,'p99',p99) FROM (SELECT ${SPREAD} FROM (${ranked(value, from)})))`;
  const row = await store.get(`WITH scoped AS MATERIALIZED (${scopedMatches(where, DECISION_MATCHES)}),d AS MATERIALIZED (${DECISIONS}) SELECT
    ${pack({decisions: 'count(*)', matchesRead: 'count(DISTINCT match_id)', attempts: 'coalesce(sum(attempts),0)', retries: 'coalesce(sum(max(0,attempts-1)),0)', inputTokens: 'coalesce(sum(inputTokens),0)', outputTokens: 'coalesce(sum(outputTokens),0)', answers: `coalesce(sum(${jev} AND choice IS NOT NULL),0)`, played: `coalesce(sum(${jev} AND choice=actionId),0)`}, 'd')} AS totals,
    ${pack({source: "CASE WHEN source='local' AND fallback THEN 'fallback' ELSE coalesce(source,'unknown') END", decisions: 'count(*)', reveals: `sum(${reveal})`, mineHits: `sum(${reveal} AND mineHit)`, meanLatencyMs: 'avg(latencyMs)'}, 'd GROUP BY 1 ORDER BY 2 DESC')} AS sources,
    ${pack({code: 'errorCode', decisions: 'count(*)'}, "d WHERE errorCode IS NOT NULL AND errorCode!='not_configured' GROUP BY 1 ORDER BY 2 DESC")} AS errors,
    ${pack({source: "coalesce(riskSource,'unknown')", reveals: 'count(*)', mineHits: 'sum(mineHit)'}, `d WHERE ${reveal} GROUP BY 1 ORDER BY 2 DESC`)} AS risks,
    ${pack({band: BAND('confidence'), answers: 'count(*)', played: 'sum(choice=actionId)', reveals: `sum(${reveal})`, mineHits: `sum(${reveal} AND mineHit)`}, `d WHERE ${jev} AND confidence IS NOT NULL GROUP BY 1 ORDER BY 1`)} AS confidenceBands,
    ${pack({band: BAND('(1-riskValue)'), forecasts: 'count(*)', meanForecast: 'avg(1-riskValue)', safe: 'sum(NOT mineHit)', squared: 'sum((1-riskValue-(NOT mineHit))*(1-riskValue-(NOT mineHit)))'}, `d WHERE ${jev} AND riskSource='model-estimate' AND ${reveal} GROUP BY 1 ORDER BY 1`)} AS safetyBands,
    ${pack({date: "date(finished_at/1000,'unixepoch')", decisions: 'count(*)', jevDecisions: `coalesce(sum(${jev}),0)`, meanLatencyMs: `avg(CASE WHEN ${jev} THEN latencyMs END)`, meanConfidence: `avg(CASE WHEN ${jev} THEN confidence END)`, fallbacks: 'sum(fallback IS 1)'}, 'd GROUP BY 1 ORDER BY 1')} AS byDay,
    ${pack({difficulty: 'ai_difficulty', decisions: 'count(*)', jevDecisions: `coalesce(sum(${jev}),0)`, fallbacks: 'sum(fallback IS 1)', mineHits: `sum(${reveal} AND mineHit)`, meanLatencyMs: `avg(CASE WHEN ${jev} THEN latencyMs END)`, meanConfidence: `avg(CASE WHEN ${jev} THEN confidence END)`}, 'd GROUP BY 1 ORDER BY 1')} AS byDifficulty,
    ${packSpread('latencyMs', `d WHERE ${jev}`)} AS latency,${packSpread('confidence', `d WHERE ${jev}`)} AS confidence`, ...args);
  const get = key => JSON.parse(row[key] || '[]'), {answers, played, ...totals} = get('totals')[0], band = ({band: k, ...rest}) => ({from: k / 10, to: (k + 1) / 10, ...rest});
  const safety = get('safetyBands'), forecasts = safety.reduce((sum, r) => sum + r.forecasts, 0);
  return {...totals, matchLimit: DECISION_MATCHES, sources: get('sources'), errors: get('errors'), riskSources: get('risks'), agreement: {answers, played, rate: ratio(played, answers)}, confidenceBands: get('confidenceBands').map(band),
    safetyForecasts: {count: forecasts, brier: forecasts ? safety.reduce((sum, r) => sum + r.squared, 0) / forecasts : null, bands: safety.map(({squared, ...r}) => ({...band(r), observedSafe: r.safe / r.forecasts}))},
    byDay: get('byDay'), byDifficulty: get('byDifficulty'), latencyMs: spread(get('latency')), confidence: spread(get('confidence'))};
}
export async function overview(app, session, query) {
  const f = readFilters(query), {where, args, person} = await selection(app, session, f), {store} = app, from = `FROM matches m WHERE ${where}`;
  const [totals, clear, groups, days, reasons, unranked, boards, decisions, pruned] = await Promise.all([
    store.get(`SELECT ${TALLY},count(DISTINCT m.user_id) AS players,count(DISTINCT CASE WHEN m.user_id IS NULL THEN m.owner_key END) AS guests,coalesce(sum(m.eligible=1 AND m.verification='verified'),0) AS ranked,min(m.finished_at) AS firstAt,max(m.finished_at) AS lastAt ${from}`, ...args),
    store.get(`SELECT ${SPREAD} FROM (${ranked("CASE WHEN m.outcome!='void' THEN m.human_clear_ms END", `matches m WHERE ${where}`)})`, ...args),
    store.all(`SELECT m.board_preset AS preset,m.ai_difficulty AS difficulty,${TALLY} ${from} GROUP BY 1,2 ORDER BY 1,2`, ...args),
    store.all(`SELECT date(m.finished_at/1000,'unixepoch') AS date,${TALLY} ${from} GROUP BY 1 ORDER BY 1 DESC LIMIT 60`, ...args),
    store.all(`SELECT m.outcome,m.outcome_reason AS reason,count(*) AS matches ${from} GROUP BY 1,2 ORDER BY 3 DESC`, ...args),
    store.all(`SELECT j.value AS reason,count(*) AS matches FROM matches m,json_each(m.eligibility_reasons_json) j WHERE ${where} GROUP BY 1 ORDER BY 2 DESC LIMIT 20`, ...args),
    store.get(`SELECT count(*) AS n,avg(human) AS human,avg(jev) AS jev,coalesce(sum(hs='exploded'),0) AS humanMines,coalesce(sum(js='exploded'),0) AS jevMines,coalesce(sum(hs='cleared'),0) AS humanCleared,coalesce(sum(js='cleared'),0) AS jevCleared,avg(length) AS length,avg(jevClear) AS jevClear FROM (SELECT
      json_extract(m.result_json,'$.humanRevealed')*1.0/(json_extract(m.config_json,'$.width')*json_extract(m.config_json,'$.height')-json_extract(m.config_json,'$.mineCount')) AS human,json_extract(m.result_json,'$.jevRevealed')*1.0/(json_extract(m.config_json,'$.width')*json_extract(m.config_json,'$.height')-json_extract(m.config_json,'$.mineCount')) AS jev,
      json_extract(m.result_json,'$.humanStatus') AS hs,json_extract(m.result_json,'$.jevStatus') AS js,json_extract(m.result_json,'$.finishedAtMs') AS length,json_extract(m.result_json,'$.jevClearMs') AS jevClear ${from} AND m.outcome!='void' AND m.result_json IS NOT NULL)`, ...args),
    decisionFigures(store, where, args),
    store.get(`SELECT count(*) AS n ${from} AND m.events_pruned_at IS NOT NULL`, ...args)]);
  return {scope: f.scope, filters: f, player: person ? {name: person.name} : null, record: record(totals), rankedMatches: totals.ranked, signedInPlayers: totals.players, guestSessions: totals.guests, firstAt: totals.firstAt, lastAt: totals.lastAt, clearTimeMs: spread(clear),
    groups: groups.map(g => ({preset: g.preset, difficulty: g.difficulty, ...record(g)})), days: days.reverse().map(d => ({date: d.date, ...record(d)})), endings: reasons, notRanked: unranked,
    boards: {matches: boards.n, humanCompletion: boards.human, jevCompletion: boards.jev, humanMineHits: boards.humanMines, jevMineHits: boards.jevMines, humanCleared: boards.humanCleared, jevCleared: boards.jevCleared, meanLengthMs: boards.length, meanJevClearMs: boards.jevClear},
    jev: decisions, coverage: {finishedMatches: totals.matches, journalsRemoved: pruned.n, retentionDays: app.config.eventRetentionDays}};
}
export async function players(app, session, query) {
  const f = {...readFilters(query), player: null};
  const {where, args, context} = await selection(app, session, f, {ranked: true}), base = `FROM matches m JOIN users u ON u.discord_id=m.user_id WHERE ${where} AND m.outcome!='void'`;
  const total = (await app.store.get(`SELECT count(DISTINCT m.user_id) AS n ${base}`, ...args)).n;
  const rows = await app.store.all(`SELECT m.user_id AS id,u.display_name AS name,max(m.finished_at) AS lastAt,count(DISTINCT date(m.finished_at/1000,'unixepoch')) AS days,${TALLY} ${base} GROUP BY m.user_id ORDER BY count(*) DESC,sum(m.outcome='win') DESC,m.user_id LIMIT ${PAGE} OFFSET ?`, ...args, f.cursor);
  const rest = await selection(app, session, {...f, mode: 'all'}), unnamed = await app.store.get(`SELECT count(*) AS matches,coalesce(sum(m.user_id IS NULL),0) AS guest FROM matches m WHERE ${rest.where} AND NOT (m.eligible=1 AND m.verification='verified')`, ...rest.args);
  const refs = f.scope === 'me' ? null : await playerRefs(app.config.rateLimitSalt, refScope(f.scope, context)), sealed = refs ? await Promise.all(rows.map(r => refs.seal(r.id))) : [];
  return {scope: f.scope, filters: f, total, players: rows.map((r, i) => ({ref: sealed[i] ?? null, name: r.name, you: r.id === session?.user_id, daysPlayed: r.days, lastAt: r.lastAt, ...record(r)})), unnamed: {matches: unnamed.matches, guestMatches: unnamed.guest}, nextCursor: f.cursor + PAGE < total ? String(f.cursor + PAGE) : null};
}
const SORTS = {newest: 'm.finished_at DESC,m.id', oldest: 'm.finished_at,m.id', fastest: 'm.human_clear_ms IS NULL,m.human_clear_ms,m.id', longest: "json_extract(m.result_json,'$.finishedAtMs') DESC,m.id"};
export async function matches(app, session, query) {
  const f = readFilters(query), sort = pick(query, 'sort', Object.keys(SORTS), 'newest'), mine = f.scope === 'me';
  const {where, args, person} = await selection(app, session, f, {ranked: !mine}), base = `FROM matches m LEFT JOIN users u ON u.discord_id=m.user_id WHERE ${where}`;
  const total = (await app.store.get(`SELECT count(*) AS n ${base}`, ...args)).n;
  const rows = await app.store.all(`SELECT m.id,m.owner_key,m.finished_at,m.board_preset,m.ai_difficulty,m.outcome,m.outcome_reason,m.human_clear_ms,m.eligible,m.verification,m.eligibility_reasons_json,m.provider_calls,m.events_pruned_at,u.display_name AS name,m.result_json ${base} ORDER BY ${SORTS[sort]} LIMIT ${PAGE} OFFSET ?`, ...args, f.cursor);
  const own = session ? ownerKey(session) : null;
  return {scope: f.scope, filters: f, sort, player: person ? {name: person.name} : null, total, nextCursor: f.cursor + PAGE < total ? String(f.cursor + PAGE) : null, matches: rows.map(r => {
    const result = r.result_json ? JSON.parse(r.result_json) : {}, yours = r.owner_key === own, reasons = JSON.parse(r.eligibility_reasons_json || '[]');
    const shown = {finishedAt: r.finished_at, preset: r.board_preset, difficulty: r.ai_difficulty, outcome: r.outcome, reason: r.outcome_reason, clearMs: r.human_clear_ms, lengthMs: result.finishedAtMs ?? null, safeSquares: result.humanRevealed ?? null, jevSafeSquares: result.jevRevealed ?? null, jevBoard: result.jevStatus ?? null, ranked: Boolean(r.eligible) && r.verification === 'verified', yours, name: mine ? null : r.name};
    // The id opens the report and the log, both owner-only, so it is given to the owner alone.
    return yours ? {...shown, id: r.id, opponent: reasons.includes('jev_not_configured') ? 'local' : reasons.includes('jev_fallback') || reasons.includes('provider_budget') ? 'fallback' : 'jev', reasons, jevCalls: r.provider_calls, logKept: !r.events_pruned_at} : shown;
  })};
}
const ISSUES = {all: '1', override: "source='jev' AND choice!=actionId", mine_hit: 'mineHit', low_confidence: "source='jev' AND confidence<0.5", retry: 'attempts>1', error: "errorCode IS NOT NULL AND errorCode!='not_configured'"};
const LOG_SOURCES = {all: '1', jev: "source='jev'", forced: "source='forced'", local: "source='local' AND fallback IS NOT 1", fallback: "source='local' AND fallback IS 1"};
export async function log(app, session, query) {
  const f = {...readFilters(query), scope: 'me', player: null}, issue = pick(query, 'issue', Object.keys(ISSUES), 'all'), source = pick(query, 'source', Object.keys(LOG_SOURCES), 'all'), id = query.get('match') || null;
  let {where, args} = await selection(app, session, f);
  if (id) { if (!/^[a-f0-9-]{36}$/.test(id)) throw httpError(422, 'invalid_match'); const m = await finished(app, session, id); where = 'm.id=?'; args = [m.row.id]; }
  const rows = await app.store.all(`WITH scoped AS MATERIALIZED (${scopedMatches(where, id ? 1 : LOG_MATCHES)}),d AS MATERIALIZED (${DECISIONS}) SELECT d.*,count(*) OVER() AS total FROM d WHERE (${ISSUES[issue]}) AND (${LOG_SOURCES[source]}) ORDER BY finished_at DESC,match_id,seq LIMIT ${PAGE * 2} OFFSET ?`, ...args, f.cursor);
  const total = rows[0]?.total ?? 0;
  return {match: id, issue, source, filters: f, total, matchLimit: id ? 1 : LOG_MATCHES, turns: rows.map(r => ({match: r.match_id, finishedAt: r.finished_at, ...turnRow(r, r.width)})), nextCursor: f.cursor + rows.length < total ? String(f.cursor + rows.length) : null};
}
async function finished(app, session, id) {
  if (!session) throw httpError(401, 'session_required');
  const m = await loadOwned(app, id, ownerKey(session));
  if (m.state.phase !== 'complete') throw httpError(409, 'log_available_after_match', 'The Jev log opens when the match is over.');
  if (m.row.events_pruned_at) throw httpError(410, 'log_expired', 'The move record of this match was removed under the retention policy.');
  return m;
}
export async function turnDetail(app, session, id, seq) {
  const {row, state} = await finished(app, session, id), stored = await app.store.get('SELECT event_json FROM match_events WHERE match_id=? AND seq=?', id, seq), event = stored ? JSON.parse(stored.event_json) : null;
  if (!event || event.type !== 'action' || event.actor !== 'jev') throw httpError(404, 'decision_not_found');
  const moves = await app.store.all("SELECT seq,json_extract(event_json,'$.atMs') AS atMs,json_extract(event_json,'$.payload.action') AS action FROM match_events WHERE match_id=? AND json_extract(event_json,'$.actor')='jev' AND json_extract(event_json,'$.type')='action' ORDER BY seq", id);
  const earlier = moves.filter(x => x.seq < seq).map(x => ({atMs: x.atMs, action: JSON.parse(x.action)})), result = row.result_json ? JSON.parse(row.result_json) : null;
  let board = null; try { board = boardBefore(state.boards.jev, state.firstCell, earlier); } catch { /* reported as missing */ }
  return decisionDetail({event, board, config: state.config, turn: earlier.length + 1, mineHit: result?.jevStatus === 'exploded' && moves.at(-1)?.seq === seq, result: {...result, outcome: row.outcome}});
}
/** Builds the evidence file and returns it to the player. Nothing is stored and nothing is sent anywhere. */
export async function evidence(app, session, id, seq, body) {
  if (typeof body.expectedMove !== 'string' || body.expectedMove.length > 40) throw httpError(422, 'expected_move_not_legal', 'Pick a move that was legal in this position.');
  if (typeof body.reason !== 'string' || body.reason.length > REASON_MAX * 2) throw httpError(422, 'reason_required', `Give a reason of up to ${REASON_MAX} characters.`);
  if (!Object.hasOwn(SUBJECTS, body.about ?? 'choice')) throw httpError(422, 'invalid_subject');
  const detail = await turnDetail(app, session, id, seq), user = session.user_id ? await app.store.get('SELECT display_name FROM users WHERE discord_id=?', session.user_id) : null;
  return jaggedEvidence(detail, {expected: body.expectedMove, subject: body.about ?? 'choice', reason: body.reason, names: user ? [user.display_name] : [], generatedAt: app.now()});
}
// Shared scopes are the same for everyone allowed to read them, so an isolate keeps an answer for a minute. `me` is never cached.
const cache = new WeakMap();
export async function cached(app, session, query, key, build) {
  const scope = query.get('scope') || 'me', f = readFilters(query); if (scope === 'me') return build();
  const context = authorizeScope(session, scope, app.now()), name = [key, scope, context?.guildId, scope === 'channel' ? context?.channelId : '', ...['preset', 'difficulty', 'period', 'mode', 'outcome', 'opponent', 'player', 'cursor'].map(k => f[k])].join('|');
  if (!cache.has(app.env.DB)) cache.set(app.env.DB, new Map());
  const entries = cache.get(app.env.DB), hit = entries.get(name), now = app.now(); if (hit && hit.until > now) return hit.value;
  const value = await build(); if (entries.size >= 100) entries.clear(); entries.set(name, {until: now + CACHE_MS, value}); return value;
}
