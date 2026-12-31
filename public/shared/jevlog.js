/**
 * The per-turn Jev log and the "Jagged" evidence file, as pure functions over one recorded opponent decision.
 *
 * Everything returned here is built field by field from an allowlist. Nothing is copied through from a stored record, so a field that is
 * added to the journal later (or a value of an unexpected type) can never reach the page or an evidence file by accident.
 *
 * Two rules shape the wording:
 *  - Only a decision whose `source` is 'jev' carries a validated model answer. Forced and local moves are the game's own and are never
 *    described as Jev's, and no Jagged report can be made about them.
 *  - The model returns typed answers, not reasoning. What was not recorded is listed in `missing`; it is never filled in.
 */
import {clone, digest, observeBoard, applyBoardAction, boardFromMines, getLegalActions, actionId} from './engine.js';
import {decisionSurface, POLICY_VERSION} from './solver.js';
import {buildRequest, selectCandidate} from './decisions.js';
export const LOG_VERSION = 'jev-log-1.0.0';
export const EVIDENCE_FORMAT = 'jevplay-jagged-report', EVIDENCE_VERSION = 1, EVIDENCE_LABEL = 'Jagged';
export const REASON_MAX = 500, REASON_MIN = 5;
export const SUBJECTS = {choice: 'Jev chose a weaker next move', safety_forecast: 'Jev misjudged how safe the played square was'};
// --------------------------------------------------------------------------------------------- typed readers: a wrong type reads as missing
const finite = v => typeof v === 'number' && Number.isFinite(v) ? v : null;
const unit = v => typeof v === 'number' && v >= 0 && v <= 1 ? v : null;
const count = v => Number.isSafeInteger(v) && v >= 0 ? v : null;
const word = (v, pattern) => typeof v === 'string' && pattern.test(v) ? v : null;
const CODE = /^[a-z0-9_]{1,48}$/, VERSION = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/, MOVE = /^(reveal|chord|flag|unflag)_(\d{1,3})$/, EVIDENCE = /^[A-Z][A-Z_]{0,47}$/;
const oneOf = (v, list) => list.includes(v) ? v : null;
const SOURCES = ['jev', 'forced', 'local'], RISK_SOURCES = ['proof', 'exact', 'model-estimate', 'heuristic'];
/** A move id ('reveal_40') as a described move. Ids come from the game's own candidate generator; anything else reads as null. */
export function describeMove(id, width) {
  const m = MOVE.exec(typeof id === 'string' ? id : ''); if (!m || !(width > 0)) return null;
  const cell = Number(m[2]); return {id: m[0], type: m[1], cell, row: Math.floor(cell / width) + 1, column: cell % width + 1};
}
export const moveText = m => m ? `${{reveal: 'Reveal', chord: 'Chord', flag: 'Flag', unflag: 'Unflag'}[m.type]} row ${m.row}, column ${m.column}` : 'Not recorded';
/** Who decided the move that was played. `errorCode` is the recorded reason a model answer was not used. */
export function decidedBy(source, fallback, errorCode) {
  if (source === 'jev') return {code: 'jev', jev: true, text: 'A validated Jev answer was used.'};
  if (source === 'forced') return {code: 'forced', jev: false, text: 'Only one candidate existed, so the game played it without asking Jev.'};
  if (source === 'local' && fallback) return {code: 'fallback', jev: false, text: errorCode === 'provider_budget' ? 'The call budget was spent, so the local solver chose. Jev was not asked.' : errorCode === 'cpu_guard' ? 'The server ran short of processing time, so the local solver chose. Jev was not asked.' : 'Jev was asked but gave no usable answer, so the local solver chose.'};
  if (source === 'local') return {code: 'local', jev: false, text: 'The local solver chose. Jev is not configured for this match.'};
  return {code: 'unknown', jev: false, text: 'The record does not say who decided this move.'};
}
/**
 * One row of the log. `f` is the flat projection both the SQL in server/reporting.js and fieldsOf() below produce, so a row read from the
 * database and one derived from a downloaded replay are the same.
 */
