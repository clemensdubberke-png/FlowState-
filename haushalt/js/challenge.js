// Schmuddel's monthly challenge (adults only).
// Once a month Schmuddel offers a random challenge (never the one of the previous month).
// Accepting or declining is stored in the shared household settings, so it applies to every phone.
// Challenge points are kept apart from the race (settings.challengeHist) – later they can be spent on rewards.
import * as store from './store.js';
import * as L from './logic.js';
import { monsterSvg, MONSTER_NAME } from './art.js';
import { esc, sheet, confetti } from './ui.js';
import * as mascot from './mascot.js';
import * as voice from './voice.js';

const DAY = L.DAY;
const WEEK = 7 * DAY;
const monthEnd = t => { const d = new Date(t); return new Date(d.getFullYear(), d.getMonth() + 1, 1).getTime(); };
const prevMonthKey = (t = Date.now()) => { const d = new Date(t); return L.monthKey(new Date(d.getFullYear(), d.getMonth() - 1, 15).getTime()); };
const fmtDate = t => new Date(t - 1).toLocaleDateString('de-DE', { weekday: 'short', day: '2-digit', month: '2-digit' });

const recurring = () => store.all('tasks').filter(t => !t.anytime && !t.once);
const roomsWithTasks = () => store.all('areas').filter(a => L.tasksOfArea(a.id).some(t => !t.anytime && !t.once && L.activeAt(t)));
const compsIn = (from, to) => store.all('completions').filter(c => c.at >= from && c.at < to && !c.cheat);

// ----- state of the household at a past moment X (rebuilt from the completion history) -----
function lastDoneAt(t, X) {
  // time spent on vacation after `from` does not make anything dirtier
  const off = (from, periods) => periods.reduce((a, [f, to]) => a + Math.max(0, Math.min(to, X) - Math.max(f, from)), 0);
  // the task itself knows best (includes vacation shifts and conditions set by hand)
  if (t.lastDone && t.lastDone <= X) {
    const since = store.settings().vacation?.since; // running vacation: not shifted yet
    return t.lastDone + (since ? off(t.lastDone, [[since, Math.max(since, X)]]) : 0);
  }
  // done again after X → look it up in the history
  let best = 0;
  for (const c of store.all('completions')) if (c.taskId === t.id && c.at <= X && c.at > best) best = c.at;
  if (best) return best + off(best, L.vacationPeriods(X));
  return X; // unknown – benefit of the doubt: treat as freshly done
}
const asAt = (t, X) => ({ ...t, lastDone: lastDoneAt(t, X) });
function roomDotAt(area, X) {
  const tasks = L.tasksOfArea(area.id).filter(t => !t.anytime && !t.once && (t.createdAt || 0) <= X && L.activeAt(t, X));
  if (!tasks.length) return 'none';
  const score = tasks.reduce((a, t) => a + L.taskDirt(asAt(t, X), X), 0) / tasks.length;
  return score >= L.ROOM_RED ? 'red' : score >= L.ROOM_GREEN ? 'yellow' : 'green';
}

