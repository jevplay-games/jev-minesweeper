import {request,setCsrf,setBearer,subscribe,download,downloadEndpoint,fetchReplay} from './api.js';
import {PRESETS,createMatch,observeMatch} from '/shared/engine.js';
import {applyRecordedEvent} from '/shared/replay.js';
import {csv,analyzeReplay} from '/shared/analytics.js';
import {MODEL} from '/shared/decisions.js';
import {POLICY_VERSION} from '/shared/solver.js';
import {opponentView,metricLabel,metricValue} from './opponent.js';
import {createReports} from './reports.js';
import {trackMatch,trackReport,loginStarted,loginSettled} from './track.js';
const $=id=>document.getElementById(id);
let me=null,snapshot=null,unsubscribe=null,offline=null,report=null,reportIsOffline=false,reportReplay=null,livePoints=[],focusCell=40,flagMode=false,actionQueue=Promise.resolve(),leaderboardCursor=null,frames=[],lastAutoReport=null;
let receivedAt=performance.now(),receivedElapsed=0;
const text=(id,value)=>{$(id).textContent=value;};
const number=(v,digits=0)=>v===null||v===undefined||!Number.isFinite(v)?'—':v.toLocaleString(undefined,{maximumFractionDigits:digits});
const percent=(v,digits=1)=>v===null||v===undefined?'—':`${number(v*100,digits)}%`;
const ms=v=>v===null||v===undefined?'—':v<1000?`${number(v)} ms`:`${number(v/1000,2)} s`;
const time=v=>{const seconds=Math.max(0,v)/1000;return `${String(Math.floor(seconds/60)).padStart(2,'0')}:${(seconds%60).toFixed(1).padStart(4,'0')}`;};
function notify(message,type=''){text('notice',message);$('notice').className=`notice ${type}`;}
const PLAQUE={win:'success jv-plaque is-win',loss:'jv-plaque is-loss',draw:'jv-plaque is-draw',void:'jv-plaque is-draw'};
// Words for stored codes (outcome and eligibility reasons, event actors). The codes stay as they are in replays, exports and the API.
// The opponent slot reads "opponent": a local heuristic fills it whenever Jev is not configured, so it must never be shown as "jev".
const CODE_TEXT={human_cleared_first:'you cleared first',jev_cleared_first:'opponent cleared first',jev_not_configured:'Jev not configured',jev_fallback:'Jev fallback',stale_jev_decision:'stale opponent decision',human:'You',jev:'Opponent',system:'System'};
const codeText=code=>CODE_TEXT[code]??String(code).replaceAll('_',' ');
function connection(ok,message){text('connection',offline?'Offline practice':ok?'Connected':'Reconnecting');$('connection').className=`connection ${ok?'online':'offline'}`;if(message)notify(message,'error');}
function preferences(){try{return JSON.parse(localStorage.getItem('jev-ms-preferences')||'{}');}catch{return{};}}
function savePreferences(){try{localStorage.setItem('jev-ms-preferences',JSON.stringify({preset:$('preset').value,difficulty:$('difficulty').value,analysis:$('analysisToggle').checked,cellSize:$('cellSize').value}));}catch{}}
const prefs=preferences();if(Object.hasOwn(PRESETS,prefs.preset))$('preset').value=prefs.preset;if(['easy','normal','hard','jev'].includes(prefs.difficulty))$('difficulty').value=prefs.difficulty;if(typeof prefs.analysis==='boolean')$('analysisToggle').checked=prefs.analysis;
if(prefs.cellSize==='large')$('cellSize').value='large';
let launch=null,launchRejected=false;try{const fragment=new URLSearchParams(location.hash.slice(1));launch=fragment.get('launch')||sessionStorage.getItem('jev-ms-launch');if(fragment.has('launch')){sessionStorage.setItem('jev-ms-launch',launch);history.replaceState(null,'',location.pathname);}}catch{}
function emptyBoard(){const c=PRESETS[$('preset').value];return {...c,cells:Array(c.width*c.height).fill(-1),status:'ready',revision:0,revealedSafe:0,flagsPlaced:0,terminalAtMs:null};}
function renderBoard(element,board,interactive=false){
  element.classList.toggle('large',$('cellSize').value==='large');
  const signature=`${board.width}x${board.height}:${interactive}`;
  if(element.dataset.signature!==signature){
    element.replaceChildren();element.dataset.signature=signature;element.style.setProperty('--cols',board.width);element.style.setProperty('--rows',board.height);element.setAttribute('aria-rowcount',board.height);element.setAttribute('aria-colcount',board.width);
    for(let r=0;r<board.height;r++){const row=document.createElement('div');row.className='board-row';row.setAttribute('role','row');
      for(let c=0;c<board.width;c++){const cell=document.createElement(interactive?'button':'span');cell.className='cell';cell.dataset.cell=r*board.width+c;cell.setAttribute('role','gridcell');if(interactive){cell.type='button';cell.tabIndex=-1;}row.append(cell);}element.append(row);
    }
  }
  if(interactive)focusCell=Math.min(focusCell,board.cells.length-1); // replay and log boards never move the player's place
  for(const cell of element.querySelectorAll('[data-cell]')){
    const i=Number(cell.dataset.cell),v=board.cells[i];let label;
    const prev=cell.dataset.v===undefined?null:Number(cell.dataset.v);
    if(prev!==v){
      const motion=prev===null?'':v===-3?' boom':v>=0&&prev<0?' reveal':v===-2?' planted':'';
      cell.className=`cell ${v>=0?'open n'+v:v===-2?'flagged':v===-3?'exploded':''}${motion}`;
      cell.dataset.v=v;
      cell.textContent=v>0?String(v):'';
    }
    label=v===-1?'Covered':v===-2?'Flagged':v===-3?'Exploded mine':`Revealed. ${v} adjacent mines`;
    cell.setAttribute('aria-label',`Row ${Math.floor(i/board.width)+1}, column ${i%board.width+1}. ${label}.`);
    if(interactive){cell.tabIndex=i===focusCell?0:-1;cell.setAttribute('aria-disabled',String(board.status!=='active'&&board.status!=='ready'));}
  }
}
function update(next){
  if(snapshot?.id===next.id&&next.seq<snapshot.seq)return;
  const changedMatch=snapshot?.id!==next.id;
  if(changedMatch){livePoints=[];lastAutoReport=null;focusCell=Math.floor(next.config.height/2)*next.config.width+Math.floor(next.config.width/2);}
  snapshot=next;receivedAt=performance.now();receivedElapsed=next.elapsedMs;trackMatch(next);
  if(next.config.preset){$('preset').value=next.config.preset;$('difficulty').value=next.config.aiDifficulty;}
  const point={seq:next.seq,atMs:next.lastEventAtMs??next.elapsedMs,humanSafe:next.boards.human.revealedSafe,jevSafe:next.boards.jev.revealedSafe};
  if(livePoints.at(-1)?.seq===point.seq)livePoints[livePoints.length-1]=point;else livePoints.push(point);
  render();
  if(next.phase==='complete'&&(next.eligibility.verification==='verified'||next.offline)&&lastAutoReport!==next.id){lastAutoReport=next.id;loadReport(next.id,Boolean(next.offline)).catch(e=>text('reportStatus',e.message));}
}
function render(){
  const h=snapshot?.boards.human||emptyBoard(),j=snapshot?.boards.jev||emptyBoard(),target=h.width*h.height-h.mineCount;
  renderBoard($('humanBoard'),h,true);renderBoard($('jevBoard'),j,false);
  text('humanProgress',`${h.revealedSafe} / ${target}`);text('jevProgress',`${j.revealedSafe} / ${target}`);
  $('humanMeter').max=target;$('humanMeter').value=h.revealedSafe;$('jevMeter').max=target;$('jevMeter').value=j.revealedSafe;
  const phase=snapshot?.phase||'ready';
  text('humanStatus',h.status==='ready'?'Choose your opening':h.status==='active'?'Board active':h.status==='cleared'?'All safe cells cleared':'Mine hit · board ended');
  text('jevStatus',j.status==='ready'?'Waiting for your opening':j.status==='active'?'One move per second':j.status==='cleared'?'All safe cells cleared':'Mine hit · board ended');
  text('flagCount',`${h.flagsPlaced} flags / ${h.mineCount} mines`);
  const opp=opponentView({jevConfigured:me?.features.jev,offline:Boolean(offline),snapshot});
  text('opponentTitle',opp.title);text('opponentBadge',opp.badge);text('versus',opp.versus);
  text('liveCompletion',percent(h.revealedSafe/target));const lead=h.revealedSafe-j.revealedSafe;text('liveLead',`${lead>0?'+':''}${lead}`);
  text('liveActions',Math.max(0,h.revision-(h.status==='ready'?0:1)));text('liveJevActions',Math.max(0,j.revision-(j.status==='ready'?0:1)));
  const e=snapshot?.eligibility;
  text('liveVerification',!snapshot?'Not started':phase!=='complete'?'Not yet final':e.verification==='verified'?(e.eligible?'Verified ranked':'Verified rules'):e.verification==='local-only'?'Local only':e.verification);
  text('matchMode',offline?'Offline · unofficial':e?.eligible?'Verified ranked':e?.requested&&!e?.reasons.length?'Ranked candidate':'Unofficial practice');
  $('openReport').hidden=phase!=='complete'||unopened();$('raceStrip').hidden=!snapshot;text('raceText',phase==='complete'?`Your last match is over: ${{win:'you won',loss:'the opponent won',draw:'a draw',void:'voided'}[snapshot.outcome]}.`:phase==='running'?`Your match is still running. You ${h.revealedSafe}, opponent ${j.revealedSafe} of ${target} safe squares.`:'Your board is ready when you are.');
  $('resign').disabled=!snapshot||phase==='complete';$('loadReport').disabled=!snapshot||phase!=='complete';
  $('contextLabel').hidden=!(launch||me?.context);if(launch)$('context').value='current';
  $('decisionPanel').hidden=!$('analysisToggle').checked;
  renderDecision(snapshot?.decision);drawLive();
  if(unopened())notify('This match ended before its first move. Click any square to open a fresh one.');
  else if(phase==='complete'){
    const label={win:'You win',loss:'Opponent wins',draw:'Draw',void:'Match voided'}[snapshot.outcome];
    notify(`${label} · ${codeText(snapshot.outcomeReason)}. ${e.eligible?'Verified ranked result.':`Unofficial: ${e.reasons.map(codeText).join(', ')}.`} The full report is in Reports.`,PLAQUE[snapshot.outcome]||'');
  }else if(phase==='running'){
    const message=h.status==='exploded'?'Your board exploded. The opponent must still clear; watch it finish or resign.':j.status==='exploded'?'The opponent exploded. Clear your board to win.':`Clear every safe cell. ${offline?'Offline practice is never ranked.':'Hidden layouts and official timing remain server-side.'}`;
    notify(message);
  }
}
function renderDecision(d){
  if(!d){text('decisionAction','Awaiting opening');text('decisionSource','A finite set of legal actions. A validated selection.');for(const id of ['decisionCandidates','decisionLatency','decisionRisk','decisionRiskSource','decisionConfidence','decisionNodes'])text(id,'—');$('decisionEvidence').replaceChildren();return;}
  const width=snapshot.config.width,cell=d.action?.cell;
  text('decisionAction',cell===undefined?'—':`${d.action.type==='setFlag'?(d.action.value?'Flag':'Unflag'):d.action.type==='chord'?'Chord':'Reveal'} R${Math.floor(cell/width)+1} C${cell%width+1}`);
  text('decisionSource',d.source==='jev'?`${d.model} · structured selection`:d.source==='forced'?'Single candidate · deterministic deduction':'Local heuristic · not a Jev inference');
  text('decisionCandidates',d.candidateCount);text('decisionLatency',ms(d.latencyMs));text('decisionRisk',percent(d.risk?.value));text('decisionRiskSource',d.risk?.source||'—');text('decisionConfidence',percent(d.choiceConfidence));text('decisionNodes',number(d.nodes));
  $('decisionEvidence').replaceChildren();for(const value of d.evidence){const item=document.createElement('span');item.className='evidence-tag';item.textContent=value.toLowerCase().replaceAll('_',' ');$('decisionEvidence').append(item);}
}
function canvasContext(canvas,height){const width=Math.max(220,canvas.clientWidth||700),dpr=window.devicePixelRatio||1;canvas.width=Math.round(width*dpr);canvas.height=Math.round(height*dpr);canvas.style.height=`${height}px`;const ctx=canvas.getContext('2d');ctx.scale(dpr,dpr);return{ctx,width,height};}
// Canvas colours come from CSS tokens. Text is ink or muted (>=9:1 on the grey panel). Series use the D8 chart colours from game.css
// (--chart-human / --chart-jev, >=5.3:1 on grey and paper); Jev's line is also dashed, so colour is never the only cue.
function token(name){return getComputedStyle(document.documentElement).getPropertyValue(name).trim();}
function rgba(hex,alpha){const h=hex.replace('#','');return `rgba(${parseInt(h.slice(0,2),16)},${parseInt(h.slice(2,4),16)},${parseInt(h.slice(4,6),16)},${alpha})`;}
function drawLive(){
  const {ctx,width,height}=canvasContext($('liveChart'),210),left=38,right=16,top=15,bottom=32;
  const target=snapshot?snapshot.config.width*snapshot.config.height-snapshot.config.mineCount:71,maxTime=Math.max(1000,...livePoints.map(p=>p.atMs));
  const gridStroke=token('--line'),axisText=token('--muted');ctx.clearRect(0,0,width,height);ctx.font='10px system-ui';ctx.fillStyle=axisText;ctx.strokeStyle=gridStroke;ctx.lineWidth=1;
  for(let i=0;i<=4;i++){const y=Math.round(top+(height-top-bottom)*i/4)+.5;ctx.beginPath();ctx.moveTo(left,y);ctx.lineTo(width-right,y);ctx.stroke();ctx.fillText(String(Math.round(target*(1-i/4))),3,y+3);}
  // Time ticks sit on a whole-second step at their true positions. Rounding equal quarters of the elapsed time repeated labels
  // ("0s 1s 1s 2s") and printed each one away from the instant it marked. Steps of a minute or more are labelled in minutes.
  const span=maxTime/1000,step=[1,2,3,5,10,15,20,30,60,120,180,300,600].find(s=>span/s<=6)??900;ctx.textAlign='center';
  for(let s=0;s<=span;s+=step)ctx.fillText(step>=60?`${s/60}m`:`${s}s`,left+s*1000/maxTime*(width-left-right),height-9);
  ctx.textAlign='start';
  for(const [key,color,dash]of[['humanSafe',token('--chart-human'),[]],['jevSafe',token('--chart-jev'),[6,4]]]){ctx.setLineDash(dash);ctx.strokeStyle=color;ctx.lineWidth=2;ctx.beginPath();livePoints.forEach((p,i)=>{const x=left+p.atMs/maxTime*(width-left-right),y=top+(1-p[key]/target)*(height-top-bottom);if(i===0)ctx.moveTo(x,y);else ctx.lineTo(x,y);});ctx.stroke();ctx.setLineDash([]);const last=livePoints.at(-1);if(last){ctx.fillStyle=color;ctx.beginPath();ctx.arc(left+last.atMs/maxTime*(width-left-right),top+(1-last[key]/target)*(height-top-bottom),3,0,Math.PI*2);ctx.fill();}}
  if(!livePoints.length){ctx.fillStyle=token('--text');ctx.font='12px system-ui';ctx.fillText('Start a match to see the race develop.',left+12,110);}
  table($('liveData'),['Event','Elapsed','Your safe cells','Opponent safe cells'],livePoints.map(p=>[p.seq,ms(p.atMs),p.humanSafe,p.jevSafe]));
}
function table(container,headers,rows){container.replaceChildren();if(!rows.length){const empty=document.createElement('p');empty.className='empty-state jv-empty';empty.textContent='No records for this selection yet.';container.append(empty);return;}
  const t=document.createElement('table'),head=document.createElement('thead'),hr=document.createElement('tr');for(const h of headers){const th=document.createElement('th');th.textContent=h;th.scope='col';hr.append(th);}head.append(hr);t.append(head);const body=document.createElement('tbody');for(const values of rows){const tr=document.createElement('tr');for(const value of values){const td=document.createElement('td');if(value instanceof Node)td.append(value);else td.textContent=value===null||value===undefined?'—':String(value);tr.append(td);}body.append(tr);}t.append(body);container.append(t);
}
function stats(container,items){container.replaceChildren();for(const[label,value]of items){const d=document.createElement('div');d.className='stat';const l=document.createElement('span');l.textContent=label;const v=document.createElement('strong');v.textContent=value;d.append(l,v);container.append(d);}}
/* The page has two views, Play and Reports. Changing view only hides one and shows the other: the match, its polling and the board stay as
   they are, so a player comes back to exactly the game they left. The address carries #reports, so Back and a reload work. */
