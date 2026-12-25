import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const {chromium}=await import(new URL('../../airindia-express-collector/node_modules/playwright/index.mjs',import.meta.url));
const base=process.env.PANEL_TEST_URL||'http://127.0.0.1:8000';
const session=JSON.parse(await fs.readFile(process.env.PANEL_TEST_SESSION_FILE||path.join(root,'var/review-session.json'),'utf8'));
const out=path.join(root,'var/ui-review');await fs.mkdir(out,{recursive:true});
const browser=await chromium.launch({headless:true,...(process.env.PANEL_TEST_CHROME?{executablePath:process.env.PANEL_TEST_CHROME}:{})});
const problems=[];
try {
 const context=await browser.newContext({viewport:{width:1512,height:1050},reducedMotion:'reduce'});
 await context.addCookies([{name:'sessionid',value:session.value,url:base}]);
 const page=await context.newPage();
 page.on('pageerror',err=>problems.push('JS: '+err.message));
 page.on('response',res=>{if(res.status()>=400&&res.url().startsWith(base))problems.push(res.status()+' '+res.url());});
 const sections=['overview','collectors','runs','scheduler','quotes','quality','index','heatmap','elasticity','backtest','basket','diagnostics','api','audit'];
 for(const section of sections){
  await page.goto(base+(section==='overview'?'/':'/workspace/'+section+'/'));
  await page.locator('#main h1').waitFor({timeout:15000});
  if(await page.locator('#sidebar').getByText('Source governance',{exact:true}).count())throw new Error('Removed governance navigation is still visible');
  if(await page.locator('#main').getByText('Connection needs attention.',{exact:true}).count())throw new Error('Data did not load for '+section);
  if(section==='scheduler'){
   const {schedules}=await page.evaluate(async()=>await(await fetch('/api/v1/schedules/')).json());
   for(const schedule of schedules){
    const card=page.locator('.schedule-row').filter({hasText:'Schedule #'+schedule.id+' ·'});
    if(await card.count()!==1)throw new Error('Schedule identifier is missing or ambiguous: '+schedule.id);
    if(schedule.browser_mode==='headed'&&!(await card.textContent()).includes('Visible browser'))throw new Error('Visible schedule mode is unclear');
   }
   const deletionId=process.env.PANEL_TEST_DELETE_SCHEDULE;
   if(deletionId){
    const button=page.locator(`[data-action="delete-schedule"][data-id="${deletionId}"]`);
    page.once('dialog',dialog=>dialog.dismiss());await button.click();
    if(await button.count()!==1)throw new Error('Cancelling schedule deletion removed the row');
    page.once('dialog',dialog=>dialog.accept());
    const [response]=await Promise.all([page.waitForResponse(r=>r.request().method()==='DELETE'&&r.url().endsWith('/schedules/'+deletionId+'/')),button.click()]);
    if(!response.ok())throw new Error('Schedule deletion failed: '+response.status());
    await button.waitFor({state:'detached'});
   }
   await page.screenshot({path:path.join(out,'scheduler-desktop.png'),fullPage:true});
  }
  if(['overview','heatmap','index','backtest','sources'].includes(section))await page.screenshot({path:path.join(out,section+'-desktop.png'),fullPage:true});
  console.log(section+': rendered');
 }
 await page.goto(base+'/workspace/sources/');await page.locator('#main h1').waitFor();
 if(!page.url().endsWith('/workspace/collectors/'))throw new Error('Old governance URL did not redirect to collectors');
 await page.goto(base+'/collectors/airindia/');await page.locator('#main h1').waitFor();
 await page.locator('[data-action=configure-collector]').click();
 await page.locator('#collector-form input[name=min_interval]').waitFor();
 if(await page.locator('#collector-form input[name=terms_url]').count())throw new Error('Collector settings still require a terms form');
 await page.locator('#detail-dialog .close-dialog').click();
 await page.screenshot({path:path.join(out,'collector-desktop.png'),fullPage:true});
 await page.goto(base+'/');await page.locator('#main h1').waitFor();
 await page.getByRole('button',{name:'+ New collection',exact:true}).click();
 await page.locator('#composer').waitFor({state:'visible'});
 await page.locator('input[name=sources][value=airindia]').check();
 if(!(await page.locator('#plan-preview').textContent()).includes('5 planned searches'))throw new Error('Plan preview did not update');
 await page.screenshot({path:path.join(out,'composer-desktop.png'),fullPage:true});
 await page.locator('#composer .close-dialog').first().click();
 await page.setViewportSize({width:390,height:844});
 await page.screenshot({path:path.join(out,'overview-mobile.png'),fullPage:true});
 if(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth+1))problems.push('Overview mobile overflows horizontally');
 await page.locator('#menu-toggle').click();
 if(!(await page.locator('#sidebar').getAttribute('class')).includes('open'))problems.push('Mobile sidebar failed to open');
 await page.screenshot({path:path.join(out,'sidebar-mobile.png'),fullPage:true});
 await page.locator('#sidebar a[data-nav=quotes]').click();await page.locator('#main h1').waitFor();
 await page.screenshot({path:path.join(out,'quotes-mobile.png'),fullPage:true});
 if(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth+1))problems.push('Quotes mobile overflows horizontally');
 await page.goto(base+'/workspace/scheduler/');await page.locator('#main h1').waitFor();
 await page.screenshot({path:path.join(out,'scheduler-mobile.png'),fullPage:true});
 if(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth+1))problems.push('Scheduler mobile overflows horizontally');
 await context.close();
} finally {await browser.close();}
await fs.writeFile(path.join(out,'report.json'),JSON.stringify({problems},null,2));
console.log(JSON.stringify({problems}));if(problems.length)process.exitCode=1;
