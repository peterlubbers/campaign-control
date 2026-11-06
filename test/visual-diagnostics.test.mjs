import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {constants} from 'node:fs';
import {runVisualWorker,parseWorkerDiagnostic,diagnosticFromOutput,DIAGNOSTIC_PREFIX,safeFailure,safeCommandResult,workerDiagnosticFromCommand} from '../scripts/visual-check-worker.mjs';
import {createVisualCheck} from '../lib/visual-check.mjs';
import {sha,fakeEnv,fixturePNG,engineFixture,provider} from './helpers/visual-fixture.mjs';
import {CampaignEngine} from '../lib/engine.mjs';
import {renderAsset} from '../lib/render.mjs';

const secret='e2b_FICTIONAL_SECRET_DO_NOT_RETAIN';
const copy='PRIVATE_CAMPAIGN_COPY_CANARY';
const contaminated=`${secret} ${Buffer.from(secret).toString('base64')} ${copy} password=unlabelled-private https://invalid.example/private?token=hidden`;
const html=`<html><body><h1>${copy}</h1></body></html>`;
const items=[{id:'WEB-1',html,sha256:sha(html)}];
const modulePath='/opt/campaign-visual/node_modules/playwright/index.js';
const executable='/opt/campaign-visual/browsers/chromium-fictional/chrome';
const failedRecord={schemaVersion:1,status:'failed',stage:'browser-launch',assetIndex:null,checks:{browserExecutableExists:false},
  failure:{stage:'browser-launch',name:'Error',code:null,category:'browser-missing',exitCode:null},cleanupFailures:[],recordingFailed:false};

function assertPrivate(value) {
  const text=typeof value==='string'?value:JSON.stringify(value);
  for(const forbidden of [secret,Buffer.from(secret).toString('base64'),copy,'unlabelled-private','invalid.example',modulePath,executable])assert.ok(!text.includes(forbidden),`Unexpected sensitive field: ${forbidden}`);
}
async function directory(t,prefix='visual-diagnostics-') {
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),prefix));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));return dir;
}
function fakeBrowser({launchError,screenshotError,closeError}={}) {
  const events=[];
  let evaluations=0;
  return {events,chromium:{
    executablePath:()=>executable,
    launch:async()=>{
      events.push('launch');if(launchError)throw launchError;
      return {
        newContext:async()=>({route:async()=>{},newPage:async()=>({on:()=>{},setContent:async()=>{},
          evaluate:async()=>++evaluations%2===1?undefined:{hasContent:true,overflow:false,brokenImages:0},
          screenshot:async()=>{events.push('screenshot');if(screenshotError)throw screenshotError;return fixturePNG();}}),
          close:async()=>{events.push('context-close');}}),
        close:async()=>{events.push('browser-close');if(closeError)throw closeError;},
      };
    },
  }};
}
async function worker(t,{browser=fakeBrowser(),...overrides}={}) {
  const dir=await directory(t);
  await fs.writeFile(path.join(dir,'input.json'),JSON.stringify({schemaVersion:1,items}));
  const output=[];
  const outcome=await runVisualWorker({directory:dir,loadBrowser:()=>({chromium:browser.chromium,modulePath,playwrightVersion:'1.58.2',coreVersion:'1.58.2'}),
    browserCachePath:'/opt/campaign-visual/browsers',checkAccess:async()=>{},emit:text=>output.push(text),...overrides});
  assertPrivate(outcome.diagnostic);assertPrivate(output.join(''));
  return {outcome,dir,output:output.join(''),browser};
}

