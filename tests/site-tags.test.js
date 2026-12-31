// The Google Tag Manager loader (public/site-tags.js) and the events (public/track.js), offline: nothing here contacts Google.
import test from 'node:test';import assert from 'node:assert/strict';import vm from 'node:vm';import {readFileSync} from 'node:fs';
import worker from '../server/worker.js';import {createSession} from '../server/security.js';import {Store} from '../server/db.js';import {loadConfig} from '../server/config.js';
import {direct,ORIGIN} from './helpers.js';import {openPage,browser} from './page.js';
const read=name=>readFileSync(new URL('../public/'+name,import.meta.url),'utf8');
const loader=read('site-tags.js'),html=read('index.html'),LIVE='https://minesweeper.jevplay.games/';
function load(href,referrer=''){
 const scripts=[],window={};
 vm.runInNewContext(loader,{window,location:{href},document:{referrer,createElement:()=>({}),head:{append:s=>scripts.push(s.src)}},URL,URLSearchParams,Date});
 // Array.from: the loader pushes the arguments object, as gtag.js requires.
 return{scripts,layer:window.dataLayer&&JSON.parse(JSON.stringify(window.dataLayer.map(e=>e.length===undefined?e:Array.from(e))))};
}
test('the loader is in the head before every module and is the only place with the container id',()=>{
 assert.ok(html.indexOf('<script src="/site-tags.js"></script>')>0&&html.indexOf('/site-tags.js')<html.indexOf('type="module"'));
 assert.equal(html.match(/GTM-|googletagmanager/g),null,'no inline snippet and no noscript frame');
 assert.equal(loader.match(/GTM-[A-Z0-9]+/g).length,1);for(const file of['game.js','api.js','reports.js','track.js'])assert.doesNotMatch(read(file),/GTM-/);
});
test('the loader runs on the live host only, and never for a Discord Activity',()=>{
 for(const href of['http://localhost:3000/','https://safesweep.jevplay.games/','https://jevplay.games/','https://minesweeper.jevplay.games.evil.example/','https://123.discordsays.com/?frame_id=1',LIVE+'?frame_id=1&instance_id=2'])
  assert.deepEqual(load(href),{scripts:[],layer:undefined},href);
 assert.deepEqual(load(LIVE).scripts,['https://www.googletagmanager.com/gtm.js?id=GTM-PK3C7KPB']);
});
test('consent defaults come first, then the cleaned address, then the container',()=>{
 const {layer}=load(LIVE+'?utm_source=x&code=SECRET&utm_campaign=y#launch=SECRET','https://ref.example/private?q=SECRET');
 assert.deepEqual(layer.map(e=>Array.isArray(e)?e.slice(0,2).map(v=>typeof v==='string'?v:'values').join(' '):Object.keys(e).join(' ')),
  ['consent default','consent default','set values','page_location page_referrer','gtm.start event']);
 for(const[,,values]of layer.slice(0,2))for(const ad of['ad_storage','ad_user_data','ad_personalization'])assert.equal(values[ad],'denied');
 assert.equal(layer[0][2].analytics_storage,'granted');assert.equal(layer[0][2].region,undefined);
 assert.equal(layer[1][2].analytics_storage,'denied');assert.equal(new Set(layer[1][2].region).size,32);
 for(const code of['DE','FR','IS','LI','NO','GB','CH'])assert.ok(layer[1][2].region.includes(code),code);
 const page={page_location:LIVE+'?utm_source=x&utm_campaign=y',page_referrer:'https://ref.example'};
 assert.deepEqual(layer[2],['set',page]);assert.deepEqual(layer[3],page);assert.doesNotMatch(JSON.stringify(layer),/SECRET|private/);
});
test('the referrer keeps its path only for this site',()=>{
 assert.equal(load(LIVE,LIVE+'x?a=1#y').layer[3].page_referrer,LIVE+'x');
 assert.equal(load(LIVE,'https://jevplay.games/a?b=1').layer[3].page_referrer,'https://jevplay.games');
 assert.equal(load(LIVE).layer[3].page_referrer,'');
});
test('only the page outside Discord may load Google, and nothing inline is allowed',async()=>{
 const d=await direct();try{
  const csp=async path=>(await d.call(path)).headers.get('content-security-policy'),page=await csp('/');
  assert.match(page,/script-src 'self' https:\/\/www\.googletagmanager\.com;/);
  assert.match(page,/img-src 'self' https:\/\/cdn\.discordapp\.com https:\/\/www\.googletagmanager\.com https:\/\/\*\.google-analytics\.com;/);
  assert.match(page,/connect-src 'self' https:\/\/www\.googletagmanager\.com https:\/\/\*\.google-analytics\.com;/);
  assert.doesNotMatch(page,/unsafe/);assert.doesNotMatch(await csp('/?frame_id=1'),/google/);assert.doesNotMatch(await csp('/api/me'),/google/);
 }finally{await d.close();}
});

