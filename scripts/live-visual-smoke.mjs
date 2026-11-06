// Default: local rehearsal. Live use requires explicit consent and inherited credentials.
// Uses fictional fixtures and synthetic AI; never reads an existing campaign or calls an AI provider.
import fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {CampaignEngine} from '../lib/engine.mjs';
import {renderAsset} from '../lib/render.mjs';
import {createVisualCheck} from '../lib/visual-check.mjs';
import {campaign,provider,fakeEnv,sha} from '../test/helpers/visual-fixture.mjs';
import {localVisualSandbox} from '../test/helpers/local-visual-sandbox.mjs';

const live=process.argv.includes('--allow-live-e2b');
if (!live && !process.argv.includes('--prepare')) {
  console.error('Use --prepare for an offline rehearsal. --allow-live-e2b requires prior authorization for the paid sandbox and the two synthetic upload files.');
  process.exit(2);
}
const env=live ? {CAMPAIGN_CONTROL_E2B_ENABLED:'1',E2B_API_KEY:process.env.E2B_API_KEY,E2B_VISUAL_TEMPLATE:process.env.E2B_VISUAL_TEMPLATE} : fakeEnv;
if(live && (!env.E2B_API_KEY || !env.E2B_VISUAL_TEMPLATE)) {
  console.error('No live call made. E2B_API_KEY and E2B_VISUAL_TEMPLATE must be inherited by this process.');process.exit(2);
}
const root=fileURLToPath(new URL('../.local/',import.meta.url));await fs.mkdir(root,{recursive:true});
const directory=await fs.mkdtemp(path.join(root,live?'e2b-live-smoke-':'e2b-preflight-'));
const uploadDir=path.join(directory,'uploads');await fs.mkdir(uploadDir);
let creates=0;
const factory=async(template,options)=>{
  assert.equal(++creates,1,'Only one sandbox creation attempt is allowed.');
  const sandbox=live ? await (await import('e2b')).Sandbox.create(template,options) : await localVisualSandbox();
  const write=sandbox.files.write.bind(sandbox.files);
  sandbox.files.write=async(files,opts)=>{
    assert.deepEqual(files.map(file=>path.basename(file.path)),['input.json','worker.mjs']);
    for(const file of files)await fs.writeFile(path.join(uploadDir,path.basename(file.path)),file.data);
    return write(files,opts);
  };
  return sandbox;
};
const service=createVisualCheck({env,sandboxFactory:factory,simulated:!live});
const visualCheck={...service,run:args=>service.run({...args,onProgress:async update=>{
  await args.onProgress?.(update);if(update.status==='started'||update.status==='failed')console.log(update.message);
}})};
const campaignDir=path.join(directory,'synthetic-campaign');await campaign(campaignDir,3);
const renderer=async input=>{
  const result=await renderAsset(input);
  const file=path.join(input.outputDir,'review.html');
  if(input.asset.id==='WEB-2')await fs.writeFile(file,(await fs.readFile(file,'utf8')).replace('</head>','<style>main{width:1800px;max-width:none}</style></head>'));
  if(input.asset.id==='WEB-3')await fs.writeFile(file,(await fs.readFile(file,'utf8')).replace('</main>','<img src="https://never-fetch.example.invalid/pixel.png" alt="Intentional blocked resource"></main>'));
  return result;
};
const engine=new CampaignEngine({root:directory,campaignDir,provider:provider(),renderAsset:renderer,visualCheck});
await engine.initialize();await engine.openCampaign();
engine.startBrief({brief:'Synthetic E2B integration smoke test only.',useE2B:true});await engine.task;
const result=engine.visualReview();
const receipt={liveVerified:false,mode:live?'e2b':'simulated',sandboxCreates:creates,status:result?.status,cleanup:result?.cleanup,sandboxId:result?.sandboxId||null,
  evidence:result?.files||[],assets:result?.assets||[],lifecycle:result?.lifecycle||[],diagnostics:result?.diagnostics||null,uploads:[]};
for(const name of ['input.json','worker.mjs']) {
  try {const bytes=await fs.readFile(path.join(uploadDir,name));receipt.uploads.push({name,bytes:bytes.length,sha256:sha(bytes)});} catch {}
}
try {
  assert.equal(engine.run.status,'review');assert.equal(engine.run.approval,null);assert.equal(creates,1);
  assert.equal(result.mode,live?'e2b':'simulated');assert.equal(result.status,'fail','The intentional overflow and broken resource must be reported.');
  assert.deepEqual(result.assets.map(asset=>asset.status),['pass','fail','fail']);
  assert.equal(result.assets[1].checks.find(check=>check.id==='horizontal-overflow').status,'fail');
  assert.equal(result.assets[2].checks.find(check=>check.id==='resources').status,'fail');
  assert.ok(['destroyed','already-absent'].includes(result.cleanup));
  assert.equal(result.files.length,4);receipt.liveVerified=live;
  console.log(live?'LIVE E2B smoke test passed; intentional findings and cleanup verified.':'LOCAL ONLY: smoke-test rehearsal passed. E2B has not been contacted.');
} catch {
  process.exitCode=1;console.error('Smoke test did not meet expectations. Inspect the local receipt; do not automatically retry a live create.');
} finally {
  await fs.writeFile(path.join(directory,'receipt.json'),JSON.stringify(receipt,null,2)+'\n');
  console.log(JSON.stringify({evidenceDirectory:directory,mode:receipt.mode,liveVerified:receipt.liveVerified,status:receipt.status,cleanup:receipt.cleanup,diagnostics:receipt.diagnostics,uploads:receipt.uploads},null,2));
}
