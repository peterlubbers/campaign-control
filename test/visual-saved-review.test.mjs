import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createSavedVisualReview,latestVerifiedRun} from '../scripts/review-visual.mjs';
import {createVisualCheck} from '../lib/visual-check.mjs';
import {engineFixture,fakeEnv,mockSandbox,sha} from './helpers/visual-fixture.mjs';

async function fixture(t) {
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'saved-visual-fixture-'));
  t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const directory=path.join(root,'e2b-live-smoke-Abc123');
  const engine=await engineFixture(path.join(directory,'synthetic-campaign'),createVisualCheck({env:fakeEnv,sandboxFactory:mockSandbox()}));
  engine.startBrief({brief:'Mocked saved review only; no provider calls.',useE2B:true});await engine.task;
  const visual=engine.visualReview();
  const receipt={liveVerified:true,mode:'e2b',sandboxCreates:1,sandboxId:visual.sandboxId,status:visual.status,cleanup:visual.cleanup,evidence:visual.files};
  // Synthetic receipt for offline testing; this is never evidence of a live run.
  await fs.writeFile(path.join(directory,'receipt.json'),JSON.stringify(receipt));
  return {root,directory,engine,receipt};
}
test('saved review uses a temporary copy and serves recorded screenshots while every mutation is blocked',async t=>{
  const {directory,engine,receipt}=await fixture(t);
  const original=await fs.readFile(engine.stateFile);
  const review=await createSavedVisualReview(directory);t.after(()=>review.close());
  assert.notEqual(review.engine.campaignDir,engine.campaignDir);
  assert.equal(review.engine.visualCheck.availability().ready,false);
  assert.equal(review.engine.provider.providerStatus().configured,false);
  await new Promise(resolve=>review.server.listen(0,'127.0.0.1',resolve));
  const base=`http://127.0.0.1:${review.server.address().port}`;
  const state=await (await fetch(base+'/api/state')).json();
  assert.equal(state.run.visualCheck.mode,'e2b');assert.equal(state.run.visualCheck.sandboxId,receipt.sandboxId);
  const screenshot=state.run.visualCheck.files.find(file=>file.mime==='image/png');
  const image=await fetch(base+screenshot.url);assert.equal(image.status,200);assert.equal(sha(Buffer.from(await image.arrayBuffer())),screenshot.sha256);
  assert.equal((await fetch(base+'/api/campaign/open',{method:'POST',body:'{}'})).status,200);
  for(const route of ['/api/runs',`/api/runs/${state.run.id}/decision`,'/api/settings/ai','/api/demo/reset']) {
    const response=await fetch(base+route,{method:'POST',headers:{'Content-Type':'application/json','x-campaign-control-token':state.csrfToken},body:'{}'});
    assert.equal(response.status,405);assert.match((await response.json()).error,/read-only/);
  }
  assert.deepEqual(await fs.readFile(engine.stateFile),original);
});
test('saved review refuses changed evidence and unverified or uncertain receipts',async t=>{
  const {directory,engine,receipt}=await fixture(t);
  for(const patch of [{liveVerified:false},{mode:'simulated'},{cleanup:'unconfirmed'},{sandboxCreates:2}]) {
    await fs.writeFile(path.join(directory,'receipt.json'),JSON.stringify({...receipt,...patch}));
    await assert.rejects(createSavedVisualReview(directory));
  }
  await fs.writeFile(path.join(directory,'receipt.json'),JSON.stringify(receipt));
  const image=receipt.evidence.find(file=>file.mime==='image/png');
  await fs.writeFile(path.join(engine.artifactDir,image.artifactPath),'changed synthetic image');
  await assert.rejects(createSavedVisualReview(directory),/evidence changed/);
});
test('default saved review chooses a verified live receipt and skips failed or simulated runs',async t=>{
  const {root,directory,receipt}=await fixture(t);
  for(const [name,patch] of [['e2b-live-smoke-Fail12',{liveVerified:false}],['e2b-live-smoke-Sim123',{mode:'simulated'}]]) {
    await fs.mkdir(path.join(root,name));await fs.writeFile(path.join(root,name,'receipt.json'),JSON.stringify({...receipt,...patch}));
  }
  assert.equal(await latestVerifiedRun(root),directory);
});
test('saved review rejects evidence tied to an earlier candidate',async t=>{
  const {directory,engine}=await fixture(t);
  const saved=JSON.parse(await fs.readFile(engine.stateFile,'utf8'));
  saved.run.visualCheck.candidateHash='earlier-candidate';
  await fs.writeFile(engine.stateFile,JSON.stringify(saved));
  await assert.rejects(createSavedVisualReview(directory),/no longer bound/);
});
