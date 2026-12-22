import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

const alive = pid => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
};

const MiB = 1024 ** 2;
export const BROWSER_MEMORY_BYTES = 768 * MiB;
export const MEMORY_RESERVE_BYTES = 1024 * MiB;
const STARTUP_RESERVATION_MS = 30000;

// Respect limits on every cgroup ancestor, including a bounded parent whose
// leaf itself reports "max" (common for systemd and nested containers).
function cgroupDirectories(group = '') {
  const root = '/sys/fs/cgroup';
  let directory = path.resolve(root, `.${group.startsWith('/') ? group : `/${group}`}`);
  const directories = [];
  while (directory === root || directory.startsWith(`${root}/`)) {
    directories.push(directory);
    if (directory === root) break;
    directory = path.dirname(directory);
  }
  return directories.length ? directories : [root];
}

export function browserCapacity({ totalBytes, cpuCount }, configured = process.env.AIRFARE_MAX_BROWSERS) {
  const hardware = Math.min(cpuCount || 1, totalBytes >= 12 * 1024 ** 3 ? 3 : totalBytes >= 6 * 1024 ** 3 ? 2 : 1);
  if (configured === undefined || configured === '' || configured === 'auto') return hardware;
  if (!/^[1-3]$/.test(String(configured))) throw new Error('AIRFARE_MAX_BROWSERS must be auto, 1, 2 or 3');
  return Math.min(hardware, Number(configured));
}

export async function readBrowserResources() {
  let totalBytes = os.totalmem(), availableBytes = os.freemem();
  try {
    const memory = await fs.readFile('/proc/meminfo', 'utf8');
    totalBytes = Number(memory.match(/^MemTotal:\s+(\d+) kB/m)[1]) * 1024;
    availableBytes = Number(memory.match(/^MemAvailable:\s+(\d+) kB/m)[1]) * 1024;
    // A container's host RAM is not necessarily its memory allowance.
    const group = (await fs.readFile('/proc/self/cgroup', 'utf8')).match(/^0::(.*)$/m)?.[1];
    for (const directory of cgroupDirectories(group)) {
      try {
        const limit = Number((await fs.readFile(path.join(directory, 'memory.max'), 'utf8')).trim());
        if (!Number.isFinite(limit) || limit <= 0) continue;
        const used = Number((await fs.readFile(path.join(directory, 'memory.current'), 'utf8')).trim());
        totalBytes = Math.min(totalBytes, limit);
        if (Number.isFinite(used)) availableBytes = Math.min(availableBytes, Math.max(0, limit - used));
      } catch { /* No controller at this ancestor. */ }
    }
  } catch { /* Other platforms use the OS memory counters above. */ }
  return { totalBytes, availableBytes, cpuCount: os.availableParallelism?.() || os.cpus().length || 1 };
}

// Startup leases reserve only memory not already reflected in MemAvailable.
// Counting the worker's process tree prevents double-reserving a running Chrome.
async function processMemory(pid, seen = new Set()) {
  if (!Number.isInteger(pid) || seen.has(pid)) return 0;
  seen.add(pid);
  let bytes = 0;
  try {
    const memory = await fs.readFile(`/proc/${pid}/smaps_rollup`, 'utf8');
    bytes = Number(memory.match(/^Pss:\s+(\d+) kB/m)?.[1] || 0) * 1024;
  } catch { /* Missing measurement leaves the full conservative reservation. */ }
  try {
    const children = (await fs.readFile(`/proc/${pid}/task/${pid}/children`, 'utf8')).trim().split(/\s+/).filter(Boolean).map(Number);
    for (const child of children) bytes += await processMemory(child, seen);
  } catch { /* The worker may have exited. */ }
  return bytes;
}

async function processStartedAt(pid) {
  try {
    const stat = await fs.readFile(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/)[19] || null;
  } catch { return null; }
}

async function ownerAlive(pid, startedAt) {
  if (!alive(pid)) return false;
  const actual = startedAt && await processStartedAt(pid);
  return !actual || actual === startedAt;
}