let view='play';
function showView(next,{push=true,passing=false}={}){
  view=next;const reports=next==='reports';$('main').hidden=reports;$('reports').hidden=!reports;
  for(const b of [$('viewPlay'),$('viewReports')]){if(b.dataset.view===next)b.setAttribute('aria-current','page');else b.setAttribute('aria-current','false');}
  $('skipLink').setAttribute('href',reports?'#reportsTitle':'#humanBoard');text('skipLink',reports?'Skip to reports':'Skip to game');
  if(push)history.pushState(null,'',`${location.pathname}${location.search}${reports?'#reports':''}`);
  if(reports)switchTab($('reports').querySelector('[role=tab][aria-selected=true]').dataset.panel,passing?'passing':push?'opened':'restored');else{trackReport(null);drawLive();}
  window.scrollTo?.(0,0);
}
function switchTab(name,how='opened'){if(view==='reports')trackReport(name,how);const list=$(`tab-${name}`).closest('[role=tablist]');for(const button of list.querySelectorAll('[role=tab]')){const active=button.dataset.panel===name;button.setAttribute('aria-selected',String(active));button.tabIndex=active?0:-1;$(`panel-${button.dataset.panel}`).hidden=!active;}if(['overview','players','history','log'].includes(name))reports.show(name);if(name==='leaderboards')loadLeaderboard().catch(e=>{text('leaderboardNote',e.message);});if(name==='live')drawLive();if(name==='report'&&report)drawHeatmaps();}
function showError(e){notify(e.message||String(e),'error');}
async function refreshMe(){me=await request('/api/me');setCsrf(me.csrfToken);loginSettled(Boolean(me.user));text('identity',me.user?.displayName||'Guest player');$('login').hidden=Boolean(me.user);$('logout').hidden=!me.user;$('login').disabled=!me.features.discord;$('login').title=me.features.discord?'Sign in using Discord':'Discord credentials are not configured on this server';$('contextLabel').hidden=!(me.context||launch);return me;}
async function createServerMatch(){
  offline?.close();offline=null;unsubscribe?.();unsubscribe=null;if(!me)await refreshMe();
  // A launch ticket belongs to a Discord account. A guest keeps it for after sign-in and plays an ordinary match in the meantime.
  const ticket=me.user?launch:null;
  const body={requestId:crypto.randomUUID(),boardPreset:$('preset').value,aiDifficulty:$('difficulty').value,mode:$('mode').value,context:ticket||me.context?$('context').value||'world':'world'};
  if(ticket)body.launchTicket=ticket;
  let next;
  try{next=await request('/api/matches',{method:'POST',body,retry:true});}
  catch(e){
    // An expired, used or foreign ticket stays refused, so it is dropped instead of blocking every match in this tab.
    if(!ticket||!['launch_ticket_rejected','invalid_launch_ticket'].includes(e.code))throw e;
    forgetLaunch();launchRejected=true;return createServerMatch();
  }
  if(ticket){forgetLaunch();await refreshMe();}
  update(next);unsubscribe=subscribe(next.id,update,connection);connection(true);return next;
}
function forgetLaunch(){launch=null;try{sessionStorage.removeItem('jev-ms-launch');}catch{}}
async function join(id){update(await request(`/api/matches/${id}`));unsubscribe?.();unsubscribe=subscribe(id,update,connection);if(snapshot.phase==='ready')notify('Choose any square on your board to begin.');}
/* A server match that ended before its opening: it expires after two minutes, so a page left open before the first click holds one. */
function unopened(){return !offline&&snapshot?.phase==='complete'&&snapshot.outcomeReason==='ready_expired';}
/* Replace it with an equal match when the player does click. Doing it on the click, not on a timer, keeps an idle page from using up the
   daily match allowance. The session may have idled out as well, and another tab may already hold a match, so ask who we are first. */
