import fs from 'node:fs/promises';
import path from 'node:path';

// Only the generated, one-use headless query profiles belong to this cleanup.
// Fare evidence and reusable browser profiles live outside this directory.
export async function removeFinishedProfile(packageRoot, jobId, taskId, { processRoot = '/proc' } = {}) {
  if (!/^[\w-]+$/.test(jobId) || !/^\d{3}$/.test(taskId))
    throw new Error('Invalid disposable profile identifier');
  const base = path.resolve(packageRoot, '.session', 'dashboard-headless');
  const profile = path.join(base, jobId, taskId);
  for (const directory of [path.dirname(base), base, path.dirname(profile), profile]) {
    try {
      const stat = await fs.lstat(directory);
      if (stat.isSymbolicLink() || !stat.isDirectory()) return { removed: false, reason: 'unsafe_path' };
    } catch (error) {
      if (error.code === 'ENOENT') return { removed: false, reason: 'not_found' };
      throw error;
    }
  }
  let entries;
  if (processRoot === '/proc' && process.platform !== 'linux')
    return { removed: false, reason: 'process_check_unavailable' };
  try { entries = await fs.readdir(processRoot); }
  catch { return { removed: false, reason: 'process_check_unavailable' }; }
  for (const pid of entries.filter(name => /^\d+$/.test(name))) {
    try {
      const command = await fs.readFile(path.join(processRoot, pid, 'cmdline'), 'utf8');
      if (command.includes(profile)) return { removed: false, reason: 'in_use' };
    } catch (error) {
      if (!['ENOENT', 'ESRCH'].includes(error.code))
        return { removed: false, reason: 'process_check_unavailable' };
    }
  }
  await fs.rm(profile, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
  // Leave an active job's parent alone unless all of its query profiles are gone.
  await fs.rmdir(path.dirname(profile)).catch(() => {});
  return { removed: true };
}
