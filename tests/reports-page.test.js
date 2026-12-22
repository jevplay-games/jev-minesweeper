import test from 'node:test';import assert from 'node:assert/strict';
import worker from '../server/worker.js';import {direct,validResponse,ORIGIN} from './helpers.js';import {openPage,browser} from './page.js';
const answer=async(url,o)=>{const r=validResponse(JSON.parse(o.body)),a=r.answers.preferred_action,keys=Object.keys(a.probabilities);if(keys.length>1){a.choice=keys.at(-1);a.confidence=.4;a.probabilities=Object.fromEntries(keys.map(k=>[k,k===a.choice?1-.01*(keys.length-1):.01]));const p=r.answers[`progress_${keys[0]}`];p.score=4;p.probabilities={0:0,1:0,2:0,3:0,4:1};}return Response.json(r);};
async function site(){const d=await direct({FETCH:answer},{key:true});return{...d,open:(extra={})=>openPage({origin:ORIGIN,send:r=>worker.fetch(r,d.env,d.app.ctx),...extra})};}
const text=n=>n.textContent,find=(box,label)=>box.querySelectorAll('button').find(b=>text(b)===label),ready=page=>()=>page.text('notice').startsWith('Choose any square'),running=page=>()=>page.text('humanStatus')==='Board active';
const change=(el,value)=>{el.value=value;el.dispatch('change');};
/** One match with recorded Jev moves, finished by resigning, all through the page. */
async function finishMatch(s,page){page.cell(40).click();await page.until(running(page),'the opening');const id=page.requests.find(r=>r.path.endsWith('/actions')).path.split('/')[3];await s.idle();
 for(let i=0;i<14;i++){s.clock.advance(500);await worker.fetch(new Request(`${ORIGIN}/api/matches/${id}`,{headers:{cookie:page.client.cookie}}),s.env,s.app.ctx);await s.idle();}
 page.$('resign').click();await page.until(()=>/^Opponent wins/.test(page.text('notice')),'the result');for(let i=0;i<40;i++){await worker.fetch(new Request(`${ORIGIN}/api/matches/${id}`,{headers:{cookie:page.client.cookie}}),s.env,s.app.ctx);await s.idle();}return id;}