async function renew(){
  const {preset,aiDifficulty}=snapshot.config;$('preset').value=preset;$('difficulty').value=aiDifficulty;
  await refreshMe();if(me.activeMatchId)await join(me.activeMatchId);else await createServerMatch();
}
async function newGame(useOffline=false){
  // A new board always opens in Reveal mode: the opening cannot be a flag, and a toggle left on Flag from the last game only earns a notice.
  setMode(false);
  const selected={preset:$('preset').value,difficulty:$('difficulty').value,mode:$('mode').value};
  if(snapshot&&snapshot.phase!=='complete'){
    if(snapshot.phase==='running'&&!confirm('End the current match? A started server match records resignation as a loss.'))return;
    try{await submit({type:'resign'});}catch(e){if(!useOffline)throw e;notify('The server match may continue and become an abandonment loss. Offline practice is separate.','error');}
  }
  $('preset').value=selected.preset;$('difficulty').value=selected.difficulty;$('mode').value=selected.mode;
  if(useOffline){unsubscribe?.();unsubscribe=null;offline?.close();const {OfflineGame}=await import('./offline.js');offline=await OfflineGame.create({...PRESETS[$('preset').value],preset:$('preset').value,aiDifficulty:$('difficulty').value,model:MODEL,policyVersion:POLICY_VERSION,jevIntervalMs:1000,adjudicationMs:100,deadlineMs:900000},update);render();connection(false);notify('Offline practice. The local heuristic is not Jev, and these results cannot enter server leaderboards.');}
  else{
    launchRejected=false;await createServerMatch();
    notify(`Choose any square on your board. The same coordinate opens on both independent layouts.${launch?' To use your Discord channel link, sign in with the account that invoked /jev play.':launchRejected?' Your Discord channel link has expired or was already used; run /jev play for a new one.':''}`);
  }
}
async function submit(action){
  if(!snapshot)await createServerMatch();
  const body={requestId:crypto.randomUUID(),expectedBoardRevision:snapshot.boards.human.revision,action};
  if(offline){await offline.action(body);return;}
  try{const response=await request(`/api/matches/${snapshot.id}/actions`,{method:'POST',body,retry:true});update(response.snapshot);}
  catch(e){if(e.status===409){try{update(await request(`/api/matches/${snapshot.id}`));}catch{}}throw e;}
}
function queueAction(fn){actionQueue=actionQueue.catch(()=>{}).then(fn).catch(showError);}
function clickCell(cell,kind='default'){
  queueAction(async()=>{
    if(!snapshot)await createServerMatch();else if(unopened())await renew();
    if(snapshot.phase==='complete')return;
    const board=snapshot.boards.human;if(board.status==='exploded'||board.status==='cleared')return;
    if(snapshot.phase==='ready'){if(kind==='flag'||flagMode){notify('Choose the opening with Reveal mode before placing flags.');return;}
      try{await submit({type:'start',cell});}
      // 401: a guest session that idled out can no longer reach its unopened match. A signed-in player is told to sign in again instead.
      catch(e){if(!unopened()&&!(e.status===401&&!me.user))throw e;await renew();if(snapshot.phase==='ready')await submit({type:'start',cell});}
      return;}
    const value=board.cells[cell];
    if(kind==='chord'){if(value>0)await submit({type:'chord',cell});}
    else if(kind==='flag'||flagMode){if(value===-1||value===-2)await submit({type:'setFlag',cell,value:value!==-2});}
    else if(value===-1)await submit({type:'reveal',cell});
  });
}
$('humanBoard').addEventListener('click',e=>{const cell=e.target.closest('[data-cell]');if(cell){focusCell=Number(cell.dataset.cell);clickCell(focusCell);}});
$('humanBoard').addEventListener('contextmenu',e=>{const cell=e.target.closest('[data-cell]');if(cell){e.preventDefault();focusCell=Number(cell.dataset.cell);clickCell(focusCell,'flag');}});
$('humanBoard').addEventListener('dblclick',e=>{const cell=e.target.closest('[data-cell]');if(cell)clickCell(Number(cell.dataset.cell),'chord');});
$('humanBoard').addEventListener('keydown',e=>{
  const target=e.target.closest('[data-cell]');if(!target||e.ctrlKey||e.metaKey||e.altKey)return;const board=snapshot?.boards.human||emptyBoard(),i=Number(target.dataset.cell),row=Math.floor(i/board.width),col=i%board.width;let next=i;
  if(e.key==='ArrowRight')next=row*board.width+Math.min(board.width-1,col+1);else if(e.key==='ArrowLeft')next=row*board.width+Math.max(0,col-1);else if(e.key==='ArrowDown')next=Math.min(board.height-1,row+1)*board.width+col;else if(e.key==='ArrowUp')next=Math.max(0,row-1)*board.width+col;else if(e.key.toLowerCase()==='f'){e.preventDefault();clickCell(i,'flag');return;}else if(e.key.toLowerCase()==='c'){e.preventDefault();clickCell(i,'chord');return;}else return;
  e.preventDefault();focusCell=next;for(const cell of $('humanBoard').querySelectorAll('[data-cell]'))cell.tabIndex=Number(cell.dataset.cell)===next?0:-1;$('humanBoard').querySelector(`[data-cell="${next}"]`).focus();
});
function setMode(value){flagMode=value;$('flagMode').setAttribute('aria-pressed',String(value));$('revealMode').setAttribute('aria-pressed',String(!value));}
$('flagMode').onclick=()=>setMode(true);$('revealMode').onclick=()=>setMode(false);
$('newGame').onclick=()=>newGame().catch(showError);$('offline').onclick=()=>newGame(true).catch(showError);$('resign').onclick=()=>{if(confirm('Resign this match? A started match records a loss.'))queueAction(()=>submit({type:'resign'}));};
$('login').onclick=()=>{loginStarted();location.href='/api/auth/discord';};$('logout').onclick=async()=>{try{await request('/api/logout',{method:'POST'});location.reload();}catch(e){showError(e);}};
for(const id of ['preset','difficulty','analysisToggle','cellSize'])$(id).addEventListener('change',()=>{savePreferences();if(!snapshot||id==='cellSize')render();$('decisionPanel').hidden=!$('analysisToggle').checked;});
for(const button of document.querySelectorAll('[role=tab]')){button.addEventListener('click',()=>switchTab(button.dataset.panel));button.addEventListener('keydown',e=>{if(!['ArrowLeft','ArrowRight'].includes(e.key))return;e.preventDefault();const tabs=[...button.closest('[role=tablist]').querySelectorAll('[role=tab]')],index=tabs.indexOf(button),next=tabs[(index+(e.key==='ArrowRight'?1:tabs.length-1))%tabs.length];switchTab(next.dataset.panel);next.focus();});}
async function loadReport(id=snapshot?.id,isOffline=Boolean(offline)){
  if(!id)return;text('reportStatus','Computing metrics from the sealed event log…');$('loadReport').disabled=true;
  try{
    // The server holds the authority (it verified the sealed journal); the metrics are derived here, in the browser, from that replay.
    // That keeps the server's per-request CPU small and cannot change the result: the replay is hash-chained and already verified.
    if(isOffline){report=await offline.analytics();reportReplay=offline.replay();}
    else{const [replay,ops]=await Promise.all([fetchReplay(id),request(`/api/matches/${id}/operations`)]);reportReplay=replay;report=await analyzeReplay(replay,{audits:ops.audits,pricePerMillion:ops.pricePerMillion,verified:true});}
    reportIsOffline=isOffline;renderReport();}
  finally{$('reportLog').hidden=!report||reportIsOffline;$('loadReport').disabled=!snapshot||snapshot.phase!=='complete';}
}
$('loadReport').onclick=()=>loadReport().catch(e=>{text('reportStatus',e.message);showError(e);});
function renderReport(){
  $('reportContent').hidden=false;const {players:p,opponent:o,result:r}=report;
  text('reportStatus',`${r.outcome.toUpperCase()} · ${codeText(r.reason)} · ${report.matchId.slice(0,8)} · ${report.analyticsVersion} · ${reportIsOffline?'local-only':'server-verified replay, derived in this browser'}`);
  stats($('reportSummary'),[['Your clear time',ms(r.humanClearMs)],['Your completion',percent(p.human.safeCompletionRate)],['Safe cells / command',number(p.human.safeCellsPerAction,2)],['Lead changes',number(report.race.leadChanges)],['Remote Jev decisions',number(o.remoteDecisions)],['Fallback decisions',number(o.fallbackDecisions)]]);
  const metrics=[['Accepted commands','actions',number],['Reveal commands','reveals',number],['Flag placements','flagsPlaced',number],['Flag removals','flagsRemoved',number],['Chord commands','chords',number],['Unsafe chords','unsafeChords',number],['Opening safe cells','safeCellsFromOpening',number],['Safe cells from commands','safeCellsFromActions',number],['Expansion actions','zeroExpansionActions',number],['Expansion bonus cells','zeroExpansionCells',number],['Proven-safe reveals','provenSafeRevealActions',number],['Uncertain reveals','uncertainRevealActions',number],['Uncertain survival rate','uncertainRevealSurvivalRate',percent],['Uncertain despite safe alternative','uncertainRevealsWhileProvenSafeAvailable',number],['Mine hit with safe alternative','explodedWhileProvenSafeAvailable',number],['Known-mine reveals','knownMineRevealActions',number],['Flags at end','flagsAtEnd',number],['Flag precision at end','flagPrecision',percent],['Flag recall at end','flagRecall',percent],['Flag F1 at end','flagF1',percent],['Incorrect flag placements','incorrectFlagPlacements',number],['Correct flags removed','correctFlagsRemoved',number],['Commands per active second','commandsPerSecond',v=>number(v,2)],['Safe cells per command','safeCellsPerAction',v=>number(v,2)],['First command after opening','firstActionMs',ms],['Active time','activeMs',ms],['Exact/proven risk coverage','exactRiskCoverage',percent],['Static 3BV / second on clear','threeBVPerSecondOnClear',v=>number(v,2)]];
  table($('comparison'),['Metric','You','Opponent'],metrics.map(([label,key,format])=>[label,format(p.human[key]),format(p.jev[key])]).concat([['Median command gap',ms(p.human.inputGapMs?.p50),ms(p.jev.inputGapMs?.p50)],['95th percentile command gap',ms(p.human.inputGapMs?.p95),ms(p.jev.inputGapMs?.p95)],['Static board 3BV',number(report.boards.human?.threeBV),number(report.boards.jev?.threeBV)]]));
  table($('opponentReport'),['Metric','Value'],[['Total decisions',number(o.decisions)],['Remote / forced / local',`${o.remoteDecisions} / ${o.forcedDecisions} / ${o.localDecisions}`],['Provider attempts / retries',`${o.providerAttempts} / ${o.retryCount}`],['Invalid responses',o.invalidResponseCount],['Decision median / p95',`${ms(o.latencyMs.p50)} / ${ms(o.latencyMs.p95)}`],['Provider median / p95',`${ms(o.providerLatencyMs.p50)} / ${ms(o.providerLatencyMs.p95)}`],['Mean candidates',number(o.candidates.mean,2)],['Mean choice confidence',percent(o.choiceConfidence.mean)],['Exact enumeration rate',percent(o.exactEnumerationRate)],['Measured input / output tokens',`${number(o.tokenUsage.inputTokens)} / ${number(o.tokenUsage.outputTokens)}`],['Attempts with unknown usage',o.tokenUsage.unknownAttempts],['Configured cost estimate',o.estimatedCost.amount===null?'Price not configured':`$${o.estimatedCost.amount.toFixed(6)} (measured usage only)`],['Scheduling misses',report.operations.schedulingMisses],['Rejected actions',report.operations.rejectedRequests],['Idempotent retries',report.operations.idempotentRetries],['Reconnects',report.operations.reconnects],['Selected safety Brier score',number(o.calibration.selected.brier,5)],['All-evaluated safety Brier score',number(o.calibration.allEvaluated.brier,5)]]);
  const calibrationRows=o.calibration.selected.bins.map((b,i)=>[`${b.lower.toFixed(1)}–${b.upper.toFixed(1)}`,b.count,percent(b.meanPrediction),percent(b.observedFrequency),o.calibration.allEvaluated.bins[i].count]);
  table($('calibration'),['Safety probability bin','Selected samples','Mean prediction','Observed safe rate','All-evaluated samples'],calibrationRows);
  text('actionCoverage',`Showing ${Math.min(200,report.actions.length)} of ${report.actions.length} accepted actions. CSV and JSON exports include every recorded action.`);
  table($('actionJournal'),['Event','Actor','Time','Action','Cell','Safe Δ','Classification','Risk / source','Safe alternatives'],report.actions.slice(0,200).map(a=>[a.seq,codeText(a.actor),ms(a.atMs),a.type+(a.flagValue===null?'':a.flagValue?' on':' off'),`R${a.row} C${a.column}`,a.safeDelta,a.classification,`${percent(a.riskValue)} / ${a.riskSource||'—'}`,a.provenSafeAvailable]));
  table($('decisionJournal'),['Decision','Source','Candidates','Chosen action','Mine risk','Latency','Input tokens','Fallback'],report.decisionJournal.slice(0,200).map(d=>[d.id.slice(0,8),d.source==='jev'?'Jev':d.source,d.candidates.length,d.selected.id,`${percent(d.selected.evaluatedRisk.value)} (${d.selected.evaluatedRisk.source})`,ms(d.latencyMs),d.response?.usage.input_tokens??'—',d.fallback?'Yes':'No']));
  text('reportLimitations',report.limitations.join(' '));renderMetricExplorer();drawHeatmaps();
}
function flatten(value,path='',out=[]){
  if(value===null||typeof value!=='object'){out.push([path,typeof value==='number'?number(value,6):value===null?'null / not available':String(value)]);return out;}
  if(Array.isArray(value)&&value.length>12){out.push([path,`${value.length} entries — full values in JSON export`]);return out;}
  for(const[k,v]of Object.entries(value)){if(['decisionJournal','actions','timeline'].includes(k))continue;flatten(v,path?`${path}.${k}`:k,out);}return out;
}
// Field names are shown as display labels (players.jev → opponent); the stored keys in the report and its exports are unchanged.
function renderMetricExplorer(){if(!report)return;const q=$('metricSearch').value.toLowerCase(),remoteJev=(report.opponent?.remoteDecisions??0)>0;table($('metricExplorer'),['Field','Value'],flatten(report).map(([k,v])=>[k,metricLabel(k,{remoteJev}),metricValue(k,v,{remoteJev})]).filter(([k,label])=>k.toLowerCase().includes(q)||label.toLowerCase().includes(q)).map(([,label,v])=>[label,v]));}
$('metricSearch').oninput=renderMetricExplorer;
function drawHeatmaps(){if(!report)return;const type=$('heatmapType').value;for(const actor of['human','jev']){const values=report.players[actor].heatmaps[type],w=report.configuration.width,h=report.configuration.height;const{ctx,width,height}=canvasContext($(actor+'Heatmap'),270);ctx.clearRect(0,0,width,height);const fill=token(actor==='human'?'--chart-human':'--chart-jev'),labelText=token('--text'),paperText=token('--paper');const max=Math.max(1,...values.filter(v=>v!==null)),size=Math.min((width-20)/w,(height-18)/h),x=(width-size*w)/2,y=(height-size*h)/2;
  for(let i=0;i<values.length;i++){const value=values[i],intensity=value===null?0:Math.max(.08,value/max);// Opacity runs from .07 to the full D8 colour, so the strongest cell is 7.42:1 (You) / 7.13:1 (opponent) against the paper panel. It skips
  // .66-.86, where neither ink nor paper text reaches 4.5:1 on the fill: labels are ink up to .66 (>=4.9:1) and paper from .86 (>=5.1:1).
  const span=intensity*.73,alpha=span<=.59?.07+span:.86+(span-.59),label=alpha<=.66?labelText:paperText;ctx.fillStyle=rgba(fill,alpha);ctx.fillRect(x+i%w*size+1,y+Math.floor(i/w)*size+1,size-2,size-2);if(size>=23){ctx.font='10px system-ui';ctx.textAlign='center';ctx.fillStyle=label;ctx.fillText(value===null?'·':type==='revealAtMs'?(value/1000).toFixed(0):String(value),x+(i%w+.5)*size,y+(Math.floor(i/w)+.5)*size+3);}}
}}
$('heatmapType').onchange=drawHeatmaps;
async function exportReport(format){if(!report)return;const id=report.matchId;if(format==='json')download(report,`safesweep-${id}-analytics.json`);else if(format==='jsonl')download(reportReplay.events.map(e=>JSON.stringify(e)).join(String.fromCharCode(10))+String.fromCharCode(10),`safesweep-${id}-events.jsonl`,'application/x-ndjson');else download(csv(format==='csv'?report.actions:report.timeline),`safesweep-${id}-${format==='csv'?'actions':'timeline'}.csv`,'text/csv');}
$('exportJson').onclick=()=>exportReport('json').catch(showError);$('exportCsv').onclick=()=>exportReport('csv').catch(showError);$('exportTimeline').onclick=()=>exportReport('timeline').catch(showError);$('exportEvents').onclick=()=>exportReport('jsonl').catch(showError);
async function getReportReplay(){if(reportReplay)return reportReplay;reportReplay=await fetchReplay(report.matchId);return reportReplay;}
$('exportReplay').onclick=()=>getReportReplay().then(r=>download(r,`safesweep-${r.matchId}-replay.json`)).catch(showError);
$('viewReplay').onclick=async()=>{try{const replay=await getReportReplay(),state=await createMatch(replay.config,replay.seeds,replay.matchId);frames=[{view:observeMatch(state),caption:'Before the protected opening'}];for(const e of replay.events){await applyRecordedEvent(state,e);frames.push({view:observeMatch(state),caption:`Event ${e.seq} · ${codeText(e.actor)} · ${e.type} · ${ms(e.atMs)}`});}$('replayStep').max=frames.length-1;$('replayStep').value='0';renderReplay();$('replayDialog').showModal();}catch(e){showError(e);}};
function renderReplay(){const frame=frames[Number($('replayStep').value)];if(!frame)return;text('replayCaption',frame.caption);renderBoard($('replayHuman'),frame.view.boards.human,false);renderBoard($('replayJev'),frame.view.boards.jev,false);}
$('replayStep').oninput=renderReplay;$('replayPrev').onclick=()=>{$('replayStep').value=Math.max(0,Number($('replayStep').value)-1);renderReplay();};$('replayNext').onclick=()=>{$('replayStep').value=Math.min(frames.length-1,Number($('replayStep').value)+1);renderReplay();};$('closeReplay').onclick=()=>$('replayDialog').close();
// Rows of a server or channel are taken away as soon as the choice changes or the server refuses, and an answer that arrives late is dropped.
let leaderboardRun=0;
function clearLeaderboard(note=''){leaderboardRun++;leaderboardCursor=null;$('leaderboardTable').replaceChildren();$('leaderboardMore').hidden=true;text('leaderboardNote',note);}
async function loadLeaderboard(cursor=null){const q=new URLSearchParams({preset:$('leaderboardPreset').value,difficulty:$('leaderboardDifficulty').value,period:$('leaderboardPeriod').value});q.set('scope',$('leaderboardScope').value);if(cursor)q.set('cursor',cursor);
  clearLeaderboard('Loading…');const mine=leaderboardRun;
  try{const data=await request(`/api/leaderboard?${q}`);if(mine!==leaderboardRun)return;table($('leaderboardTable'),['Rank','Player','Clear-win rate','W','L','D','Games','Best clear','Streak'],data.entries.map(e=>[e.provisional?`${e.completed}/20`:e.rank,e.you?`${e.displayName} (you)`:e.displayName,percent(e.clearWinRate),e.wins,e.losses,e.draws,e.completed,ms(e.clearTimeMs.min),e.currentWinStreak]));text('leaderboardNote',`${data.totalPlayers} players · ${data.scope} · ${data.weeklyBoundary} · ${data.competitionKey}`);leaderboardCursor=data.nextCursor;$('leaderboardMore').hidden=!leaderboardCursor;}
  catch(e){if(mine!==leaderboardRun)return;if([401,403].includes(e.status))reports.clear();clearLeaderboard(e.message);}}