export function turnRow(f, width) {
  const source = oneOf(f.source, SOURCES), fallback = Boolean(f.fallback), errorCode = word(f.errorCode, CODE), by = decidedBy(source, fallback, errorCode);
  const actual = describeMove(f.actionId, width), proposal = by.jev ? describeMove(f.choice, width) : null;
  const agrees = proposal && actual ? proposal.id === actual.id : null, risk = unit(f.riskValue), reveal = actual?.type === 'reveal' || actual?.type === 'chord';
  return {turn: count(f.turn), seq: count(f.seq), atMs: finite(f.atMs), source: by.code, sourceText: by.text, isJev: by.jev, errorCode: by.code === 'local' ? null : errorCode,
    actual, proposal, agrees, overridden: agrees === false,
    confidence: by.jev ? unit(f.confidence) : null, risk, riskSource: oneOf(f.riskSource, RISK_SOURCES), candidates: count(f.candidates), legalActions: count(f.legalActions),
    latencyMs: finite(f.latencyMs), attempts: count(f.attempts), retries: count(f.attempts) === null ? null : Math.max(0, f.attempts - 1), lagMs: finite(f.lagMs),
    inputTokens: by.jev ? count(f.inputTokens) : null, mineHit: reveal ? Boolean(f.mineHit) : false};
}
export function fieldsOf(event, extra = {}) {
  const d = event?.decision ?? {}, a = d.response?.answers?.preferred_action;
  return {seq: event?.seq, atMs: event?.atMs, source: d.source, fallback: d.fallback, errorCode: d.errorCode, actionId: d.selected?.id, choice: a?.choice, confidence: a?.confidence,
    riskValue: d.selected?.evaluatedRisk?.value, riskSource: d.selected?.evaluatedRisk?.source, candidates: d.candidates?.length, legalActions: d.legalCount, latencyMs: d.latencyMs,
    attempts: d.attempts?.length, lagMs: d.schedulingLagMs, inputTokens: d.response?.usage?.input_tokens, ...extra};
}
// ------------------------------------------------------------------------------------------------------------------------ decision-time position
/** The opponent's board exactly as it stood before the target move: the protected opening plus the opponent's own earlier moves. */
export function boardBefore(finalBoard, firstCell, earlier) {
  const mines = finalBoard.mines.flatMap((x, i) => x ? [i] : []), board = boardFromMines(finalBoard.width, finalBoard.height, mines);
  applyBoardAction(board, {type: 'reveal', cell: firstCell}, 0);
  for (const {action, atMs} of earlier) applyBoardAction(board, action, atMs);
  return board;
}
const glyph = v => v === -1 ? '#' : v === -2 ? 'F' : v === -3 ? '*' : String(v);
const rowsOf = o => Array.from({length: o.height}, (_, r) => o.cells.slice(r * o.width, (r + 1) * o.width).map(glyph).join(' '));
export const LEGEND = '# covered, F flag, 0-8 opened square with that many adjacent mines.';
/** Which rule put the played move ahead of Jev's own choice. The order is the policy's sort order in decisions.js selectCandidate(). */
function overrideReason(selected, proposed) {
  if (!selected || !proposed) return null;
  if (selected.group !== proposed.group) return {code: 'proof_first', fromJev: false, text: 'The game plays moves its solver has proven before any other.'};
  if (selected.evaluatedRisk.value !== proposed.evaluatedRisk.value) {
    const forecast = [selected, proposed].some(c => c.evaluatedRisk.source === 'model-estimate');
    return {code: 'lower_risk', fromJev: forecast, text: forecast ? 'The game plays the lowest mine risk, and Jev’s own safety answers rated the played square safer than its choice.' : 'The game plays the lowest mine risk, and its solver rated the played square safer.'};
  }
  if (selected.continuation !== proposed.continuation) return {code: 'better_continuation', fromJev: true, text: 'Risk was equal, and Jev’s own progress score was higher for the played square.'};
  if (selected.choiceProbability !== proposed.choiceProbability) return {code: 'higher_probability', fromJev: true, text: 'Risk and progress were equal, and Jev gave the played square more probability.'};
  return {code: 'fixed_order', fromJev: false, text: 'Everything Jev returned was equal, so the game used its fixed square order.'};
}
/**
 * The full record of one decision. `board` is boardBefore(); `config` is the match configuration; `turn` is the opponent's move number.
 * Questions are rebuilt from the position with the same code that made the original request, and shown only when that rebuild matches the
 * recorded candidates exactly. A record from another policy version, or one that does not match, keeps its stored answers and says so.
 */