// A nonblocking Lamport bakery mutex. Every ticket has a unique path, so a
// dead participant can be removed without racing a replacement owner. Atomic
// publish means readers never observe a half-written choosing/number record.
async function acquireAdmission(root) {
  const directory = path.join(root, '.admission-tickets');
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const startedAt = await processStartedAt(process.pid);
  const name = `${process.pid}-${startedAt || 'unknown'}-${crypto.randomUUID()}.json`;
  const filename = path.join(directory, name);
  const temporary = path.join(directory, `.${name}.tmp`);
  const owner = { pid: process.pid, startedAt, choosing: true, ticket: 0 };
  const publish = async () => {
    await fs.writeFile(temporary, JSON.stringify(owner), { mode: 0o600 });
    await fs.rename(temporary, filename);
  };
  const remove = async () => {
    await fs.rm(filename, { force: true });
    await fs.rm(temporary, { force: true });
  };
  const participants = async () => {
    const result = [];
    for (const entry of await fs.readdir(directory)) {
      const unpublished = /^\.(\d+)-(\d+|unknown)-[\da-f-]+\.json\.tmp$/.exec(entry);
      if (unpublished) {
        if (!await ownerAlive(Number(unpublished[1]), unpublished[2] === 'unknown' ? null : unpublished[2]))
          await fs.rm(path.join(directory, entry), { force: true });
        continue;
      }
      const match = /^(\d+)-(\d+|unknown)-[\da-f-]+\.json$/.exec(entry);
      if (!match) continue; // Unpublished temporary files never contend.
      const candidate = path.join(directory, entry);
      if (!await ownerAlive(Number(match[1]), match[2] === 'unknown' ? null : match[2])) {
        await fs.rm(candidate, { force: true });
        continue;
      }
      try {
        const record = JSON.parse(await fs.readFile(candidate, 'utf8'));
        result.push({ name: entry, choosing: record.choosing,
          ticket: Number.isSafeInteger(record.ticket) ? record.ticket : 0 });
      } catch (error) {
        if (error.code !== 'ENOENT') result.push({ name: entry, choosing: true, ticket: 0 });
      }
    }
    return result;
  };
  try {
    await publish();
    owner.ticket = Math.max(0, ...(await participants()).map(item => item.ticket)) + 1;
    if (!Number.isSafeInteger(owner.ticket)) throw new Error('Browser admission ticket overflow');
    owner.choosing = false;
    await publish();
    for (const other of await participants()) {
      if (other.name === name) continue;
      if (other.choosing || other.ticket < 1 || other.ticket < owner.ticket ||
          (other.ticket === owner.ticket && other.name < name)) {
        await remove(); return null;
      }
    }
    return { release: remove };
  } catch (error) { await remove(); throw error; }
}

// Called only while admission is serialized. Keep the legacy .admission
// directory as a fence for any already-running collector using the old code.
async function acquireDirectory(directory) {
  try { await fs.mkdir(directory, { mode: 0o700 }); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    let owner;
    try { owner = JSON.parse(await fs.readFile(path.join(directory, 'owner.json'), 'utf8')); }
    catch {
      const stat = await fs.stat(directory).catch(() => null);
      if (stat && Date.now() - stat.mtimeMs > 10000) await fs.rm(directory, { recursive: true, force: true });
      return null;
    }
    if (!await ownerAlive(owner.pid, owner.startedAt) && !await ownerAlive(owner.workerPid, owner.workerStartedAt))
      await fs.rm(directory, { recursive: true, force: true });
    return null;
  }
  const owner = { token: crypto.randomUUID(), pid: process.pid, startedAt: await processStartedAt(process.pid),
    workerPid: null, createdAt: Date.now() };
  const filename = path.join(directory, 'owner.json');
  try { await fs.writeFile(filename, JSON.stringify(owner), { mode: 0o600 }); }
  catch (error) { await fs.rm(directory, { recursive: true, force: true }); throw error; }
  return {
    async attach(pid) {
      owner.workerPid = pid;
      owner.workerStartedAt = await processStartedAt(pid);
      const temporary = `${filename}.${owner.token}.tmp`;
      await fs.writeFile(temporary, JSON.stringify(owner), { mode: 0o600 });
      await fs.rename(temporary, filename);
    },
    async release() {
      const current = JSON.parse(await fs.readFile(filename, 'utf8').catch(() => '{}'));
      if (current.token === owner.token) await fs.rm(directory, { recursive: true, force: true });
    }
  };
}

// Independent collector installations share admission by OS user, not by
// repo location. Atomic directory creation prevents simultaneous acquisition.
export async function tryBrowserLease({ root = path.join(os.tmpdir(), `airfare-browser-slots-${process.getuid?.() ?? os.userInfo().username}`),
  slots, readResources = readBrowserResources, measureProcess = processMemory } = {}) {
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  // Serialize the RAM check and the startup reservation across *all* airlines.
  const ticket = await acquireAdmission(root);
  if (!ticket) return null;
  let admission;
  try {
  admission = await acquireDirectory(path.join(root, '.admission'));
  if (!admission) return null;
  const resources = await readResources();
  slots = Math.min(slots ?? 3, browserCapacity(resources));
  if (!Number.isInteger(slots) || slots < 1 || slots > 3) throw new Error('Browser slots must be between 1 and 3');
  let reserved = 0, active = 0;
  for (const entry of await fs.readdir(root)) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const owner = JSON.parse(await fs.readFile(path.join(root, entry, 'owner.json'), 'utf8'));
      if (await ownerAlive(owner.pid, owner.startedAt) || await ownerAlive(owner.workerPid, owner.workerStartedAt)) {
        active++;
        if (Date.now() - owner.createdAt < STARTUP_RESERVATION_MS)
          reserved += Math.max(0, BROWSER_MEMORY_BYTES - await measureProcess(owner.workerPid));
      }
    } catch { /* An unfinished/stale owner is handled by acquisition below. */ }
  }
  if (active >= slots || resources.availableBytes - reserved < MEMORY_RESERVE_BYTES + BROWSER_MEMORY_BYTES) return null;
  for (let slot = 0; slot < slots; slot++) {
    const lease = await acquireDirectory(path.join(root, String(slot)));
    if (lease) return lease;
  }
  return null;
  } finally {
    try { await admission?.release(); }
    finally { await ticket.release(); }
  }
}