$('refreshLeaderboard').onclick=()=>loadLeaderboard();$('leaderboardMore').onclick=()=>loadLeaderboard(leaderboardCursor);for(const id of['leaderboardPreset','leaderboardDifficulty','leaderboardScope','leaderboardPeriod'])$(id).onchange=()=>loadLeaderboard();
$('exportHistory').onclick=()=>downloadEndpoint('/api/exports/history.csv','safesweep-history.csv').catch(showError);$('exportProfile').onclick=()=>downloadEndpoint('/api/exports/me.json','safesweep-profile.json').catch(showError);
function openMatchReport(id){if(view!=='reports')showView('reports',{passing:true});switchTab('report');loadReport(id,false).catch(e=>text('reportStatus',e.message));}
const reports=createReports({onRefused:()=>clearLeaderboard(),request,download,renderBoard,openMatch:openMatchReport,switchTab,ready:()=>booted,identity:()=>me?.user?`Signed in as ${me.user.displayName}. Your matches on every device.`:'Guest matches of this browser session. Sign in with Discord to keep a lasting record.'});
$('viewPlay').onclick=()=>{if(view!=='play')showView('play');};$('viewReports').onclick=()=>{if(view!=='reports'){showView('reports');booted.then(()=>{if(view==='reports')reports.sync();});}};$('backToGame').onclick=()=>{showView('play');$('humanBoard').querySelector('[tabindex="0"]')?.focus();};
$('openReport').onclick=()=>{showView('reports',{passing:true});switchTab('report');if(report?.matchId!==snapshot?.id)loadReport().catch(e=>text('reportStatus',e.message));};
$('reportLog').onclick=()=>reports.showLog(report.matchId);
window.addEventListener('popstate',()=>{const next=location.hash==='#reports'?'reports':'play';if(next!==view)showView(next,{push:false});});
window.addEventListener('resize',()=>{if(view==='play')drawLive();if(report&&!$('panel-report').hidden)drawHeatmaps();});
setInterval(()=>{const elapsed=snapshot?.phase==='running'?receivedElapsed+performance.now()-receivedAt:receivedElapsed;text('clock',time(elapsed));},100);
render();
let serverUp=false,booted=Promise.resolve();
// Clicks go through actionQueue, so a square chosen while the page is still connecting becomes the opening once the match exists. Without
// this it would start a second guest session and a second match beside the ones being created here.
actionQueue=booted=boot().catch(showError);
async function boot(){
  if(location.hash==='#reports')queueMicrotask(()=>showView('reports',{push:false})); // the game still starts behind it, so it is ready on return
  $('leaderboardPreset').value=$('preset').value;$('leaderboardDifficulty').value=$('difficulty').value;
  if(new URLSearchParams(location.search).has('frame_id')){try{setBearer((await (await import('./activity.js')).signInWithDiscord(request)).token);}catch(e){notify(`Could not sign in through Discord. ${e.message}`,'error');}}
  try{await refreshMe();serverUp=true;connection(true);if(me.activeMatchId)await join(me.activeMatchId);render();}
  catch(e){connection(false);notify('Server connection unavailable. Starting offline practice in this already-loaded page.','error');}
  await autoStart();
}
/* Auto-start: both boards are live as soon as the page is, with no click.
   It returns early when a match is already on screen -- boot() has just
   rejoined any server match via activeMatchId -- so a reload resumes the race
   instead of resigning it and opening a second one, and newGame()'s resign
   confirm can never be triggered by a page load.
   It always opens practice: a ranked result goes on the player's record, so
   ranked starts only when the player picks it. When the server is away or
   refuses a match (full, or a quota is spent) it starts the offline heuristic,
   which labels itself not-Jev, so there is always a board to play. */
async function autoStart(){
  if(snapshot&&snapshot.phase!=='complete')return;
  $('mode').value='practice';
  let refused=null;
  if(serverUp){
    try{await newGame();return;}
    catch(e){
      refused=e;
      // Before falling back, look for a match this page did not know about (another tab, a failed rejoin above, or a create whose answer
      // was lost) and resume it. If that cannot be settled, say so and leave the server's state alone; the next click tries again.
      try{await refreshMe();if(me.activeMatchId){await join(me.activeMatchId);return;}}
      catch{if(!(e.status>=400&&e.status<500)||e.code==='active_match_exists'){showError(e);return;}}
    }
  }
  try{await newGame(true);if(refused)notify(`The server could not open a match: ${refused.message.replace(/\.$/,'')}. This is offline practice, so the opponent is the local heuristic, not Jev, and the result is unofficial. New game tries the server again.`);}
  catch(e){showError(refused??e);}
}
