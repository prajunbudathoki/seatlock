// The race demo page (ADR-018). Plain browser JavaScript, no build step: it only calls the public
// API (/v1/events/...) and the demo endpoints (/v1/demo/...).
'use strict';

const $ = (id) => document.getElementById(id);
const state = { eventId: null, seats: [], selected: new Set(), maxSeats: 8, wonSeats: new Set() };

async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = res.status === 204 ? null : await res.json().catch(() => null);
  if (!res.ok) {
    const retry = res.headers.get('retry-after');
    const detail = data?.detail ?? data?.title ?? `HTTP ${res.status}`;
    const issues = data?.errors?.map((e) => `${e.path}: ${e.message}`).join('; ');
    throw new Error(
      `${detail}${issues ? ` (${issues})` : ''}${retry ? `. Try again in ${retry} s.` : ''}`,
    );
  }
  return data;
}

// ── Event and seat map ───────────────────────────────────────────────────────

async function newEvent() {
  $('new-event').disabled = true;
  $('race-error').textContent = '';
  try {
    const { event } = await api('POST', '/v1/demo/events');
    location.hash = `event=${event.id}`;
    await openEvent(event.id);
  } catch (err) {
    $('event-info').textContent = `Could not create an event: ${err.message}`;
  } finally {
    $('new-event').disabled = false;
  }
}

async function openEvent(eventId) {
  state.eventId = eventId;
  state.selected.clear();
  state.wonSeats.clear();
  $('results').hidden = true;
  $('event-info').textContent = `Event ${eventId}`;
  await refreshSeats();
}

async function refreshSeats() {
  if (!state.eventId) return;
  try {
    const { seats } = await api('GET', `/v1/events/${state.eventId}/seats`);
    state.seats = seats;
    renderSeats();
  } catch (err) {
    $('seat-map').innerHTML = '';
    $('seat-map').append(text('p', `Could not load seats: ${err.message}`, 'error'));
    state.eventId = null;
  }
}

function renderSeats() {
  const map = $('seat-map');
  map.innerHTML = '';
  map.append(text('div', 'STAGE', 'stage'));
  const rows = Map.groupBy(state.seats, (s) => s.row);
  for (const [row, seats] of rows) {
    const line = document.createElement('div');
    line.className = 'seat-row';
    line.append(text('span', row, 'row-label'));
    for (const seat of seats.sort((a, b) => a.number - b.number)) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = seat.number;
      const selected = state.selected.has(seat.id);
      button.className = `seat ${selected ? 'selected' : seat.status === 'available' ? '' : seat.status}`;
      if (state.wonSeats.has(seat.id)) button.classList.add('won');
      button.setAttribute('aria-pressed', String(selected));
      button.setAttribute(
        'aria-label',
        `Row ${row} seat ${seat.number}, ${selected ? 'selected' : seat.status}`,
      );
      button.addEventListener('click', () => toggleSeat(seat.id));
      line.append(button);
    }
    map.append(line);
  }
  $('race').disabled = state.selected.size === 0;
}

function toggleSeat(seatId) {
  if (state.selected.has(seatId)) state.selected.delete(seatId);
  else if (state.selected.size < state.maxSeats) state.selected.add(seatId);
  renderSeats();
}

// ── The race ─────────────────────────────────────────────────────────────────

async function race() {
  const seatIds = [...state.selected];
  const contenders = Number($('contenders').value);
  $('race').disabled = true;
  $('race-error').textContent = '';
  try {
    const { race } = await api('POST', `/v1/demo/events/${state.eventId}/race`, {
      seatIds,
      contenders,
    });
    state.selected.clear();
    state.wonSeats = new Set(race.winners ? race.seatIds : []);
    showResult(race);
    await refreshSeats();
  } catch (err) {
    $('race-error').textContent = err.message;
    $('race').disabled = state.selected.size === 0;
  }
}

function showResult(race) {
  $('results').hidden = false;
  $('s-winners').textContent = race.winners;
  $('s-conflicts').textContent = race.conflicts;
  $('s-others').textContent = race.others;
  $('s-duration').textContent = Math.round(race.durationMs);
  $('s-violations').textContent = race.invariantViolations;
  $('pool-size').textContent = race.poolSize;

  const winner = race.attempts.find((a) => a.status === 201);
  const seatWord = race.seatIds.length === 1 ? 'the seat' : `all ${race.seatIds.length} seats`;
  let verdict;
  if (winner) {
    const launchSpread = Math.max(...race.attempts.map((a) => a.startedMs));
    const overlapped = race.attempts.every((a) => a.startedMs <= winner.finishedMs);
    verdict =
      `Contender #${winner.contender} got ${seatWord}; the other ${race.contenders - 1} were refused. ` +
      `All ${race.contenders} attempts were launched within ${launchSpread.toFixed(1)} ms` +
      (overlapped ? `, before the winner finished at ${winner.finishedMs.toFixed(1)} ms.` : '.');
  } else {
    verdict = `Nobody won: at least one of the seats was already held or sold before the race started. Pick available seats.`;
  }
  if (race.invariantViolations === 0)
    verdict += ' Invariant check: no seat is promised to two holds.';
  $('verdict').textContent = verdict;

  const timeline = $('timeline');
  timeline.innerHTML = '';
  const scale = Math.max(race.durationMs, 1);
  for (const a of [...race.attempts].sort((x, y) => x.finishedMs - y.finishedMs)) {
    const kind = a.status === 201 ? 'win' : a.status === 409 ? 'lose' : 'other';
    const row = document.createElement('div');
    row.className = `bar-row ${kind}`;
    const track = document.createElement('div');
    track.className = 'bar-track';
    const bar = document.createElement('div');
    bar.className = `bar ${kind}`;
    bar.style.left = `${(a.startedMs / scale) * 100}%`;
    bar.style.width = `${((a.finishedMs - a.startedMs) / scale) * 100}%`;
    bar.title = `#${a.contender}: ${a.status} ${a.outcome}, ${a.startedMs} → ${a.finishedMs} ms`;
    track.append(bar);
    const label = a.status === 201 ? 'held' : a.outcome.replace('/problems/', '');
    row.append(
      text('span', `#${a.contender}`),
      track,
      text('span', `${a.status} ${label} · ${a.finishedMs.toFixed(1)} ms`, 'bar-label'),
    );
    timeline.append(row);
  }
}

// ── Setup ────────────────────────────────────────────────────────────────────

function text(tag, content, className) {
  const el = document.createElement(tag);
  el.textContent = content;
  if (className) el.className = className;
  return el;
}

async function init() {
  $('new-event').addEventListener('click', newEvent);
  $('race').addEventListener('click', race);
  $('contenders').addEventListener(
    'input',
    (e) => ($('contenders-out').textContent = e.target.value),
  );

  // The hold limit comes from the server's own document, so the page never disagrees with it.
  try {
    const doc = await api('GET', '/openapi.json');
    state.maxSeats = doc.components.schemas.DemoRaceRequest.properties.seatIds.maxItems ?? 8;
    $('max-seats').textContent = state.maxSeats;
  } catch {
    // Keep the default.
  }

  const fromHash = /event=([0-9a-f-]{36})/.exec(location.hash)?.[1];
  if (fromHash) await openEvent(fromHash);
  setInterval(() => {
    if (!document.hidden) void refreshSeats();
  }, 1500);
}

void init();
