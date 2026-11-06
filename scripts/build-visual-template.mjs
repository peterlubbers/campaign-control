// Preparation only unless the operator explicitly invokes the paid build switch.
// No repository files or campaign content are copied into this template.
import {Template} from 'e2b';

export const template = Template().fromBaseImage()
  .runCmd('mkdir -p /opt/campaign-visual && cd /opt/campaign-visual && npm install --save-exact --ignore-scripts --no-audit --no-fund playwright@1.58.2 && PLAYWRIGHT_BROWSERS_PATH=/opt/campaign-visual/browsers npx playwright install --with-deps chromium', {user:'root'})
  .setEnvs({PLAYWRIGHT_BROWSERS_PATH:'/opt/campaign-visual/browsers'})
  .setUser('user')
  .setWorkdir('/home/user');

if (process.argv.includes('--print')) {
  console.log(Template.toDockerfile(template));
} else if (!process.argv.includes('--allow-paid-template-build') || !process.env.E2B_API_KEY) {
  console.error('No build started. An E2B API key and explicit --allow-paid-template-build acknowledgement are required.');
  process.exitCode = 2;
} else {
  try {
    const build = await Template.build(template, 'campaign-control-visual-v1', {cpuCount:2,memoryMB:2048,retries:0});
    console.log('Template built: campaign-control-visual-v1. No campaign files were uploaded.');
    console.log(JSON.stringify({name:build.name,templateId:build.templateId,buildId:build.buildId,cpuCount:2,memoryMB:2048}));
  } catch {
    console.error('Template build did not confirm success. Inspect E2B before retrying; provider details withheld.');
    process.exitCode = 2;
  }
}
