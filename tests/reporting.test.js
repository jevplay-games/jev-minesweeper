import test from 'node:test';import assert from 'node:assert/strict';
import {direct,options,act,ORIGIN,validResponse} from './helpers.js';
import {createSession} from '../server/security.js';import {Store} from '../server/db.js';
import {cleanReason,turnRow,decidedBy,decisionDetail} from '../public/shared/jevlog.js';
const GUILD='123456789012345678',CHANNEL='223456789012345678',OTHER_GUILD='923456789012345678',ANA='323456789012345678',BEN='423456789012345678';
/** The provider as it can really answer: spread-out probabilities, a favourite the game may overrule, and forecasts that differ per square. */
const answer=request=>{const r=validResponse(request),a=r.answers.preferred_action,keys=Object.keys(request.questions.preferred_action.criteria),last=keys.at(-1);
 if(keys.length>1){a.probabilities=Object.fromEntries(keys.map(k=>[k,k===last?1-.01*(keys.length-1):.01]));a.choice=last;a.confidence=.42;}
 let i=0;for(const [id,x] of Object.entries(r.answers))if(x.type==='noul')x.noul=Math.round((.95-.01*(i++%20))*100)/100;
 const first=r.answers[`progress_${keys[0]}`];if(first){first.score=4;first.probabilities={0:0,1:0,2:0,3:0,4:1};}return r;};
const fetchAnswer=async(url,o)=>Response.json(answer(JSON.parse(o.body)));
/** D1 refuses some statements that plain SQLite accepts; hold every query of these tests to D1's documented limits. */
function d1Limits(env){const prepare=env.DB.prepare.bind(env.DB);env.DB.prepare=sql=>{assert.ok((sql.match(/\b(?:UNION|INTERSECT|EXCEPT)\b/g)||[]).length<5,'at most five terms in a compound SELECT');assert.ok(sql.length<100000);const s=prepare(sql),bind=s.bind.bind(s);s.bind=(...a)=>{assert.ok(a.length<=100);return bind(...a);};return s;};}
async function world(over={}){const d=await direct({FETCH:fetchAnswer,...over},{key:true});d1Limits(d.env);return d;}
async function player(d,id,name,context=null){
 const store=new Store(d.env.DB);await store.run('INSERT OR IGNORE INTO users VALUES(?,?,?,?,?)',id,name,null,d.clock.now,d.clock.now);
 const {raw}=await createSession(store,{sessionAbsoluteMs:86400000},id,context?{context:{guildId:context[0],channelId:context[1],expiresAt:d.clock.now+1800000}}:{},d.clock.now),cookie=`jev_session=${raw}`,me=(await d.call('/api/me',{session:{cookie}})).data;
 return {cookie,get:p=>d.call(p,{session:{cookie}}),post:(p,body)=>d.call(p,{body,session:{cookie,csrf:me.csrfToken}})};
}
async function play(d,p,{moves=6,...over}={}){
 const made=await p.post('/api/matches',options(over));assert.equal(made.status,201,JSON.stringify(made.data));const id=made.data.id;await p.post(`/api/matches/${id}/actions`,act({type:'start',cell:40}));await d.idle();
 for(let i=0;i<moves*2;i++){d.clock.advance(500);await p.get(`/api/matches/${id}`);await d.idle();}
 const s=(await p.get(`/api/matches/${id}`)).data;if(s.phase!=='complete')await p.post(`/api/matches/${id}/actions`,act({type:'resign'}));
 for(let i=0;i<60;i++){const x=(await p.get(`/api/matches/${id}`)).data;await d.idle();if(x.eligibility.verification!=='pending')break;}
 return id;
}
const q=(path,o={})=>`/api/reports/${path}?${new URLSearchParams(o)}`;
const jevTurn=async(p,id)=>(await p.get(q('log',{match:id,source:'jev'}))).data.turns[0];

