// Dedicated worker: only the supplied HTML is inspected. No app, keys or Drive access.
import {readFile, writeFile, access} from 'node:fs/promises';
import {constants} from 'node:fs';
import {createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import path from 'node:path';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
export const VIEWPORT = {width:1280, height:900};
export const DIAGNOSTIC_PREFIX = 'CC_VISUAL_DIAGNOSTIC_V1:';
export const DIAGNOSTIC_LIMIT = 12_000;
const cacheRoot = '/opt/campaign-visual/browsers';
// Expected Linux x64 headless shell for the template's pinned Playwright 1.58.2.
// executablePath() reports regular Chromium, which is not the default headless binary.
const templateHeadlessShell = `${cacheRoot}/chromium_headless_shell-1208/chrome-headless-shell-linux64/chrome-headless-shell`;
const stages = new Set(['module-load','browser-path','input-read','input-validate','browser-launch','context-create','route-setup','page-create','content-load','font-ready','measure','screenshot','screenshot-write','context-close','browser-close','report-write','complete']);
const adapterStages = new Set(['create','upload','execute','download','diagnostic-read','destroy']);
const errorNames = new Set(['Error','TypeError','SyntaxError','RangeError','TimeoutError','AbortError','CommandExitError','SandboxError','AuthenticationError','SandboxNotFoundError','SandboxNotRunningError','SandboxUnreachableError','ConnectError']);
const errorCodes = new Set(['ENOENT','EACCES','EPERM','ENOTDIR','ENOMEM','ENOSPC','EIO','EPIPE','ECONNRESET','ECONNREFUSED','ETIMEDOUT','ENOTFOUND','ABORT_ERR','ERR_MODULE_NOT_FOUND','MODULE_NOT_FOUND','ERR_DLOPEN_FAILED']);
const categories = new Set(['module-missing','file-missing','permission-denied','timeout','aborted','browser-missing','browser-dependencies','browser-exited','invalid-input','command-exit','transport-error','unexpected-error']);
const checkNames = ['inputDirectoryMatchesTemplate','browserCacheConfigured','browserCacheMatchesTemplate','launchOverridesUsed','moduleResolved','modulePathMatchesTemplate','playwrightVersionMatchesTemplate','playwrightCoreVersionMatchesTemplate','templatePlatformMatches','browserPathAvailable','browserPathMatchesTemplate','browserExecutableExists','browserExecutableReadable','browserExecutableRunnable','templateHeadlessShellExists','templateHeadlessShellReadable','templateHeadlessShellRunnable'];
const indexOrNull = value => Number.isInteger(value) && value >= 0 && value < 3 ? value : null;
const exitOrNull = value => Number.isInteger(value) && value >= -1 && value <= 255 ? value : null;
const get = (value, key) => {try {return value?.[key];} catch {return undefined;}};

// Never retain arbitrary messages, stacks, paths, HTML, URLs or environment values.
export function safeFailure(error, stage, assetIndex = null) {
  const rawName=get(error,'name'),rawCode=get(error,'code'),rawMessage=get(error,'message');
  const name = errorNames.has(rawName) ? rawName : 'UnknownError';
  const code = errorCodes.has(rawCode) ? rawCode : null;
  const message = typeof rawMessage === 'string' ? rawMessage.slice(0,4096) : '';
  let category = 'unexpected-error';
  if (['ERR_MODULE_NOT_FOUND','MODULE_NOT_FOUND'].includes(code)) category = 'module-missing';
  else if (code === 'ENOENT') category = 'file-missing';
  else if (['EACCES','EPERM'].includes(code)) category = 'permission-denied';
  else if (name === 'TimeoutError' || code === 'ETIMEDOUT') category = 'timeout';
  else if (name === 'AbortError' || code === 'ABORT_ERR') category = 'aborted';
  else if (stage === 'browser-launch' && /Executable doesn.t exist/i.test(message)) category = 'browser-missing';
  else if (stage === 'browser-launch' && /missing dependencies|error while loading shared libraries/i.test(message)) category = 'browser-dependencies';
  else if (stage === 'browser-launch' && /browser has been closed|process did exit|Target closed/i.test(message)) category = 'browser-exited';
  else if (stage === 'input-validate') category = 'invalid-input';
  else if (name === 'CommandExitError') category = 'command-exit';
  else if (name === 'ConnectError' || ['ECONNRESET','ECONNREFUSED','ENOTFOUND','EPIPE'].includes(code)) category = 'transport-error';
  return {stage:stages.has(stage)||adapterStages.has(stage)?stage:'unknown',assetIndex:indexOrNull(assetIndex),name,code,category,exitCode:exitOrNull(get(error,'exitCode'))};
}

function sanitizeFailure(value) {
  if (!value || typeof value !== 'object') return null;
  return {stage:stages.has(value.stage)||adapterStages.has(value.stage)?value.stage:'unknown',assetIndex:indexOrNull(value.assetIndex),
    name:errorNames.has(value.name)?value.name:'UnknownError',code:errorCodes.has(value.code)?value.code:null,
    category:categories.has(value.category)?value.category:'unexpected-error',exitCode:exitOrNull(value.exitCode)};
}
export function sanitizeWorkerDiagnostic(value) {
  if (!value || value.schemaVersion !== 1 || !['running','complete','failed'].includes(value.status) || !stages.has(value.stage)) throw new Error('Invalid worker diagnostic.');
  return {schemaVersion:1,status:value.status,stage:value.stage,assetIndex:indexOrNull(value.assetIndex),
    checks:Object.fromEntries(checkNames.filter(name=>typeof value.checks?.[name]==='boolean').map(name=>[name,value.checks[name]])),
    failure:sanitizeFailure(value.failure),cleanupFailures:Array.isArray(value.cleanupFailures)?value.cleanupFailures.slice(0,2).map(sanitizeFailure).filter(Boolean):[],
    recordingFailed:value.recordingFailed === true};
}
export function parseWorkerDiagnostic(raw) {
  if (typeof raw !== 'string' || Buffer.byteLength(raw) > DIAGNOSTIC_LIMIT) throw new Error('Invalid worker diagnostic size.');
  return sanitizeWorkerDiagnostic(JSON.parse(raw));
}
export function diagnosticFromOutput(text) {
  if (typeof text !== 'string') return null;
  const tail = text.slice(-DIAGNOSTIC_LIMIT * 2), start = tail.lastIndexOf(DIAGNOSTIC_PREFIX);
  if (start < 0) return null;
  try {return parseWorkerDiagnostic(tail.slice(start+DIAGNOSTIC_PREFIX.length).split('\n')[0]);} catch {return null;}
}
export function safeCommandResult(value) {
  const stdout=get(value,'stdout'),stderr=get(value,'stderr');
  return {exitCode:exitOrNull(get(value,'exitCode')),stdoutPresent:typeof stdout==='string'&&stdout.length>0,
    stderrPresent:typeof stderr==='string'&&stderr.length>0};
}
export function workerDiagnosticFromCommand(value) {
  return diagnosticFromOutput(get(value,'stderr'))||diagnosticFromOutput(get(value,'stdout'));
}

export async function inspectPreviews({chromium, directory = process.cwd(), launchOptions = {}, step = async (_stage, operation) => operation()}) {
  const input = await step('input-read',async()=>JSON.parse(await readFile(path.join(directory,'input.json'),'utf8')));
  await step('input-validate',async()=>{
    if (input.schemaVersion !== 1 || !Array.isArray(input.items) || !input.items.length || input.items.length > 3) throw new Error('Invalid input.');
    for (const item of input.items) {
      if (!/^[A-Za-z0-9_.-]{1,100}$/.test(item.id) || typeof item.html !== 'string' || Buffer.byteLength(item.html) > 250_000 || hash(item.html) !== item.sha256) throw new Error('Invalid preview.');
    }
  });
  const browser = await step('browser-launch',()=>chromium.launch({headless:true,...launchOptions}));
  const assets = [];
  try {
    for (const [index, item] of input.items.entries()) {
      const context = await step('context-create',()=>browser.newContext({viewport:VIEWPORT, deviceScaleFactor:1, javaScriptEnabled:false, serviceWorkers:'block', acceptDownloads:false}),index);
      try {
        // External resources are deliberately unavailable. Missing/blocked resources fail the check.
        await step('route-setup',()=>context.route('**/*',route=>route.abort()),index);
        const page = await step('page-create',()=>context.newPage(),index);
        let failedRequests = 0;
        page.on('requestfailed', () => {failedRequests++;});
        await step('content-load',()=>page.setContent(item.html,{waitUntil:'load',timeout:10_000}),index);
        await step('font-ready',()=>page.evaluate(()=>document.fonts.ready),index);
        const measured = await step('measure',()=>page.evaluate(() => ({
          hasContent:Boolean(document.body?.innerText.trim()),
          overflow:Math.max(document.documentElement.scrollWidth, document.body?.scrollWidth || 0) > innerWidth + 1,
          brokenImages:[...document.images].filter(image => !image.complete || image.naturalWidth === 0).length,
        })),index);
        const checks = [
          {id:'content', status:measured.hasContent ? 'pass' : 'fail', message:measured.hasContent ? 'The rendered preview has text content.' : 'The rendered preview has no visible text.'},
          {id:'horizontal-overflow', status:measured.overflow ? 'fail' : 'pass', message:measured.overflow ? 'The page extends beyond the 1280px viewport.' : 'The page fits the 1280px viewport horizontally.'},
          {id:'resources', status:failedRequests || measured.brokenImages ? 'fail' : 'pass', message:failedRequests || measured.brokenImages ? `${failedRequests} failed/blocked resource requests; ${measured.brokenImages} broken images.` : 'No failed/blocked resource requests or broken images.'},
        ];
        const screenshot = await step('screenshot',async()=>{
          const png=await page.screenshot({type:'png',fullPage:false,animations:'disabled',timeout:10_000});
          if(png.length>2_000_000)throw new Error('Screenshot size exceeded.');
          return png;
        },index);
        const filename = `asset-${index}.png`;
        await step('screenshot-write',()=>writeFile(path.join(directory,filename),screenshot),index);
        assets.push({id:item.id, inputSha256:item.sha256, status:checks.every(c => c.status === 'pass') ? 'pass' : 'fail', checks,
          screenshot:{filename, sha256:hash(screenshot), bytes:screenshot.length}});
      } finally {await step('context-close',()=>context.close(),index);}
    }
  } finally {await step('browser-close',()=>browser.close());}
  const report = {schemaVersion:1, viewport:VIEWPORT, assets};
  await step('report-write',()=>writeFile(path.join(directory,'report.json'),JSON.stringify(report)));
  return report;
}

function loadTemplateBrowser() {
  const require = createRequire('/opt/campaign-visual/package.json');
  const modulePath=require.resolve('playwright'),fromPlaywright=createRequire(modulePath);
  return {chromium:require('playwright').chromium,modulePath,
    playwrightVersion:require('playwright/package.json').version,coreVersion:fromPlaywright('playwright-core/package.json').version};
}
export async function runVisualWorker({directory=process.cwd(),launchOptions={},loadBrowser=loadTemplateBrowser,
  browserCachePath=process.env.PLAYWRIGHT_BROWSERS_PATH,checkAccess=access,persist=writeFile,emit=text=>process.stderr.write(text)}={}) {
  const record={schemaVersion:1,status:'running',stage:'module-load',assetIndex:null,checks:{
    inputDirectoryMatchesTemplate:directory==='/home/user/campaign-visual',browserCacheConfigured:typeof browserCachePath==='string'&&browserCachePath.length>0,
    browserCacheMatchesTemplate:browserCachePath===cacheRoot,launchOverridesUsed:Object.keys(launchOptions).length>0,
    templatePlatformMatches:process.platform==='linux'&&process.arch==='x64'},failure:null,cleanupFailures:[],recordingFailed:false};
  const save=async()=>{try {await persist(path.join(directory,'diagnostic.json'),JSON.stringify(sanitizeWorkerDiagnostic(record))+'\n');}catch{record.recordingFailed=true;}};
  const step=async(stage,operation,assetIndex=null)=>{
    record.stage=stage;record.assetIndex=indexOrNull(assetIndex);await save();
    try{return await operation();}catch(error){
      const failure=safeFailure(error,stage,assetIndex);
      if(!record.failure)record.failure=failure;
      if(['context-close','browser-close'].includes(stage))record.cleanupFailures.push(failure);
      await save();throw error;
    }
  };
  let report;
  try {
    const loaded=await step('module-load',loadBrowser);
    record.checks.moduleResolved=true;
    record.checks.modulePathMatchesTemplate=typeof loaded.modulePath==='string'&&loaded.modulePath.startsWith('/opt/campaign-visual/node_modules/playwright/');
    record.checks.playwrightVersionMatchesTemplate=loaded.playwrightVersion==='1.58.2';
    record.checks.playwrightCoreVersionMatchesTemplate=loaded.coreVersion==='1.58.2';
    await step('browser-path',async()=>{
      const executable=loaded.chromium.executablePath();
      record.checks.browserPathAvailable=typeof executable==='string'&&executable.length>0;
      record.checks.browserPathMatchesTemplate=typeof executable==='string'&&executable.startsWith(cacheRoot+'/');
      const permits=async (filename,mode)=>{try {await checkAccess(filename,mode);return true;}catch{return false;}};
      record.checks.browserExecutableExists=await permits(executable,constants.F_OK);
      record.checks.browserExecutableReadable=await permits(executable,constants.R_OK);
      record.checks.browserExecutableRunnable=await permits(executable,constants.X_OK);
      record.checks.templateHeadlessShellExists=await permits(templateHeadlessShell,constants.F_OK);
      record.checks.templateHeadlessShellReadable=await permits(templateHeadlessShell,constants.R_OK);
      record.checks.templateHeadlessShellRunnable=await permits(templateHeadlessShell,constants.X_OK);
    });
    report=await inspectPreviews({chromium:loaded.chromium,directory,launchOptions,step});
    record.status='complete';record.stage='complete';record.assetIndex=null;
  } catch(error) {
    record.status='failed';record.failure??=safeFailure(error,record.stage,record.assetIndex);
    record.stage=record.failure.stage;record.assetIndex=record.failure.assetIndex;
  }
  await save();
  const diagnostic=sanitizeWorkerDiagnostic(record);
  try {emit(DIAGNOSTIC_PREFIX+JSON.stringify(diagnostic)+'\n');} catch {}
  return {ok:record.status==='complete',report,diagnostic};
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {if(!(await runVisualWorker()).ok)process.exitCode=1;}
  catch {process.stderr.write('Visual worker diagnostic unavailable.\n');process.exitCode=1;}
}
