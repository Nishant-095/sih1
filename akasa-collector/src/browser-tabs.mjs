// Only use this with a dedicated collector context, never a personal browser.
import fs from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';

const contexts = new WeakMap();

// Session restore can publish an orphan blank tab after the initial sweep.
// Watch only our dedicated context. Booking popups have an opener; allow those
// and give new windows time to navigate before considering them unused.
function watchSearchTabs(context) {
  let state = contexts.get(context);
  if (state) return state;
  state = {page: null, creating: 0, closed: false, pending: new Map()};
  contexts.set(context, state);
  const watch = candidate => {
    if (state.closed || state.pending.has(candidate)) return;
    const timer = setTimeout(async () => {
      state.pending.delete(candidate);
      if (state.closed || candidate === state.page || candidate.isClosed()) return;
      if (state.creating) { watch(candidate); return; }
      try {
        if (!['', 'about:blank'].includes(candidate.url()) || await candidate.opener()) return;
        // The next search may have adopted this page while opener() resolved.
        if (!state.closed && !state.creating && candidate !== state.page && !candidate.isClosed() &&
            ['', 'about:blank'].includes(candidate.url()))
          await candidate.close({runBeforeUnload: false});
      } catch { /* The explicit sweep below reports any tab that cannot close. */ }
    }, 750);
    timer.unref?.();
    state.pending.set(candidate, timer);
  };
  context.on?.('page', watch);
  context.once?.('close', () => {
    state.closed = true;
    for (const timer of state.pending.values()) clearTimeout(timer);
    state.pending.clear();
    context.off('page', watch);
    contexts.delete(context);
  });
  return state;
}

// Chrome can restore saved tabs *after* newPage resolves. Disable restoration
// before opening this dedicated profile, while retaining cookies and settings.
export async function prepareSearchProfile(profile) {
  const filename = path.join(profile, 'Default', 'Preferences');
  let preferences;
  try { preferences = JSON.parse(await fs.readFile(filename, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  preferences.session = {...preferences.session, restore_on_startup: 5, startup_urls: []};
  const temporary = `${filename}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, JSON.stringify(preferences), {mode: 0o600, flag: 'wx'});
    await fs.rename(temporary, filename);
  } finally { await fs.rm(temporary, {force: true}); }
}

// Open the replacement first: closing the last tab can terminate native Chrome.
export async function keepOnlySearchPage(context, page) {
  const state = watchSearchTabs(context);
  let keep = page;
  if (!keep || keep.isClosed()) {
    state.creating++;
    try { keep = await context.newPage(); }
    finally { state.creating--; }
  }
  state.page = keep;
  const deadline = Date.now() + 5000;
  let timer;
  try {
    await Promise.race([
      (async () => {
        // Closing a restored page can publish another queued restored page.
        // Re-read the context instead of relying on a single stale snapshot.
        while (true) {
          const unused = context.pages().filter(candidate => candidate !== keep && !candidate.isClosed());
          if (!unused.length) break;
          if (Date.now() >= deadline) throw new Error('Unused scraper tabs did not close within 5 seconds');
          await Promise.all(unused.map(async candidate => {
            try { await candidate.close({ runBeforeUnload: false }); }
            catch (error) { if (!candidate.isClosed()) throw error; }
          }));
        }
      })(),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Unused scraper tabs did not close within 5 seconds')), 5000); })
    ]);
    if (context.pages().some(candidate => candidate !== keep && !candidate.isClosed()))
      throw new Error('Unused scraper tabs remain open');
    return keep;
  } finally { clearTimeout(timer); }
}

export async function newSearchPage(context) {
  const state = watchSearchTabs(context);
  state.creating++;
  try { return await keepOnlySearchPage(context, await context.newPage()); }
  finally { state.creating--; }
}
