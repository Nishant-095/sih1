import fs from 'node:fs/promises';
import path from 'node:path';

const inside = (parent, child) => child === parent || child.startsWith(parent + path.sep);
const unsafe = () => Object.assign(new Error('Invalid evidence path.'), { status: 403 });

async function directory(candidate, parent) {
  const stat = await fs.lstat(candidate);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw unsafe();
  const resolved = await fs.realpath(candidate);
  if (!inside(parent, resolved)) throw unsafe();
  return resolved;
}

export async function resolveEvidenceFile({ runRoot, runId, task, filename }) {
  const storage = await fs.realpath(runRoot);
  const expected = await directory(path.resolve(runRoot, runId), storage);
  const taskRoot = path.resolve(task.runRoot);
  const actual = await directory(taskRoot, expected);
  const suffix = `${task.origin}-${task.destination}-${task.travelDate}`;
  const isDateDirectory = /^\d{2}-/.test(path.basename(taskRoot)) &&
    path.basename(taskRoot).slice(3) === suffix;
  const evidenceRoot = await directory(isDateDirectory ? taskRoot :
    path.join(taskRoot, `01-${suffix}`), actual);
  const candidate = path.join(evidenceRoot, filename);
  const stat = await fs.lstat(candidate);
  if (!stat.isFile() || stat.isSymbolicLink()) throw unsafe();
  const resolved = await fs.realpath(candidate);
  if (!inside(evidenceRoot, resolved)) throw unsafe();
  return resolved;
}
