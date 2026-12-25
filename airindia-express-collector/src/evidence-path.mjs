import fs from 'node:fs/promises';
import path from 'node:path';

const inside = (parent, child) => child.startsWith(parent + path.sep);

export async function resolveEvidenceFileInDirectory(directory, filename) {
  if (typeof filename !== 'string' || path.basename(filename) !== filename)
    throw new Error('Invalid evidence filename');
  const realDirectory = await fs.realpath(directory);
  const candidate = path.join(realDirectory, filename);
  const stat = await fs.lstat(candidate);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Unsafe evidence file');
  const realFile = await fs.realpath(candidate);
  if (!inside(realDirectory, realFile)) throw new Error('Evidence file is outside the search directory');
  return realFile;
}

// Evidence is served from saved runs, so lexical containment is not enough:
// any directory or file below the run could be replaced by a symlink.
export async function resolveEvidenceFile({ runRoot, runId, taskRunRoot, taskDirectory, filename }) {
  const runDirectory = path.join(runRoot, runId);
  const runStat = await fs.lstat(runDirectory);
  if (!runStat.isDirectory() || runStat.isSymbolicLink()) throw new Error('Unsafe saved run path');
  const expected = await fs.realpath(runDirectory);
  const taskStat = await fs.lstat(taskRunRoot);
  if (!taskStat.isDirectory() || taskStat.isSymbolicLink()) throw new Error('Unsafe task run path');
  const actual = await fs.realpath(taskRunRoot);
  if (!inside(expected, actual)) throw new Error('Task run path is outside the saved run');

  const directory = path.join(taskRunRoot, taskDirectory);
  const directoryStat = await fs.lstat(directory);
  if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) throw new Error('Unsafe evidence directory');
  const realDirectory = await fs.realpath(directory);
  if (!inside(actual, realDirectory)) throw new Error('Evidence directory is outside the task run');

  const candidate = path.join(directory, filename);
  const fileStat = await fs.lstat(candidate);
  if (!fileStat.isFile() || fileStat.isSymbolicLink()) throw new Error('Unsafe evidence file');
  const realFile = await fs.realpath(candidate);
  if (!inside(realDirectory, realFile)) throw new Error('Evidence file is outside the evidence directory');
  return realFile;
}
