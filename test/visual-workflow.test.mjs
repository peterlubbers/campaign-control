import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {CampaignEngine} from '../lib/engine.mjs';
import {renderAsset} from '../lib/render.mjs';
import {createVisualCheck} from '../lib/visual-check.mjs';
import {engineFixture, fakeEnv, mockSandbox, provider} from './helpers/visual-fixture.mjs';

async function fixture(t,{count=1,failCheck=false}={}) {
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'visual-workflow-'));t.after(()=>fs.rm(directory,{recursive:true,force:true}));
  const capture={};const service=createVisualCheck({env:fakeEnv,sandboxFactory:mockSandbox({capture,failCheck}),simulated:true});
  const engine=await engineFixture(directory,service,count);return {engine,capture,directory,service};
}
async function update(engine,useE2B) {engine.startBrief({brief:'Synthetic update only.',useE2B});await engine.task;assert.equal(engine.run.status,'review',engine.run.error);}
test('toggle off preserves existing workflow and makes zero sandbox calls',async t=>{
  const {engine,capture}=await fixture(t);await update(engine,false);assert.equal(capture.creates,undefined);assert.equal(engine.visualReview(),null);
});
test('toggle type must be explicit boolean',async t=>{
  const {engine}=await fixture(t);assert.throws(()=>engine.startBrief({brief:'Test',useE2B:'true'}),/boolean/);
});
test('one job covers at most three previews, persists evidence, and survives restart',async t=>{
  const {engine,capture,directory,service}=await fixture(t,{count:4});await update(engine,true);
  const visual=engine.visualReview();assert.equal(capture.creates,1);assert.equal(visual.status,'pass');assert.equal(visual.assets.length,3);assert.equal(visual.eligibleCount,4);
  assert.equal(visual.candidateHash,engine.run.candidateHash);assert.equal(visual.files.length,4);
  const restored=new CampaignEngine({root:directory,campaignDir:directory,provider:provider(),renderAsset,visualCheck:service});await restored.initialize();
  assert.equal(restored.visualReview().status,'pass');assert.equal(restored.visualReview().files.length,4);
});
test('editing invalidates screenshots; rechecks do not silently bill again',async t=>{
  const {engine,capture}=await fixture(t);await update(engine,true);
  await engine.edit(engine.run.id,'WEB-1',engine.assets[0].candidateText.replace('Sharing is unavailable.','Sharing is unavailable. Additional synthetic copy.'));
  assert.equal(capture.creates,1);assert.equal(engine.visualReview().status,'unavailable');assert.deepEqual(engine.visualReview().files,[]);
  assert.equal(engine.visualReview().reportUrl,null);
  await engine.recheck(engine.run.id);assert.equal(capture.creates,1);
});
test('advisory failure does not approve or block an otherwise reviewed version',async t=>{
  const {engine}=await fixture(t,{failCheck:true});await update(engine,true);assert.equal(engine.visualReview().status,'fail');assert.equal(engine.run.approval,null);
  await assert.rejects(engine.decide(engine.run.id,{decision:'approve',candidateHash:engine.run.candidateHash,reviewer:'Synthetic reviewer'}),/Review each/);
  await engine.reviewAsset(engine.run.id,'WEB-1',{candidateHash:engine.run.candidateHash});
  await engine.decide(engine.run.id,{decision:'approve',candidateHash:engine.run.candidateHash,reviewer:'Synthetic reviewer'});
  const release=await engine.package(engine.run.id,engine.run.candidateHash);
  assert.equal(engine.run.status,'packaged');
  const manifest=await fs.readFile(path.join(engine.artifactDir,release.directory,'manifest.json'),'utf8');
  assert.doesNotMatch(manifest,/visual-check-evidence/);
});
test('missing setup produces unavailable without breaking the campaign update',async t=>{
  const {engine,capture}=await fixture(t);engine.visualCheck=createVisualCheck({env:{}});await update(engine,true);
  assert.equal(engine.visualReview().status,'unavailable');assert.match(engine.visualReview().message,/disabled/);assert.equal(capture.creates,undefined);
});
test('native presentation previews do not masquerade as checked presentation output',async t=>{
  const {engine,capture}=await fixture(t);await update(engine,false);
  engine.assets[0].metadata.presentation=true;engine.run.useE2B=true;
  await engine.inspectVisualPreviews();
  assert.equal(engine.visualReview().status,'unavailable');assert.match(engine.visualReview().message,/Presentations/);assert.equal(capture.creates,undefined);
});

test('engine exposes real visual progress while execution waits and clears it afterward',async t=>{
  const directory=await fs.mkdtemp(path.join(os.tmpdir(),'visual-engine-progress-'));t.after(()=>fs.rm(directory,{recursive:true,force:true}));
  let release,entered;
  const blocked=new Promise(resolve=>{release=resolve;});
  const started=new Promise(resolve=>{entered=resolve;});
  const factory=mockSandbox();
  const service=createVisualCheck({env:fakeEnv,sandboxFactory:async(...args)=>{
    const sandbox=await factory(...args), execute=sandbox.commands.run;
    sandbox.commands.run=async(...command)=>{entered();await blocked;return execute(...command);};
    return sandbox;
  }});
  const engine=await engineFixture(directory,service);
  engine.startBrief({brief:'Synthetic progress test.',useE2B:true});
  await started;
  try {
    assert.equal(engine.state().run.status,'checking');
    assert.deepEqual(engine.state().run.progress.visual,{mode:'e2b',stage:'execute',status:'started'});
    assert.match(engine.state().run.progress.message,/E2B sandbox is running/);
    assert.equal(engine.run.approval,null);
  } finally {release();await engine.task;}
  assert.equal(engine.run.status,'review');assert.equal(engine.run.progress.visual,undefined);
  assert.doesNotMatch(engine.run.progress.message,/is running/);
});
