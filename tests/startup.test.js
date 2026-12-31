import test from 'node:test';import assert from 'node:assert/strict';
import worker from '../server/worker.js';import {createSession,hash} from '../server/security.js';import {Store} from '../server/db.js';import {loadConfig} from '../server/config.js';
import {direct,ORIGIN} from './helpers.js';import {openPage,browser} from './page.js';
const DISCORD={DISCORD_CLIENT_ID:'123456789012345678',DISCORD_CLIENT_SECRET:'fixture-secret'},USER='223344556677889900',TICKET='t'.repeat(43);
async function site(overrides={},options={}){
 const d=await direct(overrides,options),open=(extra={})=>openPage({origin:ORIGIN,send:r=>worker.fetch(r,d.env,d.app.ctx),...extra});
 return{...d,open,count:where=>d.sql(`SELECT count(*) AS n FROM matches WHERE ${where}`).n,
  async signedIn(){d.app.database.raw.prepare('INSERT OR IGNORE INTO users(discord_id,display_name,created_at,last_seen_at) VALUES(?,?,?,?)').run(USER,'Player One',d.clock.now,d.clock.now);const s=await createSession(new Store(d.env.DB),loadConfig(d.env),USER,{},d.clock.now),client=browser();client.cookie=`jev_session=${s.raw}`;return client;},
  async ticket(expires=600000){d.app.database.raw.prepare('INSERT INTO launch_tickets(token_hash,interaction_id,discord_user_id,guild_id,channel_id,created_at,expires_at) VALUES(?,?,?,?,?,?,?)').run(await hash(TICKET),'444444444444444444',USER,'555555555555555555','666666666666666666',d.clock.now,d.clock.now+expires);}};
}
const active=page=>()=>page.text('humanStatus')==='Board active',ready=page=>()=>page.text('notice').startsWith('Choose any square');
test('a clean guest gets a board on entry and the first click is the first move',async()=>{
 const s=await site({},{key:true}),page=await s.open();try{
  await page.until(ready(page),'a ready match');
  assert.equal(page.$('humanBoard').querySelectorAll('.cell').length,81);assert.equal(page.posts('/api/matches').length,1);assert.equal(page.posts('/api/matches')[0].body.mode,'practice');
  await s.idle();assert.equal(s.calls.length,0,'opening the page makes no provider call');
  page.cell(40).click();await page.until(active(page),'the opening');
  assert.deepEqual(page.posts('/actions').map(r=>r.body.action),[{type:'start',cell:40}]);assert.deepEqual(page.confirms,[]);assert.equal(s.count('1'),1);
 }finally{await page.close();await s.close();}
});
test('a square clicked while the page is still connecting becomes the opening, in one session and one match',async()=>{
 const s=await site(),page=await s.open();try{
  page.cell(12).click();await page.until(active(page),'the opening');
  assert.equal(page.requests.filter(r=>r.path==='/api/me').length,1);assert.equal(page.posts('/api/matches').length,1);assert.deepEqual(page.posts('/actions').map(r=>r.body.action.cell),[12]);
  assert.equal(s.sql('SELECT count(*) AS n FROM sessions').n,1);
 }finally{await page.close();await s.close();}
});
test('a reload rejoins the running match instead of resigning it or opening another',async()=>{
 const s=await site(),client=browser();try{
  let page=await s.open({client});page.cell(40).click();await page.until(active(page),'the opening');await page.close();
  s.clock.advance(5000);
  page=await s.open({client});await page.until(active(page),'the resumed board');
  assert.equal(page.posts('/api/matches').length,0);assert.equal(page.posts('/actions').length,0);assert.deepEqual(page.confirms,[]);assert.equal(s.count("phase='running'"),1);await page.close();
 }finally{await s.close();}
});
test('a page left open past the ready expiry still opens on the first click, even after its session idled out',async()=>{
 for(const idle of [121000,2*3600000]){
  const s=await site(),page=await s.open();try{
   await page.until(ready(page),'a ready match');s.clock.advance(idle);
   page.cell(40).click();await page.until(active(page),'the opening');
   assert.equal(s.count("phase='running'"),1);assert.equal(page.posts('/api/matches').length,2,'replaced once, on the click');
  }finally{await page.close();await s.close();}
 }
});
test('a signed-in player starts in practice; ranked starts only when chosen',async()=>{
 const s=await site(DISCORD,{key:true}),page=await s.open({client:await s.signedIn()});try{
  await page.until(ready(page),'a ready match');assert.equal(page.text('identity'),'Player One');
  assert.equal(s.count('ranked_requested=1'),0);assert.equal(page.$('mode').value,'practice');
  page.$('mode').value='ranked';page.$('newGame').click();await page.until(()=>s.count('ranked_requested=1')===1,'the ranked match');assert.deepEqual(page.confirms,[]);
 }finally{await page.close();await s.close();}
});
test('a guest who followed a Discord launch link can play now and keeps the ticket for after sign-in',async()=>{
 const s=await site(DISCORD);await s.ticket();const client=browser();let page=await s.open({client,hash:`#launch=${TICKET}`});try{
  await page.until(ready(page),'a ready match');assert.match(page.text('notice'),/sign in with the account that invoked/);
  page.cell(40).click();await page.until(active(page),'the opening');assert.equal(client.sessionStorage.getItem('jev-ms-launch'),TICKET);await page.close();
  client.cookie=(await s.signedIn()).cookie;page=await s.open({client});await page.until(ready(page),'the signed-in match');
  assert.equal(s.count("guild_id='555555555555555555'"),1);assert.equal(client.sessionStorage.getItem('jev-ms-launch'),null);
 }finally{await page.close();await s.close();}
});
test('a dead launch link does not block play',async()=>{
 const s=await site(DISCORD);await s.ticket(-1);const client=await s.signedIn(),page=await s.open({client,hash:`#launch=${TICKET}`});try{
  await page.until(ready(page),'a ready match');assert.match(page.text('notice'),/expired or was already used/);assert.equal(client.sessionStorage.getItem('jev-ms-launch'),null);
  page.cell(40).click();await page.until(active(page),'the opening');
 }finally{await page.close();await s.close();}
});
test('when the server is full or away the page starts labelled offline practice',async()=>{
 const s=await site({MAX_ACTIVE_MATCHES:'1'},{key:true});try{
  const other=await s.guest();assert.equal((await other.post('/api/matches',{requestId:'other-guest-1',boardPreset:'beginner',aiDifficulty:'normal',mode:'practice'})).status,201);
  const away=async()=>new Response(JSON.stringify({error:{code:'server_configuration_required',message:'The server is not configured.'}}),{status:503});
  for(const [send,notice] of [[undefined,/could not open a match: server at capacity\. .*not Jev/],[away,/Offline practice/],[async()=>{throw new TypeError('Failed to fetch');},/Offline practice/]]){
   const page=await s.open(send?{send}:{});try{
    page.cell(40).click();await page.until(active(page),'the offline opening');
    assert.equal(page.text('matchMode'),'Offline · unofficial');assert.match(page.text('opponentBadge'),/not Jev/);assert.equal(page.text('opponentTitle'),'Local opponent');
   }finally{await page.close();}
   const idle=await s.open(send?{send}:{});try{await idle.until(()=>notice.test(idle.text('notice')),'the offline notice');}finally{await idle.close();}
  }
 }finally{await s.close();}
});
test('a create whose answer was lost is resumed, and an unsettled one is not papered over with a new game',async()=>{
 const s=await site();let mode='lose';const down=()=>new Response(JSON.stringify({error:{code:'internal_error',message:'down'}}),{status:503});
 const send=async r=>{const create=r.method==='POST'&&r.url.endsWith('/api/matches');if(create&&mode==='down'){mode='dead';return down();}if(mode==='dead')return down();const response=await worker.fetch(r,s.env,s.app.ctx);return create&&mode==='lose'?down():response;};
 try{
  let page=await s.open({send});page.cell(40).click();await page.until(active(page),'the resumed opening');assert.equal(s.count('1'),1);assert.equal(page.posts('/api/matches').length,1);await page.close();
  mode='down';page=await s.open({send});await page.until(()=>page.text('notice')==='down','the error');assert.notEqual(page.text('matchMode'),'Offline · unofficial');await page.close();
 }finally{await s.close();}
});
test('Discord never answering the Activity handshake does not hold up the first board, and a late answer changes nothing',async()=>{
 const sdk='export class DiscordSDK{constructor(){globalThis.sdkCalls=[];this.commands={authorize:async()=>{globalThis.sdkCalls.push("authorize");return{code:"late"};}};}ready(){return new Promise(done=>{globalThis.answer=done;});}}';
 const s=await site(DISCORD),client=browser();client.framed=true;const page=await s.open({client,sdk,speed:50,search:'?frame_id=1&instance_id=2&platform=desktop'});try{
  page.cell(40).click();await page.until(active(page),'the first move');
  assert.equal(page.text('matchMode'),'Offline · unofficial','without a cookie or a sign-in the server cannot hold a match for an Activity guest');
  globalThis.answer();await new Promise(done=>setTimeout(done,30));
  assert.deepEqual(globalThis.sdkCalls,[]);assert.equal(page.text('humanStatus'),'Board active');assert.equal(s.count('1'),0);assert.equal(page.posts('/api/activity/session').length,0);
 }finally{await page.close();await s.close();}
});