test('worker records successful stages and browser checks without paths or campaign copy',async t=>{
  const {outcome,dir,output,browser}=await worker(t);
  assert.equal(outcome.ok,true);assert.equal(outcome.diagnostic.stage,'complete');
  assert.equal(outcome.diagnostic.checks.browserCacheMatchesTemplate,true);
  assert.equal(outcome.diagnostic.checks.modulePathMatchesTemplate,true);
  assert.equal(outcome.diagnostic.checks.playwrightVersionMatchesTemplate,true);
  assert.equal(outcome.diagnostic.checks.playwrightCoreVersionMatchesTemplate,true);
  assert.equal(outcome.diagnostic.checks.browserExecutableRunnable,true);
  assert.equal(outcome.diagnostic.failure,null);
  assert.deepEqual(parseWorkerDiagnostic(await fs.readFile(path.join(dir,'diagnostic.json'),'utf8')),outcome.diagnostic);
  assert.deepEqual(diagnosticFromOutput(output),outcome.diagnostic);
  assert.deepEqual(browser.events,['launch','screenshot','context-close','browser-close']);
});
test('module-load failure retains only known error identity and stage',async t=>{
  const error=Object.assign(new Error(contaminated),{code:'MODULE_NOT_FOUND',stack:contaminated,private:copy});
  const {outcome}=await worker(t,{loadBrowser:()=>{throw error;}});
  assert.equal(outcome.ok,false);assert.equal(outcome.diagnostic.failure.stage,'module-load');
  assert.equal(outcome.diagnostic.failure.category,'module-missing');assert.equal(outcome.diagnostic.failure.code,'MODULE_NOT_FOUND');
});
test('package version mismatch is reported as booleans without retaining arbitrary version data',async t=>{
  const browser=fakeBrowser();
  const {outcome}=await worker(t,{browser,loadBrowser:()=>({chromium:browser.chromium,modulePath,playwrightVersion:secret,coreVersion:'1.58.2'})});
  assert.equal(outcome.diagnostic.checks.playwrightVersionMatchesTemplate,false);
  assert.equal(outcome.diagnostic.checks.playwrightCoreVersionMatchesTemplate,true);
  assert.equal(typeof outcome.diagnostic.checks.templatePlatformMatches,'boolean');
});
test('missing OS dependency messages retain only the browser-launch category',async t=>{
  for(const message of ['Host system is missing dependencies to run browsers.','error while loading shared libraries: libfictional.so']) {
    const browser=fakeBrowser({launchError:new Error(message+' '+contaminated)});
    const {outcome}=await worker(t,{browser});
    assert.equal(outcome.ok,false);assert.equal(outcome.diagnostic.failure.stage,'browser-launch');
    assert.equal(outcome.diagnostic.failure.category,'browser-dependencies');
  }
});
test('missing browser retains cache mismatch and missing executable without raw path',async t=>{
  const browser=fakeBrowser({launchError:new Error('Executable doesn\'t exist at '+contaminated)});
  const {outcome}=await worker(t,{browser,browserCachePath:'/private/'+secret,checkAccess:async()=>{throw Object.assign(new Error(contaminated),{code:'ENOENT'});}});
  assert.equal(outcome.diagnostic.stage,'browser-launch');
  assert.equal(outcome.diagnostic.failure.category,'browser-missing');
  assert.equal(outcome.diagnostic.checks.browserCacheMatchesTemplate,false);
  assert.equal(outcome.diagnostic.checks.browserExecutableExists,false);
});
test('browser access checks distinguish present executable from missing execute permission',async t=>{
  const browser=fakeBrowser({launchError:Object.assign(new Error(contaminated),{code:'EACCES'})});
  const {outcome}=await worker(t,{browser,checkAccess:async(_path,mode)=>{if(mode===constants.X_OK)throw new Error(contaminated);}});
  assert.equal(outcome.diagnostic.checks.browserExecutableExists,true);
  assert.equal(outcome.diagnostic.checks.browserExecutableReadable,true);
  assert.equal(outcome.diagnostic.checks.browserExecutableRunnable,false);
  assert.equal(outcome.diagnostic.failure.category,'permission-denied');
});
test('default headless shell is checked separately from the Chromium executablePath result',async t=>{
  const browser=fakeBrowser({launchError:new Error('Executable doesn\'t exist at '+contaminated)});
  const {outcome}=await worker(t,{browser,checkAccess:async filename=>{if(filename!==executable)throw new Error(contaminated);}});
  assert.equal(outcome.diagnostic.checks.browserExecutableExists,true);
  assert.equal(outcome.diagnostic.checks.templateHeadlessShellExists,false);
  assert.equal(outcome.diagnostic.checks.templateHeadlessShellRunnable,false);
  assert.equal(outcome.diagnostic.failure.category,'browser-missing');
});
test('screenshot failure survives later browser cleanup failure',async t=>{
  const browser=fakeBrowser({screenshotError:Object.assign(new Error(contaminated),{name:'TimeoutError'}),closeError:new Error(contaminated)});
  const {outcome}=await worker(t,{browser});
  assert.equal(outcome.diagnostic.failure.stage,'screenshot');assert.equal(outcome.diagnostic.failure.assetIndex,0);
  assert.equal(outcome.diagnostic.failure.category,'timeout');
  assert.equal(outcome.diagnostic.cleanupFailures[0].stage,'browser-close');
  assert.deepEqual(browser.events,['launch','screenshot','context-close','browser-close']);
});
test('diagnostic write failure still emits a safe fallback record and closes the browser',async t=>{
  const {outcome,output,browser}=await worker(t,{persist:async()=>{throw new Error(contaminated);}});
  assert.equal(outcome.ok,true);assert.equal(outcome.diagnostic.recordingFailed,true);
  assert.equal(diagnosticFromOutput(output).recordingFailed,true);assert.ok(browser.events.includes('browser-close'));
});
test('unknown exception fields and arbitrary remote diagnostic fields are discarded',()=>{
  assertPrivate(safeFailure({name:secret,code:copy,message:contaminated,exitCode:secret},'execute'));
  const parsed=parseWorkerDiagnostic(JSON.stringify({...failedRecord,message:contaminated,stack:contaminated,env:{KEY:secret},
    checks:{...failedRecord.checks,browserCacheMatchesTemplate:secret,rawPath:contaminated},
    failure:{...failedRecord.failure,name:secret,code:copy,message:contaminated,exitCode:secret}}));
  assertPrivate(parsed);assert.equal(parsed.failure.name,'UnknownError');assert.equal(parsed.failure.code,null);
  assert.equal(parsed.checks.browserCacheMatchesTemplate,undefined);
  assert.throws(()=>parseWorkerDiagnostic('x'.repeat(12001)));
  assert.equal(diagnosticFromOutput(contaminated),null);
});
test('throwing exception getters cannot expose data or break safe error capture',()=>{
  const error=Object.fromEntries(['name','code','message','stdout','stderr','exitCode'].map(key=>[key,undefined]));
  for(const key of Object.keys(error))Object.defineProperty(error,key,{get(){throw new Error(contaminated);}});
  assertPrivate(safeFailure(error,'execute'));
  assert.deepEqual(safeCommandResult(error),{exitCode:null,stdoutPresent:false,stderrPresent:false});
  assert.equal(workerDiagnosticFromCommand(error),null);
});

