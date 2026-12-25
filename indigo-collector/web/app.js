const STAGES = [
  ['browser_ready', 'Browser'], ['homepage_loaded', 'Homepage'],
  ['widget_ready', 'Search form'], ['route_date_confirmed', 'Route + date'],
  ['search_submitted', 'Submitted'], ['results_rendered', 'Results'],
  ['airline_response_verified', 'Airline data'], ['fare_verified', 'Fare check'],
  ['complete', 'Complete']
];
const OFFSETS = [1, 7, 15, 30, 45];
const DENIALS = new Set(['ACCESS_DENIED', 'CAPTCHA', 'RATE_LIMITED', 'SESSION_EXPIRED', 'SESSION_INVALID']);
const $ = selector => document.querySelector(selector);
const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g,
  char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
const niceDate = value => value ? new Intl.DateTimeFormat('en-IN', {
  day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata'
}).format(new Date(`${value}T00:00:00+05:30`)) : '—';
const niceTime = value => value ? new Intl.DateTimeFormat('en-IN', {
  dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Kolkata'
}).format(new Date(value)) : '—';
const money = value => Number.isFinite(Number(value)) ?
  `₹${Number(value).toLocaleString('en-IN')}` : '—';
let currentRun = null;
let stream = null;
let retryPending = false;

function dateFor(offset) {
  const india = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata',
    year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  const [y, m, d] = india.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + offset)).toISOString().slice(0, 10);
}

function renderDates() {
  $('#dates').innerHTML = OFFSETS.map(offset => `<label class="date-option"><input type="checkbox" value="${offset}" ${offset === 1 ? 'checked' : ''}><span><b>T+${offset}</b><small>${escapeHtml(niceDate(dateFor(offset)))}</small></span></label>`).join('');
}

function plannedRoutes() {
  return $('#routes').value.split(/[\n,;]+/).map(s => s.trim().toUpperCase()).filter(Boolean);
}

function planSummary() {
  const count = new Set(plannedRoutes().map(route => route.replace(/\s+/g, ''))).size *
    document.querySelectorAll('#dates input:checked').length;
  $('#plan-summary').textContent = `${count} search${count === 1 ? '' : 'es'} · all flights`;
}

function validate() {
  $('#routes-error').textContent = '';
  $('#form-error').textContent = '';
  const routes = plannedRoutes();
  if (!routes.length || routes.some(route => !/^[A-Z]{3}\s*[-:→]\s*[A-Z]{3}$/.test(route))) {
    $('#routes-error').textContent = 'Enter one route per line, such as DEL-BOM.';
    $('#routes').focus();
    return null;
  }
  const offsets = [...document.querySelectorAll('#dates input:checked')].map(input => Number(input.value));
  if (!offsets.length) { $('#form-error').textContent = 'Choose at least one travel date.'; return null; }
  return { routes, offsets, browserMode: $('#browser-mode').value };
}

function statusLabel(status) {
  return ({ ok: 'Verified', partial: 'Partial', queued: 'Queued', running: 'Searching',
    blocked: 'Blocked', failed: 'Failed', skipped: 'Skipped', interrupted: 'Interrupted',
    complete: 'Complete', cancelled: 'Stopped', stopping: 'Stopping' })[status] || status;
}

function evidenceUrl(run, task, file) {
  return `/api/runs/${encodeURIComponent(run.id)}/evidence/${task.id}/${encodeURIComponent(file)}`;
}

function retryAction(run, task) {
  if (!['failed', 'partial', 'skipped', 'interrupted'].includes(task.status) ||
      DENIALS.has(run.stopReason) || DENIALS.has(task.cause?.code) ||
      task.travelDate <= dateFor(0)) return '';
  const label = task.status === 'skipped' ? 'Run this search' : 'Retry this search';
  const route = `${task.origin} to ${task.destination} on ${niceDate(task.travelDate)}`;
  return `<div class="task-actions"><button class="retry-button" type="button" data-retry-task="${escapeHtml(task.id)}" aria-label="${escapeHtml(`${label}: ${route}`)}">${label} <span aria-hidden="true">↗</span></button><span>Only this route and date · new saved run</span></div>`;
}

