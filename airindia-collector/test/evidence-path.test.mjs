import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { resolveEvidenceFile } from '../src/evidence-path.mjs';

test('evidence resolution rejects symlinked run, agent, search and file paths', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'airindia-evidence-path-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const runRoot = path.join(root, 'runs');
  const run = path.join(runRoot, 'run-1');
  const taskRun = path.join(run, 'agent-1');
  const evidence = path.join(taskRun, '01-DEL-BOM-2026-12-01');
  await fs.mkdir(evidence, { recursive: true });
  const file = path.join(evidence, 'result.png');
  await fs.writeFile(file, 'safe');
  const args = { runRoot, runId: 'run-1', taskRunRoot: taskRun,
    taskDirectory: path.basename(evidence), filename: 'result.png' };
  assert.equal(await resolveEvidenceFile(args), file);

  const outside = path.join(root, 'outside');
  const outsideEvidence = path.join(outside, '01-DEL-BOM-2026-12-01');
  await fs.mkdir(outsideEvidence, { recursive: true });
  await fs.writeFile(path.join(outsideEvidence, 'result.png'), 'canary');

  await fs.rename(run, `${run}.saved`);
  await fs.symlink(outside, run);
  await assert.rejects(resolveEvidenceFile(args));
  await fs.unlink(run);
  await fs.rename(`${run}.saved`, run);

  await fs.rename(taskRun, `${taskRun}.saved`);
  await fs.symlink(outside, taskRun);
  await assert.rejects(resolveEvidenceFile(args));
  await fs.unlink(taskRun);
  await fs.rename(`${taskRun}.saved`, taskRun);

  await fs.rename(evidence, `${evidence}.saved`);
  await fs.symlink(outsideEvidence, evidence);
  await assert.rejects(resolveEvidenceFile(args));
  await fs.unlink(evidence);
  await fs.rename(`${evidence}.saved`, evidence);

  await fs.unlink(file);
  await fs.symlink(path.join(outsideEvidence, 'result.png'), file);
  await assert.rejects(resolveEvidenceFile(args));
  await fs.unlink(file);
  await fs.writeFile(file, 'safe canary');
  assert.equal(await resolveEvidenceFile(args), file);
});
