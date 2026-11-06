// View a completed synthetic E2B run in the existing approval UI. No credentials
// or provider calls are used; the saved evidence is copied before initialization.
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {CampaignEngine,containedFile} from '../lib/engine.mjs';
import {createApplication} from '../server.mjs';
import {createVisualCheck} from '../lib/visual-check.mjs';

const ROOT=fileURLToPath(new URL('../',import.meta.url));
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const stopped=async()=>{throw new Error('Saved review is read-only.');};
const provider={providerStatus:()=>({configured:false,connected:false,provider:'saved-review',model:'saved-results',
  message:'Saved E2B review. New runs and approvals are disabled.'}),interpretBrief:stopped,proposeAssets:stopped,auditAssets:stopped};

export async function latestVerifiedRun(localRoot=path.join(ROOT,'.local')) {
  const candidates=[];
  for(const entry of await fs.readdir(localRoot,{withFileTypes:true})) {
    if(!entry.isDirectory()||!/^e2b-live-smoke-[A-Za-z0-9]{6}$/.test(entry.name))continue;
    try {
      const filename=path.join(localRoot,entry.name,'receipt.json');
      const receipt=JSON.parse(await fs.readFile(filename,'utf8'));
      if(receipt.liveVerified===true&&receipt.mode==='e2b'&&['destroyed','already-absent'].includes(receipt.cleanup)) {
        candidates.push({directory:path.join(localRoot,entry.name),mtime:(await fs.stat(filename)).mtimeMs});
      }
    }catch{}
  }
  candidates.sort((a,b)=>b.mtime-a.mtime);
  if(!candidates.length)throw new Error('No verified saved live run was found.');
  return candidates[0].directory;
}

export async function createSavedVisualReview(evidenceDirectory) {
  const source=path.resolve(evidenceDirectory);
  const receipt=JSON.parse(await fs.readFile(path.join(source,'receipt.json'),'utf8'));
  if(receipt.liveVerified!==true||receipt.mode!=='e2b'||receipt.sandboxCreates!==1||!['destroyed','already-absent'].includes(receipt.cleanup))throw new Error('A completed, verified E2B smoke receipt is required.');
  const campaignDir=path.join(source,'synthetic-campaign');
  if(!Array.isArray(receipt.evidence)||receipt.evidence.length<2||receipt.evidence.length>4)throw new Error('Saved evidence is incomplete.');
  for(const item of receipt.evidence) {
    if(!['asset-0.png','asset-1.png','asset-2.png','visual-report.json'].includes(item.path))throw new Error('Unexpected evidence file.');
    const bytes=await fs.readFile(await containedFile(campaignDir,item.artifactPath));
    if(bytes.length!==item.bytes||hash(bytes)!==item.sha256)throw new Error('Saved evidence changed; review stopped.');
  }
  const temporary=await fs.mkdtemp(path.join(os.tmpdir(),'cc-saved-e2b-review-'));
  let server;
  try {
    const copy=path.join(temporary,'synthetic-campaign');
    await fs.cp(campaignDir,copy,{recursive:true,filter:async filename=>{
      const stat=await fs.lstat(filename);
      if(!stat.isDirectory()&&!stat.isFile())throw new Error('Saved campaign must contain regular files only.');
      return true;
    }});
    const engine=new CampaignEngine({root:ROOT,campaignDir:copy,provider,renderAsset:stopped,visualCheck:createVisualCheck({env:{}})});
    ({server}=await createApplication({root:ROOT,engine,env:{}}));
    const visual=engine.visualReview();
    if(visual?.current!==true||visual?.mode!=='e2b'||visual?.sandboxId!==receipt.sandboxId||visual?.status!==receipt.status||visual?.files?.length!==receipt.evidence.length)throw new Error('Saved review is no longer bound to the recorded candidate.');
    const handle=server.listeners('request')[0];
    server.removeAllListeners('request');
    server.on('request',(request,response)=>{
      // Opening the campaign is navigation; serve the current snapshot instead
      // of invoking the normal mutation route. All other writes stay disabled.
      if(request.method==='POST'&&request.url==='/api/campaign/open') {
        request.method='GET';request.url='/api/state';request.resume();
      }
      if(!['GET','HEAD'].includes(request.method)) {
        response.writeHead(405,{'Content-Type':'application/json','Cache-Control':'no-store'});
        response.end(JSON.stringify({error:'Saved E2B review is read-only. New runs, edits, approvals and publication are disabled.'}));
        return;
      }
      void handle(request,response);
    });
    const close=async()=>{
      server.closeAllConnections();await new Promise(resolve=>server.close(()=>resolve()));
      await fs.rm(temporary,{recursive:true,force:true});
    };
    return {server,engine,receipt,close,temporary};
  }catch(error){
    if(server){server.closeAllConnections();await new Promise(resolve=>server.close(()=>resolve()));}
    await fs.rm(temporary,{recursive:true,force:true});throw error;
  }
}

if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  let review;
  try {
    if(process.argv.length>3)throw new Error('Supply at most one saved run directory.');
    const directory=process.argv[2]?path.resolve(process.argv[2]):await latestVerifiedRun();
    review=await createSavedVisualReview(directory);
    await new Promise((resolve,reject)=>{review.server.once('error',reject);review.server.listen(8144,'127.0.0.1',resolve);});
    console.log('SAVED REAL E2B REVIEW — http://127.0.0.1:8144');
    console.log('The smoke test passed. Fail findings are expected for the intentional overflow and blocked-image fixtures.');
    console.log('Open the campaign, select Open version, then view E2B visual check. This is view-only; no new sandbox or AI calls. Ctrl-C stops the viewer.');
    console.log('Saved evidence: '+directory);
    const stop=()=>{void review.close().then(()=>process.exit(0));};
    process.once('SIGINT',stop);process.once('SIGTERM',stop);
  }catch{
    if(review)await review.close();
    console.error('Saved review could not open. Verify the receipt and evidence; ensure local port 8144 is free. No remote call was made.');
    process.exitCode=1;
  }
}