// ----- the ten challenges -----
// check(ch, X, final) → { state: 'win' | 'lose' | 'open', progress }
export const CHALLENGES = {
  redfree: {
    title: 'Rote-Räume-Razzia', icon: '🚨', long: false,
    rule: 'Am Ende der Woche ist kein einziger Raum mehr rot.',
    feasible: () => roomsWithTasks().length > 0,
    check(ch, X, final) {
      const red = roomsWithTasks().filter(a => roomDotAt(a, X) === 'red');
      const progress = red.length ? `Noch rot: ${red.map(a => a.name).join(', ')}` : 'Gerade ist kein Raum rot ✓';
      return { state: final ? (red.length ? 'lose' : 'win') : 'open', progress };
    },
  },
  allgreen: {
    title: 'Grüne Welle', icon: '🟢', long: true,
    rule: 'Am Monatsende sind alle Räume grün.',
    feasible: () => roomsWithTasks().length > 0,
    check(ch, X, final) {
      const rooms = roomsWithTasks();
      const green = rooms.filter(a => roomDotAt(a, X) === 'green');
      return { state: final ? (green.length === rooms.length ? 'win' : 'lose') : 'open', progress: `${green.length} von ${rooms.length} Räumen grün` };
    },
  },
  hunt: {
    title: 'Altlasten-Jagd', icon: '🕵️', long: false,
    rule: 'Erledigt innerhalb einer Woche die (bis zu) 5 Aufgaben, die beim Start am längsten überfällig sind.',
    feasible: () => recurring().some(t => L.isDue(t) && L.daysUntilDue(t) < 0),
    start: () => ({ ids: recurring().filter(t => L.isDue(t) && L.daysUntilDue(t) < 0).sort((a, b) => L.daysUntilDue(a) - L.daysUntilDue(b)).slice(0, 5).map(t => t.id) }),
    check(ch, X, final) {
      const ids = ch.data?.ids || [];
      const done = new Set(compsIn(ch.start, X).map(c => c.taskId));
      const n = ids.filter(id => done.has(id) || !store.get('tasks', id)).length;
      const open = ids.filter(id => !done.has(id) && store.get('tasks', id)).map(id => store.get('tasks', id).name);
      const progress = `${n} von ${ids.length} erledigt${open.length ? ` · offen: ${open.join(', ')}` : ''}`;
      return { state: n >= ids.length ? 'win' : final ? 'lose' : 'open', progress };
    },
  },
  nobad: {
    title: 'Keine Ekel-Zone', icon: '🤢', long: false, graceDay: true,
    rule: 'Ab morgen darf 7 Tage lang keine Aufgabe „sehr schmutzig“ sein. Heute habt ihr noch Zeit zum Aufholen.',
    feasible: () => recurring().length > 0,
    check(ch, X, final) {
      if (ch.data?.violated) return { state: 'lose', progress: `„${ch.data.violatedBy || 'Eine Aufgabe'}“ war sehr schmutzig` };
      if (X < ch.start) {
        const bad = recurring().filter(t => L.status(t) === 'bad');
        return { state: 'open', progress: bad.length ? `Bis morgen noch erledigen: ${bad.map(t => t.name).join(', ')}` : 'Startet morgen – alles im grünen Bereich ✓' };
      }
      const bad = recurring().filter(t => (t.createdAt || 0) <= X && L.status(asAt(t, X), X) === 'bad');
      if (bad.length) return { state: 'lose', progress: `„${bad[0].name}“ ist sehr schmutzig`, violated: bad[0].name };
      return { state: final ? 'win' : 'open', progress: 'Keine Ekel-Aufgabe ✓' };
    },
  },
  streak: {
    title: 'Jeden Tag ein Streich', icon: '🔥', long: false,
    rule: '7 Tage am Stück: an jedem Tag mindestens eine Aufgabe abhaken.',
    feasible: () => store.all('tasks').length > 0,
    check(ch, X, final) {
      const day0 = L.startOfDay(ch.start);
      const days = new Set(compsIn(day0, day0 + WEEK).map(c => Math.floor((L.startOfDay(c.at) - day0) / DAY)));
      const today = Math.min(6, Math.floor((L.startOfDay(X) - day0) / DAY));
      for (let i = 0; i < today; i++) if (!days.has(i)) return { state: 'lose', progress: `Tag ${i + 1} ohne erledigte Aufgabe` };
      const count = [...Array(7).keys()].filter(i => days.has(i)).length;
      if (count === 7) return { state: 'win', progress: '7 von 7 Tagen ✓' };
      if (final) return { state: 'lose', progress: `${count} von 7 Tagen` };
      return { state: 'open', progress: `Tag ${today + 1} von 7 · heute ${days.has(today) ? 'schon erledigt ✓' : 'noch offen'}` };
    },
  },
  heavy: {
    title: 'Schwergewichts-Woche', icon: '🏋️', long: false,
    rule: 'Erledigt innerhalb einer Woche 5 Aufgaben mit Aufwand „Schwer“.',
    feasible: () => store.all('tasks').some(t => (t.effort || 1) === 3),
    check(ch, X, final) {
      const n = compsIn(ch.start, X).filter(c => (store.raw('tasks')[c.taskId]?.effort || c.points) === 3).length;
      return { state: n >= 5 ? 'win' : final ? 'lose' : 'open', progress: `${Math.min(n, 5)} von 5 schweren Aufgaben` };
    },
  },
  punctual: {
    title: 'Pünktlich wie die Maurer', icon: '⏰', long: true,
    rule: 'Bis Monatsende mindestens 80 % eurer erledigten Aufgaben spätestens am Fälligkeitstag schaffen (mindestens 10 Aufgaben).',
    feasible: () => recurring().length > 0,
    check(ch, X, final) {
      const cs = compsIn(ch.start, X).filter(c => { const t = store.raw('tasks')[c.taskId]; return t && !t.anytime && !t.once; });
      const ok = cs.filter(c => !c.late).length;
      const pct = cs.length ? Math.round((ok / cs.length) * 100) : 0;
      const win = cs.length >= 10 && ok / cs.length >= 0.8;
      return { state: final ? (win ? 'win' : 'lose') : 'open', progress: `${pct} % pünktlich (${ok} von ${cs.length}, mindestens 10)` };
    },
  },
  rooms: {
    title: 'Weltreise durchs Haus', icon: '🧭', long: true,
    rule: 'Bis Monatsende in jedem Raum mindestens 3 Aufgaben erledigen.',
    feasible: () => roomsWithTasks().length >= 2,
    start: () => ({ rooms: roomsWithTasks().map(a => a.id) }),
    check(ch, X, final) {
      const rooms = (ch.data?.rooms || []).map(id => store.get('areas', id)).filter(Boolean);
      const cs = compsIn(ch.start, X);
      const okRooms = rooms.filter(a => cs.filter(c => c.areaId === a.id).length >= 3);
      const missing = rooms.filter(a => !okRooms.includes(a)).map(a => `${a.name} ${cs.filter(c => c.areaId === a.id).length}/3`);
      return { state: okRooms.length === rooms.length ? 'win' : final ? 'lose' : 'open', progress: `${okRooms.length} von ${rooms.length} Räumen geschafft${missing.length ? ` · ${missing.join(', ')}` : ''}` };
    },
  },
  team: {
    title: 'Teamwork', icon: '🤝', long: true,
    rule: 'Bis Monatsende schafft jede Person mindestens 10 Aufgaben, Kinder mindestens 5.',
    feasible: () => L.persons().length >= 2,
    start: () => ({ persons: L.persons().map(p => p.id) }),
    check(ch, X, final) {
      const ps = (ch.data?.persons || []).map(id => store.get('persons', id)).filter(Boolean);
      const cs = compsIn(ch.start, X);
      const parts = ps.map(p => { const need = p.kid ? 5 : 10; const n = cs.filter(c => c.personId === p.id).length; return { p, n, need, ok: n >= need }; });
      return { state: parts.every(x => x.ok) ? 'win' : final ? 'lose' : 'open', progress: parts.map(x => `${x.p.name} ${Math.min(x.n, x.need)}/${x.need}${x.ok ? ' ✓' : ''}`).join(' · ') };
    },
  },
  lead: {
    title: 'Schmuddel abhängen', icon: '🏁', long: true,
    rule: 'Am Monatsende liegt ihr im Rennen mit mindestens 10 % Vorsprung vor Schmuddel.',
    feasible: () => !!store.settings().race,
    check(ch, X, final) {
      const r = L.race(Math.min(X, ch.end - 1));
      const need = Math.max(r.monster + 1, Math.ceil(r.monster * 1.1));
      return { state: final ? (r.user >= need ? 'win' : 'lose') : 'open', progress: `Ihr ${r.user} : ${r.monster} ${MONSTER_NAME} · nötig: ${need}` };
    },
  },
};
export const points = id => (CHALLENGES[id]?.long ? 2 : 1);

