import test from 'node:test';
import assert from 'node:assert/strict';
import {chromium} from 'playwright';
import {selectAirport} from '../src/collect.mjs';

test('late airport data can populate a fresh widget without reloading or submitting a search',{
  skip:!process.env.AIRINDIA_TEST_CHROME_PATH,
  timeout:40000
},async()=>{
  const browser=await chromium.launch({headless:true,executablePath:process.env.AIRINDIA_TEST_CHROME_PATH});
  try{
    const page=await browser.newPage();let externalRequests=0;
    await page.route('**/*',async route=>{externalRequests++;await route.abort();});
    await page.setContent(`<div class="ai-origin-destination__field-container" aria-label="Select origin airport">
      <input role="combobox" aria-expanded="false"><div class="ai-origin-destination__bottom-label">From</div>
    </div><div role="listbox">No airports found</div><button id="search">Search</button>
    <script>
      window.filterPasses=0;window.submissions=0;window.airportDataReady=false;
      const input=document.querySelector('input'),list=document.querySelector('[role=listbox]');
      input.addEventListener('input',()=>{
        input.setAttribute('aria-expanded','true');
        if(input.value!=='BOM'){list.textContent='No airports found';return;}
        window.filterPasses++;
        if(!window.airportDataReady){setTimeout(()=>window.airportDataReady=true,20);return;}
        list.innerHTML='<div role="option"><span class="ai-autocomplete-option__airport-code">BOM</span><span class="ai-autocomplete-option__city">Mumbai, India</span></div>';
        list.querySelector('[role=option]').addEventListener('click',()=>{
          document.querySelector('.ai-origin-destination__bottom-label').textContent='Mumbai';
          input.setAttribute('aria-expanded','false');list.innerHTML='';
        });
      });
      document.querySelector('#search').onclick=()=>window.submissions++;
    </script>`);
    assert.deepEqual(await selectAirport(page,'FROM','BOM'),{code:'BOM',city:'Mumbai'});
    assert.deepEqual(await page.evaluate(()=>({filters:window.filterPasses,submissions:window.submissions})),
      {filters:2,submissions:0});
    assert.equal(externalRequests,0);
  }finally{await browser.close();}
});