function sandboxFixture({readError,raw=JSON.stringify(failedRecord),commandError,killError}={}) {
  const events=[];
  const error=commandError||Object.assign(new Error(contaminated),{name:'CommandExitError',exitCode:1,stdout:contaminated,
    stderr:contaminated+'\n'+DIAGNOSTIC_PREFIX+JSON.stringify({...failedRecord,untrusted:contaminated})+'\n'});
  const sandbox={sandboxId:'synthetic-diagnostic-only',
    files:{write:async files=>{assert.equal(files.length,2);events.push('upload');},
      read:async(file,options)=>{events.push('diagnostic-read');assert.equal(file,'/home/user/campaign-visual/diagnostic.json');assert.equal(options.requestTimeoutMs,5000);if(readError)throw readError;return raw;}},
    commands:{run:async()=>{events.push('execute');throw error;}},
    kill:async()=>{events.push('kill');if(killError)throw killError;return true;},
  };
  let creates=0;
  return {events,factory:async(_template,options)=>{assert.equal(++creates,1);assert.equal(options.timeoutMs,120000);assert.equal(options.retries,0);return sandbox;}};
}
async function adapter(t,options={}) {
  const fixture=sandboxFixture(options),outputDir=await directory(t);
  const service=createVisualCheck({env:fakeEnv,sandboxFactory:fixture.factory});
  const result=await service.run({items,outputDir});assertPrivate(result);
  return {result,...fixture,service,outputDir};
}
test('command exception retains exit code, worker stage, and safe checks before destroying sandbox',async t=>{
  const {result,events}=await adapter(t);
  assert.equal(result.status,'unavailable');assert.equal(result.cleanup,'destroyed');
  assert.equal(result.diagnostics.command.exitCode,1);assert.equal(result.diagnostics.command.stderrPresent,true);
  assert.equal(result.diagnostics.adapterFailure.name,'CommandExitError');
  assert.equal(result.diagnostics.worker.failure.stage,'browser-launch');assert.equal(result.diagnostics.workerSource,'file');
  assert.deepEqual(events,['upload','execute','diagnostic-read','kill']);
});
test('failed diagnostic read keeps safe command-output fallback and still destroys sandbox',async t=>{
  const {result,events}=await adapter(t,{readError:Object.assign(new Error(contaminated),{name:'TimeoutError'})});
  assert.equal(result.diagnostics.workerRead,'unavailable');assert.equal(result.diagnostics.workerSource,'command-output');
  assert.equal(result.diagnostics.diagnosticReadFailure.category,'timeout');assert.equal(result.cleanup,'destroyed');
  assert.equal(events.at(-1),'kill');
});
test('invalid or oversized remote diagnostic never leaks data or suppresses cleanup',async t=>{
  for(const raw of [contaminated,JSON.stringify({stage:secret}),contaminated.repeat(1000)]) {
    const {result}=await adapter(t,{raw});assert.equal(result.diagnostics.workerRead,'invalid');
    assert.equal(result.diagnostics.workerSource,'command-output');assert.equal(result.cleanup,'destroyed');
  }
});
test('transport error and cleanup failure remain separate without invented worker evidence',async t=>{
  const {result}=await adapter(t,{commandError:Object.assign(new Error(contaminated),{name:'ConnectError',code:'ECONNRESET'}),
    readError:new Error(contaminated),killError:Object.assign(new Error(contaminated),{name:'TimeoutError'})});
  assert.equal(result.diagnostics.adapterFailure.category,'transport-error');assert.equal(result.diagnostics.worker,null);
  assert.equal(result.diagnostics.cleanupFailure.category,'timeout');assert.equal(result.cleanup,'unconfirmed');
});
test('safe diagnostics persist in the engine report and survive restart',async t=>{
  const root=await directory(t,'visual-diagnostic-engine-'),fixture=sandboxFixture();
  const visualCheck=createVisualCheck({env:fakeEnv,sandboxFactory:fixture.factory});
  const engine=await engineFixture(root,visualCheck);
  engine.startBrief({brief:'Synthetic diagnostic persistence test.',useE2B:true});await engine.task;
  const visual=engine.visualReview();assert.equal(visual.diagnostics.worker.failure.stage,'browser-launch');
  const artifact=visual.files.find(file=>file.path==='visual-report.json');
  const saved=await fs.readFile(path.join(engine.artifactDir,artifact.artifactPath),'utf8');assertPrivate(saved);
  assert.equal(JSON.parse(saved).diagnostics.command.exitCode,1);
  const restored=new CampaignEngine({root,campaignDir:root,provider:provider(),renderAsset,visualCheck});await restored.initialize();
  assert.deepEqual(restored.visualReview().diagnostics,visual.diagnostics);
});
