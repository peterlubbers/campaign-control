// Offline rehearsal adapter. Real local Chromium screenshots, no E2B execution.
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {chromium} from 'playwright';
import {runVisualWorker} from '../../scripts/visual-check-worker.mjs';
import {fileURLToPath} from 'node:url';
import {createRequire} from 'node:module';

const require=createRequire(import.meta.url);

export async function localVisualSandbox() {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(),'local-visual-'));
  const allowed = new Set(['input.json','worker.mjs','report.json','diagnostic.json','asset-0.png','asset-1.png','asset-2.png']);
  const local = remote => {
    const name = remote.replace('/home/user/campaign-visual/','');
    if (!remote.startsWith('/home/user/campaign-visual/') || !allowed.has(name)) throw new Error('Unexpected fixture path.');
    return path.join(directory,name);
  };
  return {
    sandboxId:`local-rehearsal-${path.basename(directory)}`,
    files:{write:async files => {for(const file of files)await fs.writeFile(local(file.path),file.data);},
      read:async (remote,options) => fs.readFile(local(remote),options.format === 'text' ? 'utf8' : undefined)},
    commands:{run:async command => {
      if(command !== 'node /home/user/campaign-visual/worker.mjs')throw new Error('Unexpected fixture command.');
      let stderr='';
      const outcome=await runVisualWorker({directory,launchOptions:{channel:'chrome'},
        loadBrowser:()=>({chromium,modulePath:fileURLToPath(import.meta.resolve('playwright')),
          playwrightVersion:require('playwright/package.json').version,coreVersion:require('playwright-core/package.json').version}),emit:text=>{stderr+=text;}});
      if(!outcome.ok)throw Object.assign(new Error('Visual worker failed.'),{name:'CommandExitError',exitCode:1,stdout:'',stderr});
      return {exitCode:0,stdout:'',stderr};
    }},
    kill:async()=>{await fs.rm(directory,{recursive:true,force:true});return true;},
  };
}