// ----- state -----
export function current() { return store.settings().challenge || null; }
export function history() { return store.settings().challengeHist || {}; }
export function totalPoints() { return Object.values(history()).reduce((a, h) => a + (h.points || 0), 0); }
function save(ch) { store.setSettings({ challenge: ch }); }
function saveHist(month, entry) { store.setSettings({ challengeHist: { ...history(), [month]: entry } }); }

function pickChallenge() {
  const prev = history()[prevMonthKey()]?.id;
  const cur = current();
  const exclude = new Set([prev, cur && cur.month === prevMonthKey() ? cur.id : null].filter(Boolean));
  const pool = Object.keys(CHALLENGES).filter(id => !exclude.has(id) && CHALLENGES[id].feasible());
  const list = pool.length ? pool : Object.keys(CHALLENGES).filter(id => !exclude.has(id));
  return list[Math.floor(Math.random() * list.length)];
}

/** progress of the running challenge (for the home card) */
export function status() {
  const ch = current();
  if (!ch || ch.status !== 'active') return null;
  const def = CHALLENGES[ch.id];
  const r = def.check(ch, Date.now(), false);
  return { ch, def, ...r, daysLeft: Math.max(0, Math.ceil((ch.end - Date.now()) / DAY)) };
}

/** Decides a running challenge (early win/lose or at its end). Idempotent – safe on several phones. */
export function tick() {
  const ch = current();
  if (!ch || ch.status !== 'active') return;
  const def = CHALLENGES[ch.id];
  if (!def) return;
  const now = Date.now();
  const final = now >= ch.end;
  const r = def.check(ch, final ? ch.end - 1 : now, final);
  if (r.state === 'open') {
    if (r.violated && !ch.data?.violated) save({ ...ch, data: { ...(ch.data || {}), violated: true, violatedBy: r.violated } });
    return;
  }
  const won = r.state === 'win';
  const pts = won ? points(ch.id) : 0;
  save({ ...ch, status: won ? 'won' : 'lost', resolvedAt: now, progress: r.progress, points: pts });
  saveHist(ch.month, { id: ch.id, status: won ? 'won' : 'lost', points: pts, at: now });
}

