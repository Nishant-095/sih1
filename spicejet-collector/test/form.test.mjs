import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { chromeExecutable } from '../src/browser-path.mjs';
import { confirmRoute, openModifySearch, selectAirport, submitSearch, waitForSearchForm } from '../src/form.mjs';

test('selects the exact visible airport row when typing alone leaves an unconfirmed code', async () => {
  const browser = await chromium.launch({ headless:true, executablePath:chromeExecutable() });
  try {
    const page = await browser.newPage();
    await page.setContent(`<input type="text" value="Mumbai (BOM)"><input type="text" value="Select Destination"><div style="display:none"><div data-focusable="true"><span>MAA</span></div></div><div id="choice" data-focusable="true" tabindex="0"><div>Chennai</div><div><span>MAA</span></div></div><script>document.querySelector('#choice').onclick=()=>{document.querySelectorAll('input[type=text]')[1].value='Chennai (MAA)';document.querySelector('#choice').remove();}</script>`);
    await selectAirport(page, 1, 'MAA');
    assert.equal(await page.locator('input[type="text"]').nth(1).inputValue(), 'Chennai (MAA)');
    await selectAirport(page, 0, 'BOM');
    assert.equal(await page.locator('input[type="text"]').nth(0).inputValue(), 'Mumbai (BOM)');
  } finally { await browser.close(); }
});

test('waits for hydration and reloads an incomplete homepage once before filling it', async () => {
  const browser = await chromium.launch({ headless:true, executablePath:chromeExecutable() });
  try {
    const page = await browser.newPage();
    await page.setContent('<script>setTimeout(()=>{document.body.innerHTML="<input type=text><input type=text>"},50)</script>');
    let retries = 0;
    await waitForSearchForm(page, { timeout: 1000, retry: async () => { retries++; } });
    assert.equal(retries, 0, 'normal hydration does not trigger another request');
    await page.setContent('<main>Application shell</main>');
    await waitForSearchForm(page, { timeout: 100, retry: async () => {
      retries++;
      await page.setContent('<input type="text" value="Mumbai (BOM)"><input type="text" value="Delhi (DEL)">');
    } });
    assert.equal(retries, 1);
    await page.setContent('<main>Application shell</main>');
    await assert.rejects(waitForSearchForm(page, { timeout: 100,
      retry: async () => { retries++; } }), { code: 'SITE_INCOMPLETE' });
    assert.equal(retries, 2, 'one reload per incomplete homepage');
    let checks = 0;
    await assert.rejects(waitForSearchForm(page, { timeout: 100,
      checkAccess: () => {
        if (++checks > 1) throw Object.assign(new Error('SpiceJet API HTTP 403'), { code: 'ACCESS_DENIED' });
      }, retry: async () => { retries++; } }), { code: 'ACCESS_DENIED' });
    assert.equal(retries, 2, 'a denial prevents reloading');
  } finally { await browser.close(); }
});

test('visible route inputs stay isolated from hidden agent and GST fields through first search and Modify Search', async () => {
  const browser = await chromium.launch({ headless: true, executablePath: chromeExecutable() });
  try {
    const page = await browser.newPage();
    await page.setContent(`<main id="app"></main><script>
      window.passwordTouches=0; window.route=[];
      function form(from='Delhi (DEL)',to='Chennai (MAA)') {
        const hidden=Array.from({length:8},(_,i)=>'<input '+(i===7?'type="password" data-testid="password-renderTextField-Gst"':'type="text"')+' style="display:none" value="hidden">').join('');
        document.querySelector('#app').innerHTML=hidden+'<input id="from" type="text" value="'+from+'"><input id="to" type="text" value="'+to+'"><div id="suggestions"></div><button data-testid="home-page-flight-cta">Search</button>';
        document.querySelectorAll('input').forEach(input=>input.addEventListener('focus',()=>{if(input.type==='password')window.passwordTouches++;}));
        for (const [id,codes] of [['from',['BLR']],['to',['BOM']]]) document.querySelector('#'+id).addEventListener('input',()=>{
          document.querySelector('#suggestions').innerHTML=codes.map(code=>'<div data-focusable="true" class="option">'+code+'</div>').join('');
          document.querySelectorAll('.option').forEach(option=>option.onclick=()=>{document.querySelector('#'+id).value=(codeName[option.textContent]||'')+' ('+option.textContent+')';document.querySelector('#suggestions').innerHTML='';});
        });
        document.querySelector('[data-testid="home-page-flight-cta"]').onclick=()=>{
          window.route=[document.querySelector('#from').value,document.querySelector('#to').value];
          document.querySelector('#app').innerHTML='<div data-focusable="true" id="modify"><span>Modify Search</span></div>';
          document.querySelector('#modify').onclick=()=>form(...window.route);
        };
      }
      const codeName={BLR:'Bengaluru',BOM:'Mumbai'};form();
    </script>`);
    await waitForSearchForm(page);
    await selectAirport(page, 0, 'BLR');
    await selectAirport(page, 1, 'BOM');
    await submitSearch(page, false);
    await openModifySearch(page);
    await confirmRoute(page, { origin: 'BLR', destination: 'BOM' });
    assert.deepEqual(await page.evaluate(() => window.route), ['Bengaluru (BLR)', 'Mumbai (BOM)']);
    assert.equal(await page.evaluate(() => window.passwordTouches), 0);
    assert.equal(await page.locator('input[type="text"]:visible').count(), 2);
  } finally { await browser.close(); }
});
