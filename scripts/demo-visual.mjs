import fs from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createApplication} from '../server.mjs';
import {LaunchManager} from '../lib/launch-manager.mjs';
import {renderAsset} from '../lib/render.mjs';
import {createVisualCheck} from '../lib/visual-check.mjs';
import {campaign, provider, fakeEnv} from '../test/helpers/visual-fixture.mjs';
import {localVisualSandbox} from '../test/helpers/local-visual-sandbox.mjs';

export async function createVisualDemo(directory) {
  const root = fileURLToPath(new URL('../',import.meta.url));
  const campaignDir = path.join(directory,'synthetic-campaign');
  await campaign(campaignDir,2);
  const renderer = async input => {
    const result = await renderAsset(input);
    if(input.asset.id === 'WEB-2') {
      const file=path.join(input.outputDir,'review.html');
      const html=await fs.readFile(file,'utf8');
      await fs.writeFile(file,html.replace('</head>','<style>main{width:1800px;max-width:none}</style></head>'));
    }
    return result;
  };
  const manager = new LaunchManager({root,campaignDir,dataDirectory:path.join(directory,'app-data'),provider:provider(),renderAsset:renderer,env:{},
    visualCheck:createVisualCheck({env:fakeEnv,sandboxFactory:localVisualSandbox,simulated:true})});
  return createApplication({root,campaignDir,launchManager:manager,env:{}});
}

if(process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root=fileURLToPath(new URL('../.local/',import.meta.url));await fs.mkdir(root,{recursive:true});
  const directory=await fs.mkdtemp(path.join(root,'visual-demo-'));
  const {server}=await createVisualDemo(directory);
  server.listen(8143,'127.0.0.1',()=>console.log('SYNTHETIC LOCAL REHEARSAL — no E2B or AI calls. Open http://127.0.0.1:8143, choose the local campaign, Make an update, enable Use E2B, then Update campaign. Screenshots use local Chrome; the E2B lifecycle is simulated. Ctrl-C stops the server.'));
  const stop=()=>{server.closeAllConnections();server.close(()=>process.exit(0));};
  process.on('SIGINT',stop);process.on('SIGTERM',stop);
}