// ----- talking to the player (adult mode only) -----
const inKids = () => location.hash.startsWith('#/kids') || document.getElementById('app')?.classList.contains('kids-mode');
const speak = text => { if (mascot.adultVoice()) voice.say(text, 'monster'); };
const busy = () => !!document.querySelector('.sheet') || location.hash.startsWith('#/welcome') || location.hash.startsWith('#/join');

/** On app start / return: announce a result once per phone, or offer this month's challenge. */
export function check() {
  const s = store.settings();
  if (!s.setupDone || !store.all('areas').length || inKids() || busy()) return;
  tick();
  const ch = current();
  const seen = store.local().challengeSeen || {};
  // 1) result of the last challenge – told once on every phone
  if (ch && (ch.status === 'won' || ch.status === 'lost') && !seen[`${ch.month}:${ch.id}:result`]) {
    store.setLocal({ challengeSeen: { ...seen, [`${ch.month}:${ch.id}:result`]: true } });
    showResult(ch);
    return;
  }
  if (ch && ch.status === 'active') return; // one challenge at a time
  // 2) a new month: Schmuddel offers a challenge (shared between all phones)
  const month = L.monthKey();
  if (ch && ch.month === month) {
    if (ch.status === 'offered' && !seen[`${month}:offer`]) showOffer(ch);
    return;
  }
  if (history()[month]) return; // this month's challenge is already done/declined
  const id = pickChallenge();
  if (!id) return;
  const offer = { id, month, status: 'offered', offeredAt: Date.now() };
  save(offer);
  showOffer(offer);
}

function ruleBox(id, ch) {
  const def = CHALLENGES[id];
  const dur = ch?.end ? `bis ${fmtDate(ch.end)}` : def.long ? `ab Annahme bis Monatsende (${fmtDate(monthEnd(Date.now()))})` : '7 Tage ab Annahme';
  return `<div class="ch-box"><div class="ch-title">${def.icon} ${esc(def.title)}</div>
    <p>${esc(def.rule)}</p>
    <div class="ch-meta"><span>⏳ ${esc(dur)}</span><span>🏅 ${points(id)} Challenge-Punkt${points(id) > 1 ? 'e' : ''}</span></div></div>`;
}

