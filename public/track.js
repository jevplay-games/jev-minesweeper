// Events for Google Tag Manager. Without the loader (site-tags.js) there is no dataLayer and nothing here does anything.
// Never pass names, Discord ids, match ids, moves or tokens. The event plan is in docs/GOOGLE-ANALYTICS.md.
const TAG_KEYS=['game_name','opponent','difficulty','ranked','result','method','content_type','content_id','export_format','results_count'];
/** Data layer values persist between pushes, so every push sets every key. */
export function track(event,params={}){
  const values={game_name:'minesweeper',...params};
  globalThis.dataLayer?.push({event,...Object.fromEntries(TAG_KEYS.map(key=>[key,values[key]]))});
}
/* The same match can be open in two tabs. The last report is noted in this browser, so the second tab does not repeat it. */
function counted(id,what){
  try{const last=localStorage.getItem('jev-ms-counted');if(last===`${id} ${what}`||last===`${id} finish`)return true;localStorage.setItem('jev-ms-counted',`${id} ${what}`);}catch{/* Storage is optional. */}
  return false;
}
let seen={};
/** Called with every snapshot the server, or offline practice, has confirmed. A match is only a baseline when first seen, so a reload
    repeats nothing. A start is the player's opening square, because the page opens a match by itself. A match that ended before its
    opening has neither event. */
export function trackMatch(match){
  if(!globalThis.dataLayer)return;
  const {phase,outcome,outcomeReason:reason}=match,ended=phase==='complete',started=phase!=='ready'&&reason!=='ready_expired';
  if(match.id!==seen.id)seen={id:match.id,started,ended};
  const game={opponent:match.opponent.startsWith('Jev')?'jev':'local',difficulty:match.config.aiDifficulty,ranked:Boolean(match.eligibility.requested)};
  if(started&&!seen.started){seen.started=true;if(!counted(match.id,'start'))track('game_start',game);}
  if(!ended||seen.ended)return;
  seen.ended=true;
  if(started&&!counted(match.id,'finish'))track('game_finish',{...game,result:{resigned:'resigned',abandoned:'expired'}[reason]??(outcome==='void'?'no_contest':outcome)});
}
/* Sign-in leaves the page, so the click is remembered for this tab and counted once the server names a user. */
const TAG_LOGIN='jev-ms-login-started';
export function loginStarted(){if(globalThis.dataLayer)try{sessionStorage.setItem(TAG_LOGIN,'1');}catch{/* The sign-in is not counted. */}}
export function loginSettled(signedIn){
  if(!globalThis.dataLayer)return;
  try{if(!sessionStorage.getItem(TAG_LOGIN))return;sessionStorage.removeItem(TAG_LOGIN);}catch{return;}
  if(signedIn)track('login',{method:'Discord'});
}
let shown=null;
/** Counts a report section when the player opens it; `null` means they went back to the game. One that a reload or Back restores is not
    counted, and neither is one the page only passes through on its way to the match report. */
export function trackReport(section,how='opened'){
  if(how==='passing')return;
  if(section&&how==='opened'&&section!==shown)track('select_content',{content_type:'report',content_id:section});
  shown=section;
}
/** Only the file type: the names contain match ids. */
export const trackExport=name=>track('export_data',{export_format:name.split('.').pop()});
