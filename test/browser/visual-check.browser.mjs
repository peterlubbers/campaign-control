import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {chromium} from 'playwright';
import {inspectPreviews} from '../../scripts/visual-check-worker.mjs';
import {createVisualDemo} from '../../scripts/demo-visual.mjs';
import {sha,engineFixture,fakeEnv,mockSandbox} from '../helpers/visual-fixture.mjs';
import {createVisualCheck} from '../../lib/visual-check.mjs';
import {createSavedVisualReview} from '../../scripts/review-visual.mjs';

const evidence = fileURLToPath(new URL('../../.local/visual-browser-evidence/',import.meta.url));
test('real local Chromium detects overflow and blocked resources and captures actual PNGs',async t=>{
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'visual-browser-worker-'));t.after(()=>fs.rm(directory,{recursive:true,force:true}));
  const htmls=['<html><body><h1>Synthetic clean page</h1></body></html>',
    '<html><body><h1 style="width:1800px">Synthetic overflow</h1></body></html>',
    '<html><body><h1>Synthetic broken resource</h1><img src="https://never-fetch.example.invalid/pixel.png"></body></html>'];
  const items=htmls.map((html,i)=>({id:`WEB-${i}`,html,sha256:sha(html)}));
  await fs.writeFile(path.join(directory,'input.json'),JSON.stringify({schemaVersion:1,items}));
  const report=await inspectPreviews({chromium,directory,launchOptions:{channel:'chrome'}});
  assert.deepEqual(report.assets.map(a=>a.status),['pass','fail','fail']);
  assert.equal(report.assets[1].checks.find(c=>c.id==='horizontal-overflow').status,'fail');
  assert.match(report.assets[1].checks.find(c=>c.id==='horizontal-overflow').message,/extends beyond/);
  assert.equal(report.assets[2].checks.find(c=>c.id==='resources').status,'fail');
  await fs.mkdir(evidence,{recursive:true});
  for(let i=0;i<3;i++) {
    const png=await fs.readFile(path.join(directory,`asset-${i}.png`));assert.equal(sha(png),report.assets[i].screenshot.sha256);
    assert.ok(png.length>5000);await fs.writeFile(path.join(evidence,`local-worker-${i}.png`),png);
  }
});

test('saved-run viewer displays recorded E2B evidence in the approval UI without enabling a new run',async t=>{
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'saved-visual-browser-'));t.after(()=>fs.rm(directory,{recursive:true,force:true}));
  const engine=await engineFixture(path.join(directory,'synthetic-campaign'),createVisualCheck({env:fakeEnv,sandboxFactory:mockSandbox()}));
  engine.startBrief({brief:'Offline saved-receipt browser fixture.',useE2B:true});await engine.task;
  const visual=engine.visualReview();
  await fs.writeFile(path.join(directory,'receipt.json'),JSON.stringify({liveVerified:true,mode:'e2b',sandboxCreates:1,sandboxId:visual.sandboxId,status:visual.status,cleanup:visual.cleanup,evidence:visual.files}));
  const review=await createSavedVisualReview(directory);t.after(()=>review.close());
  await new Promise(resolve=>review.server.listen(0,'127.0.0.1',resolve));
  const base=`http://127.0.0.1:${review.server.address().port}`;
  const browser=await chromium.launch({channel:'chrome',headless:true});t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:1440,height:1000}});
  const errors=[],unexpected=[];page.on('pageerror',error=>errors.push(error.message));
  await page.route('**/*',route=>{if(route.request().url().startsWith(base+'/'))return route.continue();unexpected.push(route.request().url());return route.abort();});
  await page.goto(base);await page.locator('#campaign-button').click();
  await page.getByRole('button',{name:'Open version'}).click();
  const panel=page.locator('#visual-check-panel');await panel.waitFor({state:'visible'});
  assert.doesNotMatch(await panel.innerText(),/SIMULATED/);assert.match(await panel.innerText(),/Cleanup: destroyed/);
  await page.waitForFunction(()=>[...document.querySelectorAll('#visual-check-panel img')].length===1&&[...document.querySelectorAll('#visual-check-panel img')].every(img=>img.complete&&img.naturalWidth===1280));
  assert.equal(await page.locator('#update-button').isDisabled(),true);
  assert.deepEqual(errors,[]);assert.deepEqual(unexpected,[]);
});