function showOffer(ch) {
  const text = mascot.line('chOffer_' + ch.id);
  sheet(`<div class="ch-sheet">
      <div class="ch-mon">${monsterSvg('taunt', 'ch-monster', { tickle: true })}<div class="ch-bubble">${esc(text)}</div></div>
      <h3>Schmuddels Monats-Challenge</h3>
      ${ruleBox(ch.id)}
      <p class="muted small">Gilt für alle verbundenen Handys. Die Challenge-Punkte zählen nicht im Rennen – ihr sammelt sie extra für spätere Belohnungen.</p>
      <div class="btn-row"><button class="btn light" data-no>Ablehnen</button><button class="btn orange" data-yes>Challenge annehmen!</button></div>
    </div>`, (el, close) => {
    const seen = store.local().challengeSeen || {};
    store.setLocal({ challengeSeen: { ...seen, [`${ch.month}:offer`]: true } });
    el.querySelector('[data-yes]').onclick = () => { close(); accept(ch); };
    el.querySelector('[data-no]').onclick = () => { close(); decline(ch); };
  });
  speak(text);
}

export function accept(ch = current()) {
  if (!ch || ch.status !== 'offered') return;
  const def = CHALLENGES[ch.id];
  const now = Date.now();
  const start = def.graceDay ? L.startOfDay(now) + DAY : now;
  const end = def.long ? monthEnd(now) : def.graceDay ? start + WEEK : now + WEEK;
  save({ ...ch, status: 'active', acceptedAt: now, start, end, data: def.start ? def.start() : {} });
  mascot.react('dirty', { text: mascot.line('chAccept'), delay: 250, force: true });
}

export function decline(ch = current()) {
  if (!ch || ch.status !== 'offered') return;
  save({ ...ch, status: 'declined', resolvedAt: Date.now() });
  saveHist(ch.month, { id: ch.id, status: 'declined', points: 0, at: Date.now() });
  mascot.react('postpone', { text: mascot.line('chDecline'), delay: 250, force: true });
}

function showResult(ch) {
  const won = ch.status === 'won';
  const def = CHALLENGES[ch.id];
  const text = mascot.line(won ? 'chWin' : 'chFail');
  sheet(`<div class="ch-sheet ${won ? 'won' : 'lost'}">
      <div class="ch-mon">${monsterSvg(won ? 'sad' : 'happy', 'ch-monster', { tickle: true })}<div class="ch-bubble">${esc(text)}</div></div>
      <h3>${won ? 'Challenge geschafft! 🏆' : 'Challenge verloren 😈'}</h3>
      <div class="ch-box"><div class="ch-title">${def.icon} ${esc(def.title)}</div><p>${esc(ch.progress || '')}</p></div>
      ${won ? `<p class="ch-pts">+${ch.points} Challenge-Punkt${ch.points > 1 ? 'e' : ''} · Gesamt: <b>${totalPoints()}</b> 🏅</p>` : `<p class="muted">Nächsten Monat fordert ${MONSTER_NAME} euch wieder heraus.</p>`}
      <div class="btn-row"><button class="btn orange" data-ok>${won ? 'Juhu!' : 'Na warte, Schmuddel!'}</button></div>
    </div>`, (el, close) => { el.querySelector('[data-ok]').onclick = close; });
  if (won) confetti(120);
  speak(text);
}

/** small card on the home screen while a challenge runs */
export function card() {
  const st = status();
  if (!st) return '';
  return `<button class="ch-card" data-chcard>
      <span class="ch-card-ic">${st.def.icon}</span>
      <span class="ch-card-main"><b>Challenge: ${esc(st.def.title)}</b><small>${esc(st.progress)}</small></span>
      <span class="ch-card-side"><b>${st.daysLeft}</b><small>Tag${st.daysLeft === 1 ? '' : 'e'}</small></span>
    </button>`;
}
export function showDetails() {
  const st = status();
  if (!st) return;
  sheet(`<div class="ch-sheet"><h3>Laufende Challenge</h3>${ruleBox(st.ch.id, st.ch)}
      <p><b>Stand:</b> ${esc(st.progress)}</p>
      <p class="muted small">Challenge-Punkte bisher: <b>${totalPoints()}</b> 🏅 (zählen nicht im Rennen)</p>
      <div class="btn-row"><button class="btn orange" data-ok>Weiter putzen</button></div></div>`, (el, close) => { el.querySelector('[data-ok]').onclick = close; });
}
