import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {fileURLToPath} from 'node:url';
import {createVisualCheck} from '../lib/visual-check.mjs';
import {sha, fakeEnv, mockSandbox} from './helpers/visual-fixture.mjs';

const html='<html><body><h1>Synthetic page</h1></body></html>';
const items=[{id:'WEB-1',html,sha256:sha(html)}];
async function run(t, options = {}) {
  const outputDir=await fs.mkdtemp(path.join(os.tmpdir(),'visual-adapter-'));
  t.after(()=>fs.rm(outputDir,{recursive:true,force:true}));
  const capture={};
  const service=createVisualCheck({env:fakeEnv,sandboxFactory:mockSandbox({...options,capture}),simulated:true});
  return {result:await service.run({items,outputDir}),capture,outputDir};
}
test('disabled, missing-key and missing-template configurations never call E2B',async()=>{
  for(const env of [{},{...fakeEnv,E2B_API_KEY:''},{...fakeEnv,E2B_VISUAL_TEMPLATE:''}]) {
    const service=createVisualCheck({env,sandboxFactory:()=>{throw new Error('Must not create');}});
    const result=await service.run({items,outputDir:'/unused'});
    assert.equal(result.status,'unavailable');assert.equal(result.cleanup,'not-created');
    assert.doesNotMatch(JSON.stringify(service.availability()),/synthetic-test-only/);
  }
});
test('valid report and PNG bind exact inputs, constrain execution, and confirm cleanup',async t=>{
  const {result,capture,outputDir}=await run(t);
  assert.equal(result.status,'pass');assert.equal(result.mode,'simulated');assert.equal(result.cleanup,'destroyed');
  assert.equal(capture.options.timeoutMs,120_000);assert.equal(capture.options.retries,0);
  assert.equal(capture.options.allowInternetAccess,false);assert.equal(capture.options.network.allowPublicTraffic,false);
  assert.deepEqual(capture.options.lifecycle,{onTimeout:'kill'});
  assert.deepEqual(capture.command.options.envs,{PLAYWRIGHT_BROWSERS_PATH:'/opt/campaign-visual/browsers'});
  assert.equal(capture.command.options.timeoutMs,60_000);assert.equal(capture.uploads.length,2);
  assert.doesNotMatch(JSON.stringify(capture.uploads)+JSON.stringify(result),/synthetic-test-only/);
  assert.equal(sha(await fs.readFile(path.join(outputDir,'asset-0.png'))),result.files[0].sha256);
  assert.deepEqual(result.lifecycle.filter(e=>e.status==='completed').map(e=>e.stage),['create','upload','execute','download','destroy']);
});
test('worker command pins the template cache without forwarding host paths or credentials',async t=>{
  const outputDir=await fs.mkdtemp(path.join(os.tmpdir(),'visual-command-env-'));
  t.after(()=>fs.rm(outputDir,{recursive:true,force:true}));
  const capture={};
  const env={...fakeEnv,PLAYWRIGHT_BROWSERS_PATH:'/fictional/wrong-cache',OPENAI_API_KEY:'FICTIONAL_PRIVATE_KEY',OTHER_PRIVATE_VALUE:'FICTIONAL_PRIVATE_VALUE'};
  const service=createVisualCheck({env,sandboxFactory:mockSandbox({capture})});
  const result=await service.run({items,outputDir});
  assert.equal(result.status,'pass');
  assert.deepEqual(capture.command.options.envs,{PLAYWRIGHT_BROWSERS_PATH:'/opt/campaign-visual/browsers'});
  assert.equal(env.PLAYWRIGHT_BROWSERS_PATH,'/fictional/wrong-cache');
  assert.doesNotMatch(JSON.stringify(capture.command),/FICTIONAL_PRIVATE|synthetic-test-only|wrong-cache/);
});
test('fresh Playwright processes resolve the installed cache only when configured before import',async t=>{
  const {capture}=await run(t);
  const testHome=await fs.mkdtemp(path.join(os.tmpdir(),'visual-cache-home-'));
  t.after(()=>fs.rm(testHome,{recursive:true,force:true}));
  const execute=promisify(execFile);
  const cache='/opt/campaign-visual/browsers';
  // Resolution only: no browser launch, install, credential access or network.
  const program=`const {chromium}=require('playwright');
    const before=chromium.executablePath();
    process.env.PLAYWRIGHT_BROWSERS_PATH=${JSON.stringify(cache)};
    console.log(JSON.stringify({before:before.startsWith(${JSON.stringify(cache+'/')}),after:chromium.executablePath().startsWith(${JSON.stringify(cache+'/')})}));`;
  const resolve=async env=>{
    const {stdout}=await execute(process.execPath,['-e',program],{
      cwd:fileURLToPath(new URL('..',import.meta.url)),env:{HOME:testHome,...env},shell:false,timeout:10000,
    });
    return JSON.parse(stdout);
  };
  assert.deepEqual(await resolve({}),{before:false,after:false});
  assert.deepEqual(await resolve(capture.command.options.envs),{before:true,after:true});
});
test('a browser finding is fail, not unavailable',async t=>{
  const {result}=await run(t,{failCheck:true});assert.equal(result.status,'fail');assert.equal(result.files.length,1);
});
for(const failure of ['upload','execute','download','invalid-json','oversized-report','wrong-digest','bad-png','unsafe-path','inconsistent-status','missing-check','nonzero-exit']) {
  test(`${failure} cannot claim a pass and always attempts cleanup`,async t=>{
    const {result,capture}=await run(t,{failure});assert.equal(result.status,'unavailable');assert.equal(capture.killed,true);
    assert.doesNotMatch(JSON.stringify(result),/SECRET/);
  });
}
test('cleanup uncertainty retains evidence but reports unavailable',async t=>{
  const {result}=await run(t,{failure:'cleanup'});assert.equal(result.status,'unavailable');assert.equal(result.cleanup,'unconfirmed');assert.equal(result.assets.length,1);
});
test('already absent is a confirmed cleanup outcome',async t=>{
  const {result}=await run(t,{failure:'already-absent'});assert.equal(result.status,'pass');assert.equal(result.cleanup,'already-absent');
});
test('ambiguous creation is not retried',async t=>{
  const {result,capture}=await run(t,{failure:'create'});assert.equal(result.status,'unavailable');assert.equal(result.cleanup,'creation-uncertain');assert.equal(capture.creates,1);
});

