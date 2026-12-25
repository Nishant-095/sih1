import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { launchBrowser, openEditDateControls } from '../src/collect.mjs';
import { tryBrowserLease } from '../src/browser-admission.mjs';

test('one homepage search is followed by four same-page edit searches with exact fresh dates and cleanup',
  { skip: process.env.AKASA_BROWSER_TESTS !== '1', timeout: 180000 }, async () => {
    const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'akasa-route-batch-fixture-'));
    let lease, session;
    try {
      const deadline = Date.now() + 60000;
      while (!(lease = await tryBrowserLease())) {
        if (Date.now() > deadline) throw new Error('No shared browser slot available for local fixture');
        await new Promise(resolve => setTimeout(resolve, 250));
      }
      await lease.attach(process.pid);
      session = await launchBrowser(profile, { mode: 'headless' });
      const page = await session.context.newPage();
      await page.setContent(`<!doctype html><html><body>
        <main id="booking">
          <input name="From" value="Mumbai (BOM)"><input name="To" value="Chennai (MAA)">
          <input name="DepartureDate" value="Tue, 02 Jun 2026">
          <button name="Search Flights">Search Flights</button>
        </main><div id="results" hidden></div>
        <script>
          const targets=['2026-06-08','2026-06-16','2026-07-01','2026-07-16'];
          let submissions=0, edits=0;
          const label=iso=>{const d=new Date(iso+'T12:00:00Z'),n=d.getUTCDate(),s=n%10===1&&n!==11?'st':n%10===2&&n!==12?'nd':n%10===3&&n!==13?'rd':'th';return 'Choose '+new Intl.DateTimeFormat('en-US',{weekday:'long',timeZone:'UTC'}).format(d)+', '+new Intl.DateTimeFormat('en-US',{month:'long',timeZone:'UTC'}).format(d)+' '+n+s+', '+d.getUTCFullYear()};
          document.querySelector('[name=DepartureDate]').onclick=()=>{
            let grid=document.querySelector('#calendar');if(!grid){grid=document.createElement('section');grid.id='calendar';grid.innerHTML='<div class="react-datepicker__current-month">June 2026</div>';
              for(const iso of targets){const d=new Date(iso+'T12:00:00Z'),cell=document.createElement('button');cell.setAttribute('role','gridcell');cell.setAttribute('aria-label',label(iso));cell.textContent=iso;cell.onclick=()=>{document.querySelector('[name=DepartureDate]').value=new Intl.DateTimeFormat('en-GB',{weekday:'short',day:'2-digit',month:'short',year:'numeric',timeZone:'UTC'}).format(d);grid.remove()};grid.append(cell)}document.body.append(grid)}
          };
          document.querySelector('[name="Search Flights"]').onclick=()=>{submissions++;document.querySelector('#booking').hidden=true;const result=document.querySelector('#results');result.hidden=false;result.innerHTML='<p>One Way: Mumbai - Chennai</p><button id="modify">Modify</button>';document.querySelector('#modify').onclick=()=>{edits++;result.hidden=true;document.querySelector('#booking').hidden=false}};
          window.fixtureState=()=>({submissions,edits});
        </script></body></html>`);
      await page.locator('button[name="Search Flights"]').click();
      const dates = ['2026-06-08', '2026-06-16', '2026-07-01', '2026-07-16'];
      const evidence = [];
      for (const travelDate of dates) {
        const submit = await openEditDateControls(page,
          { origin: 'BOM', destination: 'MAA', travelDate }, 0);
        const value = await page.locator('input[name="DepartureDate"]').inputValue();
        assert.match(value, new RegExp(travelDate.slice(8) + ' ' +
          new Intl.DateTimeFormat('en-US', { month: 'short', timeZone: 'UTC' }).format(new Date(`${travelDate}T12:00:00Z`)) + ' 2026'));
        evidence.push({ travelDate, from: await page.locator('input[name="From"]').inputValue(),
          to: await page.locator('input[name="To"]').inputValue() });
        await submit.click();
      }
      assert.deepEqual(await page.evaluate(() => window.fixtureState()), { submissions: 5, edits: 4 });
      assert.deepEqual(evidence.map(item => item.travelDate), dates);
      assert.ok(evidence.every(item => item.from === 'Mumbai (BOM)' && item.to === 'Chennai (MAA)'));
      await page.locator('#results').evaluate(node => node.remove());
      await assert.rejects(openEditDateControls(page,
        { origin: 'BOM', destination: 'MAA', travelDate: '2026-07-20' }, 0, { timeoutMs: 100 }));
    } finally {
      await session?.close();
      if (session?.processEvidence?.pid) {
        let alive = false;
        try { alive = (await fs.readFile(`/proc/${session.processEvidence.pid}/stat`, 'utf8'))
          .split(')')[1].trim().split(/\s+/)[0] !== 'Z'; } catch { /* process exited */ }
        assert.equal(alive, false, 'Fixture-owned Chrome must exit before profile cleanup');
      }
      await lease?.release();
      await fs.rm(profile, { recursive: true, force: true });
    }
  });