test('Play and Reports are separate views, and the running match is untouched by a visit to Reports',async()=>{const s=await site(),page=await s.open();try{
 await page.until(ready(page),'a ready match');assert.equal(page.$('reports').hidden,true);page.cell(40).click();await page.until(running(page),'the opening');
 const shown=()=>[...page.$('humanBoard').querySelectorAll('.cell')].map(c=>c.dataset.v).join(),before=shown(),posts=page.requests.filter(r=>r.method==='POST').length;
 page.$('viewReports').click();assert.equal(page.$('main').hidden,true);assert.equal(page.$('reports').hidden,false);assert.equal(page.$('viewReports').getAttribute('aria-current'),'page');assert.equal(page.$('viewPlay').getAttribute('aria-current'),'false');assert.equal(page.$('raceStrip').hidden,false);assert.match(page.text('raceText'),/still running/);
 await page.until(()=>/No finished matches/.test(page.text('overviewContent')),'an honest empty overview');
 page.$('backToGame').click();assert.equal(page.$('main').hidden,false);assert.equal(page.$('reports').hidden,true);assert.equal(shown(),before);assert.equal(page.requests.filter(r=>r.method==='POST').length,posts,'looking at reports sends no command');assert.deepEqual(page.confirms,[]);
 const covered=page.$('humanBoard').querySelectorAll('.cell').find(c=>Number(c.dataset.v)===-1);covered.click(); // layouts are random, so no fixed square is sure to be covered
 await page.until(()=>page.posts('/actions').length===2,'the next move');
}finally{await page.close();await s.close();}});
test('a visit that opens on #reports still starts the game behind it, once',async()=>{const s=await site(),page=await s.open({hash:'#reports'});try{
 await page.until(()=>/No finished matches/.test(page.text('overviewContent')),'the overview');assert.equal(page.$('main').hidden,true);assert.equal(page.requests.filter(r=>r.path==='/api/me').length,1);assert.equal(s.sql('SELECT count(*) AS n FROM sessions').n,1);assert.equal(page.posts('/api/matches').length,1);
 page.$('viewPlay').click();page.cell(40).click();await page.until(running(page),'the opening');
}finally{await page.close();await s.close();}});
test('a finished match can be followed from the overview to the Jev log, and a Jev decision to a Jagged file',async()=>{const s=await site(),page=await s.open();try{
 await page.until(ready(page),'a ready match');await finishMatch(s,page);assert.equal(page.$('openReport').hidden,false);page.$('viewReports').click();
 await page.until(()=>/Who decided each move/.test(page.text('overviewContent')),'the overview');assert.match(page.text('overviewContent'),/0 \/ 1 \/ 0/);assert.match(page.text('overviewContent'),/0 of 1/);
 page.$('tab-history').click();await page.until(()=>find(page.$('historyTable'),'Jev log'),'the match list');find(page.$('historyTable'),'Jev log').click();assert.equal(page.$('panel-log').hidden,false);
 await page.until(()=>find(page.$('logTable'),'Inspect'),'the log');change(page.$('logSource'),'jev');await page.until(()=>page.requests.at(-1).path.includes('source=jev')&&page.$('logTable').getAttribute('aria-busy')==='false','the filter');
 find(page.$('logTable'),'Inspect').click();await page.until(()=>find(page.$('logDetail'),'Review the evidence file'),'the decision');const detail=page.$('logDetail');
 assert.match(text(detail),/A validated Jev answer was used/);assert.equal(detail.querySelectorAll('.is-played').filter(n=>n.classList.contains('cell')).length>=1,true);assert.match(text(detail),/No reasoning is returned or recorded/);assert.match(text(detail),/Questions and criteria sent to Jev/);
 const form=detail.querySelector('form'),submit=()=>form.dispatch('submit');submit();assert.match(page.text('flagStatus'),/Choose the move/);
 const options=page.$('flagMove').querySelectorAll('option').map(o=>o.getAttribute('value')).filter(v=>v.startsWith('reveal_'));page.$('flagMove').value=options[0];page.$('flagReason').value='The first candidate opens more squares.';submit();
 await page.until(()=>/Ready|same|chose/.test(page.text('flagStatus')),'the file');if(!/Ready/.test(page.text('flagStatus'))){page.$('flagMove').value=options[1];submit();await page.until(()=>/Ready/.test(page.text('flagStatus')),'the file');}
 const file=JSON.parse(text(detail.querySelector('.evidence-file')));assert.equal(file.label,'Jagged');assert.equal(file.report.reason,'The first candidate opens more squares.');assert.ok(find(detail,'Download JSON'));
 assert.deepEqual(page.requests.filter(r=>!r.path.startsWith('/api/')),[],'nothing is sent anywhere but this game');
 page.$('tab-report').click();assert.equal(page.$('panel-report').hidden,false);assert.equal(page.$('panel-log').hidden,true);assert.equal(page.$('panel-live').hidden,false,'the Play tabs keep their own selection');
}finally{await page.close();await s.close();}});
test('a Discord view without a verified launch explains itself, and local moves offer no Jagged report',async()=>{const d=await direct(),page=await openPage({origin:ORIGIN,send:r=>worker.fetch(r,d.env,d.app.ctx)}),s={...d};try{
 await page.until(ready(page),'a ready match');await finishMatch(s,page);page.$('viewReports').click();await page.until(()=>/Local solver/.test(page.text('overviewContent')),'the overview');assert.match(page.text('overviewContent'),/No Jev move/);
 page.$('reportScope').querySelectorAll('button').find(b=>b.dataset.scope==='server').click();await page.until(()=>/verified Discord launch/.test(page.text('overviewContent')),'the explanation');
 page.$('reportScope').querySelectorAll('button').find(b=>b.dataset.scope==='me').click();page.$('tab-log').click();await page.until(()=>find(page.$('logTable'),'Inspect'),'the log');find(page.$('logTable'),'Inspect').click();
 await page.until(()=>/Report a bad decision/.test(text(page.$('logDetail'))),'the decision');assert.match(text(page.$('logDetail')),/cannot be reported as a Jev decision/);assert.equal(find(page.$('logDetail'),'Review the evidence file'),undefined);
}finally{await page.close();await d.close();}});
test('the reports still answer in words when the server is away',async()=>{const page=await openPage({origin:ORIGIN,send:async()=>{throw new TypeError('offline');}});try{
 await page.until(()=>/Offline practice/.test(page.text('notice')),'offline practice');page.$('viewReports').click();await page.until(()=>/can’t be reached/.test(page.text('overviewContent')),'the message');page.$('viewPlay').click();assert.equal(page.$('main').hidden,false);
}finally{await page.close();}});