test('My record counts every finished match once and gives each rate its denominator',async()=>{const d=await world();try{
 const g=await d.guest();await play(d,g);await play(d,g,{aiDifficulty:'jev'});const r=await g.get(q('overview'));assert.equal(r.status,200,JSON.stringify(r.data));const o=r.data;
 assert.equal(o.record.matches,2);assert.equal(o.record.completed,o.record.wins+o.record.losses+o.record.draws);assert.equal(o.record.losses,2);assert.equal(o.record.winRate,0);assert.ok(o.record.winRateRange.upper>0);
 assert.deepEqual(o.groups.map(x=>[x.preset,x.difficulty,x.matches]),[['beginner','jev',1],['beginner','normal',1]]);assert.equal(o.days.reduce((s,x)=>s+x.matches,0),2);
 assert.ok(o.jev.decisions>0);assert.equal(o.jev.sources.reduce((s,x)=>s+x.decisions,0),o.jev.decisions);assert.equal(o.jev.matchesRead,2);assert.ok(o.jev.agreement.answers>0);assert.equal(o.jev.latencyMs.count,o.jev.agreement.answers);
 const stored=d.rows("SELECT event_json FROM match_events").map(x=>JSON.parse(x.event_json)).filter(e=>e.actor==='jev');assert.equal(o.jev.decisions,stored.length);assert.equal(o.jev.agreement.answers,stored.filter(e=>e.decision.source==='jev').length);
 const forecasts=stored.filter(e=>e.decision.source==='jev'&&e.decision.selected.evaluatedRisk.source==='model-estimate');assert.equal(o.jev.safetyForecasts.count,forecasts.length);assert.equal(o.jev.safetyForecasts.bands.reduce((s,b)=>s+b.forecasts,0),forecasts.length);
}finally{await d.close();}});
test('the per-move figures stop at their reading limit and say how much they covered',async()=>{const d=await world();try{const g=await d.guest();await play(d,g);await play(d,g);
 d.app.database.raw.prepare('UPDATE matches SET event_count=2000').run();const o=(await g.get(q('overview'))).data;assert.equal(o.record.matches,2,'results always count every match');assert.equal(o.jev.matchesRead,1);assert.ok(o.jev.decisions>0);
}finally{await d.close();}});
test('an empty history is an honest zero with null rates, not an error',async()=>{const d=await world();try{const g=await d.guest();
 const o=(await g.get(q('overview'))).data;assert.equal(o.record.matches,0);assert.equal(o.record.winRate,null);assert.equal(o.clearTimeMs.count,0);assert.equal(o.clearTimeMs.p50,null);assert.equal(o.jev.decisions,0);assert.equal(o.jev.safetyForecasts.brier,null);assert.deepEqual(o.days,[]);
 for(const path of['players','matches','log']){const r=await g.get(q(path));assert.equal(r.status,200,path);assert.equal(r.data.total,0);}
}finally{await d.close();}});
test('filters narrow the record, and unknown values are refused',async()=>{const d=await world();try{const g=await d.guest();await play(d,g);
 assert.equal((await g.get(q('overview',{difficulty:'hard'}))).data.record.matches,0);assert.equal((await g.get(q('overview',{outcome:'loss',opponent:'jev',period:'day'}))).data.record.matches,1);assert.equal((await g.get(q('overview',{opponent:'local'}))).data.record.matches,0);assert.equal((await g.get(q('overview',{mode:'ranked'}))).data.record.matches,0);
 for(const bad of[{difficulty:"x' OR 1=1"},{scope:'everyone'},{period:'decade'},{cursor:'-1'},{player:'nope'}])assert.equal((await g.get(q('overview',bad))).status,422,JSON.stringify(bad));
}finally{await d.close();}});
test('server and channel views need the verified launch, and hold only that server or channel',async()=>{const d=await world();try{
 const ana=await player(d,ANA,'Ana Ranked',[GUILD,CHANNEL]),guest=await d.guest(),id=await play(d,ana);
 d.app.database.raw.prepare('UPDATE matches SET guild_id=?,channel_id=? WHERE id=?').run(GUILD,CHANNEL,id);
 for(const scope of['server','channel'])for(const path of['overview','players','matches'])assert.equal((await guest.get(q(path,{scope}))).status,403,`${scope} ${path}`);
 assert.equal((await ana.get(q('overview',{scope:'server'}))).data.record.matches,1);assert.equal((await ana.get(q('overview',{scope:'channel'}))).data.record.matches,1);
 const elsewhere=await player(d,BEN,'Ben Elsewhere',[OTHER_GUILD,CHANNEL]);for(const scope of['server','channel'])assert.equal((await elsewhere.get(q('overview',{scope}))).data.record.matches,0,'a minute-old answer for one server is never served to another');
 d.clock.advance(1900000);assert.equal((await ana.get(q('overview',{scope:'server'}))).status,403,'an expired launch closes the view');
}finally{await d.close();}});
test('other players are named only from verified ranked results, and never with an id or a trace',async()=>{const d=await world();try{
 const ana=await player(d,ANA,'Ana Ranked'),ben=await player(d,BEN,'Ben Practice'),rankedId=await play(d,ana,{mode:'ranked'}),practiceId=await play(d,ben);
 d.app.database.raw.prepare("UPDATE matches SET eligible=1,verification='verified',eligibility_reasons_json='[]' WHERE id=?").run(rankedId);
 const guest=await d.guest();await play(d,guest);
 const list=(await guest.get(q('players',{scope:'world'}))).data;assert.deepEqual(list.players.map(p=>p.name),['Ana Ranked']);assert.equal(list.players[0].completed,1);assert.deepEqual(list.unnamed,{matches:2,guestMatches:1});assert.equal(list.players[0].you,false);
 const rows=(await guest.get(q('matches',{scope:'world'}))).data;assert.equal(rows.total,1);assert.equal(rows.matches[0].name,'Ana Ranked');assert.equal(rows.matches[0].id,undefined);assert.equal(rows.matches[0].reasons,undefined);
 const world=(await guest.get(q('overview',{scope:'world'}))).data;assert.equal(world.record.matches,3);assert.equal(world.signedInPlayers,2);assert.equal(world.guestSessions,1);
 const one=(await guest.get(q('overview',{scope:'world',player:list.players[0].ref}))).data;assert.equal(one.player.name,'Ana Ranked');assert.equal(one.record.matches,1);
 assert.equal((await guest.get(q('overview',{scope:'world',player:rankedId}))).status,422,'a match id is not a player reference');
 const everything=JSON.stringify([list,rows,world,one]);for(const secret of[ANA,BEN,'Ben Practice',practiceId])assert.ok(!everything.includes(secret),secret);
 assert.ok(!everything.includes(rankedId),'not even the ranked match has its id shown');
 for(const path of[`/api/matches/${rankedId}`,`/api/matches/${rankedId}/replay`,q('log',{match:rankedId}),`/api/reports/log/${rankedId}/2`])assert.equal((await guest.get(path)).status,404,path);
 assert.equal((await guest.post(`/api/reports/log/${rankedId}/2/evidence`,{expectedMove:'reveal_0',reason:'not my match'})).status,404);
}finally{await d.close();}});
test('a player reference is opaque, stable, bound to the scope it came from, and useless when altered',async()=>{const d=await world();try{
 const ana=await player(d,ANA,'Ana Ranked',[GUILD,CHANNEL]),peer=await player(d,BEN,'Ben Peer',[GUILD,'777456789012345678']),guest=await d.guest(),id=await play(d,ana,{mode:'ranked'});
 d.app.database.raw.prepare("UPDATE matches SET eligible=1,verification='verified',eligibility_reasons_json='[]',guild_id=?,channel_id=? WHERE id=?").run(GUILD,CHANNEL,id);
 const refIn=async(p,scope)=>(await p.get(q('players',{scope}))).data.players[0].ref,use=async(p,scope,ref)=>(await p.get(q('overview',{scope,player:ref}))).status;
 const refs={world:await refIn(guest,'world'),server:await refIn(peer,'server'),channel:await refIn(ana,'channel')};assert.equal(new Set(Object.values(refs)).size,3);assert.equal(await refIn(ana,'world'),refs.world);
 for(const scope of Object.keys(refs))for(const from of Object.keys(refs))assert.equal(await use(ana,scope,refs[from]),scope===from?200:404,`${from} reference in ${scope}`);
 for(const path of['matches','overview'])assert.equal((await peer.get(q(path,{scope:'server',player:refs.server}))).data.player.name,'Ana Ranked');
 assert.equal((await peer.get(q('players',{scope:'channel'}))).data.total,0);assert.equal(await use(peer,'channel',refs.channel),404,'another channel of the same server');assert.equal(await use(guest,'server',refs.server),403,'a reference is no substitute for the verified launch');
 const flipped=refs.world.slice(0,30)+(refs.world[30]==='A'?'B':'A')+refs.world.slice(31);assert.equal(await use(guest,'world',flipped),404);assert.equal(await use(guest,'world','A'.repeat(70)),404);assert.equal((await ana.get(q('overview',{player:refs.world}))).status,422,'my own record takes no player');
 for(const ref of Object.values(refs)){const bytes=Buffer.from(ref,'base64url').toString('latin1');for(const secret of[ANA,GUILD,CHANNEL,id])assert.ok(!ref.includes(secret)&&!bytes.includes(secret));}
}finally{await d.close();}});
test('no shared report holds an id of a match, player, session, server or channel, whoever asks',async()=>{const d=await world();try{
 const ana=await player(d,ANA,'Ana Ranked',[GUILD,CHANNEL]),ben=await player(d,BEN,'Ben Peer',[GUILD,CHANNEL]),guest=await d.guest(),mine=[await play(d,ana,{mode:'ranked'})],others=[await play(d,ben,{mode:'ranked'}),await play(d,guest)];
 d.app.database.raw.prepare('UPDATE matches SET guild_id=?,channel_id=?').run(GUILD,CHANNEL);d.app.database.raw.prepare("UPDATE matches SET eligible=1,verification='verified' WHERE user_id IS NOT NULL").run();
 const secret=[ANA,BEN,GUILD,CHANNEL,...others,...d.rows('SELECT owner_key AS k FROM matches').map(r=>r.k),...d.rows('SELECT token_hash AS k FROM sessions').map(r=>r.k),...d.rows('SELECT creation_request_id AS k FROM matches').map(r=>r.k),...d.rows('SELECT competition_key AS k FROM matches').map(r=>r.k)];
 for(const scope of['world','server','channel'])for(const path of['overview','players','matches']){const r=await ana.get(q(path,{scope}));assert.equal(r.status,200);const body=JSON.stringify(r.data);for(const s of secret)assert.ok(!body.includes(s),`${scope} ${path} holds ${s}`);
  assert.equal(body.includes(mine[0]),path==='matches','only the caller’s own match carries its id');}
 for(const scope of['world','server','channel']){const r=await ana.get(`/api/leaderboard?scope=${scope}`);assert.equal(r.status,200);assert.deepEqual(r.data.entries.map(e=>[e.displayName,e.you]).sort(),[['Ana Ranked',true],['Ben Peer',false]]);
  const body=JSON.stringify(r.data.entries);for(const s of[...secret,...mine])assert.ok(!body.includes(s),`${scope} leaderboard holds ${s}`);}
 assert.ok((await(await d.guest()).get('/api/leaderboard?scope=world')).data.entries.every(e=>e.you===false),'a guest is nobody on the board');
}finally{await d.close();}});
test('the log is closed during a match and after the journal is removed',async()=>{const d=await world();try{const g=await d.guest(),{data:s}=await g.post('/api/matches',options());await g.post(`/api/matches/${s.id}/actions`,act({type:'start',cell:40}));await d.idle();d.clock.advance(1000);await g.get(`/api/matches/${s.id}`);
 for(const path of[q('log',{match:s.id}),`/api/reports/log/${s.id}/2`]){const r=await g.get(path);assert.equal(r.status,409);assert.equal(r.data.error.code,'log_available_after_match');}assert.equal((await g.get(q('log'))).data.total,0);
 await g.post(`/api/matches/${s.id}/actions`,act({type:'resign'}));assert.ok((await g.get(q('log',{match:s.id}))).data.total>0);
 d.app.database.raw.prepare('UPDATE matches SET events_pruned_at=1 WHERE id=?').run(s.id);assert.equal((await g.get(q('log',{match:s.id}))).status,410);assert.equal((await g.get(q('overview'))).data.coverage.journalsRemoved,1);assert.equal((await g.get(q('matches'))).data.matches[0].logKept,false);
}finally{await d.close();}});
test('a turn shows the exact position, candidates, questions and answers, and why the game overruled Jev',async()=>{const d=await world();try{const g=await d.guest(),id=await play(d,g,{moves:12,aiDifficulty:'normal'});
 const list=(await g.get(q('log',{match:id}))).data;assert.deepEqual(list.turns.map(t=>t.turn),list.turns.map((_,i)=>i+1));
 for(const t of list.turns){const r=await g.get(`/api/reports/log/${id}/${t.seq}`);assert.equal(r.status,200);const x=r.data,event=JSON.parse(d.sql('SELECT event_json FROM match_events WHERE match_id=? AND seq=?',id,t.seq).event_json);
  assert.equal(x.turn,t.turn);assert.equal(x.position.verified,true);assert.equal(x.position.hash,event.decision.observationHash);assert.equal(x.position.rows.length,9);assert.ok(!x.position.rows.join('').includes('*'));assert.deepEqual(x.candidates.map(c=>c.move.id),event.decision.candidates.map(c=>c.id));assert.equal(x.actual.id,event.decision.selected.id);assert.equal(x.overridden,t.overridden);assert.equal(x.mineHit,x.after.result==='mine_hit');
  if(x.isJev){assert.equal(x.proposal.id,event.decision.response.answers.preferred_action.choice);assert.equal(x.confidence,.42);assert.ok(x.questions.some(y=>y.id==='preferred_action'));assert.equal(x.attemptLog.length,1);assert.equal(x.attemptLog[0].status,200);if(x.overridden)assert.ok(x.override.code!=='unknown');assert.equal(x.flag.allowed,true);}
  else{assert.equal(x.proposal,null);assert.equal(x.confidence,null);assert.equal(x.answers,null);assert.equal(x.questions,null);assert.ok(x.candidates.every(c=>c.jev===null));assert.equal(x.flag.allowed,false);}
  assert.deepEqual(x.missing,[]);assert.match(x.reasoning,/No reasoning/);}
 assert.ok(list.turns.some(t=>t.overridden),'the fixture makes the game overrule Jev at least once');
 const over=(await g.get(q('log',{match:id,issue:'override'}))).data;assert.equal(over.total,list.turns.filter(t=>t.overridden).length);assert.ok(over.turns.every(t=>t.overridden));
}finally{await d.close();}});
test('a Jagged file is made only about a real Jev answer, a legal better move and a reason',async()=>{const d=await world();try{const g=await d.guest(),id=await play(d,g,{moves:12}),t=await jevTurn(g,id),url=`/api/reports/log/${id}/${t.seq}/evidence`,detail=(await g.get(`/api/reports/log/${id}/${t.seq}`)).data,better=detail.legalMoves.find(m=>m.id!==t.proposal.id&&m.type==='reveal').id;
 const before=d.sql('SELECT (SELECT count(*) FROM audit_events)+(SELECT count(*) FROM match_events) AS n').n,ok=await g.post(url,{expectedMove:better,reason:'The corner is already proven safe.'});assert.equal(ok.status,200,JSON.stringify(ok.data));
 assert.equal(ok.data.label,'Jagged');assert.equal(ok.data.report.expectedMove.id,better);assert.equal(ok.data.jevAnswer.choice.id,t.proposal.id);assert.equal(ok.data.position.matchesRecord,true);assert.ok(ok.data.asked.questions.length);assert.equal(d.sql('SELECT (SELECT count(*) FROM audit_events)+(SELECT count(*) FROM match_events) AS n').n,before,'making a file stores nothing');
 const code=async body=>{const r=await g.post(url,body);return [r.status,r.data.error?.code];};
 assert.deepEqual(await code({expectedMove:t.proposal.id,reason:'the same move'}),[422,'expected_move_is_jev_choice']);assert.deepEqual(await code({expectedMove:'reveal_40',reason:'already open'}),[422,'expected_move_not_legal']);assert.deepEqual(await code({expectedMove:better,reason:'  '}),[422,'reason_required']);assert.deepEqual(await code({expectedMove:better,reason:'fine reason',note:'x'}),[422,'unexpected_field']);assert.deepEqual(await code({expectedMove:better,reason:'fine reason',about:'constructor'}),[422,'invalid_subject']);
 assert.equal((await d.call(url,{body:{expectedMove:better,reason:'no csrf token'},session:{cookie:g.cookie,csrf:'wrong'}})).status,403);
 const local=(await g.get(q('log',{match:id,source:'forced'}))).data.turns[0];if(local){const r=await g.post(`/api/reports/log/${id}/${local.seq}/evidence`,{expectedMove:better,reason:'blame Jev anyway'});assert.deepEqual([r.status,r.data.error.code],[409,'not_reportable']);}
}finally{await d.close();}});
test('local and fallback moves are never reported as Jev’s',async()=>{const d=await world({FETCH:async()=>new Response('down',{status:503})});try{const g=await d.guest(),id=await play(d,g,{moves:4}),turns=(await g.get(q('log',{match:id}))).data.turns;assert.ok(turns.length);assert.ok(turns.every(t=>!t.isJev&&t.proposal===null&&t.confidence===null));
 const t=turns.find(x=>x.source==='fallback');assert.equal(t.errorCode,'http_503');const x=(await g.get(`/api/reports/log/${id}/${t.seq}`)).data;assert.equal(x.flag.allowed,false);assert.ok(x.attemptLog.every(a=>a.errorCode==='http_503'));assert.equal((await g.get(q('log',{match:id,issue:'error'}))).data.total,turns.filter(y=>y.source==='fallback').length);
 assert.equal((await g.post(`/api/reports/log/${id}/${t.seq}/evidence`,{expectedMove:'reveal_0',reason:'blame Jev anyway'})).status,409);
}finally{await d.close();}});
test('nothing private reaches the detail or the Jagged file, even from a record stuffed with it',async()=>{const d=await world();try{
 const ana=await player(d,ANA,'Ana Ranked',[GUILD,CHANNEL]),id=await play(d,ana,{moves:12});d.app.database.raw.prepare('UPDATE matches SET guild_id=?,channel_id=? WHERE id=?').run(GUILD,CHANNEL,id);
 const t=await jevTurn(ana,id),row=d.sql('SELECT event_json FROM match_events WHERE match_id=? AND seq=?',id,t.seq),e=JSON.parse(row.event_json),state=JSON.parse(d.sql('SELECT private_state_json FROM matches WHERE id=?',id).private_state_json);
 const SECRET='sk-live-SECRET-000111222333',plant={apiKey:SECRET,authorization:`Bearer ${SECRET}`,discordId:ANA,guild:GUILD,note:'PRIVATE-NOTE',mines:state.boards.jev.mines,seed:state.seeds.jev};
 Object.assign(e,plant,{userId:ANA});Object.assign(e.decision,plant,{errorCode:'PRIVATE-NOTE leaked',raw:plant,headers:plant});Object.assign(e.decision.response,plant,{id:'PRIVATE-NOTE',reasoning:'PRIVATE-NOTE'});Object.assign(e.decision.response.answers.preferred_action,plant,{explanation:'PRIVATE-NOTE'});
 for(const c of e.decision.candidates)Object.assign(c,plant,{evidence:[...c.evidence,'PRIVATE-NOTE',SECRET]});for(const a of e.decision.attempts)Object.assign(a,plant,{errorCode:SECRET,requestId:'PRIVATE-NOTE',body:plant});Object.assign(e.decision.solver,plant,{cutoffReason:'PRIVATE-NOTE'});
 d.app.database.raw.prepare('UPDATE match_events SET event_json=? WHERE match_id=? AND seq=?').run(JSON.stringify(e),id,t.seq);
 const x=(await ana.get(`/api/reports/log/${id}/${t.seq}`)).data,better=x.legalMoves.find(m=>m.id!==t.proposal.id&&m.type==='reveal').id,file=await ana.post(`/api/reports/log/${id}/${t.seq}/evidence`,{expectedMove:better,reason:`Ana Ranked (${ANA}, ana@example.com, <@${ANA}>) says see https://example.com/x?k=1 with ${SECRET}, match ${id}: the corner was safer.`});
 assert.equal(file.status,200,JSON.stringify(file.data));assert.match(file.data.report.reason,/the corner was safer\.$/);assert.ok(file.data.report.removedFromReason>=6,file.data.report.reason);
 for(const [name,doc] of[['detail',x],['file',file.data]]){const text=JSON.stringify(doc);for(const secret of[SECRET,'SECRET','PRIVATE-NOTE',ANA,GUILD,CHANNEL,'ana@example.com','example.com',id,state.seeds.jev,state.seeds.human,state.commitments.jev,'test-only-not-a-real-key','Bearer'])assert.ok(!text.includes(secret),`${name}: ${secret}`);
  assert.ok(!/"(?:mines|seed|seeds|adjacent|matchId|userId|guild|discordId|owner)"/.test(text),name);}
 assert.ok(!JSON.stringify(file.data).includes('Ana Ranked'));
 // Nothing says what is under a covered square: every covered square of the position is only ever '#', and mines are not named anywhere.
 const cells=file.data.position.rows.join(' ').split(' ');assert.equal(cells.length,81);assert.ok(cells.every(c=>/^[#F0-8]$/.test(c)));
}finally{await d.close();}});
test('records from before a field existed stay readable and say what is missing',async()=>{const d=await world();try{const g=await d.guest(),id=await play(d,g,{moves:12}),t=await jevTurn(g,id),e=JSON.parse(d.sql('SELECT event_json FROM match_events WHERE match_id=? AND seq=?',id,t.seq).event_json);
 const keep=v=>d.app.database.raw.prepare('UPDATE match_events SET event_json=? WHERE match_id=? AND seq=?').run(JSON.stringify(v),id,t.seq),fields=async()=>{const r=await g.get(`/api/reports/log/${id}/${t.seq}`);assert.equal(r.status,200);return r.data;};
 const old=structuredClone(e);old.decision.policyVersion='ms-policy-0.9.0';keep(old);let x=await fields();assert.ok(x.missing.some(m=>m.field==='questions'));assert.equal(x.questions,null);assert.equal(x.confidence,.42);
 const bare=structuredClone(e);bare.decision={selected:e.decision.selected};keep(bare);x=await fields();assert.equal(x.source,'unknown');assert.equal(x.position,null);assert.deepEqual(x.missing.map(m=>m.field).sort(),['attempts','candidates','latency','position','source']);assert.equal(x.flag.allowed,false);
 for(const path of['overview','log'])assert.equal((await g.get(q(path))).status,200,path);
}finally{await d.close();}});
test('the wording helpers keep Jev, forced and local moves apart and clean a reason without eating it',()=>{
 assert.equal(decidedBy('jev').jev,true);for(const args of[['forced'],['local'],['local',true,'timeout'],['local',true,'provider_budget'],[undefined],['constructor']])assert.equal(decidedBy(...args).jev,false,String(args));
 assert.equal(turnRow({source:'local',choice:'reveal_1',confidence:.9,actionId:'reveal_1'},9).proposal,null);assert.equal(turnRow({source:'jev',choice:'reveal_2',actionId:'reveal_1',confidence:7},9).confidence,null);
 assert.deepEqual(cleanReason('Row 5, column 3 was a 1 in 8 risk; 12% lower.'),{text:'Row 5, column 3 was a 1 in 8 risk; 12% lower.',removed:0});assert.equal(cleanReason('a\u202Eb\u0000c').text,'a b c');assert.equal(cleanReason('x'.repeat(31)+' y').text.length,33);assert.equal(cleanReason('ok '.repeat(400)).text.length<=500,true);
});
test('a report about a record with no board still answers',async()=>{const x=await decisionDetail({event:{seq:2,atMs:1000,payload:{action:{type:'reveal',cell:1}},decision:{source:'jev'}},board:null,config:{width:9,height:9}});assert.equal(x.flag.allowed,false);assert.ok(x.missing.length>=4);});