export async function decisionDetail({event, board, config, turn, mineHit, result = null}) {
  const d = event?.decision ?? {}, width = config.width, row = turnRow(fieldsOf(event, {turn, mineHit}), width), missing = [];
  const lacks = (field, why) => missing.push({field, why});
  let position = null, after = null, legal = [];
  const observation = board ? observeBoard(board) : null;
  if (observation && typeof d.observationHash === 'string' && d.observationHash === await digest(observation)) {
    legal = getLegalActions(observation).map(actionId);
    position = {width: observation.width, height: observation.height, mineCount: observation.mineCount, rows: rowsOf(observation), legend: LEGEND, boardRevision: observation.revision, openedSafeSquares: observation.revealedSafe, flags: observation.flagsPlaced, hash: d.observationHash, verified: true};
    if (row.actual) {
      const next = clone(board), delta = applyBoardAction(next, event.payload.action, finite(event.atMs) ?? 0);
      after = {result: delta.exploded ? 'mine_hit' : 'safe', safeSquaresOpened: delta.safeDelta, boardStatus: next.status, rows: rowsOf(observeBoard(next))};
    }
  } else lacks('position', 'The position before this move could not be rebuilt and matched to its recorded fingerprint.');
  const response = row.isJev && d.response && typeof d.response === 'object' ? d.response : null, answers = response?.answers ?? {};
  const stored = Array.isArray(d.candidates) ? d.candidates : [];
  if (!stored.length) lacks('candidates', 'The candidate list was not recorded.');
  let evaluated = []; try { evaluated = stored.length ? selectCandidate(stored, response).evaluated : []; } catch { evaluated = []; }
  const byId = new Map(evaluated.map(c => [c.id, c]));
  const candidates = stored.flatMap((c, i) => {
    const move = describeMove(c?.id, width); if (!move) return [];
    const progress = row.isJev ? answers[`progress_${move.id}`] : null, e = byId.get(move.id);
    return [{order: i + 1, move, solverGroup: ({0: 'proven', 1: 'flag', 2: 'uncertain', 3: 'unflag'})[c.group] ?? null, evidence: (Array.isArray(c.evidence) ? c.evidence : []).map(x => word(x, EVIDENCE)).filter(Boolean),
      solverRisk: unit(c.risk?.value), solverRiskSource: oneOf(c.risk?.source, RISK_SOURCES), touches: count(c.frontierTouches), coveredNeighbors: count(c.coveredNeighbors),
      jev: row.isJev ? {probability: unit(answers.preferred_action?.probabilities?.[move.id]), safety: unit(answers[`safe_${move.id}`]?.noul), progress: finite(progress?.score), progressConfidence: unit(progress?.confidence), progressDistribution: progress?.probabilities && Object.keys(progress.probabilities).length === 5 ? [0, 1, 2, 3, 4].map(k => unit(progress.probabilities[k])) : null} : null,
      riskUsed: unit(e?.evaluatedRisk?.value), riskUsedSource: oneOf(e?.evaluatedRisk?.source, RISK_SOURCES), played: move.id === row.actual?.id, proposed: move.id === row.proposal?.id}];
  });
  let questions = null, constraints = null;
  if (row.isJev) {
    if (!position) lacks('questions', 'The questions need the position, which could not be rebuilt.');
    else if (d.policyVersion !== POLICY_VERSION) lacks('questions', 'This decision was made under another policy version, so its exact questions cannot be rebuilt here.');
    else {
      const built = buildRequest(observation, decisionSurface(observation, config.aiDifficulty), word(d.model, VERSION) ?? undefined);
      if (JSON.stringify(built.candidates.map(c => c.id)) !== JSON.stringify(stored.map(c => c.id))) lacks('questions', 'The rebuilt questions did not match the recorded candidates.');
      else {
        questions = Object.entries(built.request.questions).map(([id, q]) => ({id, type: q.type, instructions: q.instructions, criteria: q.criteria === undefined ? null : Array.isArray(q.criteria) ? [...q.criteria] : {...q.criteria}}));
        constraints = built.request.state.constraints.map(c => ({cells: [...c.cells], total: c.total}));
      }
    }
    if (row.confidence === null) lacks('confidence', 'No confidence was recorded with this answer.');
  }
  if (row.source === 'unknown') lacks('source', 'The record does not say who decided this move.');
  if (row.latencyMs === null) lacks('latency', 'No decision time was recorded.');
  if (!Array.isArray(d.attempts)) lacks('attempts', 'No call attempts were recorded.');
  const override = row.overridden ? overrideReason(byId.get(row.actual.id), byId.get(row.proposal.id)) ?? {code: 'unknown', fromJev: false, text: 'The recorded candidates do not show why.'} : null;
  const chosen = byId.get(row.actual?.id);
  return {logVersion: LOG_VERSION, ...row, boardRevision: count(d.boardRevision),
    model: {requested: word(d.model, VERSION), used: row.isJev ? word(response?.model, VERSION) : null, policyVersion: word(d.policyVersion, VERSION), engineVersion: word(config.engineVersion, VERSION), difficulty: word(config.aiDifficulty, CODE), preset: word(config.preset, CODE)},
    position, after, override, candidates, questions, constraints,
    answers: row.isJev ? {choice: row.proposal, confidence: row.confidence, probabilitiesRecorded: candidates.some(c => c.jev?.probability !== null), playedSafety: unit(answers[`safe_${row.actual?.id}`]?.noul)} : null,
    solver: {timeMs: finite(d.solverMs), nodes: count(d.solver?.nodes), exactComplete: typeof d.solver?.exactComplete === 'boolean' ? d.solver.exactComplete : null, cutoffReason: word(d.solver?.cutoffReason, CODE), provenSafe: count(d.solver?.safeCount)},
    timing: {scheduledAtMs: finite(d.scheduledAtMs), appliedAtMs: finite(d.appliedAtMs), lagMs: row.lagMs, decisionMs: row.latencyMs, requestBytes: count(d.requestBytes)},
    attemptLog: (Array.isArray(d.attempts) ? d.attempts : []).map((a, i) => ({attempt: count(a?.attempt) ?? i + 1, status: Number.isInteger(a?.status) && a.status >= 100 && a.status <= 599 ? a.status : null, errorCode: word(a?.errorCode, CODE), latencyMs: finite(a?.latencyMs), inputTokens: count(a?.usage?.input_tokens), outputTokens: count(a?.usage?.output_tokens)})),
    riskUsed: unit(chosen?.evaluatedRisk?.value), riskUsedSource: oneOf(chosen?.evaluatedRisk?.source, RISK_SOURCES),
    match: result ? {outcome: oneOf(result.outcome, ['win', 'loss', 'draw', 'void']), jevBoard: oneOf(result.jevStatus, ['active', 'cleared', 'exploded', 'ready'])} : null,
    legalMoves: legal.map(id => describeMove(id, width)), flag: flagRules(row, position, override, chosen), missing,
    reasoning: 'Jev returns typed answers only. No reasoning is returned or recorded, so none is shown.'};
}
/** Whether, and about what, this decision can be reported as Jagged. */
function flagRules(row, position, override, chosen) {
  if (!row.isJev) return {allowed: false, subjects: [], why: 'Jev did not decide this move, so it cannot be reported as a Jev decision.'};
  if (!position || !row.proposal || !row.actual) return {allowed: false, subjects: [], why: 'The recorded position or answer is incomplete, so the evidence would not stand on its own.'};
  const subjects = ['choice']; if (chosen?.evaluatedRisk?.source === 'model-estimate') subjects.push('safety_forecast');
  return {allowed: true, subjects, why: override && !override.fromJev ? 'The game overrode Jev here. A report is about Jev’s own choice, not the move that was played.' : null};
}
// ------------------------------------------------------------------------------------------------------------------------------ evidence file
/**
 * A player's own words, made safe to hand to someone outside the game: control characters removed, length capped, and anything that looks like
 * an address, link, mention, long number or token replaced. `names` are the player's own stored names, which are removed too.
 */
