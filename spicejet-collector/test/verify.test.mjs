import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { parseAvailability, matchCards } from '../src/parse.mjs';
import { verifyRun } from '../src/verify.mjs';

test('saved result verifier accepts matching evidence and rejects altered evidence', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'spice-verify-'));
  try {
    const response = await fs.readFile(new URL('./fixtures/availability.json', import.meta.url));
    const query = { origin: 'DEL', destination: 'BOM', travelDate: '2026-11-10' };
    const card = { html: '<div><div>05:40</div> DEL <div>07:55</div> BOM SG 671 ₹ 8,405</div>', flight: 'SG 671', origin: 'DEL', destination: 'BOM', departureTime: '05:40', arrivalTime: '07:55', prices: [8405] };
    const png = Buffer.concat([Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jXioAAAAASUVORK5CYII=', 'base64'), Buffer.alloc(1024)]);
    const resultHtml = Buffer.from(`<html>${card.html}</html>`);
    const files = { 'availability.json': response, 'results.html': resultHtml, 'cards.json': Buffer.from(JSON.stringify([card])), 'results.png': png };
    const evidence = {};
    for (const [name, content] of Object.entries(files)) { await fs.writeFile(path.join(dir, name), content); evidence[name] = crypto.createHash('sha256').update(content).digest('hex'); }
    const fares = matchCards(parseAvailability(JSON.parse(response), query), [card]);
    const resultPath = path.join(dir, 'result.json');
    const validResult = { status: 'ok', evidenceVerified: true, query, fares, evidence };
    await fs.writeFile(resultPath, JSON.stringify(validResult));
    assert.equal((await verifyRun(dir)).ok, true);
    await fs.writeFile(resultPath, JSON.stringify({ ...validResult, evidenceVerified: 'yes' }));
    assert.equal((await verifyRun(dir)).ok, false, 'verification marker must be a boolean true');
    await fs.writeFile(resultPath, JSON.stringify({ ...validResult, status: 'verified' }));
    assert.equal((await verifyRun(dir)).ok, false, 'unknown result statuses must not pass');
    await fs.writeFile(resultPath, JSON.stringify({ ...validResult, fares: {} }));
    assert.equal((await verifyRun(dir)).ok, false, 'fare evidence must have the expected array shape');
    await fs.writeFile(resultPath, JSON.stringify(validResult));
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'spice-outside-evidence-'));
    try {
      await fs.writeFile(path.join(outside, 'availability.json'), response);
      await fs.rm(path.join(dir, 'availability.json'));
      await fs.symlink(path.join(outside, 'availability.json'), path.join(dir, 'availability.json'));
      assert.equal((await verifyRun(dir)).ok, false, 'evidence symlinks cannot escape the search directory');
      await fs.rm(path.join(dir, 'availability.json'));
      await fs.writeFile(path.join(dir, 'availability.json'), response);
    } finally { await fs.rm(outside, { recursive:true, force:true }); }
    await fs.appendFile(path.join(dir, 'results.html'), 'changed');
    const report = await verifyRun(dir);
    assert.equal(report.ok, false);
    assert.match(report.errors[0], /hash mismatch/);
    await fs.writeFile(path.join(dir, 'results.html'), resultHtml);
    files['results.png'] = Buffer.alloc(1024, 7);
    await fs.writeFile(path.join(dir, 'results.png'), files['results.png']);
    const updatedResult = JSON.parse(await fs.readFile(path.join(dir, 'result.json'), 'utf8'));
    updatedResult.evidence['results.png'] = crypto.createHash('sha256').update(files['results.png']).digest('hex');
    await fs.writeFile(path.join(dir, 'result.json'), JSON.stringify(updatedResult));
    const invalidImage = await verifyRun(dir);
    assert.equal(invalidImage.ok, false);
    assert.match(invalidImage.errors[0], /PNG image/);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});