// ---- Events: the real page script against the real Worker handler, with the provider stubbed. ----
const KEYS=['event','game_name','opponent','difficulty','ranked','result','method','content_type','content_id','export_format','results_count'];
const used=e=>Object.fromEntries(Object.entries(e).filter(([,v])=>v!==undefined));
const JEV={game_name:'minesweeper',opponent:'jev',difficulty:'jev',ranked:false},LOCAL={...JEV,opponent:'local'};
const DISCORD={DISCORD_CLIENT_ID:'123456789012345678',DISCORD_CLIENT_SECRET:'fixture-secret'};
async function player(t,{tags=true,key=true,env={}}={}){
 const s=await direct(env,{key}),events=[],v={s,client:browser(),events,page:null,send:r=>worker.fetch(r,s.env,s.app.ctx)};
 if(tags)globalThis.dataLayer=events;
 t.after(async()=>{delete globalThis.dataLayer;await v.page?.close();await s.close();});
 v.open=async()=>{await v.page?.close();v.page=await openPage({origin:ORIGIN,send:r=>v.send(r),client:v.client,speed:20});return v.page;};
 v.ready=()=>v.page.until(()=>v.page.text('notice').startsWith('Choose any square')||v.page.text('notice').startsWith('Offline practice'),'a ready match');
 v.active=()=>v.page.until(()=>v.page.text('humanStatus')==='Board active','the opening');
 v.over=()=>v.page.until(()=>/^(You win|Opponent wins|Draw|Match voided) ·/.test(v.page.text('notice')),'the result');
 v.start=async()=>{v.page.cell(40).click();await v.active();};
 v.take=()=>{const all=events.splice(0);for(const e of all)assert.deepEqual(Object.keys(e),KEYS,'every push sets every key');return all.map(used);};
 return v;
}
test('a server match reports one start at the opening and one finish, and a reload repeats neither',async t=>{
 const v=await player(t);await v.open();await v.ready();assert.deepEqual(v.take(),[],'opening the page creates a match but nobody has played');
 await v.start();assert.deepEqual(v.take(),[{event:'game_start',...JEV}]);
 await v.open();await v.active();assert.deepEqual(v.take(),[],'a resumed match does not start again');
 v.page.$('resign').click();await v.over();assert.deepEqual(v.take(),[{event:'game_finish',...JEV,result:'resigned'}]);
 await v.open();await v.ready();assert.deepEqual(v.take(),[],'a finished match does not finish again');
});
test('a match that ends before its opening reports nothing, and a refused opening is not a start',async t=>{
 const v=await player(t);await v.open();await v.ready();v.page.$('resign').click();await v.page.until(()=>v.page.text('notice').startsWith('This match ended before'),'the void');assert.deepEqual(v.take(),[]);
 const real=v.send;v.send=async r=>r.url.endsWith('/actions')?Response.json({error:{code:'x',message:'Refused.'}},{status:503}):real(r);
 v.page.$('newGame').click();await v.page.until(()=>v.page.posts('/api/matches').length===2&&v.page.text('notice').startsWith('Choose any'),'a new match');
 v.page.cell(40).click();await v.page.until(()=>v.page.text('notice')==='Refused.','the refusal');assert.deepEqual(v.take(),[]);
 v.send=real;await v.start();assert.deepEqual(v.take(),[{event:'game_start',...JEV}]);
});
test('ranked and difficulty are those of the match, and offline practice is local',async t=>{
 const v=await player(t,{env:DISCORD});v.client.cookie=`jev_session=${(await signIn(v.s)).raw}`;await v.open();await v.ready();
 v.page.$('mode').value='ranked';v.page.$('difficulty').value='hard';v.page.$('newGame').click();await v.page.until(()=>v.s.sql('SELECT count(*) AS n FROM matches WHERE ranked_requested=1').n===1&&v.page.text('matchMode')==='Ranked candidate','the ranked match');
 await v.start();assert.deepEqual(v.take(),[{event:'game_start',...JEV,difficulty:'hard',ranked:true}]);
 v.page.$('offline').click();await v.page.until(()=>v.page.text('matchMode')==='Offline · unofficial'&&v.page.text('humanStatus')==='Choose your opening','offline practice');
 assert.deepEqual(v.take(),[{event:'game_finish',...JEV,difficulty:'hard',ranked:true,result:'resigned'}]);
 await v.start();v.page.$('resign').click();await v.over();
 assert.deepEqual(v.take(),[{event:'game_start',...LOCAL,difficulty:'hard'},{event:'game_finish',...LOCAL,difficulty:'hard',result:'resigned'}]);
});
test('every way a match can end has one result, and a second tab does not repeat it',async t=>{
 const events=[],store=browser().localStorage;globalThis.dataLayer=events;Object.defineProperty(globalThis,'localStorage',{value:store,configurable:true});t.after(()=>{delete globalThis.dataLayer;});
 const first=await import('../public/track.js?tab=1'),second=await import('../public/track.js?tab=2');
 const match=(id,phase,outcome=null,outcomeReason=null)=>({id,phase,outcome,outcomeReason,opponent:'Local heuristic — not Jev',config:{aiDifficulty:'easy'},eligibility:{requested:false}});
 const cases=[['win','human_cleared_first','win'],['loss','jev_cleared_first','loss'],['draw','both_exploded','draw'],['draw','deadline','draw'],['loss','resigned','resigned'],['loss','abandoned','expired'],['void','action_limit','no_contest'],['void','ready_expired',null]];
 for(const[outcome,reason,result]of cases){
  for(const tab of[first,second])tab.trackMatch(match(reason,'ready'));
  if(result)for(const tab of[first,second])tab.trackMatch(match(reason,'running'));
  for(const tab of[first,second,first])tab.trackMatch(match(reason,'complete',outcome,reason));
  const base={game_name:'minesweeper',opponent:'local',difficulty:'easy',ranked:false};
  assert.deepEqual(events.splice(0).map(used),result?[{event:'game_start',...base},{event:'game_finish',...base,result}]:[],reason);
 }
});
test('reports and exports: opened by the player, once, with no value left over and no private data',async t=>{
 const v=await player(t);await v.open();await v.ready();await v.start();v.page.$('resign').click();await v.over();v.take();
 const report=content_id=>({event:'select_content',game_name:'minesweeper',content_type:'report',content_id}),{$}=v.page;
 // By id: a page closed by the test before may still write its own report into this document.
 const id=v.page.posts('/actions')[0].path.split('/')[3].slice(0,8);
 $('viewReports').click();$('viewReports').click();$('tab-leaderboards').click();$('tab-leaderboards').click();$('viewPlay').click();$('tab-rules').click();
 assert.deepEqual(v.take(),['overview','leaderboards'].map(report));
 $('openReport').click();$('viewPlay').click();$('openReport').click();assert.deepEqual(v.take(),['report','report'].map(report),'the section passed through is not counted, and a second visit is');
 await v.page.until(()=>v.page.text('reportStatus').includes(id),'the report of this match');
 const url=Object.getOwnPropertyDescriptor(URL,'createObjectURL');URL.createObjectURL=()=>'blob:test';
 try{for(const id of['exportJson','exportCsv','exportEvents'])$(id).click();$('exportHistory').click();await v.page.until(()=>v.events.length===4,'four files');}finally{Object.defineProperty(URL,'createObjectURL',url);}
 assert.deepEqual(v.take(),['json','csv','jsonl','csv'].map(export_format=>({event:'export_data',game_name:'minesweeper',export_format})));
});
async function signIn(s){const now=s.clock.now,id='223344556677889900';s.app.database.raw.prepare('INSERT OR IGNORE INTO users(discord_id,display_name,created_at,last_seen_at) VALUES(?,?,?,?)').run(id,'Player One',now,now);return createSession(new Store(s.env.DB),loadConfig(s.env),id,{},now);}
test('a completed sign-in is reported once, and an abandoned one never',async t=>{
 const v=await player(t,{env:DISCORD}),KEY='jev-ms-login-started',flag=()=>v.client.sessionStorage.getItem(KEY);
 await v.open();await v.ready();v.page.$('login').click();assert.equal(flag(),'1');
 await v.open();await v.ready();assert.equal(flag(),null);assert.deepEqual(v.take(),[],'returned as a guest');
 v.page.$('login').click();v.client.cookie=`jev_session=${(await signIn(v.s)).raw}`;
 await v.open();await v.ready();assert.deepEqual(v.take(),[{event:'login',game_name:'minesweeper',method:'Discord'}]);assert.equal(flag(),null);
 await v.open();await v.ready();assert.deepEqual(v.take(),[],'already signed in');
});
test('without the loader the page plays and nothing is recorded',async t=>{
 const v=await player(t,{tags:false,env:DISCORD});await v.open();await v.ready();await v.start();v.page.$('login').click();
 assert.equal(globalThis.dataLayer,undefined);assert.equal(v.client.sessionStorage.getItem('jev-ms-login-started'),null);assert.equal(v.client.localStorage.getItem('jev-ms-counted'),null);
});
