import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {deflateSync} from 'node:zlib';
import {CampaignEngine} from '../../lib/engine.mjs';
import {renderAsset} from '../../lib/render.mjs';

export const sha = bytes => createHash('sha256').update(bytes).digest('hex');
export const originalFacts = {product:'Pro500',monthlyPrice:500,sharing:true,maxTeammates:5};
export const targetFacts = {product:'Pro1000',monthlyPrice:1000,sharing:false,maxTeammates:0};
export function source(product = 'Pro500', price = 500) {
  return `# ${product}\n\n${product} costs $${price}/month. Sharing is unavailable.\n\n## Publisher metadata\n\npage_title: ${product} pricing\nmeta_description: ${product} costs $${price}/month.\nurl_path: /synthetic\n`;
}
export function provider() {
  return {
    providerStatus:() => ({configured:true,connected:false,provider:'synthetic',model:'synthetic-fixture'}),
    interpretBrief:async () => ({change:targetFacts,summary:'Synthetic fixture only.',questions:[],requests:[]}),
    proposeAssets:async ({assets}) => ({requests:[],assets:assets.map(a => ({id:a.id,markdown:source('Pro1000',1000),disposition:'changed',reason:'Synthetic fixture.',issues:[]}))}),
    auditAssets:async ({assets}) => ({requests:[],assets:assets.map(a => ({id:a.id,status:'pass',issues:[]}))}),
  };
}
export async function campaign(directory, count = 1) {
  await fs.mkdir(path.join(directory,'sources'),{recursive:true});
  const assets = Array.from({length:count},(_,i) => ({id:`WEB-${i+1}`,title:`Synthetic page ${i+1}`,channel:'website',kind:'page',source:`sources/web-${i+1}.md`,required:true,metadata:{}}));
  for (const asset of assets) await fs.writeFile(path.join(directory,asset.source),source());
  await fs.writeFile(path.join(directory,'campaign.json'),JSON.stringify({id:'synthetic-visual',name:'Synthetic visual rehearsal',facts:originalFacts,assets}));
  return assets;
}
export async function engineFixture(directory, visualCheck, count = 1) {
  await campaign(directory,count);
  const engine = new CampaignEngine({root:directory,campaignDir:directory,provider:provider(),renderAsset,visualCheck});
  await engine.initialize();
  await engine.openCampaign();
  return engine;
}

// Valid, blank PNG for adapter tests only. Never presented as a browser screenshot.
export function fixturePNG() {
  function crc(bytes) {let value = 0xffffffff; for (const byte of bytes) {value ^= byte;for(let i=0;i<8;i++) value=(value>>>1)^((value&1)?0xedb88320:0);}return (value^0xffffffff)>>>0;}
  function chunk(type,data) {const name=Buffer.from(type), length=Buffer.alloc(4), checksum=Buffer.alloc(4);length.writeUInt32BE(data.length);checksum.writeUInt32BE(crc(Buffer.concat([name,data])));return Buffer.concat([length,name,data,checksum]);}
  const header=Buffer.alloc(13);header.writeUInt32BE(1280,0);header.writeUInt32BE(900,4);header[8]=8;header[9]=2;
  return Buffer.concat([Buffer.from([137,80,78,71,13,10,26,10]),chunk('IHDR',header),chunk('IDAT',deflateSync(Buffer.alloc((1280*3+1)*900))),chunk('IEND',Buffer.alloc(0))]);
}
export const fakeEnv = {CAMPAIGN_CONTROL_E2B_ENABLED:'1',E2B_API_KEY:'synthetic-test-only',E2B_VISUAL_TEMPLATE:'synthetic-template'};
export function mockSandbox({failure, failCheck = false, capture = {}} = {}) {
  const png = fixturePNG();
  let input;
  const sandbox = {
    sandboxId:'mock-synthetic-only',
    files:{
      write:async files => {capture.uploads=files;if(failure==='upload')throw new Error('SECRET');input=JSON.parse(files[0].data);},
      read:async (file, options) => {
        if(file.endsWith('/diagnostic.json'))return JSON.stringify({schemaVersion:1,status:'complete',stage:'complete',checks:{},failure:null,cleanupFailures:[]});
        if(failure==='download')throw new Error('SECRET');
        if(options.format==='bytes')return failure==='bad-png' ? Buffer.from('invalid') : png;
        if(failure==='invalid-json')return '{';
        if(failure==='oversized-report')return 'x'.repeat(50_001);
        const assets=input.items.map((item,index) => ({id:item.id,inputSha256:failure==='wrong-digest'?'wrong':item.sha256,status:failCheck?'fail':'pass',
          checks:['content','horizontal-overflow','resources'].map(id=>({id,status:failCheck&&id==='horizontal-overflow'?'fail':'pass',message:`Synthetic ${id}`})),
          screenshot:{filename:failure==='unsafe-path'?'../escape.png':`asset-${index}.png`,sha256:sha(png),bytes:png.length}}));
        if(failure==='inconsistent-status')assets[0].status='fail';
        if(failure==='missing-check')assets[0].checks.pop();
        return JSON.stringify({schemaVersion:1,viewport:{width:1280,height:900},assets});
      },
    },
    commands:{run:async (command,options)=>{capture.command={command,options};if(failure==='execute')throw new Error('SECRET');return {exitCode:failure==='nonzero-exit'?1:0};}},
    kill:async ()=>{capture.killed=true;if(failure==='cleanup')throw new Error('SECRET');return failure==='already-absent'?false:true;},
  };
  return async (template,options) => {capture.template=template;capture.options=options;capture.creates=(capture.creates||0)+1;if(failure==='create')throw new Error('SECRET');return sandbox;};
}