test('progress never claims a live sandbox before creation succeeds or after failure',async t=>{
  const outputDir=await fs.mkdtemp(path.join(os.tmpdir(),'visual-progress-'));t.after(()=>fs.rm(outputDir,{recursive:true,force:true}));
  for (const failure of [undefined,'create','execute','cleanup']) {
    const updates=[];
    const service=createVisualCheck({env:fakeEnv,sandboxFactory:mockSandbox({failure})});
    await service.run({items,outputDir,onProgress:update=>updates.push(update)});
    assert.equal(updates[0].stage,'create');assert.equal(updates[0].status,'started');
    assert.doesNotMatch(updates[0].message,/is running/);
    const failed=updates.findIndex(update=>update.status==='failed');
    if(failed>=0)assert.ok(updates.slice(failed).every(update=>!update.message.includes('is running')));
    if(failure==='create')assert.ok(updates.every(update=>!update.message.includes('is running')));
    else assert.match(updates.find(update=>update.stage==='execute'&&update.status==='started').message,/E2B sandbox is running/);
  }
});
test('simulated progress stays labeled and callback errors cannot skip cleanup',async t=>{
  const outputDir=await fs.mkdtemp(path.join(os.tmpdir(),'visual-progress-sim-'));t.after(()=>fs.rm(outputDir,{recursive:true,force:true}));
  const capture={},updates=[];
  const service=createVisualCheck({env:fakeEnv,sandboxFactory:mockSandbox({capture}),simulated:true});
  const result=await service.run({items,outputDir,onProgress:update=>{updates.push(update);throw new Error('UI observer failed');}});
  assert.ok(updates.every(update=>update.mode==='simulated'&&update.message.startsWith('SIMULATED E2B')));
  assert.ok(updates.every(update=>!update.message.includes('sandbox is running')));
  assert.equal(result.cleanup,'destroyed');assert.equal(capture.killed,true);
});