test('actual UI toggle yields visible, scoped screenshots and advisory findings before approval',async t=>{
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'visual-browser-app-'));t.after(()=>fs.rm(directory,{recursive:true,force:true}));
  const {server,engine}=await createVisualDemo(directory);
  let releaseVisual,visualStarted;
  const visualGate=new Promise(resolve=>{releaseVisual=resolve;});
  const visualEntered=new Promise(resolve=>{visualStarted=resolve;});
  t.after(()=>releaseVisual());
  const service=engine.visualCheck;
  engine.visualCheck={...service,run:args=>service.run({...args,onProgress:async update=>{
    await args.onProgress?.(update);
    if(update.stage==='execute'&&update.status==='started'){visualStarted();await visualGate;}
  }})};
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>{server.closeAllConnections();server.close(resolve);}));
  const base=`http://127.0.0.1:${server.address().port}`;
  const browser=await chromium.launch({channel:'chrome',headless:true});t.after(()=>browser.close());
  const context=await browser.newContext({viewport:{width:1440,height:1000}});
  const unexpected=[];
  await context.route('**/*',route=>{if(route.request().url().startsWith(base+'/'))return route.continue();unexpected.push(route.request().url());return route.abort();});
  const page=await context.newPage();const errors=[];page.on('pageerror',error=>errors.push(error.message));
  await page.goto(base);
  await page.waitForSelector('#launch-cards [data-open]',{timeout:10_000}).catch(async error=>{
    console.error('Synthetic UI diagnostics:',JSON.stringify({errors,body:await page.locator('body').innerText()}));throw error;
  });
  assert.equal(await page.locator('#home-button > svg:visible, #home-button > img:visible').count(),1);
  assert.equal(await page.locator('#product-mark').isVisible(),true);
  await page.locator('#launch-cards [data-open]').click();
  await page.waitForSelector('#dashboard-view:not([hidden])');
  assert.equal(await page.locator('#home-button > svg:visible, #home-button > img:visible').count(),1,'Campaign navigation must show exactly one header mark.');
  assert.equal(await page.locator('#header-logo').isVisible(),true);
  await page.getByRole('button',{name:'Make an update'}).click();
  assert.equal(await page.locator('#use-e2b').isChecked(),false);
  await page.locator('#use-e2b').check();
  const request=page.waitForRequest(r=>r.url().endsWith('/runs') && r.method()==='POST');
  await page.locator('#update-button').click();assert.equal((await request).postDataJSON().useE2B,true);
  await visualEntered;
  try {
    await page.waitForFunction(()=>document.getElementById('progress-message').textContent.includes('SIMULATED E2B: running visual checks in local Chrome'));
    assert.match(await page.locator('#progress-steps [aria-current="step"]').innerText(),/SIMULATED E2B/);
    assert.doesNotMatch(await page.locator('#progress-message').innerText(),/sandbox is running/);
    await fs.mkdir(evidence,{recursive:true});await page.screenshot({path:path.join(evidence,'local-progress-ui.png'),fullPage:true});
  } finally {releaseVisual();}
  await page.waitForSelector('#visual-check-panel:not([hidden]) img',{timeout:45_000});
  const panel=page.locator('#visual-check-panel');
  assert.match(await panel.innerText(),/Fail · review findings/);assert.match(await panel.innerText(),/SIMULATED/);
  assert.equal(await page.locator('#home-button > svg:visible, #home-button > img:visible').count(),1);
  assert.equal(await panel.locator('img').count(),2);
  await page.waitForFunction(()=>[...document.querySelectorAll('#visual-check-panel img')].every(img=>img.complete && img.naturalWidth===1280));
  assert.equal(engine.run.approval,null);assert.equal(await page.locator('#approve-button').isDisabled(),true);
  await panel.scrollIntoViewIfNeeded();await fs.mkdir(evidence,{recursive:true});await page.screenshot({path:path.join(evidence,'local-review-ui.png')});
  const visual=engine.visualReview(), image=visual.files.find(file=>file.mime==='image/png');
  assert.match(image.url,/\/api\/workspaces\/[^/]+\/launches\/[^/]+\/artifacts\//);
  const response=await context.request.get(base+image.url);assert.equal(response.status(),200);assert.equal(sha(await response.body()),image.sha256);
  await fs.writeFile(path.join(engine.artifactDir,image.artifactPath),'tampered synthetic evidence');
  assert.equal((await context.request.get(base+image.url)).status(),409);
  assert.equal((await context.request.get(base+'/artifacts/'+image.artifactPath)).status(),404);
  await engine.edit(engine.run.id,'WEB-1',engine.assets[0].candidateText+'\nExtra synthetic text.\n');
  assert.equal((await context.request.get(base+image.url)).status(),404);
  await page.waitForFunction(()=>document.getElementById('visual-check-panel').textContent.includes('earlier candidate'),{},{timeout:10_000});
  assert.equal(await panel.locator('img').count(),0);
  assert.equal(await panel.getByText('View lifecycle and input fingerprints').count(),0);
  await page.locator('#home-button').click();
  await page.waitForSelector('#chooser-view:not([hidden])');
  assert.equal(await page.locator('#home-button > svg:visible, #home-button > img:visible').count(),1);
  assert.equal(await page.locator('#product-mark').isVisible(),true);
  assert.deepEqual(errors,[]);assert.deepEqual(unexpected,[]);
});
