import {readFile, writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import path from 'node:path';
import {safeFailure, safeCommandResult, parseWorkerDiagnostic, workerDiagnosticFromCommand} from '../scripts/visual-check-worker.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const remote = '/home/user/campaign-visual';
const request = {requestTimeoutMs:15_000};
export const VISUAL_OPTIONS = Object.freeze({timeoutMs:120_000, requestTimeoutMs:20_000, retries:0,
  allowInternetAccess:false, network:{allowPublicTraffic:false}, lifecycle:{onTimeout:'kill'}, metadata:{purpose:'campaign-control-visual-check'}});
const checkIds = ['content', 'horizontal-overflow', 'resources'];

export function createVisualCheck({env = process.env, sandboxFactory, simulated = false} = {}) {
  const mode = simulated ? 'simulated' : 'e2b';
  function progressMessage(stage, status) {
    const prefix = simulated ? 'SIMULATED E2B · local Chrome' : 'E2B visual check';
    if (status === 'failed') return `${prefix}: ${stage === 'destroy' ? 'cleanup is unconfirmed' : 'unavailable during ' + stage}.`;
    if (stage === 'destroy') return status === 'started'
      ? simulated ? 'SIMULATED E2B: cleaning up the local rehearsal…' : 'Closing the E2B sandbox…'
      : simulated ? 'SIMULATED E2B: local rehearsal cleanup confirmed.' : 'E2B sandbox cleanup confirmed.';
    if (simulated) return ({create:'SIMULATED E2B: preparing the local Chrome rehearsal…', upload:'SIMULATED E2B: preparing selected previews locally…', execute:status === 'started' ? 'SIMULATED E2B: running visual checks in local Chrome…' : 'SIMULATED E2B: local Chrome checks finished.', download:'SIMULATED E2B: collecting local screenshots and findings…'})[stage];
    if (stage === 'create') return status === 'started' ? 'Requesting an E2B sandbox for the visual check…' : 'E2B sandbox is running. Preparing the visual check…';
    if (stage === 'upload') return 'E2B sandbox is running. Sending selected HTML previews…';
    if (stage === 'execute') return status === 'started' ? 'E2B sandbox is running. Starting Chromium visual checks…' : 'E2B browser checks finished. Collecting the results…';
    return 'Retrieving screenshots and findings from E2B…';
  }
  function availability() {
    if (env.CAMPAIGN_CONTROL_E2B_ENABLED !== '1') return {mode, ready:false, message:'E2B execution is disabled on this server.'};
    if (!env.E2B_API_KEY) return {mode, ready:false, message:'E2B API key is not configured on this server.'};
    if (!/^[A-Za-z0-9][A-Za-z0-9_./:-]{0,150}$/.test(env.E2B_VISUAL_TEMPLATE || '')) return {mode, ready:false, message:'A prepared Playwright/Chromium E2B template is required.'};
    return {mode, ready:true, message:simulated ? 'Local rehearsal: screenshots use Chrome on this Mac; no E2B calls.' : 'Ready for one potentially billable E2B visual check per opted-in update.'};
  }
  async function run({items, outputDir, onProgress}) {
    const result = {schemaVersion:1, status:'unavailable', mode:simulated ? 'simulated' : 'e2b', message:'Visual check unavailable.',
      sandboxId:null, cleanup:'not-created', assets:[], files:[], lifecycle:[], viewport:{width:1280,height:900},
      diagnostics:{schemaVersion:1,adapterFailure:null,command:null,worker:null,workerSource:'none',workerRead:'not-requested',diagnosticReadFailure:null,cleanupFailure:null}};
    const setup = availability();
    if (!setup.ready) return {...result, message:setup.message};
    if (!items.length || items.length > 3 || new Set(items.map(item => item.id)).size !== items.length
        || items.some(item => !/^[A-Za-z0-9_.-]{1,100}$/.test(item.id) || typeof item.html !== 'string'
          || Buffer.byteLength(item.html) > 250_000 || hash(item.html) !== item.sha256)) return {...result, message:'No supported, bounded HTML previews are available.'};
    let sandbox;
    let executeRequested=false;
    const captureCommand=value=>{
      result.diagnostics.command=safeCommandResult(value);
      const worker=workerDiagnosticFromCommand(value);
      if(worker){result.diagnostics.worker=worker;result.diagnostics.workerSource='command-output';}
    };
    let stage = 'create';
    const event = async status => {
      result.lifecycle.push({stage, status, at:new Date().toISOString()});
      // Progress reporting must never prevent sandbox cleanup.
      try {await onProgress?.({mode, stage, status, message:progressMessage(stage,status)});} catch {}
    };
    try {
      const worker = await readFile(new URL('../scripts/visual-check-worker.mjs', import.meta.url), 'utf8');
      const factory = sandboxFactory || (async (template, options) => {const {Sandbox} = await import('e2b'); return Sandbox.create(template, options);});
      result.cleanup = 'creation-uncertain'; await event('started');
      sandbox = await factory(env.E2B_VISUAL_TEMPLATE, {...VISUAL_OPTIONS, apiKey:env.E2B_API_KEY});
      result.sandboxId = sandbox.sandboxId; result.cleanup = 'pending'; await event('completed');
      stage = 'upload'; await event('started');
      await sandbox.files.write([{path:`${remote}/input.json`, data:JSON.stringify({schemaVersion:1, items})},
        {path:`${remote}/worker.mjs`, data:worker}], request);
      await event('completed'); stage = 'execute'; await event('started');
      executeRequested=true;
      // Playwright resolves its browser cache when imported. Supply the template's
      // public install path before Node starts; never forward the host environment.
      const execution = await sandbox.commands.run(`node ${remote}/worker.mjs`, {cwd:remote, timeoutMs:60_000, requestTimeoutMs:70_000,
        envs:{PLAYWRIGHT_BROWSERS_PATH:'/opt/campaign-visual/browsers'}});
      captureCommand(execution);
      if (execution.exitCode !== 0) throw Object.assign(new Error('Worker failed.'),{name:'CommandExitError',exitCode:execution.exitCode});
      await event('completed'); stage = 'download'; await event('started');
      const raw = await sandbox.files.read(`${remote}/report.json`, {...request, format:'text'});
      if (typeof raw !== 'string' || Buffer.byteLength(raw) > 50_000) throw new Error('Invalid report size.');
      const report = JSON.parse(raw);
      if (report.schemaVersion !== 1 || report.viewport?.width !== 1280 || report.viewport?.height !== 900
          || !Array.isArray(report.assets) || report.assets.length !== items.length) throw new Error('Invalid report.');
      for (const [index, item] of items.entries()) {
        const asset = report.assets[index];
        if (asset.id !== item.id || asset.inputSha256 !== item.sha256 || !Array.isArray(asset.checks) || asset.checks.length !== 3
            || checkIds.some(id => asset.checks.filter(c => c.id === id && ['pass','fail'].includes(c.status) && typeof c.message === 'string' && c.message.length < 300).length !== 1)
            || asset.status !== (asset.checks.every(c => c.status === 'pass') ? 'pass' : 'fail')
            || asset.screenshot?.filename !== `asset-${index}.png` || !Number.isInteger(asset.screenshot.bytes)
            || asset.screenshot.bytes < 24 || asset.screenshot.bytes > 2_000_000) throw new Error('Invalid findings.');
        const png = Buffer.from(await sandbox.files.read(`${remote}/asset-${index}.png`, {...request, format:'bytes'}));
        if (png.length !== asset.screenshot.bytes || hash(png) !== asset.screenshot.sha256
            || !png.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))
            || png.toString('ascii',12,16) !== 'IHDR' || png.readUInt32BE(16) !== 1280 || png.readUInt32BE(20) !== 900) throw new Error('Invalid screenshot.');
        await writeFile(path.join(outputDir, `asset-${index}.png`), png);
        result.files.push({path:`asset-${index}.png`, mime:'image/png', role:'visual-check-evidence', sha256:hash(png), bytes:png.length});
        result.assets.push({id:item.id, inputSha256:item.sha256, status:asset.status,
          checks:asset.checks.map(({id,status,message}) => ({id,status,message})), screenshot:`asset-${index}.png`});
      }
      result.status = result.assets.every(a => a.status === 'pass') ? 'pass' : 'fail';
      result.message = result.status === 'pass' ? 'The selected previews passed the three limited browser checks.' : 'One or more selected previews failed a browser check.';
      await event('completed');
    } catch (error) {
      if(stage==='execute'&&!result.diagnostics.command)captureCommand(error);
      result.diagnostics.adapterFailure=safeFailure(error,stage);
      result.status = 'unavailable'; result.message = `Visual check unavailable during ${stage}. Provider details were withheld.`; await event('failed');
    } finally {
      if (sandbox) {
        // A bounded, best-effort read must never skip or replace sandbox cleanup.
        if(executeRequested) {
          try {
            const raw=await sandbox.files.read(`${remote}/diagnostic.json`,{format:'text',requestTimeoutMs:5_000});
            try {
              result.diagnostics.worker=parseWorkerDiagnostic(raw);
              result.diagnostics.workerSource='file';result.diagnostics.workerRead='retained';
            } catch {result.diagnostics.workerRead='invalid';}
          } catch(error) {
            result.diagnostics.workerRead='unavailable';result.diagnostics.diagnosticReadFailure=safeFailure(error,'diagnostic-read');
          }
        }
        stage = 'destroy'; await event('started');
        try {
          const killed = await sandbox.kill(request);
          if (typeof killed !== 'boolean') throw new Error('Unknown cleanup.');
          result.cleanup = killed ? 'destroyed' : 'already-absent'; await event('completed');
        } catch(error) {
          result.diagnostics.cleanupFailure=safeFailure(error,'destroy');
          result.cleanup = 'unconfirmed'; result.status = 'unavailable'; result.message = 'Sandbox cleanup is unconfirmed. Check the recorded sandbox ID in E2B; requested expiry is 120 seconds.'; await event('failed');
        }
      }
    }
    return result;
  }
  return {availability, run, mode};
}
