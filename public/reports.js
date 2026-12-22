/**
 * The Reports view: record, players, matches, and the per-turn Jev log with its Jagged evidence file. It only reads /api/reports/* and draws
 * what comes back; who may see what is decided by the server. The board, its match and its polling belong to game.js and carry on untouched.
 */
import {moveText,SUBJECTS,REASON_MAX} from '/shared/jevlog.js';
const $=id=>document.getElementById(id);
export const el=(tag,cls,...children)=>{const n=document.createElement(tag);if(cls)n.className=cls;n.append(...children.filter(c=>c!==null&&c!==undefined).map(c=>c instanceof Node?c:String(c)));return n;};
const num=(v,digits=0)=>typeof v==='number'&&Number.isFinite(v)?v.toLocaleString(undefined,{maximumFractionDigits:digits}):'—';
const pct=(v,digits=0)=>typeof v==='number'&&Number.isFinite(v)?`${num(v*100,digits)}%`:'—';
const ms=v=>typeof v!=='number'||!Number.isFinite(v)?'—':v<1000?`${num(v)} ms`:`${num(v/1000,1)} s`;
const day=v=>v?new Date(v).toLocaleDateString():'—',when=v=>v?new Date(v).toLocaleString():'—',words=v=>v?String(v).replaceAll('_',' '):'—';
const LEVEL={easy:'Easy',normal:'Normal',hard:'Hard',jev:'Jev'},BOARD={beginner:'Beginner',intermediate:'Intermediate',expert:'Expert'},RESULT={win:'You won',loss:'You lost',draw:'Draw',void:'Voided'},THEIRS={win:'Won',loss:'Lost',draw:'Draw',void:'Voided'};
const WHO={jev:'Jev',forced:'Forced · only one move',local:'Local solver',fallback:'Local solver after a failed Jev call',unknown:'Not recorded'},RIVAL={jev:'Jev',local:'Local solver',fallback:'Jev, then local solver'};
const ENDING={human_cleared_first:'player cleared first',jev_cleared_first:'opponent cleared first'};
const RISK={proof:'solver proof',exact:'exact count','model-estimate':'Jev forecast',heuristic:'rough estimate',unknown:'not recorded'};
export function table(headers,rows,empty='Nothing recorded for this selection yet.'){
  if(!rows.length)return el('p','empty-state jv-empty',empty);
  const head=el('tr',null,...headers.map(h=>{const th=el('th',null,h);th.setAttribute('scope','col');return th;})),t=el('table',null,el('thead',null,head),el('tbody',null,...rows.map(r=>el('tr',null,...r.map(c=>el('td',null,c??'—'))))));
  const box=el('div','table-scroll',t);box.tabIndex=0;box.setAttribute('role','region');box.setAttribute('aria-label',headers.join(', '));return box;
}
const cards=items=>el('div','stat-grid',...items.map(([label,value,note])=>el('div','stat',el('span',null,label),el('strong',null,value),note?el('small',null,note):null)));
const section=(title,note,...children)=>el('section','report-block',el('h3',null,title),note?el('p','muted',note):null,...children);
const button=(label,cls,onclick)=>{const b=el('button',cls,label);b.setAttribute('type','button');b.onclick=onclick;return b;};
const range=r=>r.winRateRange?.lower===null||!r.winRateRange?'':`likely ${pct(r.winRateRange.lower)}–${pct(r.winRateRange.upper)}`;
const versus=(text,r)=>`${text} of ${num(r)}`;
const svg=(tag,attrs,...children)=>{const n=document.createElementNS('http://www.w3.org/2000/svg',tag);for(const[k,v]of Object.entries(attrs))n.setAttribute(k,String(v));n.append(...children);return n;};
/** Results per day as stacked bars. Colour is backed by the order of the stack, the legend, a title on each day and the table under it. */
function trend(days){
  const W=640,H=190,left=30,bottom=26,top=8,max=Math.max(1,...days.map(d=>d.completed)),slot=(W-left-6)/days.length,width=Math.max(3,Math.min(26,slot-4)),y=v=>(H-bottom-top)*v/max;
  const chart=svg('svg',{viewBox:`0 0 ${W} ${H}`,role:'img','aria-label':`Finished matches per day, ${days[0].date} to ${days.at(-1).date}. The table below has every value.`,class:'trend'});
  for(const v of [...new Set([0,Math.round(max/2),max])]){const line=H-bottom-y(v);chart.append(svg('line',{x1:left,x2:W-4,y1:line,y2:line,class:'trend-grid'}),svg('text',{x:left-6,y:line+4,'text-anchor':'end',class:'trend-text'},String(v)));}
  days.forEach((d,i)=>{const g=svg('g',{},svg('title',{},`${d.date}: ${d.wins} won, ${d.draws} drawn, ${d.losses} lost`)),x=left+slot*i+(slot-width)/2;let base=H-bottom;
    g.append(svg('rect',{x:left+slot*i,y:top,width:slot,height:H-bottom-top,class:'trend-hit'}));
    for(const[key,cls]of[['wins','is-win'],['draws','is-draw'],['losses','is-loss']])if(d[key]){const h=y(d[key]);g.append(svg('rect',{x,y:base-h,width,height:Math.max(1,h-2),class:`trend-bar ${cls}`}));base-=h;}
    if(i===0||i===days.length-1||days.length>8&&i===Math.floor(days.length/2))g.append(svg('text',{x:x+width/2,y:H-8,'text-anchor':i===0?'start':i===days.length-1?'end':'middle',class:'trend-text'},d.date.slice(5)));
    chart.append(g);});
  return el('div','trend-box',chart,el('div','trend-legend',el('span','is-win','Won'),el('span','is-draw','Drawn'),el('span','is-loss','Lost')));
}
const recordRow=r=>[num(r.completed),`${r.wins} / ${r.losses} / ${r.draws}`,`${pct(r.winRate)}${r.completed?` (${range(r)})`:''}`,versus(num(r.clears),r.completed),ms(r.bestClearMs),ms(r.meanClearMs)];
function drawOverview(box,o){
  const r=o.record,j=o.jev,b=o.boards,mine=o.scope==='me';
  if(!r.matches){box.replaceChildren(el('p','empty-state jv-empty',mine?'No finished matches fit these filters yet. Your match appears here as soon as it ends.':'No finished matches fit these filters yet.'));return;}
  const jevRow=j.sources.find(s=>s.source==='jev'),people=mine?null:`${num(o.signedInPlayers)} signed-in players and ${num(o.guestSessions)} guest sessions`;
  box.replaceChildren(...[o.player?el('p','integrity-note',`Verified ranked results of ${o.player.name}. `,button('Show everyone','jv-link-btn',()=>state.onPlayer(null))):null,
    cards([['Finished matches',num(r.matches),r.voided?`${num(r.voided)} voided, left out of rates`:people],['Won / lost / drawn',`${r.wins} / ${r.losses} / ${r.draws}`,`${num(r.completed)} matches count`],['Win rate',pct(r.winRate),r.completed?`${versus(num(r.wins),r.completed)} · ${range(r)}`:'No counted match'],['Boards cleared',num(r.clears),`${pct(r.clearRate)} of ${num(r.completed)}`],['Best clear',ms(r.bestClearMs),`${num(o.clearTimeMs.count)} clear times`],['Median clear',ms(o.clearTimeMs.p50),o.clearTimeMs.count?`90% within ${ms(o.clearTimeMs.p90)}`:'No clear yet']]),
    people&&r.voided?el('p','muted',people):null,
    section('Results by day',`UTC days with at least one finished match, up to the latest 60. ${day(o.firstAt)} to ${day(o.lastAt)}.`,trend(o.days),el('details',null,el('summary',null,'Results by day as a table'),table(['Day','Counted','W / L / D','Win rate','Cleared','Best clear','Average clear'],[...o.days].reverse().map(d=>[d.date,...recordRow(d)])))),
    section('By board and opponent',null,table(['Board','Opponent level','Counted','W / L / D','Win rate','Cleared','Best clear','Average clear'],o.groups.map(g=>[BOARD[g.preset]??g.preset,LEVEL[g.difficulty]??g.difficulty,...recordRow(g)]))),
    section('How the boards went',`${num(b.matches)} matches with a recorded result. A mine ends that board, not the race.`,table(['Measure',mine?'You':'Players','Opponent'],[['Average share of safe squares opened',pct(b.humanCompletion,1),pct(b.jevCompletion,1)],['Boards cleared',versus(num(b.humanCleared),b.matches),versus(num(b.jevCleared),b.matches)],['Boards ended by a mine',versus(num(b.humanMineHits),b.matches),versus(num(b.jevMineHits),b.matches)],['Average clear time',ms(r.meanClearMs),ms(b.meanJevClearMs)]]),el('p','muted',`Average match length ${ms(b.meanLengthMs)}.`)),
    el('div','report-columns',section('How matches ended',null,table(['Result','Reason','Matches'],o.endings.map(e=>[(mine?RESULT:THEIRS)[e.outcome]??e.outcome,ENDING[e.reason]??words(e.reason),num(e.matches)]))),section('Why matches were not ranked','A match can have several reasons.',table(['Reason','Matches'],o.notRanked.map(e=>[words(e.reason),num(e.matches)]),'Every match here was ranked.'))),
    el('h2','report-heading','Opponent decisions'),el('p','muted',`Read from the move records of the latest ${num(j.matchesRead)} finished matches in this selection. Older ones are left out of this part to keep the game fast. ${o.coverage.journalsRemoved?`${num(o.coverage.journalsRemoved)} older matches keep their result, but their move record was removed after ${num(o.coverage.retentionDays)} days.`:''}`),
    ...(j.decisions?[cards([['Moves by Jev',num(jevRow?.decisions??0),`of ${num(j.decisions)} opponent moves`],['Jev’s choice was played',pct(j.agreement.rate),versus(num(j.agreement.played),j.agreement.answers)+' answers'],['Median decision time',ms(j.latencyMs.p50),j.latencyMs.count?`95% within ${ms(j.latencyMs.p95)} · ${num(j.latencyMs.count)} moves`:'No Jev move'],['Median confidence',pct(j.confidence.p50),`${num(j.confidence.count)} answers · not accuracy`],['Calls and retries',`${num(j.attempts)} / ${num(j.retries)}`,`${num(j.errors.reduce((s,e)=>s+e.decisions,0))} moves had an error`],['Tokens in / out',`${num(j.inputTokens)} / ${num(j.outputTokens)}`,'Reported by the model service']]),
      section('Who decided each move','Forced and local moves are the game’s own. They say nothing about Jev.',table(['Decided by','Moves','Squares opened','Mines hit','Mine rate','Average time'],j.sources.map(s=>[WHO[s.source]??s.source,num(s.decisions),num(s.reveals),num(s.mineHits),s.reveals?pct(s.mineHits/s.reveals,1):'—',ms(s.meanLatencyMs)]))),
      section('Were Jev’s safety forecasts right?',j.safetyForecasts.count?`${num(j.safetyForecasts.count)} squares were played on a Jev forecast. Brier score ${num(j.safetyForecasts.brier,3)} (0 is perfect, 0.25 is a coin toss). Small groups swing a lot.`:'No square in this selection was played on a Jev safety forecast.',j.safetyForecasts.count?table(['Jev said safe','Squares','Average forecast','Actually safe','Observed'],j.safetyForecasts.bands.map(x=>[`${pct(x.from)}–${pct(x.to)}`,num(x.forecasts),pct(x.meanForecast,1),num(x.safe),pct(x.observedSafe,1)])):null),
      section('Jev’s confidence in its choice','Confidence is how concentrated the answer was. It is not the chance that the move was right.',table(['Confidence','Answers','Choice played','Squares opened','Mines hit'],j.confidenceBands.map(x=>[`${pct(x.from)}–${pct(x.to)}`,num(x.answers),versus(num(x.played),x.answers),num(x.reveals),num(x.mineHits)]),'No Jev confidence was recorded.')),
      el('div','report-columns',section('Risk behind opened squares',null,table(['Risk came from','Squares','Mines hit'],j.riskSources.map(s=>[RISK[s.source]??s.source,num(s.reveals),num(s.mineHits)]))),section('Errors and fallbacks',null,table(['Recorded error','Moves'],j.errors.map(e=>[words(e.code),num(e.decisions)]),'No errors were recorded.'))),
      section('Decisions by opponent level',null,table(['Level','Moves','By Jev','Fallbacks','Mines hit','Average Jev time','Average confidence'],j.byDifficulty.map(x=>[LEVEL[x.difficulty]??x.difficulty,num(x.decisions),num(x.jevDecisions),num(x.fallbacks),num(x.mineHits),ms(x.meanLatencyMs),pct(x.meanConfidence)]))),
      el('details',null,el('summary',null,'Decisions by day'),table(['Day','Moves','By Jev','Average Jev time','Average confidence','Fallbacks'],[...j.byDay].reverse().map(x=>[x.date,num(x.decisions),num(x.jevDecisions),ms(x.meanLatencyMs),pct(x.meanConfidence),num(x.fallbacks)])))]
      :[el('p','empty-state jv-empty','No move records are left for this selection.')])].filter(Boolean));
}
const state={filters:{scope:'me',period:'all',preset:'all',difficulty:'all',opponent:'all',mode:'all',outcome:'all'},player:null,tab:'overview',match:null,cursor:{},log:{source:'all',issue:'all'},sort:'newest',turn:null,onPlayer:()=>{}};
export function createReports({request,download,renderBoard,openMatch,switchTab,identity,ready,onRefused}){
  let run=0;
  const params=(extra={})=>{const p={...state.filters,...extra};if(state.player&&p.scope!=='me')p.player=state.player;return new URLSearchParams(Object.entries(p).filter(([,v])=>v&&v!=='all'));};
  const LOADERS={overview:['overviewContent',()=>`/api/reports/overview?${params()}`,drawOverview],players:['playersContent',()=>`/api/reports/players?${params({cursor:state.cursor.players})}`,drawPlayers],history:['historyTable',()=>`/api/reports/matches?${params({sort:state.sort,cursor:state.cursor.history})}`,drawMatches],log:['logTable',()=>`/api/reports/log?${params({scope:'me',match:state.match,...state.log,cursor:state.cursor.log})}`,drawLog]};
  /** Empties every panel that shows the chosen scope, open or not, and drops answers still on their way. Rows of one server never wait behind another view. */
  function clear(){run++;for(const id of['overviewContent','playersContent','historyTable']){$(id).replaceChildren();$(id).setAttribute('aria-busy','false');}}
  /** Draws one tab from the server. A slower, older answer never overwrites a newer one. */
  async function load(tab=state.tab){
    const loader=LOADERS[tab];if(!loader)return;const box=$(loader[0]);if(state.filters.scope!=='me'&&tab!=='log')clear();const mine=++run;box.setAttribute('aria-busy','true');if(!box.childNodes.length)box.replaceChildren(el('p','muted','Loading…'));
    try{await ready();const data=await request(loader[1]());if(mine===run)loader[2](box,data);}
    catch(e){if(mine===run){if([401,403].includes(e.status)){clear();onRefused();}box.replaceChildren(el('p','empty-state jv-empty',problem(e)),button('Try again','button small',()=>load(tab)));}}
    finally{box.setAttribute('aria-busy','false');}
  }
  function problem(e){
    if(e.code==='community_launch_required')return 'This view needs a verified Discord launch. Run /jev play in the channel, open its private link and sign in with the same account. The link counts for 30 minutes.';
    if(e.code==='network_error'||e.status>=500)return 'Reports come from the server, and it can’t be reached right now. Your game is not affected.';return e.message;
  }
  const pager=(tab,data)=>{const from=Number(state.cursor[tab]||0);return from||data.nextCursor?el('div','export-bar',from?button('First page','button small',()=>{state.cursor[tab]=null;load(tab);}):null,data.nextCursor?button('Next page','button small',()=>{state.cursor[tab]=data.nextCursor;load(tab);}):null):null;};
  const put=(box,...nodes)=>box.replaceChildren(...nodes.filter(Boolean));
  function drawPlayers(box,d){
    put(box,el('p','muted',d.scope==='me'?'Your own verified ranked results. Choose World or a Discord view to compare players.':'Players are named from verified ranked results only, as on the leaderboards.'),
      table(['Player','Counted','W / L / D','Win rate','Cleared','Best clear','Average clear','Days played','Last played',''],d.players.map(p=>[p.you?`${p.name} (you)`:p.name,...recordRow(p),num(p.daysPlayed),day(p.lastAt),d.scope==='me'?'':(()=>{const b=button('View record','jv-link-btn',()=>choosePlayer(p.ref));b.setAttribute('aria-label',`View the record of ${p.name}`);return b;})()]),'No verified ranked results fit these filters yet.'),
      el('p','muted',`${num(d.total)} named. ${num(d.unnamed.matches)} other finished matches (${num(d.unnamed.guestMatches)} by guests) count in the overview without a name.`),pager('players',d));
  }
  function choosePlayer(ref){state.player=ref;state.cursor={};clear();switchTab('overview');}
  state.onPlayer=choosePlayer;
  function drawMatches(box,d){
    const mine=d.scope==='me';
    put(box,mine?null:el('p','muted',d.player?`Verified ranked matches of ${d.player.name}.`:'Verified ranked matches. Only their own player can open a match or its Jev log.'),
      table([...(mine?[]:['Player']),'Finished','Board','Level',...(mine?['Opponent']:[]),'Result','How it ended','Clear time','Squares you / opponent',mine?'Eligibility':'','Open'],d.matches.map(m=>[...(mine?[]:[m.yours?`${m.name} (you)`:m.name]),when(m.finishedAt),BOARD[m.preset]??m.preset,LEVEL[m.difficulty]??m.difficulty,...(mine?[RIVAL[m.opponent]]:[]),(mine?RESULT:THEIRS)[m.outcome]??m.outcome,ENDING[m.reason]??words(m.reason),ms(m.clearMs),`${num(m.safeSquares)} / ${num(m.jevSafeSquares)}`,mine?m.ranked?'Ranked':`Unofficial: ${m.reasons.map(words).join(', ')||'practice'}`:'',
        m.id?el('span','row-actions',labelled('Report',`Open the report of the match finished ${when(m.finishedAt)}`,()=>openMatch(m.id)),m.logKept?labelled('Jev log',`Open the Jev log of the match finished ${when(m.finishedAt)}`,()=>showLog(m.id)):el('span','muted','Log removed')):el('span','muted','Private')]),'No finished matches fit these filters yet.'),
      el('p','muted',`${num(d.total)} matches.`),pager('history',d));
  }
  const labelled=(text,label,fn)=>{const b=button(text,'jv-link-btn',fn);b.setAttribute('aria-label',label);return b;};
  function showLog(match=null){state.match=match;state.cursor.log=null;state.log={source:'all',issue:'all'};$('logSource').value='all';$('logIssue').value='all';closeTurn();switchTab('log');}
  function closeTurn(){state.turn=null;$('logDetail').hidden=true;$('logDetail').replaceChildren();}
  function drawLog(box,d){
    put(box,el('p','muted',d.match?'One match, every opponent move in order. ':`Opponent moves of your latest finished matches that fit the filters, up to ${num(d.matchLimit)}. Open an older one from Matches. `,d.match?button('Show recent matches','jv-link-btn',()=>showLog(null)):null),
      table([...(d.match?[]:['Match']),'Move','Time','Decided by','Jev chose','Played','Confidence','Mine risk','Decision time','Calls','Result',''],d.turns.map(t=>[...(d.match?[]:[when(t.finishedAt)]),num(t.turn),ms(t.atMs),WHO[t.source],t.isJev?moveText(t.proposal):'Not asked',el('span',null,moveText(t.actual),t.overridden?el('b','row-tag','overruled'):null),pct(t.confidence),`${pct(t.risk)} · ${RISK[t.riskSource??'unknown']}`,ms(t.latencyMs),t.attempts?`${num(t.attempts)}${t.errorCode?` · ${words(t.errorCode)}`:''}`:t.errorCode?words(t.errorCode):'0',t.mineHit?el('b','row-tag is-bad','mine'):'safe',labelled('Inspect',`Inspect opponent move ${t.turn}`,()=>openTurn(t.match,t.seq))]),state.log.issue!=='all'||state.log.source!=='all'?'No opponent move fits these filters.':'No finished match with a move record yet. Offline practice is not recorded on the server.'),
      el('p','muted',`${num(d.total)} moves.`),pager('log',d));
  }
  async function openTurn(match,seq){
    const box=$('logDetail'),key=`${match}/${seq}`;state.turn=key;box.hidden=false;put(box,el('p','muted','Loading the decision…'));
    try{const t=await request(`/api/reports/log/${key}`);if(state.turn!==key)return;drawTurn(box,t,key);$('turnTitle').focus();box.scrollIntoView({block:'start'});}catch(e){if(state.turn===key)put(box,el('p','empty-state jv-empty',problem(e)));}
  }
  const facts=rows=>el('dl','fact-list',...rows.map(([k,v])=>el('div',null,el('dt',null,k),el('dd',null,v??'—'))));
  function position(p,rows,marks,label){
    const board=el('div','board readonly log-board');board.setAttribute('role','grid');board.setAttribute('aria-label',label);const cells=rows.join(' ').split(' ').map(x=>({'#':-1,F:-2,'*':-3})[x]??Number(x));renderBoard(board,{width:p.width,height:p.height,cells,status:'active'},false);
    for(const[move,cls,text]of marks)if(move){const c=board.querySelector(`[data-cell="${move.cell}"]`);c.classList.add(cls);c.setAttribute('aria-label',`${c.getAttribute('aria-label')} ${text}.`);c.title=text;}
    return el('div','board-scroll',board);
  }
  function drawTurn(box,t,key){
    const p=t.position,title=el('h3',null,`Move ${num(t.turn)} · ${ms(t.atMs)} into the match`);title.id='turnTitle';title.tabIndex=-1;
    const board=p?position(p,p.rows,[[t.proposal,'is-proposed','Jev’s choice'],[t.actual,'is-played','Played']],'Opponent board before this move'):null;
    put(box,el('div','section-heading',title,button('Close','button small',closeTurn)),el('p','decided',el('b',null,`${WHO[t.source]}. `),t.sourceText,t.override?` ${t.override.text}`:t.isJev&&t.agrees?' The game played Jev’s choice.':''),
      t.missing.length?el('div','integrity-note',el('strong',null,'Missing from this record'),el('ul',null,...t.missing.map(m=>el('li',null,m.why)))):null,
      el('div','report-columns',
        el('section',null,el('h4',null,'Board before the move'),board??el('p','muted','The position could not be rebuilt, so it is not shown.'),p?el('p','muted',`Only what the opponent could see. ${num(p.openedSafeSquares)} safe squares open, ${num(p.flags)} flags. The position matches its recorded fingerprint.`):null,p?el('p','mark-legend',t.proposal?el('span','is-proposed','Jev’s choice'):null,el('span','is-played','Played')):null),
        el('section',null,el('h4',null,'Decision'),facts([['Jev chose',t.isJev?moveText(t.proposal):'Jev was not asked'],['Played',moveText(t.actual)],['Confidence',t.isJev?`${pct(t.confidence,1)} · not accuracy`:'No Jev answer'],['Jev’s safety forecast for the played square',t.answers?.playedSafety===null||!t.answers?'None':pct(t.answers.playedSafety,1)],['Mine risk used',`${pct(t.riskUsed,1)} · ${RISK[t.riskUsedSource??'unknown']}`],['Result',t.after?t.after.result==='mine_hit'?'Hit a mine':`Safe · ${num(t.after.safeSquaresOpened)} squares opened`:'Not known'],['Match',t.match?.outcome?`${RESULT[t.match.outcome]} · opponent board ${words(t.match.jevBoard)}`:'—'],['Model',t.model.used??(t.isJev?'Not recorded':'None used')],['Rules / policy version',`${t.model.engineVersion??'—'} / ${t.model.policyVersion??'—'}`],['Level and board',`${LEVEL[t.model.difficulty]??'—'} · ${BOARD[t.model.preset]??'—'}`]]))),
      el('details',null,el('summary',null,`Candidates in the order they were offered (${num(t.candidates.length)} of ${num(t.legalActions)} legal moves)`),table(['#','Move','Evidence','Solver risk','Jev probability','Jev: safe','Jev: progress 0–4','Risk used',''],t.candidates.map(c=>[c.order,moveText(c.move),c.evidence.map(x=>words(x).toLowerCase()).join(', '),c.solverRiskSource==='heuristic'?'unknown to Jev':`${pct(c.solverRisk,1)} · ${RISK[c.solverRiskSource??'unknown']}`,pct(c.jev?.probability,1),pct(c.jev?.safety,1),num(c.jev?.progress,2),pct(c.riskUsed,1),[c.proposed?'Jev’s choice':'',c.played?'played':''].filter(Boolean).join(', ')]),'No candidates were recorded.')),
      t.questions?el('details',null,el('summary',null,`Questions and criteria sent to Jev (${num(t.questions.length)})`),el('p','muted','Rebuilt from the position and checked against the recorded candidates.'),...t.questions.map(q=>el('div','question',el('b',null,`${words(q.id)} · ${q.type}`),el('p',null,q.instructions),q.criteria?el('ul',null,...(Array.isArray(q.criteria)?q.criteria.map((c,i)=>`${i}: ${c}`):Object.entries(q.criteria).map(([k,c])=>`${words(k)}: ${c}`)).map(c=>el('li',null,c))):null))):null,
      el('details',null,el('summary',null,'Timing, calls and errors'),facts([['Decision time',ms(t.timing.decisionMs)],['Solver time',ms(t.solver.timeMs)],['Scheduled / played',`${ms(t.timing.scheduledAtMs)} / ${ms(t.timing.appliedAtMs)}`],['Late by',ms(t.timing.lagMs)],['Request size',t.timing.requestBytes?`${num(t.timing.requestBytes)} bytes`:'—'],['Solver nodes',num(t.solver.nodes)],['Exact count finished',t.solver.exactComplete===null?'—':t.solver.exactComplete?'Yes':`No · ${words(t.solver.cutoffReason)}`]]),table(['Call','HTTP status','Error','Time','Tokens in / out'],t.attemptLog.map(a=>[a.attempt,a.status??'None',a.errorCode?words(a.errorCode):'None',ms(a.latencyMs),`${num(a.inputTokens)} / ${num(a.outputTokens)}`]),'No call was made for this move.')),
      p&&t.after?el('details',null,el('summary',null,'Board after the move'),position(p,t.after.rows,[[t.actual,'is-played','Played']],'Opponent board after this move')):null,
      el('p','muted',t.reasoning),flagForm(t,key,board));
  }
  /** Flag → expected move and reason → review the exact file → download. Nothing is sent from here. */
  function flagForm(t,key,board){
    if(!t.flag.allowed)return el('section','flag-box',el('h4',null,'Report a bad decision'),el('p','muted',t.flag.why));
    const about=el('select'),move=el('select'),reason=el('textarea'),status=el('p','muted'),review=el('div'),form=el('form','flag-form'),offered=new Set(t.candidates.map(c=>c.move.id));
    for(const s of t.flag.subjects){const o=el('option',null,SUBJECTS[s]);o.setAttribute('value',s);about.append(o);}
    const first=el('option',null,'Choose the move you expected');first.setAttribute('value','');move.append(first);
    const fill=(label,list)=>{if(!list.length)return;const g=el('optgroup');g.setAttribute('label',label);for(const m of list){const o=el('option',null,moveText(m));o.setAttribute('value',m.id);g.append(o);}move.append(g);};
    fill('Offered to Jev',t.legalMoves.filter(m=>offered.has(m.id)));fill('Other legal moves',t.legalMoves.filter(m=>!offered.has(m.id)));
    reason.setAttribute('maxlength',REASON_MAX);reason.setAttribute('rows','3');about.id='flagAbout';move.id='flagMove';reason.id='flagReason';status.setAttribute('role','status');status.id='flagStatus';review.id='flagReview';
    board?.addEventListener('click',e=>{const c=e.target.closest('[data-cell]');if(c&&t.legalMoves.some(m=>m.id===`reveal_${c.dataset.cell}`)){move.value=`reveal_${c.dataset.cell}`;status.textContent=`Expected move: ${moveText(t.legalMoves.find(m=>m.id===move.value))}.`;review.replaceChildren();}});
    const submit=button('Review the evidence file','button primary',()=>{});submit.setAttribute('type','submit');
    const stale=()=>review.replaceChildren();for(const x of[about,move])x.onchange=stale;reason.oninput=stale;
    form.onsubmit=async e=>{e.preventDefault();if(!move.value){status.textContent='Choose the move you expected first.';return;}submit.disabled=true;status.textContent='Preparing…';review.replaceChildren();
      try{const file=await request(`/api/reports/log/${key}/evidence`,{method:'POST',body:{expectedMove:move.value,reason:reason.value,about:about.value}}),text=JSON.stringify(file,null,2),pre=el('pre','evidence-file',text);pre.tabIndex=0;pre.setAttribute('aria-label','Evidence file, exactly as it will be downloaded');
        status.textContent=file.report.removedFromReason?`Ready. ${file.report.removedFromReason} private-looking item${file.report.removedFromReason===1?' was':'s were'} removed from your reason; check it below.`:'Ready. Check the file below, then download it.';
        review.append(el('p',null,el('b','row-tag','Jagged'),` ${file.report.aboutText}. Expected ${moveText(t.legalMoves.find(m=>m.id===file.report.expectedMove.id)).toLowerCase()}.`),pre,button('Download JSON','button primary',()=>download(text,`jagged-safesweep-move-${t.turn}.json`)));}
      catch(err){status.textContent=problem(err);}finally{submit.disabled=false;}};
    form.append(field('What went wrong',about),field('The better move',move),field(`Why it is better (up to ${REASON_MAX} characters)`,reason),el('div','export-bar',submit),status,review);
    return el('section','flag-box',el('h4',null,'Report a bad decision as Jagged'),el('p','muted','This makes a file for TypeSafe with the position, the candidates and Jev’s answers. It holds no name, account, match or server id. Nothing is sent: you download the file and decide who gets it.',t.flag.why?` ${t.flag.why}`:''),form);
  }
  const field=(label,control)=>{const l=el('label',null,label);l.setAttribute('for',control.id);return el('div','field',l,control);};
  // ----- filters
  function syncScope(){for(const b of $('reportScope').querySelectorAll('[data-scope]'))b.setAttribute('aria-pressed',String(b.dataset.scope===state.filters.scope));$('scopeNote').textContent={me:identity(),world:'Every finished match on this server, counted without names.',server:'Matches started from your verified Discord server.',channel:'Matches started from your verified Discord channel.'}[state.filters.scope];}
  for(const b of $('reportScope').querySelectorAll('[data-scope]'))b.addEventListener('click',()=>{state.filters.scope=b.dataset.scope;state.player=null;state.cursor={};clear();syncScope();if(state.tab==='log'||state.tab==='report'||state.tab==='leaderboards')switchTab('overview');else load();});
  for(const key of['period','preset','difficulty','opponent','mode','outcome'])$(`filter-${key}`).addEventListener('change',e=>{state.filters[key]=e.target.value;state.cursor={};clear();load();});
  $('historySort').addEventListener('change',e=>{state.sort=e.target.value;state.cursor.history=null;load();});
  $('logSource').addEventListener('change',e=>{state.log.source=e.target.value;state.cursor.log=null;load();});$('logIssue').addEventListener('change',e=>{state.log.issue=e.target.value;state.cursor.log=null;load();});
  $('refreshReports').addEventListener('click',()=>load());
  return {sync:syncScope,clear,show(tab){state.tab=tab;syncScope();return load(tab);},showLog,get tab(){return state.tab;}};
}