export function cleanReason(input, names = []) {
  let text = String(input ?? '').normalize('NFKC').replace(/[\p{Cc}\p{Cf}\p{Co}]+/gu, ' ').replace(/\s+/g, ' ').trim(), removed = 0;
  const swap = (pattern, label) => { text = text.replace(pattern, () => { removed++; return `[${label} removed]`; }); };
  swap(/\b(?:https?|discord|ftp):\/\/\S+|\b(?:www\.|discord\.gg\/|discord\.com\/)\S+/gi, 'link');
  swap(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, 'address'); swap(/<[@#][!&]?\d+>|(?<!\w)@[\w.]{2,32}/g, 'name');
  for (const name of names) if (typeof name === 'string' && name.trim().length > 1) swap(new RegExp(`(?<![\\p{L}\\p{N}])${name.normalize('NFKC').trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}])`, 'giu'), 'name');
  swap(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, 'id'); swap(/\b(?=[\w-]*\d)[\w-]{20,}\b|\b[\w-]{32,}\b/g, 'token'); swap(/\+?\d(?:[ .()-]?\d){6,}/g, 'number');
  return {text: text.slice(0, REASON_MAX).trim(), removed};
}
const refuse = (code, message) => { throw Object.assign(new Error(message), {code, status: 422}); };
/** The Jagged evidence document for one decision. Throws a 409/422 error when the report would not be about a Jev decision or not hold up. */
export function jaggedEvidence(detail, {expected, subject = 'choice', reason, names = [], generatedAt}) {
  if (!detail.flag.allowed) throw Object.assign(new Error(detail.flag.why), {code: 'not_reportable', status: 409});
  if (!detail.flag.subjects.includes(subject)) refuse('invalid_subject', 'This decision has no Jev answer of that kind to report.');
  const move = detail.legalMoves.find(m => m?.id === expected);
  if (!move) refuse('expected_move_not_legal', 'Pick a move that was legal in this position.');
  if (subject === 'choice' && move.id === detail.proposal.id) refuse('expected_move_is_jev_choice', 'That is the move Jev chose. Pick the move you expected instead.');
  if (subject === 'safety_forecast' && move.id === detail.actual.id) refuse('expected_move_is_played', 'That is the move that was played. Pick the move you expected instead.');
  const words = cleanReason(reason, names); if (words.text.length < REASON_MIN) refuse('reason_required', 'Say in a few words why your move is better.');
  const plain = m => ({id: m.id, type: m.type, row: m.row, column: m.column});
  return {format: EVIDENCE_FORMAT, formatVersion: EVIDENCE_VERSION, label: EVIDENCE_LABEL, game: 'SafeSweep (Minesweeper)', generatedAt: new Date(generatedAt).toISOString(),
    report: {about: subject, aboutText: SUBJECTS[subject], jevAnswer: plain(detail.proposal), expectedMove: {...plain(move), wasOfferedToJev: detail.candidates.some(c => c.move.id === move.id)}, reason: words.text, reasonIsPlayersOwnWords: true, removedFromReason: words.removed},
    model: {...detail.model},
    turn: {number: detail.turn, elapsedMs: detail.atMs, boardRevision: detail.boardRevision},
    position: {width: detail.position.width, height: detail.position.height, mineCount: detail.position.mineCount, rows: [...detail.position.rows], legend: detail.position.legend, openedSafeSquares: detail.position.openedSafeSquares, fingerprint: detail.position.hash, matchesRecord: true},
    asked: detail.questions ? {questions: detail.questions, constraints: detail.constraints} : null,
    candidates: detail.candidates.map(c => ({order: c.order, ...plain(c.move), evidence: c.evidence, solverRisk: c.solverRiskSource === 'heuristic' ? null : c.solverRisk, solverRiskSource: c.solverRiskSource === 'heuristic' ? 'unknown' : c.solverRiskSource, jevProbability: c.jev.probability, jevSafety: c.jev.safety, jevProgress: c.jev.progress, jevProgressConfidence: c.jev.progressConfidence, jevProgressDistribution: c.jev.progressDistribution})),
    jevAnswer: {choice: plain(detail.proposal), confidence: detail.confidence},
    played: {...plain(detail.actual), sameAsJevChoice: detail.agrees, decidedBy: detail.override ? {code: detail.override.code, text: detail.override.text} : {code: 'jev_choice', text: 'The game played Jev’s choice.'}},
    outcome: detail.after ? {result: detail.after.result, safeSquaresOpened: detail.after.safeSquaresOpened} : null,
    timing: {decisionMs: detail.timing.decisionMs, scheduleLagMs: detail.timing.lagMs, attempts: detail.attemptLog.map(({attempt, status, errorCode, latencyMs, inputTokens, outputTokens}) => ({attempt, status, errorCode, latencyMs, inputTokens, outputTokens}))},
    missing: detail.missing.map(m => ({field: m.field, why: m.why})),
    notes: [detail.reasoning, 'Covered squares are shown as covered. Nothing about their contents is included.', 'No player, match, server or channel identifier is included.', 'Made by a player on request. It has not been sent anywhere.']};
}
