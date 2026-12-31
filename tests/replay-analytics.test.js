import test from 'node:test';import assert from 'node:assert/strict';
import {winningReplay} from './helpers.js';import {verifyReplay,eventHash} from '../public/shared/replay.js';
import {analyzeReplay,calibration,distribution,wilson,csv,aggregateMatches} from '../public/shared/analytics.js';
const replay=await winningReplay();
test('complete replay reconstructs the winning outcome',async()=>{const r=await verifyReplay(replay);assert.equal(r.verified,true);assert.equal(r.state.outcome,'win');});
for(const[field,change]of[
 ['seed',r=>{r.seeds.human='c'.repeat(64);}],['result',r=>{r.result.outcome='loss';}],['action',r=>{r.events[1].payload.action.cell=81;}],['head hash',r=>{r.headHash='bad';}],['event order',r=>{r.events.reverse();}],['engine version',r=>{r.engineVersion='future';}],['policy version',r=>{r.policyVersion='other';}],['event time',r=>{r.events[1].atMs=-1;}]
])test(`tampered ${field} is rejected`,async()=>{const r=structuredClone(replay);change(r);await assert.rejects(verifyReplay(r));});
test('rehashing an illegal action does not bypass rule verification',async()=>{const r=structuredClone(replay);r.events[1].payload.action.cell=81;let previous=null;for(const e of r.events){e.previousHash=previous;e.hash=await eventHash(e);previous=e.hash;}r.headHash=previous;await assert.rejects(verifyReplay(r),/invalid_cell/);});
test('sealed replay analytics reconcile the completed match', async () => {
  const analysis = await analyzeReplay(replay);
  const human = analysis.players.human;
  assert.equal(human.safeCellsFromOpening + human.safeCellsFromActions, human.revealedSafe);
  assert.equal(human.revealedSafe, 71);
  assert.equal(human.clearMs, replay.result.humanClearMs);
  assert.equal(analysis.actions.length, human.actions);

  for (const player of Object.values(analysis.players)) {
    const commandCount = player.heatmaps.commands.reduce((total, count) => total + count, 0);
    assert.equal(commandCount, player.actions);
  }
  const { humanAheadMs, jevAheadMs, tiedMs } = analysis.race;
  assert.equal(humanAheadMs + jevAheadMs + tiedMs, analysis.match.durationMs);

  for (const board of Object.values(analysis.boards)) {
    const safeCells = board.adjacencyHistogram.reduce((total, count) => total + count, 0);
    assert.equal(safeCells, board.safeCellCount);
    assert.equal(board.threeBV, board.zeroRegions + board.isolatedNumberCells);
  }

  assert.equal(analysis.opponent.remoteDecisions, 0);
  assert.equal(analysis.opponent.calibration.selected.brier, null);
  assert.equal(analysis.opponent.estimatedCost.amount, null);
  assert.ok(analysis.opponent.estimatedCost.scope.includes('not a bill'));
});
test('empty samples produce null, not fabricated zero performance',()=>{assert.equal(distribution([]).mean,null);assert.equal(calibration([]).brier,null);assert.equal(wilson(0,0).lower,null);});
test('Brier score and calibration bins use safety probabilities correctly',()=>{const c=calibration([{p:.8,y:1},{p:.2,y:0}]);assert.ok(Math.abs(c.brier-.04)<1e-12);assert.equal(c.bins.reduce((s,b)=>s+b.count,0),2);});
test('probability one fits final calibration bin',()=>assert.equal(calibration([{p:1,y:1}]).bins[9].count,1));
test('quantiles use documented linear interpolation',()=>{const d=distribution([0,10,20,30]);assert.equal(d.p50,15);assert.equal(d.mean,15);});
test('draws count in the win-rate denominator and break streaks',()=>{const a=aggregateMatches([{id:'1',outcome:'win',finished_at:1},{id:'2',outcome:'win',finished_at:2},{id:'3',outcome:'draw',finished_at:3}]);assert.equal(a.clearWinRate,2/3);assert.equal(a.currentWinStreak,0);assert.equal(a.bestWinStreak,2);});
test('CSV neutralizes spreadsheet formulas and escapes quotes',()=>{const s=csv([{name:'=CMD()',other:'a,"b"',negative:-2}]);assert.ok(s.includes("'=CMD()"));assert.ok(s.includes('"a,""b"""'));assert.ok(s.includes('-2'));});