function causeSummary(task) {
  if (task.status === 'skipped') return 'This search was not sent to IndiGo because the batch stopped.';
  return ({ TIMEOUT: 'The IndiGo search form did not respond in time.',
    AIRPORT_PICKER_UNAVAILABLE: 'The airport picker did not show a search field.',
    CALENDAR_NAVIGATION_FAILED: 'IndiGo’s calendar did not advance to the travel month.',
    DATE_UNAVAILABLE: 'The travel date did not appear in IndiGo’s calendar.',
    TLS_TRUST_FAILURE: 'The browser could not verify an IndiGo certificate.',
    SITE_NETWORK_FAILURE: 'The flight request ended before a fare response arrived.',
    BATCH_STOPPED: 'This search was interrupted when the batch stopped.' })[task.cause?.code] ||
    'This search did not produce verified fares.';
}

function taskHtml(run, task) {
  const progressStage = task.stage === 'edit_widget_ready' ? 'widget_ready' : task.stage;
  const stageIndex = STAGES.findIndex(([key]) => key === progressStage);
  const progress = task.status === 'ok' ? 100 : Math.max(0, (stageIndex + 1) / STAGES.length * 100);
  const stages = STAGES.map(([key, label], index) => `<div class="stage-item ${index < stageIndex || task.status === 'ok' ? 'done' : index === stageIndex && task.status === 'running' ? 'current' : ''}" title="${escapeHtml(label)}">${escapeHtml(label)}</div>`).join('');
  const sorted = [...task.fares].sort((a, b) => a.price.total - b.price.total ||
    String(a.departureTime || '').localeCompare(String(b.departureTime || '')));
  const lowest = sorted[0]?.price.total;
  const fareRows = sorted.map(fare => `<tr><td class="flight-name">${escapeHtml(fare.flight)}</td><td>${escapeHtml(fare.cabin || 'Unspecified')}</td><td>${escapeHtml(fare.departureTime || '—')} → ${escapeHtml(fare.arrivalTime || '—')}</td><td>${fare.stops === 0 ? 'Non-stop' : Number.isInteger(fare.stops) ? `${fare.stops} stop${fare.stops === 1 ? '' : 's'}` : '—'}</td><td class="price-cell">${money(fare.price.total)}${fare.price.total === lowest ? ' <span class="low-tag">Lowest</span>' : ''}</td><td class="breakdown-cell">${money(fare.price.base)} + ${money(fare.price.taxesAndFees)}</td><td>${fare.rowFile ? `<a href="${evidenceUrl(run, task, fare.rowFile)}" download>Row ↓</a>` : `<a href="${evidenceUrl(run, task, fare.screenshot)}" target="_blank" rel="noopener">Page ↗</a>`}</td></tr>`).join('');
  const evidence = sorted[0] ? `<div class="fare-evidence"><a href="${evidenceUrl(run, task, sorted[0].screenshot)}" target="_blank" rel="noopener">Result screenshot ↗</a>${sorted[0].resultPage ? `<a href="${evidenceUrl(run, task, sorted[0].resultPage)}" download>Saved page ↓</a>` : ''}<a href="${evidenceUrl(run, task, sorted[0].response)}" download>Airline response ↓</a></div>` : '';
  const fares = sorted.length ? `<div class="fare-list"><div class="fare-list-head"><strong>${task.coverage ? `${task.coverage.captured} of ${task.coverage.expectedJourneys} flights verified${task.coverage.capturedCabinFares != null ? ` · ${task.coverage.capturedCabinFares} cabin fares` : ''}` : `${sorted.length} sampled fares`}</strong><span>Lowest shown: ${money(lowest)} · before possible convenience fee</span></div><div class="flight-table-scroll"><table class="flight-table"><thead><tr><th>Flight</th><th>Cabin</th><th>Time</th><th>Stops</th><th>Starting fare</th><th>Base + taxes</th><th>Evidence</th></tr></thead><tbody>${fareRows}</tbody></table></div>${evidence}</div>` : '';
  const error = task.cause ? `<div class="task-error"><strong>${escapeHtml(causeSummary(task))}</strong>${task.cause.detail ? `<details><summary>Technical cause</summary><code>${escapeHtml(`${task.cause.code}: ${task.cause.detail}`.replace(/\x1b\[[0-9;]*m/g, ''))}</code></details>` : `<small>${escapeHtml(task.cause.code)}</small>`}</div>` : '';
  const recovery = task.recovery ? `<div class="recovery-note"><strong>Verified on a later search · ${escapeHtml(new Date(task.recovery.at).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' }))} IST</strong><span>Earlier attempt: ${escapeHtml(task.recovery.previous?.status || 'failed')} · ${escapeHtml(task.recovery.previous?.cause?.code || 'unknown cause')}. Its original evidence is retained; the fares below come from the fresh search.</span></div>` : '';
  const events = task.events.slice(-12).reverse().map(event => `<li><time>${escapeHtml(new Date(event.at).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata' }))}</time><span>${escapeHtml(event.stage ? STAGES.find(([key]) => key === event.stage)?.[1] || event.stage : event.event.replaceAll('_', ' '))}${event.code ? ` · ${escapeHtml(event.code)}` : ''}${event.message ? ` · ${escapeHtml(String(event.message).slice(0, 160))}` : ''}</span></li>`).join('');
  const count = task.status === 'running' && task.expectedJourneys != null ?
    `Checking ${task.observedFareCount || 0} / ${task.expectedJourneys} flights` :
    task.coverage ? `${task.coverage.captured} / ${task.coverage.expectedJourneys} flights` : '';
  return `<article class="task-card ${escapeHtml(task.status)}"><div class="task-top"><div><div class="task-route">${escapeHtml(task.origin)} <span>→</span> ${escapeHtml(task.destination)}</div><div class="task-subtitle">${run.retryOf ? 'Saved date' : `T+${task.offset}`} · ${escapeHtml(niceDate(task.travelDate))}</div></div><span class="status-badge ${escapeHtml(task.status)}">${escapeHtml(statusLabel(task.status))}</span></div><div class="task-progress" role="progressbar" aria-label="${escapeHtml(task.origin)} to ${escapeHtml(task.destination)} progress" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round(progress)}"><span style="width:${progress}%"></span></div><div class="stage-list">${stages}</div><div class="task-info"><span>${task.status === 'queued' ? 'Waiting in queue' : task.status === 'running' ? 'Searching IndiGo' : 'Search finished'}</span><span>${escapeHtml(task.recovery?.browserMode || run.browserMode || 'headed')} browser${task.recovery ? ' retry' : ''}</span><span>${escapeHtml(count)}</span><span>${task.evidenceVerified ? task.fares.length ? 'Fare evidence verified' : 'Failure evidence saved' : task.status === 'running' ? 'Evidence pending' : ''}</span></div>${recovery}${error}${retryAction(run, task)}${fares}<details class="event-toggle" data-task-id="${escapeHtml(task.id)}"><summary>Step log · ${task.events.length} events</summary><ul class="event-list">${events || '<li>Waiting for first event</li>'}</ul></details></article>`;
}

function renderRun(run) {
  currentRun = run;
  $('#run-picker').value = run.id;
  $('#empty').hidden = true;
  $('#run-board').hidden = false;
  const active = ['running', 'stopping'].includes(run.status);
  $('#start').disabled = active;
  $('#cancel').hidden = run.status !== 'running';
  $('#delete-run').hidden = active;
  const retryable = run.tasks.filter(task => ['failed', 'partial', 'skipped', 'interrupted'].includes(task.status) &&
    !DENIALS.has(task.cause?.code) && task.travelDate > dateFor(0));
  $('#retry-all').hidden = active || DENIALS.has(run.stopReason) || !retryable.length;
  $('#retry-all').textContent = `Retry ${retryable.length} failed search${retryable.length === 1 ? '' : 'es'}`;
  $('#run-status').textContent = statusLabel(run.status);
  const finished = run.tasks.filter(task => !['queued', 'running'].includes(task.status)).length;
  $('#run-count').textContent = `${finished} / ${run.tasks.length}`;
  $('#fare-count').textContent = String(run.tasks.reduce((n, task) => n + task.fares.length, 0));
  $('#run-started').textContent = niceTime(run.startedAt);
  $('#retry-origin').hidden = !run.retryOf;
  $('#retry-origin').textContent = run.retryOf ?
    run.retryOf.taskIds ? `Batch retry of saved run ${run.retryOf.runId}, ${run.retryOf.taskIds.length} searches. The original evidence is preserved.` :
      `Single-search retry of saved run ${run.retryOf.runId}, search ${run.retryOf.taskId}. The original evidence is preserved.` : '';
  $('#run-resource').hidden = !run.resourceNote;
  $('#run-resource').textContent = run.nextSearchAt && run.resourceNote ?
    run.resourceNote.replace(run.nextSearchAt, niceTime(run.nextSearchAt)) : run.resourceNote || '';
  const openLogs = new Set([...document.querySelectorAll('.event-toggle[open]')]
    .map(item => item.dataset.taskId));
  $('#task-list').innerHTML = run.tasks.map(task => taskHtml(run, task)).join('');
  for (const item of document.querySelectorAll('.event-toggle'))
    if (openLogs.has(item.dataset.taskId)) item.open = true;
  $('#run-notice').hidden = !run.stopReason;
  const notSent = run.tasks.filter(task => task.status === 'skipped' && !task.startedAt).length;
  const denial = run.tasks.find(task => task.cause?.code === 'ACCESS_DENIED');
  const deniedStatus = /HTTP\s+(401|403)\b/.exec(denial?.cause?.detail || '')?.[1];
  $('#run-notice').textContent = run.stopReason ?
    `Run stopped: ${run.stopReason === 'ACCESS_DENIED' ? `IndiGo rejected the booking request${deniedStatus ? ` (HTTP ${deniedStatus})` : ''}` : run.stopReason}. ${notSent} queued search${notSent === 1 ? '' : 'es'} ${notSent === 1 ? 'was' : 'were'} not sent to IndiGo. Captured fares are preserved.` : '';
  if (!active) { stream?.close(); stream = null; $('#connection').textContent = 'Saved run'; $('#connection').className = 'connection'; }
}

function connect(id) {
  stream?.close();
  stream = new EventSource(`/api/runs/${encodeURIComponent(id)}/events`);
  stream.addEventListener('snapshot', event => {
    renderRun(JSON.parse(event.data));
    if (['running', 'stopping'].includes(currentRun?.status)) {
      $('#connection').textContent = 'Live updates';
      $('#connection').className = 'connection connected';
    }
  });
  stream.onerror = () => {
    if (['running', 'stopping'].includes(currentRun?.status)) {
      $('#connection').textContent = 'Reconnecting';
      $('#connection').className = 'connection reconnecting';
    }
  };
}

async function api(path, options) {
  const response = await fetch(path, options);
  const value = await response.json();
  if (!response.ok) throw new Error(value.error || `Request failed (${response.status})`);
  return value;
}

async function refreshRecent(selectedId) {
  const { runs } = await api('/api/runs');
  $('#run-picker').innerHTML = runs.length ? runs.map(run =>
    `<option value="${escapeHtml(run.id)}">${escapeHtml(niceTime(run.startedAt))} · ${escapeHtml(run.routes.join(', '))} · ${escapeHtml(statusLabel(run.status))}</option>`).join('') :
    '<option value="">None yet</option>';
  if (selectedId) $('#run-picker').value = selectedId;
  return runs;
}

$('#run-form').addEventListener('submit', async event => {
  event.preventDefault();
  const plan = validate();
  if (!plan) return;
  $('#start').disabled = true;
  $('#form-error').textContent = '';
  try {
    const { run } = await api('/api/runs', { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(plan) });
    await refreshRecent(run.id);
    renderRun(run);
    connect(run.id);
    $('#run-board').scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (error) { $('#form-error').textContent = error.message; $('#start').disabled = false; }
});
$('#cancel').addEventListener('click', async () => {
  if (!currentRun || currentRun.status !== 'running') return;
  $('#cancel').disabled = true;
  try {
    const { run } = await api(`/api/runs/${currentRun.id}/cancel`, { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: '{}' });
    renderRun(run);
  } catch (error) { $('#form-error').textContent = error.message; }
  finally { $('#cancel').disabled = false; }
});
$('#retry-all').addEventListener('click', async () => {
  if (!currentRun || retryPending) return;
  retryPending = true;
  const button = $('#retry-all');
  button.disabled = true;
  $('#run-action-error').textContent = '';
  try {
    const { run } = await api(`/api/runs/${encodeURIComponent(currentRun.id)}/retry-failed`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}'
    });
    await refreshRecent(run.id);
    renderRun(run);
    connect(run.id);
  } catch (error) { $('#run-action-error').textContent = error.message; }
  finally { retryPending = false; button.disabled = false; }
});
$('#delete-run').addEventListener('click', () => {
  if (!currentRun || ['running', 'stopping'].includes(currentRun.status)) return;
  $('#delete-confirm').hidden = false;
  $('#confirm-delete').focus();
});
$('#cancel-delete').addEventListener('click', () => {
  $('#delete-confirm').hidden = true; $('#delete-run').focus();
});
$('#confirm-delete').addEventListener('click', async () => {
  if (!currentRun || ['running', 'stopping'].includes(currentRun.status)) return;
  const id = currentRun.id; const button = $('#confirm-delete'); button.disabled = true;
  try {
    await api(`/api/runs/${encodeURIComponent(id)}`, { method: 'DELETE' });
    stream?.close(); stream = null; currentRun = null;
    $('#delete-confirm').hidden = true;
    const runs = await refreshRecent();
    if (runs.length) { const { run } = await api(`/api/runs/${encodeURIComponent(runs[0].id)}`); renderRun(run); }
    else { $('#run-board').hidden = true; $('#empty').hidden = false;
      $('#retry-all').hidden = true; $('#delete-run').hidden = true; $('#cancel').hidden = true; }
    $('#recent-message').textContent = 'Saved run and its evidence deleted.';
    $('#run-picker').focus();
  } catch (error) { $('#recent-message').textContent = error.message; }
  finally { button.disabled = false; }
});
$('#task-list').addEventListener('click', async event => {
  const button = event.target.closest('button[data-retry-task]');
  if (!button || !currentRun || retryPending) return;
  retryPending = true;
  const sourceRunId = currentRun.id;
  const taskId = button.dataset.retryTask;
  const label = button.innerHTML;
  button.disabled = true;
  button.setAttribute('aria-busy', 'true');
  button.textContent = 'Starting search…';
  $('#run-action-error').textContent = '';
  try {
    const { run } = await api(`/api/runs/${encodeURIComponent(sourceRunId)}/retry/${encodeURIComponent(taskId)}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}'
    });
    await refreshRecent(run.id);
    renderRun(run);
    connect(run.id);
    $('#run-board').scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (error) {
    $('#run-action-error').textContent = error.message;
    if (button.isConnected) { button.disabled = false; button.removeAttribute('aria-busy'); button.innerHTML = label; }
  } finally { retryPending = false; }
});
$('#routes').addEventListener('input', planSummary);
$('#dates').addEventListener('change', planSummary);
$('#run-picker').addEventListener('change', async event => {
  stream?.close(); stream = null;
  $('#delete-confirm').hidden = true;
  if (!event.target.value) return;
  try {
    const { run } = await api(`/api/runs/${encodeURIComponent(event.target.value)}`);
    renderRun(run);
    if (['running', 'stopping'].includes(run.status)) connect(run.id);
  } catch (error) { $('#form-error').textContent = error.message; }
});
document.querySelectorAll('[data-route]').forEach(button => button.addEventListener('click', () => {
  const route = button.dataset.route;
  const routes = plannedRoutes();
  if (!routes.includes(route)) $('#routes').value = [...routes, route].join('\n');
  planSummary();
}));
renderDates();
planSummary();
try {
  await refreshRecent();
  const { run } = await api('/api/runs/latest');
  if (run) { renderRun(run); if (['running', 'stopping'].includes(run.status)) connect(run.id); }
} catch { $('#connection').textContent = 'Server unavailable'; }
