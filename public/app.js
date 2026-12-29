/*
  Architecture
  - Server (Express + SQLite) is the source of truth; this file only renders and calls /api.
  - RemoteStore: cached /api/admin/state for the admin views; Kiosk only talks to /api/kiosk.
  - Pay / format helpers are the same modules the server uses (/shared/*.js), so numbers always match.
  - Views: render functions returning auto-escaped `html` templates.
  - Actions / Forms / Changes / Inputs: one delegated listener per event type (data-act, data-submit, …).
*/
import { MIN, DAYS, pad, num, clamp, trunc, ymd, fmtTime, fmtDay, fmtStamp,
  fmtHM, fmtMin, fmtElapsed, money as fmtMoney, startOfWeek, addDays, addDaysYmd, fmtWeek, csvBuild, parseShortTime, rosterLabel } from '/shared/format.js';
import * as Pay from '/shared/pay.js';
import { LEAVE_TYPES, leaveLabel, STATUS_LABEL, ADJUST_BACK_DAYS } from '/shared/requests.js';
import { api } from '/api.js';

// ---------- Utilities ----------
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

// Auto-escaping templates: every ${value} is HTML-escaped unless it is already a Safe fragment.
const ESC = {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'};
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ESC[c]);
class Safe { constructor(s){ this.s = s; } toString(){ return this.s; } }
const part = v => v == null || v === false ? '' : v instanceof Safe ? v.s : Array.isArray(v) ? v.map(part).join('') : esc(v);
const html = (strings, ...vals) => new Safe(strings.reduce((out, s, i) => out + s + (i < vals.length ? part(vals[i]) : ''), ''));

const currency = () => RemoteStore.state?.settings.currency ?? Kiosk.info?.currency ?? '$';
const money = n => fmtMoney(n, currency());

function saveBlob(name, blob){
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
const download = (name, text, type) => saveBlob(name, new Blob([text], {type}));
// Server-generated files (Excel, PDF, backups) — errors become toasts.
async function downloadFile(path){
  Toast.show('Preparing download…', {ms:1500});
  try{
    const { blob, name } = await api.file(path);
    saveBlob(name, blob);
  }catch(e){ if(e.status !== 401) Toast.show(e.message, {ms:4000}); }
}

// ---------- Remote store (admin only) ----------
const RemoteStore = {
  state: null,
  get undoLabel(){ return RemoteStore.state?.undoLabel ?? null; },
  async refresh(){ RemoteStore.state = await api.get('/api/admin/state'); },
  // Mutation → refresh → re-render. Returns the response, or null after showing the server's message.
  // A failed refresh after a successful mutation is NOT a failed mutation (re-submitting would duplicate it).
  async call(method, path, body){
    let res;
    try{ res = await api[method](path, body); }
    catch(e){
      if(e.status !== 401) Toast.show(e.message, {ms:4000});
      return null;
    }
    try{ await RemoteStore.refresh(); render(); }
    catch(e){ if(e.status !== 401) Toast.show('Saved, but could not reload the data. Check the connection.', {ms:4000}); }
    return res ?? {};
  }
};
const db = () => RemoteStore.state;
const empById = id => db().employees.find(e => e.id === id);
const empName = id => empById(id)?.name ?? '(deleted)';
const openBreak = sh => sh && sh.breaks.find(b => b.end == null);

// ---------- Toast & modal ----------
const Toast = (() => {
  let t;
  return {
    show(msg, { ms = 3500, action } = {}){
      const el = $('#toast');
      el.innerHTML = html`<span>${msg}</span>${action ? html`<button class="sm" data-act="${action.act}">${action.label}</button>` : ''}`;
      el.classList.remove('hidden');
      clearTimeout(t); t = setTimeout(() => el.classList.add('hidden'), action ? Math.max(ms, 6000) : ms);
    }
  };
})();

const Modal = (() => {
  const root = () => $('#modal'), box = () => $('#modalBox');
  let lastFocus = null, resolver = null;
  const api_ = {
    typed: null,
    isOpen: () => !root().classList.contains('hidden'),
    open(content){
      if(!api_.isOpen()) lastFocus = document.activeElement;
      resolver?.(false); resolver = null; api_.typed = null;
      box().innerHTML = content;
      root().classList.remove('hidden');
      (box().querySelector('[autofocus]') || box().querySelector('input,select,button'))?.focus();
    },
    close(result = false){
      if(!api_.isOpen()) return;
      root().classList.add('hidden'); box().innerHTML = '';
      const r = resolver; resolver = null; r?.(result);
      if(lastFocus?.isConnected) lastFocus.focus();
    },
    confirm(message, { title = 'Are you sure?', ok = 'Confirm', typed = null } = {}){
      api_.open(html`<form data-submit="confirmOk"><h2 id="modalTitle">${title}</h2><p>${message}</p>
        ${typed ? html`<label for="cfTyped">Type ${typed} to confirm</label><input id="cfTyped" name="typed" autocomplete="off" autofocus>` : ''}
        <div class="row" style="margin-top:18px"><button class="inv" type="submit" ${typed ? '' : 'autofocus'}>${ok}</button><button type="button" data-act="modalCancel">Cancel</button></div></form>`);
      api_.typed = typed;
      return new Promise(res => { resolver = res; });
    },
    onKey(ev){
      if(ev.key === 'Escape'){ ev.preventDefault(); api_.close(false); return; }
      if(ev.key !== 'Tab') return;
      const f = $$('button:not([disabled]),input:not([disabled]),select,textarea,[tabindex]:not([tabindex="-1"])', box()).filter(el => el.offsetParent !== null);
      if(!f.length) return;
      const first = f[0], last = f.at(-1);
      if(ev.shiftKey && document.activeElement === first){ last.focus(); ev.preventDefault(); }
      else if(!ev.shiftKey && document.activeElement === last){ first.focus(); ev.preventDefault(); }
    }
  };
  return api_;
})();

// ---------- UI state ----------
const app = $('#app');
const ui = { payQuery: '', payOpen: null, reqKind: 'adjust', reqFilter: 'pending', rosterDraft: {}, view: 'kiosk', tab: 'dashboard', weekStart: startOfWeek(new Date()), empQuery: '', sort: { k: 'name', dir: 1 } };

function applyTheme(){ document.documentElement.dataset.theme = 'light'; }   // one light theme everywhere
function render(){ applyTheme(); ui.view === 'kiosk' ? Kiosk.render() : ui.view === 'staff' ? Staff.render() : ui.view === 'gate' ? Admin.gate() : Admin.render(); }
function tickLive(now = Date.now()){
  $$('[data-elapsed]').forEach(el => el.textContent = fmtElapsed(now - +el.dataset.elapsed));
  $$('[data-countdown]').forEach(el => el.textContent = Math.max(0, Math.ceil((+el.dataset.countdown - now) / 1000)));
}

// ---------- Kiosk ----------
// The kiosk only ever talks to /api/kiosk: it can identify one employee by code and punch for them.
const Kiosk = {
  info: null, pin: '', heldPin: '', current: null, idleT: 0, idleDeadline: 0, lockUntil: 0, busy: false,
  async loadInfo(){
    try{ Kiosk.info = await api.get('/api/kiosk/info'); }catch{ /* offline: keep last info */ }
    if(ui.view === 'kiosk'){ applyTheme(); Kiosk.tick(Date.now()); }
  },
  render(){
    app.className = ''; delete app.dataset.tab;     // the kiosk stays black & white
    app.innerHTML = html`
      <header class="bar"><div class="brand">${Kiosk.info?.company ?? 'Time Clock'}</div>
        <div class="row tight"><button class="sm" data-act="openStaff">My Portal</button></div></header>
      <main class="kiosk">
        <section class="card clockcard" aria-label="Current time">
          <div class="big" id="clk"></div><div class="date" id="dt"></div>
          <div class="onnow" id="onnow"></div>
        </section>
        <section class="card" id="pad" aria-live="polite"></section>
      </main>`;
    Kiosk.tick(Date.now());
    Kiosk.current ? Kiosk.renderEmp() : Kiosk.renderPad();
  },
  tick(now){
    const c = $('#clk'); if(!c) return;
    const n = new Date(now), info = Kiosk.info;
    c.textContent = `${pad(n.getHours())}:${pad(n.getMinutes())}:${pad(n.getSeconds())}`;
    $('#dt').textContent = n.toLocaleDateString([], {weekday:'long', day:'numeric', month:'long', year:'numeric'});
    $('#onnow').textContent = !info ? 'Connecting…' : info.allowedHere === false ? 'CLOCK-IN ONLY AT WORK · this network is not approved' : info.hasEmployees
      ? `ON SHIFT: ${info.onShift}  ·  ON BREAK: ${info.onBreak}`
      : 'No staff added yet';
    if(Kiosk.lockUntil && now >= Kiosk.lockUntil){ Kiosk.lockUntil = 0; if(!Kiosk.current) Kiosk.renderPad(); }
  },
  renderPad(){
    const box = $('#pad'); if(!box) return;
    const locked = Date.now() < Kiosk.lockUntil, n = Kiosk.pin.length;
    const keys = ['1','2','3','4','5','6','7','8','9','C','0','<'];
    box.innerHTML = html`
      <div class="lbl">${locked ? html`Too many attempts — wait <span data-countdown="${Kiosk.lockUntil}"></span>s` : 'Enter your 4-digit code'}</div>
      <div class="pins" id="pins" aria-label="${n} of 4 digits entered">${[0,1,2,3].map(i => html`<span class="${i < n ? 'f' : ''}">${i < n ? '●' : ''}</span>`)}</div>
      <div class="keys">${keys.map(k => html`<button data-act="press" data-k="${k}" ${locked ? 'disabled' : ''}
        aria-label="${k === 'C' ? 'Clear' : k === '<' ? 'Delete' : k}">${k === '<' ? '⌫' : k}</button>`)}</div>`;
    tickLive();
  },
  press(k){
    if(Kiosk.current || Kiosk.busy || Date.now() < Kiosk.lockUntil) return;
    if(k === 'C') Kiosk.pin = '';
    else if(k === '<') Kiosk.pin = Kiosk.pin.slice(0, -1);
    else if(/^\d$/.test(k) && Kiosk.pin.length < 4) Kiosk.pin += k;
    Kiosk.renderPad();
    if(Kiosk.pin.length === 4) setTimeout(Kiosk.submit, 120);
  },
  async submit(){
    if(Kiosk.pin.length !== 4 || Kiosk.busy) return;
    const pin = Kiosk.pin;
    Kiosk.pin = ''; Kiosk.busy = true;
    try{
      Kiosk.current = await api.post('/api/kiosk/identify', { pin });
      Kiosk.heldPin = pin;
      Kiosk.renderEmp();
    }catch(e){
      if(e.status === 429) Kiosk.lockUntil = Date.now() + (e.data.retryAfter ?? 30) * 1000;
      Kiosk.renderPad(); $('#pins')?.classList.add('shake');
      Toast.show(e.status === 401 ? 'Code not recognised' : e.message, {ms:1800});
    }finally{ Kiosk.busy = false; }
  },
  reset(rerender){
    Kiosk.current = null; Kiosk.pin = ''; Kiosk.heldPin = ''; clearTimeout(Kiosk.idleT);
    if(rerender) Kiosk.renderPad();
  },
  statusHTML(sh, now){
    if(!sh) return html`NOT CLOCKED IN`;
    const b = sh.breaks.find(x => x.end == null);
    if(b) return html`ON BREAK <b data-elapsed="${b.start}"></b><br><small>Since ${fmtTime(b.start)} · clocked in ${fmtTime(sh.in)}</small>`;
    const taken = sh.breaks.reduce((a, x) => a + Math.max(0, Math.round(((x.end ?? now) - x.start) / MIN)), 0);
    return html`ON SHIFT <b data-elapsed="${sh.in}"></b><br><small>Since ${fmtTime(sh.in)} · break taken ${fmtMin(taken)}</small>`;
  },
  renderEmp(){
    const box = $('#pad'); if(!box) return;
    const cur = Kiosk.current; if(!cur) return Kiosk.reset(true);
    const now = Date.now(), sh = cur.shift, onBreak = sh?.breaks.some(b => b.end == null);
    const tier = num(Kiosk.info?.tierHours), pct = tier ? clamp(cur.weekPaid / tier, 0, 1) : 1;
    const acts = !sh ? html`<button class="inv" data-act="punch" data-k="in" data-primary>Clock in</button>`
      : onBreak ? html`<button class="inv" data-act="punch" data-k="be" data-primary>End break</button><button data-act="punch" data-k="out">Clock out</button>`
      : html`<button class="inv" data-act="punch" data-k="bs" data-primary>Start break</button><button data-act="punch" data-k="out">Clock out</button>`;
    Kiosk.idleDeadline = now + Math.max(5, num(Kiosk.info?.kioskIdleSec) || 20) * 1000;
    box.innerHTML = html`
      <div class="lbl">Hello</div><div class="name">${cur.employee.name}</div>
      <div class="lbl" style="margin-bottom:12px">${cur.roster?.length ? html`Rostered today: ${cur.roster.map(e => e.start ? `${e.type} ${e.start}–${e.end}` : e.type).join(' · ')}` : 'Not rostered today'}</div>
      <div class="status">${Kiosk.statusHTML(sh, now)}</div>
      <div class="mini"><div><span class="k">Today</span><b>${fmtHM(cur.todayPaid)}</b></div><div><span class="k">This week</span><b>${fmtHM(cur.weekPaid)}</b></div></div>
      ${tier ? html`<div class="progress" role="progressbar" aria-label="Paid hours this week" aria-valuemin="0" aria-valuemax="${tier}" aria-valuenow="${cur.weekPaid.toFixed(2)}"><i style="width:${(pct * 100).toFixed(1)}%"></i></div>
        <small>${fmtHM(cur.weekPaid)} of ${tier}h standard hours this week</small>` : ''}
      <div class="acts">${acts}<button class="sm" data-act="kioskCancel">Cancel · <span data-countdown="${Kiosk.idleDeadline}"></span>s</button></div>`;
    clearTimeout(Kiosk.idleT); Kiosk.idleT = setTimeout(() => Kiosk.reset(true), Kiosk.idleDeadline - now);
    tickLive(now);
  },
  async punch(type){
    const pin = Kiosk.heldPin;
    if(!Kiosk.current || !pin || Kiosk.busy) return;
    Kiosk.busy = true;
    $$('#pad button').forEach(b => b.disabled = true);
    try{
      const r = await api.post('/api/kiosk/punch', { pin, type });
      const c = r.calc, at = fmtTime(r.at);
      Toast.show({
        in: `${r.name} clocked IN at ${at}`,
        bs: `${r.name} — break started at ${at}`,
        be: `${r.name} — break ended. Back on shift.`,
        out: `${r.name} clocked OUT at ${at} · Worked ${fmtHM(c.total)} − break ${fmtMin(c.ded)} = PAID ${fmtHM(c.paid)}`,
      }[r.type], {ms:6000});
    }catch(e){ Toast.show(e.message, {ms:3000}); }
    finally{
      Kiosk.busy = false;
      Kiosk.reset(true);
      Kiosk.loadInfo();
    }
  }
};


// ---------- Staff app: My Portal (own pay, details, leave and rewards) ----------
// Opened with "My Portal" on the clock screen; the address ends in #me so a phone bookmark opens it straight away.
// Staff never change their timesheet here: adjustments and leave are requests an admin accepts or declines.
const Staff = {
  data: null, tab: 'pay', mode: 'week', range: { from: '', to: '' }, rangeData: null, week: null, sheet: null, requests: { adjust: [], leave: [] }, adjShifts: [], slips: [],
  tabs: [['pay', 'My Pay'], ['details', 'My Details'], ['leave', 'Request Leave'], ['rewards', 'My Rewards']],
  loginModal(msg = ''){
    Modal.open(html`<form data-submit="staffLogin"><h2 id="modalTitle">My Portal</h2>
      <label for="slId">Login ID</label><input id="slId" name="loginId" autocomplete="username" autocapitalize="none" spellcheck="false" autofocus required>
      <label for="slPw" style="margin-top:12px">Password</label><input id="slPw" name="password" type="password" autocomplete="current-password" required>
      <label class="check" style="margin-top:12px"><input type="checkbox" name="remember" value="1"> Keep me signed in on this phone</label>
      <p class="muted" id="staffMsg" aria-live="polite">${msg}</p>
      <div class="row"><button class="inv" type="submit">Sign in</button><button type="button" data-act="modalCancel">Cancel</button></div></form>`);
  },
  // Loads /api/staff/me, the selected week and the requests; false when signed out.
  async load(){
    try{
      Staff.week ??= ymd(startOfWeek(new Date()));
      const [me, sheet, requests, slips] = await Promise.all([api.get('/api/staff/me'), api.get(`/api/staff/week?week=${Staff.week}`),
        api.get('/api/staff/requests'), api.get('/api/staff/slips')]);
      Object.assign(Staff, { data: me, sheet, requests, slips });
    }catch(e){ if(e.status === 401){ Staff.data = null; return false; } Toast.show(e.message, {ms:3000}); }
    return !!Staff.data;
  },
  async loadRange(from, to){
    Staff.range = { from, to };
    try{ Staff.rangeData = await api.get(`/api/staff/range?from=${from}&to=${to}`); }
    catch(e){ if(e.status === 401) return Staff.signedOut(); Toast.show(e.message, {ms:3000}); }
    Staff.render();
  },
  async loadWeek(week){
    Staff.mode = 'week';
    Staff.week = ymd(startOfWeek(new Date(week + 'T00:00')));
    try{ Staff.sheet = await api.get(`/api/staff/week?week=${Staff.week}`); }
    catch(e){ if(e.status === 401) return Staff.signedOut(); Toast.show(e.message, {ms:3000}); }
    Staff.render();
  },
  async reloadRequests(){
    try{ Staff.requests = await api.get('/api/staff/requests'); }catch{ /* keep the old list */ }
    Staff.render();
  },
  signedOut(){ Staff.data = null; ui.view = 'kiosk'; render(); Staff.loginModal('Signed out, please sign in again'); },
  async open(){
    if(!await Staff.load()) return Staff.loginModal();
    ui.view = 'staff'; if(location.hash !== '#me') history.replaceState(null, '', '#me');
    Modal.close(true); render();
  },
  async logout(){
    await api.post('/api/staff/logout').catch(() => {});
    Object.assign(Staff, { data: null, sheet: null, week: null, tab: 'pay', mode: 'week', range: { from: '', to: '' }, rangeData: null }); ui.view = 'kiosk'; history.replaceState(null, '', location.pathname);
    await Kiosk.loadInfo(); render();
  },
  money(n){ return fmtMoney(n, Staff.data?.currency ?? '$'); },
  render(){
    const d = Staff.data; if(!d) return;
    app.className = 'admin portal'; app.dataset.tab = 'payments';
    const colors = { pay: 'payments', details: 'employees', leave: 'roster', rewards: 'settings' };
    app.innerHTML = html`
      <div class="topnav">
      <header class="bar"><div class="brand"><span class="logo" aria-hidden="true">${initials(d.company)}</span><span class="bname">${d.employee.name}</span><span class="role hide-sm">My Portal</span></div>
        <div class="row tight"><button class="sm dark" data-act="staffLogout">${Admin.icon('lock')}<span>Sign out</span></button></div></header>
      <nav class="tabs" role="tablist">${Staff.tabs.map(([k, l]) => html`<button role="tab" aria-selected="${Staff.tab === k}" class="${Staff.tab === k ? 'on' : ''}"
        style="--tab:var(--c-${colors[k]});--tab-soft:var(--c-${colors[k]}-soft)" data-act="staffTab" data-k="${k}">${Admin.icon(k)}<span>${l}</span></button>`)}</nav>
      </div>
      <main class="wrap staffwrap">${Staff[Staff.tab]()}</main>`;
  },

  pay(){
    const d = Staff.data, w = Staff.sheet, thisWeek = ymd(startOfWeek(new Date())), lastWeek = addDaysYmd(thisWeek, -7);
    const end = w ? addDaysYmd(w.week, 6) : null;
    const range = w ? `${dayLong(w.week)} – ${dayLong(end)} ${end.slice(0, 4)}` : '';
    const mine = Staff.requests.adjust.slice(0, 10);
    return html`
      <div class="balance"><span>Remaining balance</span><b>${Staff.money(d.balance ?? 0)}</b>${Staff.weekPicker()}</div>
      <div class="seg" role="tablist">
        <button role="tab" aria-selected="${Staff.mode === 'week' && Staff.week === lastWeek}" class="${Staff.mode === 'week' && Staff.week === lastWeek ? 'on' : ''}" data-act="staffWeek" data-k="${lastWeek}">Last week</button>
        <button role="tab" aria-selected="${Staff.mode === 'week' && Staff.week === thisWeek}" class="${Staff.mode === 'week' && Staff.week === thisWeek ? 'on' : ''}" data-act="staffWeek" data-k="${thisWeek}">This week</button>
        <button role="tab" aria-selected="${Staff.mode === 'range'}" class="${Staff.mode === 'range' ? 'on' : ''}" data-act="staffRangeTab">Date range</button>
      </div>
      ${Staff.mode === 'range' ? html`<form class="rangeform" data-submit="staffRange">
          <div><label for="rgFrom">From</label><input id="rgFrom" name="from" type="date" value="${Staff.range.from}" max="${ymd(Date.now())}" required></div>
          <div><label for="rgTo">To</label><input id="rgTo" name="to" type="date" value="${Staff.range.to}" required></div>
          <button class="inv" type="submit">Show</button></form>
        ${Staff.rangeData ? html`<h2 class="title">${dayLong(Staff.rangeData.from)} – ${dayLong(Staff.rangeData.to)} ${Staff.rangeData.to.slice(0, 4)}</h2>${Staff.sheetHtml(Staff.rangeData)}` : ''}`
      : html`<h2 class="title">${range}</h2>${w ? Staff.sheetHtml(w) : ''}`}
      <h3 class="subhead">My payment slips</h3>
      ${Staff.slips.length ? html`<div class="sliplist">${Staff.slips.slice(0, 20).map(x => html`<button class="slipitem" data-act="staffSlip" data-id="${x.id}">
          <span><b>Paid ${dayLong(x.paidOn)} ${x.paidOn.slice(0, 4)}</b><small>${x.weeks.map(k => fmtWeek(k)).join(', ')}</small></span><b>${Staff.money(x.total)}</b></button>`)}</div>`
        : html`<p class="muted">No payment slips yet. One appears here each time you are paid.</p>`}
      ${mine.length ? html`<h3 class="subhead">My adjustment requests</h3><div class="reqs">${mine.map(r => html`<div class="reqcard">
        <div class="rq-head"><b>${dayLong(r.day)}</b>${statusTag(r.status)}</div>
        <div class="rq-times"><span><small>Was</small><b>${r.origIn == null ? 'no shift' : `${fmtTime(r.origIn)}–${r.origOut == null ? 'on shift' : fmtTime(r.origOut)}`}</b></span><span class="arrow">→</span>
          <span><small>Asked for</small><b>${fmtTime(r.newIn)}–${fmtTime(r.newOut)}</b></span></div>
        <p class="rq-note">“${r.note}”</p>${r.reason ? html`<p class="rq-reason">Reason: ${r.reason}</p>` : ''}</div>`)}</div>` : ''}`;
  },

  // Every week with pay, newest first: ✅ paid in full, ❌ something still to be paid. Picking one opens it.
  weekPicker(){
    const list = (Staff.data.weeks ?? []).filter(w => w.tracked && (w.ac + w.c > 0 || w.acPaid + w.cPaid > 0)).slice().sort((a, b) => b.week.localeCompare(a.week));
    if(!list.length) return '';
    const sel = Staff.mode === 'week' ? Staff.week : '';
    const dm = d => new Date(d + 'T00:00').toLocaleDateString('en-AU', { day: 'numeric', month: 'short' });   // "23 Nov"
    const span = w => `${dm(w)} – ${dm(addDaysYmd(w, 6))}`;
    return html`<select class="weekpick" data-change="staffWeekPick" aria-label="Pick a week: ✅ paid, ❌ still to pay">
      ${sel && !list.some(w => w.week === sel) ? html`<option value="${sel}" selected>${span(sel)}</option>` : ''}
      ${list.map(w => html`<option value="${w.week}" ${w.week === sel ? 'selected' : ''}>${w.left > 0 ? '❌' : '✅'} ${span(w.week)}${w.left > 0 ? ` · ${Staff.money(w.left)}` : ''}</option>`)}
    </select>`;
  },
  // The week, day by day: clock-in, clock-out, break, hours; then pay, paid and remaining for the week.
  // A timesheet (a week or a date range): times table, then each week's pay; the split shows on tap.
  sheetHtml(w){
    const weeks = (w.weeks ?? []).filter(p => p.amount > 0 || p.paid > 0), many = weeks.length > 1;
    return html`${Staff.timesTable(w)}${weeks.map(p => Staff.payBox(p, many))}`;
  },
  payBox(p, titled){
    const M = v => Staff.money(v), end = addDaysYmd(p.week, 6);
    return html`<div class="section weekpay">
      ${titled ? html`<h4 style="margin:0 0 8px">Week ${dayLong(p.week)} – ${dayLong(end)}</h4>` : ''}
      <dl class="wsum">
        <div><dt>Pay for this week</dt><dd>${M(p.amount)}</dd></div>
        <div><dt>Paid</dt><dd>${M(p.paid)}</dd></div>
        <div class="tot"><dt>Remaining</dt><dd>${M(p.left)}</dd></div></dl>
      ${p.payments.length ? html`<p class="muted" style="margin:8px 0 0">${p.payments.map(x => `${M(x.amount)} ${x.method === 'bank' ? 'by bank' : 'in cash'} on ${dayLong(x.paidOn)}`).join(' · ')}</p>` : ''}
      ${p.split ? html`<details class="splitd"><summary>How your pay is split</summary>${splitHtml(p.split, M)}</details>` : ''}
    </div>`;
  },
  timesTable(w){
    const dash = html`<span class="muted">–</span>`, today = ymd(Date.now()), oldest = addDaysYmd(today, -ADJUST_BACK_DAYS);
    // A day you can still ask to change: the row is a button that opens the request for that day and shift.
    const can = day => day <= today && day >= oldest;
    const tap = (day, shiftId = '') => can(day)
      ? html` data-act="staffAdjustDay" data-day="${day}" data-shift="${shiftId}" tabindex="0" role="button" aria-label="Request a change for ${dayLong(day)}"` : '';
    const pen = day => can(day) ? html` <span class="pen" aria-hidden="true">✎</span>` : '';
    const rows = w.days.flatMap(x => {
      const cls = `${x.day === w.today ? 'today' : ''}${can(x.day) ? ' tapday' : ''}`;
      if(!x.shifts.length) return [html`<tr class="${cls} off"${tap(x.day)}><td class="l">${dayLong(x.day)}${pen(x.day)}</td><td>${dash}</td><td>${dash}</td><td>${dash}</td><td>${dash}</td></tr>`];
      return x.shifts.sort((a, b) => a.in - b.in).map((s, i) => html`<tr class="${cls}"${tap(x.day, s.id)}><td class="l">${i ? '' : dayLong(x.day)}${pen(x.day)}</td>
        <td>${fmtTime(s.in)}</td><td>${s.out ? fmtTime(s.out) : html`<b>on shift</b>`}</td>
        <td>${s.breakMin ? html`<span title="${(s.breaks || []).map(b => `${fmtTime(b.start)}–${b.end ? fmtTime(b.end) : '…'}`).join(', ')}">${fmtMin(s.breakMin)}</span>` : dash}</td>
        <td><b>${fmtHM(s.paid)}</b></td></tr>`);
    });
    return html`<div class="tablewrap"><table class="sheet times">
        <thead><tr><th class="l">Date</th><th>In</th><th>Out</th><th>Break</th><th>Hours</th></tr></thead>
        <tbody>${rows}</tbody>
        <tfoot><tr class="tot"><td class="l" colspan="4">Total hours</td><td>${fmtHM(w.total)}</td></tr></tfoot>
      </table></div><p class="muted tiphint">Wrong time? Tap the day (✎) to ask for a change.</p>`;
  },

  details(){
    const e = Staff.data.employee, v = x => x || html`<span class="muted">not set</span>`;
    const payType = { hourly: 'AC Pay + hourly', fixed: 'Cash, hourly', salary: 'Weekly salary' }[e.payType] ?? e.payType;
    const rows = [['Name', e.name], ['Role', e.role], ['Email', e.email], ['Phone', e.phone], ['Start date', e.startDate && dayLong(e.startDate) + ' ' + e.startDate.slice(0, 4)],
      ['Birthday', e.birthday && dayLong(e.birthday)], ['Pay', payType], ['Login ID', e.loginId]];
    return html`<div class="section"><dl class="details">${rows.map(([k, x]) => html`<div><dt>${k}</dt><dd>${v(x)}</dd></div>`)}</dl></div>
      <p class="muted">To change your details, ask your manager.</p>`;
  },

  leave(){
    const today = ymd(Date.now()), mine = Staff.requests.leave;
    return html`<form class="section" data-submit="staffLeave">
        <h3>Request leave</h3>
        <label for="lvType">Leave type</label><select id="lvType" name="type" required>${LEAVE_TYPES.map(([k, l]) => html`<option value="${k}">${l}</option>`)}</select>
        <div class="grid pair" style="margin-top:12px">
          <div><label for="lvStart">Start date</label><input id="lvStart" name="start" type="date" value="${today}" required></div>
          <div><label for="lvEnd">End date</label><input id="lvEnd" name="end" type="date" value="${today}" required></div>
        </div>
        <label for="lvNote">Note (reason)</label><textarea id="lvNote" name="note" rows="3" maxlength="300"></textarea>
        <button class="inv wide" type="submit" style="margin-top:14px">Submit request</button>
      </form>
      <h3 class="subhead">My leave requests</h3>
      <div class="reqs">${mine.length ? mine.map(r => html`<div class="reqcard">
        <div class="rq-head"><b>${leaveLabel(r.type)}</b>${statusTag(r.status)}</div>
        <div class="rq-day">${dayLong(r.start)}${r.end !== r.start ? html` – ${dayLong(r.end)}` : ''} <small class="muted">(${leaveDays(r)} day${leaveDays(r) === 1 ? '' : 's'})</small></div>
        ${r.note ? html`<p class="rq-note">“${r.note}”</p>` : ''}${r.reason ? html`<p class="rq-reason">Reason: ${r.reason}</p>` : ''}</div>`)
        : html`<p class="muted">No leave requests yet.</p>`}</div>`;
  },

  // Placeholder until rewards are tracked: the layout is ready for points and a list.
  rewards(){
    return html`<div class="balance rewards"><span>My points</span><b>0</b><small>Rewards are coming soon</small></div>
      <div class="section"><h3>Rewards</h3><p class="muted" style="margin:0">Nothing here yet. When rewards start, the ones you earn will show here.</p></div>`;
  },

  // Request adjustment: date → the shift(s) that day (read only) → new times + note.
  adjustModal(day, shiftId){
    const today = ymd(Date.now()), pick = day || today;
    Modal.open(html`<form data-submit="staffAdjustSend"><h2 id="modalTitle">Request adjustment</h2>
      <label for="adDay">Date</label><input id="adDay" name="day" type="date" value="${pick}" max="${today}" min="${addDaysYmd(today, -ADJUST_BACK_DAYS)}" data-change="staffAdjDay" required>
      <div id="adShift" style="margin-top:12px"></div>
      <div class="grid pair" style="margin-top:12px">
        <div><label for="adIn">New clock-in</label><input id="adIn" name="newIn" type="time" required></div>
        <div><label for="adOut">New clock-out</label><input id="adOut" name="newOut" type="time" required></div>
      </div>
      <label for="adNote" style="margin-top:12px">Note (why should it change?)</label><textarea id="adNote" name="note" rows="3" maxlength="300" required></textarea>
      <p class="muted" style="margin:8px 0 0">Your timesheet changes only when your manager accepts.</p>
      <div class="row" style="margin-top:16px"><button class="inv" type="submit">Submit</button><button type="button" data-act="modalCancel">Cancel</button></div></form>`);
    Staff.adjDay(pick, shiftId);
  },
  async adjDay(day, shiftId){
    const box = $('#adShift'); if(!box) return;
    let sheet;
    try{ sheet = await api.get(`/api/staff/week?week=${day}`); }catch(e){ box.textContent = e.message; return; }
    Staff.adjShifts = sheet.days.find(x => x.day === day)?.shifts ?? [];
    const t = ts => ts == null ? '' : `${pad(new Date(ts).getHours())}:${pad(new Date(ts).getMinutes())}`;
    const fill = sh => { $('#adIn').value = t(sh?.in); $('#adOut').value = t(sh?.out); };
    box.innerHTML = Staff.adjShifts.length ? html`
      ${Staff.adjShifts.length > 1 ? html`<label for="adPick">Shift</label><select id="adPick" name="shiftId" data-change="staffAdjShift">${Staff.adjShifts.map(sh => html`<option value="${sh.id}">${fmtTime(sh.in)}–${sh.out ? fmtTime(sh.out) : 'on shift'}</option>`)}</select>`
        : html`<input type="hidden" name="shiftId" value="${Staff.adjShifts[0].id}">`}
      <div class="grid pair" style="margin-top:8px"><div><label for="adCi">Current clock-in</label><input id="adCi" readonly value="${fmtTime(Staff.adjShifts[0].in)}"></div>
        <div><label for="adCo">Current clock-out</label><input id="adCo" readonly value="${Staff.adjShifts[0].out ? fmtTime(Staff.adjShifts[0].out) : 'on shift'}"></div></div>`
      : html`<p class="muted" style="margin:0">No shift recorded on this day. Enter the times you worked.</p>`;
    const chosen = Staff.adjShifts.find(x => x.id === shiftId);
    if(chosen && Staff.adjShifts.length > 1){ $('#adPick').value = chosen.id; Staff.adjShift(chosen.id); }
    else fill(Staff.adjShifts[0]);
  },
  adjShift(id){
    const sh = Staff.adjShifts.find(x => x.id === id); if(!sh) return;
    const t = ts => ts == null ? '' : `${pad(new Date(ts).getHours())}:${pad(new Date(ts).getMinutes())}`;
    $('#adCi').value = fmtTime(sh.in); $('#adCo').value = sh.out ? fmtTime(sh.out) : 'on shift';
    $('#adIn').value = t(sh.in); $('#adOut').value = t(sh.out);
  }
};

// Up to two initials for the logo badge: "GJ06 Bakery" -> "GB".
const initials = name => String(name ?? '').trim().split(/\s+/).filter(Boolean).slice(0, 2).map(w => w[0].toUpperCase()).join('') || 'TC';

// ---------- Admin ----------
const Admin = {
  lastActive: 0, refreshedAt: 0, lockUntil: 0,
  tabs: [['dashboard','Dashboard'],['roster','Roster'],['report','Weekly Report'],['employees','Employees'],['payments','Payments'],['requests','Requests'],['settings','Settings']],
  // Line icons (Lucide, ISC licence) shown above each tab name.
  icons: {
    dashboard: '<rect width="7" height="9" x="3" y="3" rx="1"/><rect width="7" height="5" x="14" y="3" rx="1"/><rect width="7" height="9" x="14" y="12" rx="1"/><rect width="7" height="5" x="3" y="16" rx="1"/>',
    roster: '<path d="M8 2v4"/><path d="M16 2v4"/><rect width="18" height="18" x="3" y="4" rx="2"/><path d="M3 10h18"/><path d="M8 14h.01"/><path d="M12 14h.01"/><path d="M16 14h.01"/><path d="M8 18h.01"/><path d="M12 18h.01"/>',
    report: '<path d="M3 3v18h18"/><path d="M18 17V9"/><path d="M13 17V5"/><path d="M8 17v-3"/>',
    shifts: '<circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/>',
    employees: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>',
    payments: '<path d="M19 7V4a1 1 0 0 0-1-1H5a2 2 0 0 0 0 4h15a1 1 0 0 1 1 1v4h-3a2 2 0 0 0 0 4h3a1 1 0 0 0 1-1v-2a1 1 0 0 0-1-1"/><path d="M3 5v14a2 2 0 0 0 2 2h15a1 1 0 0 0 1-1v-4"/>',
    audit: '<path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l4 2"/>',
    settings: '<path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/>',
    requests: '<polyline points="22 12 16 12 14 15 10 15 8 12 2 12"/><path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/>',
    pay: '<path d="M19 7V4a1 1 0 0 0-1-1H5a2 2 0 0 0 0 4h15a1 1 0 0 1 1 1v4h-3a2 2 0 0 0 0 4h3a1 1 0 0 0 1-1v-2a1 1 0 0 0-1-1"/><path d="M3 5v14a2 2 0 0 0 2 2h15a1 1 0 0 0 1-1v-4"/>',
    details: '<path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/>',
    leave: '<path d="M8 2v4"/><path d="M16 2v4"/><rect width="18" height="18" x="3" y="4" rx="2"/><path d="M3 10h18"/><path d="m9 16 2 2 4-4"/>',
    rewards: '<rect x="3" y="8" width="18" height="4" rx="1"/><path d="M12 8v13"/><path d="M19 12v7a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2v-7"/><path d="M7.5 8a2.5 2.5 0 0 1 0-5A4.8 8 0 0 1 12 8a4.8 8 0 0 1 4.5-5 2.5 2.5 0 0 1 0 5"/>',
    lock: '<rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>',
    undo: '<path d="M3 7v6h6"/><path d="M21 17a9 9 0 0 0-9-9 9 9 0 0 0-6 2.3L3 13"/>'
  },
  icon: k => new Safe(`<svg class="ico" viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${Admin.icons[k]}</svg>`),
  // The admin page (/admin or the private admin link) asks for the PIN every time it is opened or refreshed:
  // any earlier sign-in is ended first, and only the PIN screen shows (no clock behind it).
  async open(){
    ui.adminPage = true;
    await api.post('/api/auth/logout').catch(() => {});
    ui.view = 'gate'; render();
  },
  gate(){
    app.className = 'admin gate'; delete app.dataset.tab;
    const locked = Date.now() < Admin.lockUntil;
    app.innerHTML = html`<form class="gatebox" data-submit="adminLogin"><div class="gatelogo">TC</div><h1>Time Clock Admin</h1>
      <label for="apin">Admin PIN</label><input id="apin" name="pin" type="password" inputmode="numeric" autocomplete="off" autofocus>
      <p class="muted" id="loginMsg" aria-live="polite">${locked ? html`Locked — try again in <span data-countdown="${Admin.lockUntil}"></span>s` : ''}</p>
      <button class="dark" type="submit">Enter</button></form>`;
    $('#apin')?.focus(); tickLive();
  },
  async enter(){
    await RemoteStore.refresh();
    Admin.lastActive = Date.now(); Admin.refreshedAt = Date.now(); Kiosk.reset(false);
    Object.assign(ui, { view: 'admin', tab: 'dashboard', weekStart: startOfWeek(new Date()) });
    Modal.close(true); render();
  },
  loginModal(){
    const locked = Date.now() < Admin.lockUntil;
    Modal.open(html`<form data-submit="adminLogin"><h2 id="modalTitle">Admin access</h2>
      <label for="apin">Admin PIN</label><input id="apin" name="pin" type="password" inputmode="numeric" autocomplete="off" autofocus>
      <p class="muted" id="loginMsg" aria-live="polite">${locked ? html`Locked — try again in <span data-countdown="${Admin.lockUntil}"></span>s` : ''}</p>
      <div class="row"><button class="inv" type="submit">Enter</button><button type="button" data-act="modalCancel">Cancel</button></div></form>`);
    tickLive();
  },
  // Always end the server session, unless the server already told us it is gone (401).
  async logout(reason, { sessionGone = false } = {}){
    const wasAdmin = ui.view === 'admin';
    // Leave admin view before awaiting, so the 1 s idle tick cannot trigger a second logout meanwhile.
    ui.view = ui.adminPage ? 'gate' : 'kiosk'; Admin.links = null;
    if(wasAdmin && !sessionGone) await api.post('/api/auth/logout').catch(() => {});
    RemoteStore.state = null;
    Modal.close(false);
    await Kiosk.loadInfo();
    render(); if(reason) Toast.show(reason);
  },
  async refresh(){
    Admin.refreshedAt = Date.now();
    try{ await RemoteStore.refresh(); if(ui.view === 'admin' && !Modal.isOpen()) Admin.render(); }catch{ /* 401 handled by api.onUnauthorized */ }
  },
  tick(now){
    if(now - Admin.lastActive > Math.max(1, num(db()?.settings.adminTimeoutMin) || 5) * MIN){ Admin.logout('Admin session locked after inactivity'); return; }
    if(ui.tab === 'dashboard' && now - Admin.refreshedAt > 30000) Admin.refresh();
  },
  links: null,
  // Fills Settings → Private links. Called after every render of Settings: uses the links already loaded, else loads them.
  async showLinks(fresh){
    if(fresh) Admin.links = fresh;
    else if(!Admin.links){
      try{ Admin.links = await api.get('/api/admin/links'); }
      catch(e){ const b = $('#linkBox'); if(b) b.innerHTML = html`<span class="muted">Could not load the links (${e.message}).</span> <button type="button" class="sm" data-act="linkRetry">Try again</button>`; return; }
    }
    const box = $('#linkBox'); if(!box) return;
    const row = (k, label, what) => { const u = Admin.links[k]; return html`<div class="privlink"><b>${label}</b> <span class="muted">${what}</span>
      ${u ? html`<a class="linkurl" href="${u}" target="_blank" rel="noopener noreferrer"><code>${u}</code></a>` : html`<span class="muted">Not made yet.</span>`}
      <div class="row tight">${u ? html`<a class="btn sm open" href="${u}" target="_blank" rel="noopener noreferrer">Open</a><button type="button" class="sm" data-act="linkCopy" data-k="${k}">Copy link</button>` : ''}
        <button type="button" class="sm" data-act="linkNew" data-k="${k}">${u ? 'Make new link' : 'Make link'}</button>
        ${u ? html`<button type="button" class="sm" data-act="linkOff" data-k="${k}">Turn off</button>` : ''}</div></div>`; };
    box.innerHTML = html`${row('admin', 'Admin link', '(full admin: pay, staff, settings)')}${row('roster', 'Roster link', '(GJ 06 Roster only: see and change the roster)')}`;
  },
  myIp: null,
  async showMyIp(){
    try{ Admin.myIp = (await api.get('/api/admin/my-ip')).ip; }catch{ return; }
    const el = $('#myIp'); if(el) el.textContent = `This device: ${Admin.myIp}`;
  },
  render(){
    if(!db()) return;
    const s = db(), undoLabel = RemoteStore.undoLabel;
    app.className = 'admin'; app.dataset.tab = ui.tab;   // per-tab colour accent
    app.innerHTML = html`
      <div class="topnav noprint">
      <header class="bar"><div class="brand"><span class="logo" aria-hidden="true">${initials(s.settings.company)}</span><span class="bname">${s.settings.company}</span><span class="role hide-sm">Admin</span></div>
        <div class="row tight">
          ${undoLabel ? html`<button class="sm ghost" data-act="undo" title="Undo: ${undoLabel}" aria-label="Undo ${undoLabel}">${Admin.icon('undo')}<span class="hide-sm">Undo ${trunc(undoLabel, 18)}</span></button>` : ''}
          <button class="sm dark" data-act="logout" title="Lock: ask for the PIN again">${Admin.icon('lock')}<span>Lock</span></button>
        </div></header>
      <nav class="tabs" role="tablist">${Admin.tabs.map(([k, l]) => html`<button role="tab" aria-selected="${ui.tab === k}" class="${ui.tab === k ? 'on' : ''}" style="--tab:var(--c-${k});--tab-soft:var(--c-${k}-soft)" data-act="tab" data-k="${k}">${Admin.icon(k)}<span>${l}${k === 'requests' && pendingRequests() ? html` <i class="badge">${pendingRequests()}</i>` : ''}</span></button>`)}</nav>
      </div>
      <main class="wrap">${Views[ui.tab]()}</main>`;
    // On phones the tab bar scrolls sideways: keep the open tab visible.
    const on = $('.tabs .on'), bar = on?.parentElement;
    if(bar && bar.scrollWidth > bar.clientWidth) bar.scrollLeft = on.offsetLeft - (bar.clientWidth - on.offsetWidth) / 2;
    tickLive();
    fitRosterFrame();
    if(ui.tab === 'settings') Admin.showLinks();
  }
};
// The roster frame fills the screen below the admin bar.
function fitRosterFrame(){
  const f = $('#gjFrame'); if(!f) return;
  f.style.height = `${Math.max(420, innerHeight - f.getBoundingClientRect().top - 4)}px`;
}

// ---------- Views ----------
const kpi = (k, v, cls = '') => html`<div class="kpi ${cls}"><div class="v">${v}</div><div class="k">${k}</div></div>`;
const rateCell = v => v === '' || v == null ? html`<b>not set</b>` : money(num(v));
function weekNav(){
  const end = addDays(ui.weekStart, 6);
  return html`<div class="row weeknav noprint">
    <button class="sm" data-act="week" data-k="-1">◀ Prev</button>
    <b>${fmtWeek(ui.weekStart, true)}</b>
    <button class="sm" data-act="week" data-k="1">Next ▶</button>
    <button class="sm" data-act="weekToday">This week</button>
    <input type="date" style="width:auto" value="${ymd(ui.weekStart)}" data-change="weekPick" aria-label="Jump to week">
  </div>`;
}
function ruleRow(r){
  return html`<div class="grid dyn rule" style="max-width:520px">
    <div><label>Shift ≥ hours</label><input type="number" step="0.25" min="0" name="rh" value="${r.h}"></div>
    <div><label>Break minutes</label><input type="number" step="1" min="0" name="rm" value="${r.m}"></div>
    <button type="button" class="sm" data-act="removeRow" aria-label="Remove rule">✕</button></div>`;
}
const SORTS = { name: r => r.e.name.toLowerCase(), total: r => r.total, paid: r => r.paid, net: r => r.net };
function sortRows(rows){
  const f = SORTS[ui.sort.k] || SORTS.name, d = ui.sort.dir;
  return rows.sort((a, b) => { const x = f(a), y = f(b); return (x < y ? -1 : x > y ? 1 : 0) * d; });
}
const weekParam = () => `week=${ymd(ui.weekStart)}`;

// Roster time box with AM / PM right next to it; inputmode="decimal" opens the number pad (with ".") on phones.
const timeWithAmPm = (id, name, label, placeholder, ampm) => html`<div><label for="${id}">${label}</label><div class="tpair">
  <input id="${id}" name="${name}" placeholder="${placeholder}" inputmode="decimal" autocomplete="off" required>
  <span class="ampm" role="radiogroup" aria-label="${label} AM or PM">${['AM', 'PM'].map(m => html`<label><input type="radio" name="${name}M" value="${m}" ${m === ampm ? 'checked' : ''}><span>${m}</span></label>`)}</span>
</div></div>`;
const ampmOf = name => $(`input[name="${name}M"]:checked`)?.value;
const chipType = t => t === 'BAKERY YC' ? 'BKYC' : t;
// Save one roster day; asks first when the change re-prices shifts that were already worked.
// Roster edits are kept as drafts (ui.rosterDraft, "day|empId" → entries) until "Save roster".
const draftKeys = () => Object.keys(ui.rosterDraft);
// When the roster was last copied in from the roster app (it syncs by itself every few minutes).
const ago = t => { const m = Math.round((Date.now() - t) / 60000); return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : fmtDay(new Date(t)); };
function rosterSyncLine(r){
  const msg = !r ? 'Roster app: not synced yet.'
    : !r.ok ? `Roster app: last sync failed ${ago(r.at)} (${r.error || 'unknown error'}).`
    : `Roster app: synced ${ago(r.at)}${r.lastDay ? ` · roster up to ${r.lastDay.slice(8)}/${r.lastDay.slice(5, 7)}` : ''}.`;
  const unknown = r?.unknownStaff?.length ? ` Not in Time Clock: ${r.unknownStaff.join(', ')}.` : '';
  return html`<p class="muted noprint syncline">${msg}${unknown} Days you change here are kept and not overwritten.
    <button type="button" class="linkbtn" data-act="rosterSync">Sync now</button></p>`;
}
function rosterWithDrafts(s){ return { ...s, roster: { ...s.roster, ...ui.rosterDraft } }; }
function editRosterDraft(entries){
  ui.rosterEdit.entries = entries;
  const box = $('#rosterEntries'); if(box) box.innerHTML = Views.rosterEntries();
}
async function saveRoster(){
  const keys = draftKeys().sort(), today = ymd(Date.now());
  const path = k => `/api/admin/roster/${encodeURIComponent(k.slice(11))}/${k.slice(0, 10)}`;
  let repriced = 0;
  for(const k of keys.filter(k => k.slice(0, 10) < today)){
    const dry = await api.put(path(k), { entries: ui.rosterDraft[k], dryRun: true }).catch(e => { Toast.show(e.message, {ms:4000}); return null; });
    if(!dry) return;
    repriced += dry.repriced || 0;
  }
  if(repriced && !await Modal.confirm(`This changes paid times for ${repriced} shift(s) already worked.`, { title: 'Save roster', ok: 'Save' })) return;
  for(const k of keys){
    if(!await RemoteStore.call('put', path(k), { entries: ui.rosterDraft[k] })) return Admin.render();
    delete ui.rosterDraft[k];
  }
  Admin.render();
  Toast.show(`Roster saved (${keys.length} day${keys.length === 1 ? '' : 's'})`, {ms:2000});
}

// Employee form fields shared by "Add employee" and the edit dialog. data-pay on the form shows hourly or salary inputs.
function empFields(e, p = 'e'){
  const st = db().settings, tier = num(st.tierHours), v = x => x ?? '';
  return html`<div class="grid">
    <div><label for="${p}Name">Name</label><input id="${p}Name" name="name" value="${v(e.name)}" required autocomplete="off"></div>
    <div><label for="${p}Pin">4-digit code</label><input id="${p}Pin" name="pin" inputmode="numeric" maxlength="4" pattern="[0-9]{4}" value="${v(e.pin)}" required autocomplete="off"></div>
    <div><label for="${p}Pay">Pay type</label><select id="${p}Pay" name="payType" data-change="payType">
      <option value="hourly">AC Pay (first ${tier}h fixed + hourly after)</option><option value="fixed" ${e.payType === 'fixed' ? 'selected' : ''}>Cash (cash rate per hour)</option><option value="salary" ${e.payType === 'salary' ? 'selected' : ''}>Fixed salary (per week)</option></select></div>
    <div class="pay-fixed"><label for="${p}R1">Cash rate (${st.currency}/h)</label><input id="${p}R1" name="rate1" type="number" step="0.01" min="0" value="${v(e.rate1)}"></div>
    <div class="pay-hourly"><label for="${p}AcF">Fixed AC Pay, first ${tier}h (${st.currency}/week)</label><input id="${p}AcF" name="acFixed" type="number" step="0.01" min="0" value="${v(e.acFixed)}"></div>
    <div class="pay-hourly"><label for="${p}R2">Rate after ${tier}h (${st.currency}/h)</label><input id="${p}R2" name="rate2" type="number" step="0.01" min="0" value="${v(e.rate2)}"></div>
    <div class="pay-salary"><label for="${p}Sal">Weekly salary (${st.currency})</label><input id="${p}Sal" name="weeklySalary" type="number" step="0.01" min="0" value="${v(e.weeklySalary)}"></div>
    <div><label for="${p}Mail">Email</label><input id="${p}Mail" name="email" type="email" value="${v(e.email)}" autocomplete="off"></div>
    <div><label for="${p}Phone">Phone</label><input id="${p}Phone" name="phone" type="tel" value="${v(e.phone)}" autocomplete="off"></div>
    <div><label for="${p}Bday">Birthday</label><input id="${p}Bday" name="birthday" type="date" value="${v(e.birthday)}"></div>
    <div><label for="${p}Start">Start date</label><input id="${p}Start" name="startDate" type="date" value="${v(e.startDate)}"></div>
  </div>
  <h3 style="margin:8px 0">Staff app login</h3>
  <p class="muted" style="margin:0 0 8px">My Portal link: <b>${portalUrl()}</b>${e.loginId ? html` <button type="button" class="sm" data-act="copyInvite" data-id="${e.id ?? ''}">Copy message for ${e.name}</button>` : ''}</p>

  <div class="grid">
    <div><label for="${p}Login">Login ID</label><input id="${p}Login" name="loginId" value="${v(e.loginId)}" autocomplete="off" autocapitalize="none" spellcheck="false" placeholder="e.g. ann"></div>
    ${e.hasPassword ? html`<div class="grid one" style="grid-column:1/-1"><div><label>Current password</label>
      ${e.portalPassword ? html`<div class="row tight"><code class="pwshow">${e.portalPassword}</code><button type="button" class="sm" data-act="copyPw" data-id="${e.id}">Copy</button></div>`
        : html`<span class="muted">Set before passwords were kept here. Type a new one below to see it here.</span>`}</div></div>` : ''}
    <div><label for="${p}Pw">${e.hasPassword ? 'New password' : 'Password'}</label><input id="${p}Pw" name="password" type="password" autocomplete="new-password" minlength="6"
      placeholder="${e.hasPassword ? 'leave blank to keep' : 'at least 6 characters'}"></div>
  </div>`;
}
const empBody = fd => {
  const payType = ['salary', 'fixed'].includes(fd.get('payType')) ? fd.get('payType') : 'hourly';
  return { name: String(fd.get('name')).trim(), pin: String(fd.get('pin')).trim(), payType,
    rate1: fd.get('rate1'), rate2: payType === 'fixed' ? fd.get('rate1') : fd.get('rate2'), acFixed: payType === 'hourly' ? fd.get('acFixed') : null, weeklySalary: payType === 'salary' ? fd.get('weeklySalary') : null,
    email: String(fd.get('email') ?? '').trim(), phone: String(fd.get('phone') ?? '').trim(),
    birthday: fd.get('birthday') || null, startDate: fd.get('startDate') || null,
    loginId: String(fd.get('loginId') ?? '').trim(), password: String(fd.get('password') ?? '') };
};
// One editable fixed item. Items that already applied in past weeks are ended (not deleted) so old payslips don't change.
function fixedItemRow(f = {}){
  const thisWeek = ymd(startOfWeek(new Date()));
  return html`<div class="grid dyn fi" style="grid-template-columns:1fr 2fr 1fr 1fr auto">
    <div><label>Type</label><select name="fiType"><option value="allowance">+ Allowance</option><option value="deduction" ${f.type === 'deduction' ? 'selected' : ''}>− Deduction</option></select></div>
    <div><label>Description</label><input name="fiLabel" maxlength="60" value="${f.label ?? ''}" placeholder="e.g. Phone, Uniform"></div>
    <div><label>Amount / week</label><input name="fiAmount" type="number" step="0.01" min="0.01" value="${f.amount ?? ''}"></div>
    <div><label>From week</label><input name="fiFrom" type="date" value="${f.from ?? thisWeek}"></div>
    <input type="hidden" name="fiTo" value="${f.to ?? ''}">
    <button type="button" class="sm" data-act="removeFixedItem" aria-label="Remove">${f.to ? 'ended' : '✕'}</button></div>`;
}
const fixedItemsFrom = fd => {
  const [types, labels, amounts, froms, tos] = ['fiType', 'fiLabel', 'fiAmount', 'fiFrom', 'fiTo'].map(k => fd.getAll(k));
  return types.map((type, i) => ({ type, label: labels[i], amount: amounts[i], from: ymd(startOfWeek(new Date(froms[i] + 'T00:00'))), to: tos[i] || null }))
    .filter(f => f.label || f.amount);
};

// One part of a pay week (AC Pay = bank, C Pay = cash) as a chip: tap to switch Paid ⇄ Unpaid.
function payChip(w, method, empId){
  const ac = method === 'bank', due = ac ? w.ac : w.c, given = ac ? w.acPaid : w.cPaid, left = ac ? w.acLeft : w.cLeft;
  const name = ac ? 'AC Pay' : 'C Pay';
  if(!(due > 0) && !(given > 0)) return html`<span class="pchip none">${name}<b>–</b></span>`;
  const paid = left <= 0, late = !paid && w.ended && w.tracked;
  const state = paid ? 'PAID' : given > 0 ? `${money(left)} LEFT` : late ? 'OVERDUE' : 'UNPAID';
  const x = !ac && w.row ? Pay.splitDetail(w.row, num(db().settings.tierHours)) : null, off = x?.fromCash;
  const rent = off > 0 ? ` · after ${x.dedName} ${money(off)}` : '';
  return html`<button class="pchip ${paid ? 'paid' : late ? 'late' : 'open'}" data-act="payMark" data-emp="${empId}" data-week="${w.week}" data-method="${method}" data-k="${paid ? '0' : '1'}"
    title="Tap to mark ${paid ? 'unpaid' : 'paid'}">${name}<b>${money(due)}</b><span>${state}${rent}</span></button>`;
}

// Payments list data: each employee's pay history, oldest overdue week and last payment date; most owed first.
function payInfo(){
  const s = db(), now = Date.now();
  return s.employees.filter(e => e.active !== false || (s.payments || []).some(p => p.empId === e.id)).map(e => {
    const h = Pay.payHistory(s, s.payments, e.id, now);
    const lastPaid = (s.payments || []).filter(p => p.empId === e.id).map(p => p.paidOn).sort().at(-1) ?? null;
    return { e, h, lastPaid, since: h.overdueWeeks.at(-1)?.week ?? null };
  }).sort((a, b) => b.h.overdue - a.h.overdue || a.e.name.localeCompare(b.e.name));
}
// "2026-12-14" → "Mon, 14 Dec"
const dayLong = day => new Date(day + 'T00:00').toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' });
const leaveDays = r => Math.round((new Date(r.end + 'T12:00') - new Date(r.start + 'T12:00')) / 86400000) + 1;
const statusTag = st => html`<span class="tag ${st === 'approved' ? 'ok' : st === 'declined' ? 'late' : 'brk'}">${STATUS_LABEL[st] ?? st}</span>`;
// ----- Payment slips and hours -----
// One saved payment slip (data as saved by the server when the payment was recorded), ready to print.
function slipHtml(sl){
  const d = sl.data, M = n => fmtMoney(n, d.currency), dash = html`<span class="muted">–</span>`;
  const range = w => `${dayLong(w.week)} – ${dayLong(addDaysYmd(w.week, 6))} ${addDaysYmd(w.week, 6).slice(0, 4)}`;
  const line = (k, v, cls = '') => html`<tr class="${cls}"><td class="l">${k}</td><td>${v}</td></tr>`;
  return html`<div class="slip">
    <div class="slip-head"><div><b class="slip-co">${d.company}</b><span class="muted">Payment slip</span></div>
      <div class="slip-no"><b>No. ${String(sl.id).padStart(5, '0')}</b><span class="muted">Paid ${dayLong(d.paidOn)} ${d.paidOn.slice(0, 4)}</span></div></div>
    <div class="slip-who"><b>${d.name}</b>${d.role ? html`<span class="muted"> · ${d.role}</span>` : ''}</div>
    ${d.weeks.map(w => html`<div class="slip-week">
      <h4>Week ${range(w)}</h4>
      <table class="slip-days"><thead><tr><th class="l">Day</th><th>In</th><th>Out</th><th>Break</th><th>Hours</th></tr></thead>
        <tbody>${w.days.map(x => x.shifts.length ? x.shifts.map((s, i) => html`<tr><td class="l">${i ? '' : dayLong(x.day)}</td><td>${fmtTime(s.in)}</td>
            <td>${s.out ? fmtTime(s.out) : 'on shift'}</td><td>${s.breakMin ? fmtMin(s.breakMin) : dash}</td><td>${fmtHM(s.hours)}</td></tr>`)
          : html`<tr class="off"><td class="l">${dayLong(x.day)}</td><td>${dash}</td><td>${dash}</td><td>${dash}</td><td>${dash}</td></tr>`)}</tbody>
        <tfoot><tr class="tot"><td class="l" colspan="4">Hours worked</td><td>${fmtHM(w.hours)}</td></tr></tfoot></table>
      <table class="slip-sum"><tbody>
        ${w.payType === 'salary' ? line('Weekly salary', M(w.salary ?? 0))
          : w.payType === 'fixed' ? line(`${w.hours.toFixed(2)}h × ${M(w.r1)}`, M(w.p1 + w.p2))
          : html`${line(`First ${w.tier}h (${w.h1.toFixed(2)}h)`, w.acFixed != null ? html`${M(w.p1)} <small class="muted">fixed</small>` : html`${M(w.p1)} <small class="muted">× ${M(w.r1)}</small>`)}
            ${line(`After ${w.tier}h (${w.h2.toFixed(2)}h)`, html`${M(w.p2)} <small class="muted">× ${M(w.r2)}</small>`)}`}
        ${w.allow ? line('+ Allowances', M(w.allow)) : ''}${w.deduct ? line(`− ${w.split?.dedName ?? 'Deductions'}`, '−' + M(w.deduct)) : ''}
        ${line('Pay for the week', M(w.ac + w.c), 'tot')}
      </tbody></table>
      ${w.split ? html`<h4>How the pay is split</h4>${splitHtml(w.split, M)}` : ''}
      <table class="slip-sum"><tbody>
        ${w.bank ? line('Paid · AC Pay (bank)', M(w.bank)) : ''}${w.cash ? line('Paid · C Pay (cash)', M(w.cash)) : ''}
        ${w.left > 0 ? line('Still to pay for this week', M(w.left)) : ''}
      </tbody></table></div>`)}
    <table class="slip-sum slip-total"><tbody>
      ${d.bank ? line('AC Pay (bank)', M(d.bank)) : ''}${d.cash ? line('C Pay (cash)', M(d.cash)) : ''}
      ${line('Total paid', M(d.total), 'tot')}</tbody></table>
    ${d.note ? html`<p class="muted">Reference: ${d.note}</p>` : ''}
  </div>`;
}
// Fetch a slip and show it in the pop-up with Print.
async function showSlip(url, { admin = false } = {}){
  let sl;
  try{ sl = await api.get(url); }catch(e){ return Toast.show(e.message, {ms:3000}); }
  Modal.open(html`<h2 id="modalTitle" class="noprint">Payment slip</h2>${slipHtml(sl)}
    <div class="row noprint" style="margin-top:16px"><button class="inv" data-act="slipPrint">Print / Save PDF</button><button type="button" data-act="modalCancel">Close</button>
      ${admin ? html`<button type="button" class="danger" data-act="slipCancel" data-id="${sl.id}" data-total="${money(sl.total)}">Cancel this payment</button>` : ''}</div>
    ${admin ? html`<p class="muted noprint" style="margin:10px 0 0">Marked paid by mistake? <b>Cancel this payment</b> removes it and its slip, and the weeks show as unpaid again.</p>` : ''}`);
}
// One week of one employee, day by day (worked out in the browser from the admin state).
function weekHoursHtml(e, week){
  const s = db(), ws = new Date(week + 'T00:00'), now = Date.now(), dash = html`<span class="muted">–</span>`;
  const w = Pay.payWeek(s, s.payments, e.id, ws, now), shifts = w?.row?.shifts ?? [];
  const days = Array.from({ length: 7 }, (_, i) => ymd(addDays(ws, i)));
  const rows = days.flatMap(day => {
    const list = shifts.filter(x => ymd(x.in) === day).sort((a, b) => a.in - b.in);
    if(!list.length) return [html`<tr class="off"><td class="l">${dayLong(day)}</td><td>${dash}</td><td>${dash}</td><td>${dash}</td><td>${dash}</td></tr>`];
    return list.map((x, i) => { const c = Pay.shift(x, s.settings, now);
      return html`<tr><td class="l">${i ? '' : dayLong(day)}</td><td>${fmtTime(x.in)}</td><td>${x.out ? fmtTime(x.out) : 'on shift'}</td>
        <td>${c.ded ? fmtMin(c.ded) : dash}</td><td>${fmtHM(c.paid)}</td></tr>`; });
  });
  return html`<table class="slip-days"><thead><tr><th class="l">Day</th><th>In</th><th>Out</th><th>Break</th><th>Hours</th></tr></thead>
    <tbody>${rows}</tbody><tfoot><tr class="tot"><td class="l" colspan="4">Hours worked</td><td>${fmtHM(w?.row?.paid ?? 0)}</td></tr></tfoot></table>
    <h4 class="subhead">How the pay is split</h4>${w?.row ? splitHtml(Pay.splitDetail(w.row, num(s.settings.tierHours)), money) : ''}
    <table class="slip-sum"><tbody><tr><td class="l">Pay for the week</td><td>${money((w?.ac ?? 0) + (w?.c ?? 0))}</td></tr>
      <tr><td class="l">Paid</td><td>${money((w?.acPaid ?? 0) + (w?.cPaid ?? 0))}</td></tr>
      <tr class="tot"><td class="l">Still to pay</td><td>${money(w?.left ?? 0)}</td></tr></tbody></table>`;
}
// How AC Pay (bank) and C Pay (cash) are worked out, with the rent / deductions shown: off the cash first, the rest off AC Pay.
function splitHtml(x, M){
  if(!x) return '';
  const row = (k, v, cls = '') => html`<tr class="${cls}"><td class="l">${k}</td><td>${v}</td></tr>`;
  const neg = v => '−' + M(v);
  const note = x.fromCash + x.short > 0 ? html`<p class="splitnote">${x.dedName} comes off the cash only, never AC Pay${x.short > 0
    ? html`. This week the cash was ${M(x.fromCash)}, so ${M(x.fromCash)} was taken and ${M(x.short)} of ${x.dedName} was not taken` : ''}.</p>` : '';
  if(x.cashOnly) return html`<table class="slip-sum split"><tbody>
    ${row('Pay for the hours', M(x.cBase))}${x.allow ? row('+ Allowances', M(x.allow)) : ''}${x.fromCash ? row(`− ${x.dedName}`, neg(x.fromCash)) : ''}
    ${row('C Pay (cash)', M(x.c), 'tot')}</tbody></table>${note}`;
  return html`<table class="slip-sum split"><tbody>
    ${row(x.acLabel, M(x.acBase))}${x.allow ? row('+ Allowances', M(x.allow)) : ''}
    ${row('AC Pay (bank)', M(x.ac), 'tot')}
    ${row(x.h2 != null ? `After ${x.tier}h · ${num(x.h2).toFixed(2)}h × ${M(x.r2)}` : `After ${x.tier}h`, M(x.cBase))}${x.fromCash ? row(`− ${x.dedName}`, neg(x.fromCash)) : ''}
    ${row('C Pay (cash)', M(x.c), 'tot')}
    ${x.short > 0 ? row(`${x.dedName} not taken (cash too small)`, M(x.short), 'muted') : ''}</tbody></table>${note}`;
}
// The address staff open for My Portal (the server sends /me on to it).
const portalUrl = () => `${location.origin}/me`;
async function copyText(text, done){
  try{ await navigator.clipboard.writeText(text); Toast.show(done, {ms:2200}); }
  catch{ Modal.open(html`<h2 id="modalTitle">Copy this</h2><textarea rows="5" readonly autofocus>${text}</textarea>
    <div class="row" style="margin-top:12px"><button type="button" data-act="modalCancel">Close</button></div>`); }
}
const pendingRequests = () => [...(db()?.adjustRequests || []), ...(db()?.leaveRequests || [])].filter(r => r.status === 'pending').length;

const Views = {
  dashboard(){
    const now = Date.now(), s = db(), ws = startOfWeek(now);
    const rows = Pay.week(s, ws, now), T = Pay.totals(rows);
    const open = s.shifts.filter(x => x.out == null).sort((a, b) => a.in - b.in), onBreak = open.filter(openBreak).length;
    const calcs = Pay.calcAll(s, now, { from: +startOfWeek(now) - 86400000 });
    const lateToday = s.shifts.filter(x => ymd(x.in) === ymd(now) && (calcs.get(x.id)?.lateMin ?? 0) > num(s.settings.roundGraceMin)).length;
    const soon = Pay.upcoming(s.employees, now);
    return html`
      <div class="kpis">
        ${kpi('On shift now', open.length - onBreak)}${kpi('On break now', onBreak)}
        ${kpi('Paid hours · week', fmtHM(T.paid))}${kpi('Net payroll · week', money(T.net))}
        ${kpi('Active staff', s.employees.filter(e => e.active !== false).length)}${kpi('Late today', lateToday, lateToday ? 'alert' : '')}
      </div>
      <div class="cols">
        <div class="section"><h3>On the clock now (${open.length})</h3>
          ${open.length ? html`<div class="onclock">${open.map(sh => { const b = openBreak(sh); return html`<button class="oncard ${b ? 'brk' : 'work'}" data-act="onClockOpen" data-id="${sh.id}">
              <span class="dot" aria-hidden="true"></span><b>${empName(sh.empId)}</b><small>${b ? 'On break' : 'Working'}</small></button>`; })}</div>
            <p class="muted" style="margin:8px 0 0">Tap a name to see the details.</p>` : html`<span class="muted">Nobody is clocked in.</span>`}
        </div>
        <div class="section"><h3>Coming up · 7 days</h3>
          ${soon.length ? html`<ul class="alerts">${soon.map(u => html`<li class="lvl-low"><span>${u.kind === 'birthday' ? '🎂' : '🎉'} <b>${u.name}</b> · ${u.kind === 'birthday' ? 'birthday' : `${u.years}-year work anniversary`}</span>
            <b>${u.inDays === 0 ? 'TODAY' : u.inDays === 1 ? 'tomorrow' : `in ${u.inDays} days`}</b></li>`)}</ul>`
            : html`<span class="muted">No birthdays or anniversaries this week.</span>`}
        </div>
      </div>`;
  },

  // The Roster tab is the GJ 06 Roster page (public/roster.html), saved in this database. The older grid stays one tap away.
  roster(){
    if(ui.rosterGrid) return Views.rosterGrid();
    return html`<div class="gjbar noprint">
        <button type="button" class="sm" data-act="rosterFull">Full screen</button></div>
      <div id="gjWrap" class="gjwrap"><iframe id="gjFrame" class="gjframe" src="/roster.html" title="GJ 06 Roster"></iframe></div>`;
  },
  rosterGrid(){
    const s = db(), w = Pay.rosterWeek(rosterWithDrafts(s), ui.weekStart), today = ymd(Date.now()), changes = draftKeys().length;
    return html`${weekNav()}
      <div class="row noprint actions-grid">
        ${changes ? html`<button class="inv save-roster" data-act="rosterSaveAll">Save roster (${changes})</button><button data-act="rosterDiscard">Discard</button>` : ''}
        <button class="inv" data-act="rosterCopy">Copy to next week</button>
        <button class="inv" data-act="rosterCopyEmp">Copy employee</button>
        <button data-act="rosterPdf">Roster PDF</button>
        <button data-act="rosterClear">Clear week</button>
      </div>
      ${rosterSyncLine(s.rosterSync)}
      <p class="noprint"><button type="button" class="linkbtn" data-act="rosterView" data-k="gj">Back to GJ 06 Roster</button></p>
      <div class="tablewrap roster-wrap"><table class="roster-grid">
        <thead><tr><th class="rname">Staff</th>${w.days.map((dd, i) => html`<th class="${dd === today ? 'today' : ''}">${DAYS[i]}<br><small>${dd.slice(8)}/${dd.slice(5, 7)}</small></th>`)}<th>Hrs</th></tr></thead>
        <tbody>${w.rows.length ? w.rows.map(r => html`<tr><td class="rname">${r.name}</td>
          ${r.cells.map((entries, i) => html`<td class="rcell ${w.days[i] === today ? 'today' : ''} ${ui.rosterDraft[`${w.days[i]}|${r.empId}`] ? 'draft' : ''}" data-act="rosterCell" data-emp="${r.empId}" data-day="${w.days[i]}" title="${r.name} · ${fmtDay(new Date(w.days[i] + 'T00:00'))}">
            ${entries.length ? entries.map(e => html`<span class="chip t-${chipType(e.type)}">${rosterLabel(e)}</span>`) : html`<span class="muted">+</span>`}</td>`)}
          <td><b>${r.total ? r.total.toFixed(1) : '–'}</b></td></tr>`)
          : html`<tr><td class="l" colspan="9"><span class="muted">No staff yet.</span></td></tr>`}</tbody>
        <tfoot><tr class="tot"><td class="rname">Staff on</td>${w.staffPerDay.map(n => html`<td>${n}</td>`)}<td><b>${w.total.toFixed(1)}</b></td></tr></tfoot>
      </table></div>`;
  },
  rosterEntries(){
    const list = ui.rosterEdit?.entries ?? [];
    if(!list.length) return html`<p class="muted">Nothing rostered.</p>`;
    return html`${list.map((e, i) => html`<div class="row tight" style="justify-content:space-between;margin-bottom:6px">
      <span class="chip t-${chipType(e.type)}" style="flex:1">${e.start ? `${e.type} ${e.start}–${e.end}` : e.type}</span>
      <button type="button" class="sm" data-act="rosterDelEntry" data-i="${i}" aria-label="Remove">✕</button></div>`)}`;
  },

  report(){
    const s = db(), tier = num(s.settings.tierHours), rows = sortRows(Pay.week(s, ui.weekStart)), T = Pay.totals(rows), end = addDays(ui.weekStart, 6);
    const th = (k, label, cls = '') => html`<th class="${cls}" aria-sort="${ui.sort.k === k ? (ui.sort.dir > 0 ? 'ascending' : 'descending') : 'none'}">
      <button class="thbtn" data-act="sort" data-k="${k}">${label}${ui.sort.k === k ? (ui.sort.dir > 0 ? ' ▲' : ' ▼') : ''}</button></th>`;
    return html`${weekNav()}
      <h2 class="title">Weekly hours & pay · ${fmtWeek(ui.weekStart, true)}</h2>
      <div class="tablewrap"><table class="stack">
        <thead><tr>${th('name', 'Employee', 'l')}${ui.showDays ? DAYS.map((d, i) => html`<th>${i ? d : html`<button class="thbtn" data-act="toggleDays" title="Hide days">◂ ${d}</button>`}</th>`)
            : html`<th><button class="thbtn" data-act="toggleDays" title="Show every day">Week ▸</button></th>`}${th('total', 'Worked')}<th>Break</th>${th('paid', 'Paid hrs')}
          <th>First ${tier}h</th><th>After ${tier}h</th><th>Salary</th><th>+ Allow.</th><th>− Deduct.</th>${th('net', 'Net pay')}<th class="toggle"></th><th class="noprint"></th></tr></thead>
        <tbody>
        ${rows.length ? rows.map(r => html`<tr class="fold">
          <td class="l head"><b>${r.e.name}</b>${r.open ? html` <span class="tag b">ON</span>` : ''}${r.late ? html` <span class="tag late" title="${r.lateMin} min late in total">LATE×${r.late}</span>` : ''}</td>
          ${ui.showDays ? r.days.map((d, i) => html`<td class="d" data-label="${DAYS[i]}">${d ? fmtHM(d) : html`<span class="muted">–</span>`}</td>`)
            : html`<td class="d hide-sm" data-label="Week">${r.days.filter(Boolean).length} day${r.days.filter(Boolean).length === 1 ? '' : 's'}</td>`}
          <td data-label="Worked">${fmtHM(r.total)}</td><td data-label="Break">${fmtMin(r.ded)}</td><td data-label="Paid hrs"><b>${fmtHM(r.paid)}</b><br class="hide-sm"><small class="hide-sm">${r.paid.toFixed(2)}h</small></td>
          <td data-label="First ${tier}h"><span>${r.h1.toFixed(2)}h ${r.acFixed != null ? '· fixed' : html`× ${r.r1 ? money(r.r1) : html`<b>?</b>`}`}<br><small>${money(r.p1)}</small></span></td>
          <td data-label="After ${tier}h"><span>${r.h2.toFixed(2)}h × ${r.r2 ? money(r.r2) : html`<b>?</b>`}<br><small>${money(r.p2)}</small></span></td>
          <td data-label="Salary">${r.salary == null ? html`<span class="muted">–</span>` : money(r.salary)}</td><td data-label="+ Allowances">${money(r.allow)}</td><td data-label="− Deductions">${money(r.deduct)}</td><td class="net" data-label="Net pay">${money(r.net)}</td>
          <td class="toggle" data-label=""><button class="sm" data-act="toggleRow" aria-expanded="false">Details ▾</button></td>
          <td class="noprint" data-label=""><button class="sm" data-act="adjust" data-id="${r.e.id}">± Adjust</button>
            <button class="sm" data-act="payslip" data-id="${r.e.id}">Payslip</button></td></tr>`)
          : html`<tr><td class="l" colspan="19"><span class="muted">No employees yet.</span></td></tr>`}
        ${rows.length ? html`<tr class="tot fold"><td class="l head">TOTAL</td>${ui.showDays ? T.days.map((d, i) => html`<td class="d" data-label="${DAYS[i]}">${fmtHM(d)}</td>`) : html`<td class="d hide-sm" data-label="Week"></td>`}
          <td data-label="Worked">${fmtHM(T.total)}</td><td data-label="Break">${fmtMin(T.ded)}</td><td data-label="Paid hrs">${fmtHM(T.paid)}</td><td data-label="First ${tier}h"><span>${T.h1.toFixed(2)}h<br><small>${money(T.p1)}</small></span></td>
          <td data-label="After ${tier}h"><span>${T.h2.toFixed(2)}h<br><small>${money(T.p2)}</small></span></td><td data-label="Salary">${money(rows.reduce((a, r) => a + (r.salary ?? 0), 0))}</td><td data-label="+ Allowances">${money(T.allow)}</td><td data-label="− Deductions">${money(T.deduct)}</td><td class="net" data-label="Net pay">${money(T.net)}</td><td class="toggle" data-label=""><button class="sm" data-act="toggleRow" aria-expanded="false">Details ▾</button></td><td class="noprint hide-sm"></td></tr>` : ''}
        </tbody>
      </table></div>
      <div class="row noprint actions-grid">
        <button class="inv" data-act="exportXlsx">Excel (.xlsx)</button>
        <button class="inv" data-act="exportPdf">PDF report</button>
        <button class="inv" data-act="payslipsAll">Payslips PDF</button>
        <button data-act="print">Print</button><button data-act="exportReport">Payroll CSV</button><button data-act="exportShifts">Shifts CSV</button>
      </div>`;
  },

  // One employee at a time: their AC Pay (bank) and C Pay (cash) for the chosen week, with Paid / Unpaid,
  // and the earlier weeks that are still owed (overdue).
  // Payments: every employee as a card (owed amount on the right); tap one to tick paid weeks or record a payment.
  payments(){
    const list = payInfo(), total = list.reduce((t, x) => t + x.h.overdue, 0), owing = list.filter(x => x.h.overdue > 0).length;
    return html`<div class="row"><input type="search" placeholder="Search employee" value="${ui.payQuery}" data-input="paySearch" aria-label="Search employee" style="max-width:420px"></div>
      <p class="owedline">Owed to staff: <b>${money(total)}</b> · ${owing} ${owing === 1 ? 'person' : 'people'} owed</p>
      <div class="plist" id="payList">${Views.payList(list)}</div>`;
  },
  payList(list = payInfo()){
    const q = ui.payQuery.trim().toLowerCase(), shown = list.filter(x => !q || x.e.name.toLowerCase().includes(q));
    if(!shown.length) return html`<p class="muted">${q ? 'No matches.' : 'No employees yet.'}</p>`;
    return html`${shown.map(x => Views.payCard(x))}`;
  },
  payCard({ e, h, since, lastPaid }){
    const open = ui.payOpen === e.id;
    const sub = [since ? `Owes since ${dayLong(since)}` : 'Nothing overdue', lastPaid ? `last paid ${dayLong(lastPaid)}` : ''].filter(Boolean).join(' · ');
    return html`<div class="pcard ${open ? 'open' : ''}">
      <button class="phead" data-act="payOpen" data-id="${e.id}" aria-expanded="${open}">
        <span class="pwho"><b>${e.name}</b><small>${sub}</small></span>
        <b class="pamt ${h.overdue > 0 ? 'due' : 'clear'}">${money(h.overdue)}</b></button>
      ${open ? Views.payBody(e, h) : ''}</div>`;
  },
  payBody(e, h){
    const tracked = h.weeks.filter(w => w.tracked), ended = tracked.filter(w => w.ended);
    const earned = ended.reduce((t, w) => t + w.ac + w.c, 0), paid = ended.reduce((t, w) => t + w.acPaid + w.cPaid, 0);
    const thisWeek = tracked.find(w => !w.ended);
    const tier = num(db().settings.tierHours);
    const parts = [...tracked].reverse().flatMap(w => { const x = w.row ? Pay.splitDetail(w.row, tier) : null;
      return [['bank', 'AC Pay', w.acLeft, w.acPaid, 0], ['cash', 'C Pay', w.cLeft, w.cPaid, x?.fromCash]]
        .filter(([, , left]) => left > 0).map(([m, name, left, given, off]) => ({ w, m, name, left, given, off, dedName: x?.dedName })); });
    const paidWeeks = h.weeks.filter(w => w.payments.length).slice(0, 8);
    const today = ymd(Date.now()), slips = (db().slips || []).filter(x => x.empId === e.id).slice(0, 12);
    const worked = h.weeks.filter(w => w.row && (w.row.paid > 0 || w.ac + w.c > 0)).slice(0, 10);
    return html`<div class="pbody">
      <h4>Hours worked by week <small class="muted">· tap a week to see each day</small></h4>
      ${worked.length ? html`<div class="tablewrap"><table class="pweektable">
        <thead><tr><th class="l">Week</th><th>Hours</th><th>Pay</th><th>Paid</th><th>Left</th></tr></thead>
        <tbody>${worked.map(w => html`<tr>
          <td class="l"><button type="button" class="linkbtn" data-act="payWeekDays" data-emp="${e.id}" data-week="${w.week}">${fmtWeek(w.week)}</button>${w.ended ? '' : html` <small class="muted">this week</small>`}</td><td><b>${fmtHM(w.row.paid)}</b></td>
          <td>${money(w.ac + w.c)}</td><td>${money(w.acPaid + w.cPaid)}</td><td class="${w.left > 0 && w.ended ? 'late' : ''}">${money(w.left)}</td></tr>`)}</tbody>
      </table></div>` : html`<p class="muted">No hours yet.</p>`}
      <div class="psum">
        <div><span>Earned</span><span>${money(earned)}</span></div>
        <div><span>Paid</span><span>−${money(paid)}</span></div>
        <div class="tot"><span>Owing</span><span>${money(h.overdue)}</span></div>
        ${thisWeek?.left > 0 ? html`<div class="muted"><span>This week so far (not due yet)</span><span>${money(thisWeek.left)}</span></div>` : ''}
      </div>
      <form data-submit="payTicked" data-emp="${e.id}">
        <h4>Unpaid: tick the ones paid</h4>
        ${parts.length ? html`<div class="pticks">${parts.map(x => html`<label class="ptick">
            <input type="checkbox" name="part" value="${x.w.week}|${x.m}">
            <span class="pt-main"><b>${x.name}</b> · ${fmtWeek(x.w.week)} <small>· ${x.w.ended ? (x.given > 0 ? 'part paid' : 'overdue') : 'this week'}${x.off > 0 ? ` · after ${x.dedName} ${money(x.off)}` : ''}</small></span>
            <span class="pt-amt">${money(x.left)}</span></label>`)}</div>
          <div class="grid pair"><div><label for="ptOn">Paid on</label><input id="ptOn" type="date" name="paidOn" value="${today}" max="${today}"></div>
            <div><label for="ptAll">&nbsp;</label><button type="button" class="sm" id="ptAll" data-act="payTickAll">Tick all</button></div></div>
          <button class="inv wide" type="submit">✓ Mark ticked paid</button>`
        : html`<p class="muted">Nothing unpaid. All caught up.</p>`}
      </form>
      <form data-submit="payRecord" data-emp="${e.id}">
        <h4>Record a payment</h4>
        <div class="grid pair">
          <div><label for="prAmt">Amount</label><input id="prAmt" name="amount" type="number" step="0.01" min="0.01" inputmode="decimal" value="${parts[0]?.left ?? ''}" required></div>
          <div><label for="prOn">Date</label><input id="prOn" name="paidOn" type="date" value="${today}" max="${today}" required></div>
          <div><label for="prM">Paid as</label><select id="prM" name="method">${e.payType === 'fixed' ? '' : html`<option value="bank" ${parts[0]?.m === 'bank' ? 'selected' : ''}>AC Pay (bank)</option>`}<option value="cash" ${parts[0]?.m === 'cash' ? 'selected' : ''}>C Pay (cash)</option></select></div>
          <div><label for="prW">For the week</label><select id="prW" name="week">${(tracked.length ? tracked : h.weeks).map(w => html`<option value="${w.week}" ${w.week === parts[0]?.w.week ? 'selected' : ''}>${fmtWeek(w.week, true)}</option>`)}
            ${h.weeks.length ? '' : html`<option value="${ymd(startOfWeek(new Date()))}">${fmtWeek(startOfWeek(new Date()), true)}</option>`}</select></div>
        </div>
        <label for="prNote">Reference (optional)</label><input id="prNote" name="note" maxlength="200" autocomplete="off">
        <button class="wide" type="submit" style="margin-top:12px">Record payment</button>
      </form>
      ${paidWeeks.length ? html`<h4>Paid weeks <small class="muted">· marked paid by mistake? tap that part to set it unpaid, or open its slip below and press Cancel this payment</small></h4>
        <div class="pweeks">${paidWeeks.map(w => html`<div class="pweek">
          <div class="pwhead"><b>${fmtWeek(w.week)}</b><span>${w.row ? html`${fmtHM(w.row.paid)} h · <b>${money(w.row.net)}</b>` : ''}</span></div>
          <div class="pchips">${payChip(w, 'bank', e.id)}${payChip(w, 'cash', e.id)}</div></div>`)}</div>` : ''}
      <h4>Payment slips</h4>
      ${slips.length ? html`<div class="sliplist">${slips.map(x => html`<button class="slipitem" data-act="slipOpen" data-id="${x.id}">
          <span><b>No. ${String(x.id).padStart(5, '0')}</b><small>Paid ${dayLong(x.paidOn)} · ${x.weeks.map(k => fmtWeek(k)).join(', ')}</small></span><b>${money(x.total)}</b></button>`)}</div>`
        : html`<p class="muted">A slip is saved each time you record a payment.</p>`}
    </div>`;
  },

  // Requests from My Portal: clock-time adjustments and leave, accepted or declined here.
  requests(){
    const s = db(), kind = ui.reqKind, f = ui.reqFilter;
    const adj = s.adjustRequests || [], leave = s.leaveRequests || [];
    const all = kind === 'leave' ? leave : adj, list = f === 'all' ? all : all.filter(r => r.status === f);
    const n = l => l.filter(r => r.status === 'pending').length;
    const seg = (act, items, cur) => html`<div class="seg" role="tablist">${items.map(([k, l]) => html`<button role="tab" aria-selected="${k === cur}" class="${k === cur ? 'on' : ''}" data-act="${act}" data-k="${k}">${l}</button>`)}</div>`;
    return html`${seg('reqKind', [['adjust', `Adjustments${n(adj) ? ` (${n(adj)})` : ''}`], ['leave', `Leave${n(leave) ? ` (${n(leave)})` : ''}`]], kind)}
      ${seg('reqFilter', [['pending', 'Pending'], ['approved', 'Approved'], ['declined', 'Declined'], ['all', 'All']], f)}
      <div class="reqs">${list.length ? list.map(r => kind === 'leave' ? Views.leaveCard(r) : Views.adjCard(r))
        : html`<p class="muted">No ${f === 'all' ? '' : STATUS_LABEL[f].toLowerCase() + ' '}${kind === 'leave' ? 'leave requests' : 'adjustment requests'}.</p>`}</div>`;
  },
  adjCard(r){
    const span = (a, b) => a == null ? 'no shift' : `${fmtTime(a)}–${b == null ? 'still on' : fmtTime(b)}`;
    return html`<div class="reqcard">
      <div class="rq-head"><b>${empName(r.empId)}</b>${statusTag(r.status)}</div>
      <div class="rq-day">${dayLong(r.day)}</div>
      <div class="rq-times"><span><small>Was</small><b>${span(r.origIn, r.origOut)}</b></span><span class="arrow">→</span><span><small>Asked for</small><b>${span(r.newIn, r.newOut)}</b></span></div>
      <p class="rq-note">“${r.note}”</p>
      ${r.reason ? html`<p class="rq-reason">Reason: ${r.reason}</p>` : ''}
      <div class="rq-foot"><small class="muted">Sent ${fmtStamp(r.createdAt)}</small>
        ${r.status === 'pending' ? html`<span class="row tight"><button class="sm" data-act="reqDecline" data-kind="adjust" data-id="${r.id}">Decline</button><button class="sm inv" data-act="reqApprove" data-kind="adjust" data-id="${r.id}">Accept</button></span>` : ''}</div>
    </div>`;
  },
  leaveCard(r){
    return html`<div class="reqcard">
      <div class="rq-head"><b>${empName(r.empId)}</b>${statusTag(r.status)}</div>
      <div class="rq-day">${leaveLabel(r.type)} · ${dayLong(r.start)}${r.end !== r.start ? html` – ${dayLong(r.end)}` : ''} <small class="muted">(${leaveDays(r)} day${leaveDays(r) === 1 ? '' : 's'})</small></div>
      ${r.note ? html`<p class="rq-note">“${r.note}”</p>` : ''}
      ${r.reason ? html`<p class="rq-reason">Reason: ${r.reason}</p>` : ''}
      <div class="rq-foot"><small class="muted">Sent ${fmtStamp(r.createdAt)}</small>
        ${r.status === 'pending' ? html`<span class="row tight"><button class="sm" data-act="reqDecline" data-kind="leave" data-id="${r.id}">Decline</button><button class="sm inv" data-act="reqApprove" data-kind="leave" data-id="${r.id}">Accept</button></span>` : ''}</div>
    </div>`;
  },

  employees(){
    return html`<div class="section portallink"><div><b>My Portal link for staff</b>
        <small class="muted">Send this to employees. They sign in with the Login ID and password set in their details.</small></div>
        <div class="row tight"><code>${portalUrl()}</code><button class="sm inv" data-act="copyPortal">Copy link</button></div></div>
      <div class="row">
        <button class="inv" data-act="addEmp">+ Add employee</button>
        <input type="search" placeholder="Search employees…" value="${ui.empQuery}" data-input="empSearch" style="max-width:320px" aria-label="Search employees">
      </div>
      <div class="tablewrap"><table class="emp-list">
        <thead><tr><th class="l">Name</th><th>Pay</th><th class="l">Status</th></tr></thead>
        <tbody id="empRows">${Views.empRows()}</tbody>
      </table></div>`;
  },
  empRows(){
    const q = ui.empQuery.trim().toLowerCase();
    const soon = new Map(Pay.upcoming(db().employees, Date.now()).map(u => [u.empId + u.kind, u]));
    const list = db().employees.filter(e => !q || e.name.toLowerCase().includes(q) || (e.role || '').toLowerCase().includes(q))
      .sort((a, b) => (a.active === false) - (b.active === false) || a.name.localeCompare(b.name));
    if(!list.length) return html`<tr><td class="l" colspan="3"><span class="muted">${q ? 'No matches.' : 'No employees yet.'}</span></td></tr>`;
    const pay = e => e.payType === 'salary'
      ? (e.weeklySalary == null ? html`<b>not set</b>` : html`Salary ${money(num(e.weeklySalary))}<small>/wk</small>`)
      : e.payType === 'fixed' ? html`Cash ${rateCell(e.rate1)}<small>/h</small>`
      : e.acFixed != null ? html`AC ${money(num(e.acFixed))} + ${rateCell(e.rate2)}<small>/h</small>` : html`AC ${rateCell(e.rate1)} / ${rateCell(e.rate2)}`;
    return html`${list.map(e => html`<tr class="click" data-act="editEmp" data-id="${e.id}" tabindex="0" title="Open ${e.name}">
      <td class="l"><b>${e.name}</b>
        ${soon.get(e.id + 'birthday') ? html` <span class="tag ok" title="Birthday soon">🎂</span>` : ''}
        ${soon.get(e.id + 'anniversary') ? html` <span class="tag ok" title="Work anniversary soon">🎉 ${soon.get(e.id + 'anniversary').years}Y</span>` : ''}</td>
      <td>${pay(e)}</td>
      <td class="l">${e.active === false ? html`<span class="tag">INACTIVE</span>` : html`<span class="tag b">ACTIVE</span>`}</td></tr>`)}`;
  },
  settings(){
    const st = db().settings;
    const opt = (v, cur, label) => html`<option value="${v}" ${cur === v ? 'selected' : ''}>${label}</option>`;
    return html`<form data-submit="settingsSave">
        <div class="section"><h3>General</h3><div class="grid">
          <div><label for="sComp">Business name</label><input id="sComp" name="company" value="${st.company}"></div>
          <div><label for="sCur">Currency symbol</label><input id="sCur" name="currency" value="${st.currency}" maxlength="4"></div>
          <div><label for="sTier">Rate 1 covers first … hours/week</label><input id="sTier" name="tierHours" type="number" step="0.5" min="0" value="${st.tierHours}"></div>
        </div></div>
        <div class="section"><h3>Clock-in locations</h3>
          <p class="muted" style="margin-top:0">Staff can clock in only from these internet (IP) addresses, for example the shop's Wi-Fi. Leave empty to allow anywhere. One per line.</p>
          <label for="sIps">Allowed IP addresses</label>
          <textarea id="sIps" name="kioskIps" rows="3" spellcheck="false" placeholder="e.g. 203.0.113.25">${(st.kioskIps || []).join('\n')}</textarea>
          <div class="row" style="margin-top:10px"><span class="muted" id="myIp">This device: ${Admin.myIp ?? '…'}</span><button type="button" class="sm" data-act="addMyIp">+ Add this device's address</button></div>
        </div>
        <div class="section"><h3>Payments</h3><div class="grid">
          <div><label for="sPayFrom">Overdue counted from (Monday)</label><input id="sPayFrom" name="payTrackFrom" type="date" value="${st.payTrackFrom ?? ''}"></div>
        </div></div>
        <div class="section"><h3>Kiosk & safety</h3><div class="grid">
          <div><label for="sIdle">Kiosk auto-cancel (seconds)</label><input id="sIdle" name="kioskIdleSec" type="number" min="5" step="1" value="${st.kioskIdleSec}"></div>
          <div><label for="sAdm">Admin auto-lock (minutes)</label><input id="sAdm" name="adminTimeoutMin" type="number" min="1" step="1" value="${st.adminTimeoutMin}"></div>
          <div><label for="sMax">Flag open shifts longer than (hours)</label><input id="sMax" name="maxShiftHours" type="number" min="1" step="0.5" value="${st.maxShiftHours}"></div>
        </div></div>
        <div class="row"><button class="inv" type="submit">Save settings</button></div>
      </form>
      <form class="section" data-submit="pinChange" style="margin-top:22px"><h3>Change admin PIN</h3>
        <div class="grid">
          <div><label for="pCur">Current PIN</label><input id="pCur" name="current" type="password" autocomplete="off" required></div>
          <div><label for="pNew">New PIN (4+ characters)</label><input id="pNew" name="next" type="password" autocomplete="off" minlength="4" required></div>
          <div><label for="pRep">Repeat new PIN</label><input id="pRep" name="repeat" type="password" autocomplete="off" minlength="4" required></div>
        </div>
        <button class="inv" type="submit">Update PIN</button>
      </form>
      <details class="section foldbox" ${ui.fold?.links ? 'open' : ''}><summary data-act="foldToggle" data-k="links">Private links</summary>
        <p class="muted" style="margin:0 0 8px">The roster link opens with no PIN; the admin link still asks for the admin PIN. Keep them private. <b>Make new link</b> stops the old one working.</p>
        <div id="linkBox"><span class="muted">Loading…</span></div></details>
      <div class="section"><h3>Backup</h3>
        <div class="row tight"><button data-act="backup">Download backup</button>
          <label class="btn" style="margin:0">Restore from backup<input type="file" accept=".json,application/json" class="sr" data-change="importFile"></label>
          <button data-act="erase">Erase all data</button></div>
      </div>
      <details class="section foldbox" ${ui.fold?.breaks ? 'open' : ''}><summary data-act="foldToggle" data-k="breaks">Break rules <span class="muted">(${st.breakRules.length} rule${st.breakRules.length === 1 ? '' : 's'})</span></summary>
        <form data-submit="breakSave">
          <div id="rules">${st.breakRules.map(ruleRow)}</div>
          <div class="row"><button type="button" class="sm" data-act="addRule">+ Add rule</button></div>
          <label for="sMode">How to deduct the break</label>
          <select id="sMode" name="breakMode" style="max-width:520px">
            ${opt('greater', st.breakMode, 'Whichever is MORE: break by rule or actual break taken')}
            ${opt('policy', st.breakMode, 'Always the break by rule')}
            ${opt('actual', st.breakMode, 'Only the actual break taken (clocked)')}
          </select>
          <div class="row" style="margin-top:12px"><button class="inv" type="submit">Save break rules</button></div>
        </form></details>`;
  }
};

// ---------- Dialogs ----------
const Dialogs = {
  rosterCell(empId, day){
    const e = empById(empId); if(!e) return;
    ui.rosterEdit = { empId, day, entries: (rosterWithDrafts(db()).roster[`${day}|${empId}`] || []).map(({ type, start, end }) => ({ type, start, end })) };
    Modal.open(html`<h2 id="modalTitle">${e.name}</h2><p style="margin-top:0">${fmtDay(new Date(day + 'T00:00'))}</p>
      <div id="rosterEntries">${Views.rosterEntries()}</div>
      <div class="row">${['OFF', 'DELIVERY', 'BAKE', 'BAKERY YC'].map(t => html`<button type="button" class="sm" data-act="rosterPreset" data-k="${t}">${t}</button>`)}</div>
      <form data-submit="rosterAdd">
        <div class="grid one">
          <div><label for="rType">Shift</label><select id="rType" name="type"><option value="CAFE">Cafe</option><option value="BAKERY">Bakery</option><option value="TRAINING">Training</option></select></div>
        </div>
        <div class="grid pair">
          ${timeWithAmPm('rStart', 'start', 'Start', '9.30', 'AM')}
          ${timeWithAmPm('rEnd', 'end', 'Finish', '5', 'PM')}
        </div>
        <div class="row"><button type="submit">+ Add shift</button><button type="button" data-act="rosterClearCell">Clear day</button></div>
      </form>
      <div class="row"><button class="inv" type="button" data-act="rosterSave">Done</button><button type="button" data-act="modalCancel">Cancel</button></div>`);
  },
  adjust(empId){
    const e = empById(empId); if(!e) return;
    const list = db().adj[`${ymd(ui.weekStart)}|${empId}`] || [];
    Modal.open(html`<h2 id="modalTitle">Allowances & deductions</h2>
      <p style="margin-top:0"><b>${e.name}</b> · week ${fmtWeek(ui.weekStart)}</p>
      <div class="tablewrap"><table>
        <thead><tr><th class="l">Type</th><th class="l">Description</th><th>Amount</th><th></th></tr></thead>
        <tbody>${list.length ? list.map(x => html`<tr><td class="l">${x.type === 'allowance' ? '+ Allowance' : '− Deduction'}</td><td class="l">${x.label}</td><td>${money(num(x.amount))}</td>
          <td><button class="sm" data-act="delAdj" data-id="${x.id}" data-emp="${empId}" aria-label="Remove">✕</button></td></tr>`)
          : html`<tr><td class="l" colspan="4"><span class="muted">None this week.</span></td></tr>`}</tbody>
      </table></div>
      <form data-submit="adjAdd" data-id="${empId}">
        <div class="grid">
          <div><label for="aType">Type</label><select id="aType" name="type"><option value="allowance">+ Allowance</option><option value="deduction">− Deduction</option></select></div>
          <div><label for="aLabel">Description</label><input id="aLabel" name="label" placeholder="e.g. Travel, Uniform, Advance"></div>
          <div><label for="aAmt">Amount</label><input id="aAmt" name="amount" type="number" step="0.01" min="0.01" required></div>
        </div>
        <div class="row"><button class="inv" type="submit">Add</button><button type="button" data-act="modalCancel">Done</button></div>
      </form>`);
  },
  // Pick employees whose shifts this week are copied onto next week.
  rosterCopyEmp(){
    const s = db(), wk = ymd(ui.weekStart), days = [0, 1, 2, 3, 4, 5, 6].map(i => ymd(addDays(ui.weekStart, i)));
    const staff = s.employees.filter(e => days.some(d => (s.roster[`${d}|${e.id}`] || []).length)).sort((a, b) => a.name.localeCompare(b.name));
    if(draftKeys().length) return Toast.show('Save or discard your roster changes first', {ms:2500});
    if(!staff.length) return Toast.show('Nobody is rostered this week', {ms:2000});
    Modal.open(html`<form data-submit="rosterCopyEmp" data-week="${wk}"><h2 id="modalTitle">Copy employee to next week</h2>
      <p style="margin-top:0">Copies their shifts from this week onto the week of ${fmtDay(addDays(ui.weekStart, 7))}.</p>
      <div class="checklist">${staff.map(e => html`<label class="check"><input type="checkbox" name="emp" value="${e.id}"> ${e.name}</label>`)}</div>
      <div class="row"><button class="inv" type="submit">Copy</button><button type="button" data-act="modalCancel">Cancel</button></div></form>`);
  },
  empNew(){
    Modal.open(html`<form data-submit="empAdd" data-pay="hourly"><h2 id="modalTitle">Add employee</h2>
      ${empFields({})}
      <div class="row"><button class="inv" type="submit">Add</button><button type="button" class="sm" data-act="suggestPin">Suggest a free code</button><button type="button" data-act="modalCancel">Cancel</button></div>
    </form>`);
    $('#eName')?.focus();
  },
  emp(id){
    const e = empById(id); if(!e) return;
    const paid = Pay.week(db(), startOfWeek(new Date())).find(r => r.e.id === id)?.paid ?? 0;
    Modal.open(html`<form data-submit="empSave" data-id="${id}" data-pay="${e.payType || 'hourly'}"><h2 id="modalTitle">${e.name}</h2>
      <p class="muted" style="margin-top:0">Paid this week <b>${fmtHM(paid)}</b></p>
      ${empFields(e, 'm')}
      <div class="grid one"><div><label for="mAct">Status</label><select id="mAct" name="active"><option value="1">Active</option><option value="0" ${e.active === false ? 'selected' : ''}>Inactive (cannot clock in)</option></select></div></div>
      <h3 style="margin:8px 0">Fixed weekly allowances & deductions</h3>
      <div id="fixedItems">${(e.fixedItems || []).map(f => fixedItemRow(f))}</div>
      <div class="row"><button type="button" class="sm" data-act="addFixedItem">+ Add fixed item</button></div>
      <div class="row"><button class="inv" type="submit">Save</button><button type="button" data-act="modalCancel">Cancel</button>
        <button type="button" data-act="delEmp" data-id="${id}">Delete</button></div>
    </form>`);
  }
};

function validPin(p, exceptId){
  if(!/^\d{4}$/.test(p)) return 'Code must be exactly 4 digits';
  if(db().employees.some(e => e.pin === p && e.id !== exceptId)) return 'That code is already used by another employee';
  return '';
}
const undoToast = msg => Toast.show(msg, { action: { label: 'Undo', act: 'undo' } });

// ---------- Event handlers ----------
const Actions = {
  addFixedItem: () => $('#fixedItems').insertAdjacentHTML('beforeend', fixedItemRow()),
  removeFixedItem: (d, el) => {
    const row = el.closest('.fi'), from = row.querySelector('[name=fiFrom]').value, to = row.querySelector('[name=fiTo]');
    const thisWeek = ymd(startOfWeek(new Date()));
    // Already paid in earlier weeks → end it last week instead of deleting, so past payslips stay the same.
    if(from && from < thisWeek && !to.value){ to.value = ymd(addDays(startOfWeek(new Date()), -7)); el.textContent = 'ended'; }
    else if(!to.value) row.remove();
  },

  rosterCell: d => Dialogs.rosterCell(d.emp, d.day),
  rosterPreset: d => editRosterDraft([...ui.rosterEdit.entries, { type: d.k }]),
  rosterDelEntry: d => editRosterDraft(ui.rosterEdit.entries.filter((_, i) => i !== +d.i)),
  rosterClearCell: () => editRosterDraft([]),
  rosterSave: () => {
    // A time typed but not yet added with "+ Add shift" is saved too.
    const st = $('#rStart')?.value.trim(), en = $('#rEnd')?.value.trim(), entries = [...ui.rosterEdit.entries];
    if(st || en){
      const time = (v, m) => parseShortTime(v, m) ?? parseShortTime(v);
      const start = time(st, ampmOf('start')), end = time(en, ampmOf('end'));
      if(!start || !end) return Toast.show('Enter times like 9.30 or 17:00', {ms:2500});
      entries.push({ type: $('#rType').value, start, end });
    }
    const { empId, day } = ui.rosterEdit, key = `${day}|${empId}`, saved = db().roster[key] || [];
    const same = JSON.stringify(entries.map(({ type, start, end }) => [type, start ?? null, end ?? null])) === JSON.stringify(saved.map(({ type, start, end }) => [type, start ?? null, end ?? null]));
    if(same) delete ui.rosterDraft[key]; else ui.rosterDraft[key] = entries;
    Modal.close(true); Admin.render();
  },
  rosterSaveAll: () => saveRoster(),
  rosterDiscard: () => { ui.rosterDraft = {}; Admin.render(); },
  rosterPdf: () => downloadFile(`/api/admin/export/roster.pdf?${weekParam()}`),
  rosterCopyEmp: () => Dialogs.rosterCopyEmp(),
  rosterCopy: async () => {
    const week = ymd(ui.weekStart);
    const dry = await api.post('/api/admin/roster/copy-week', { week, dryRun: true }).catch(() => ({ repriced: 0 }));
    const extra = dry.repriced ? ` This changes paid times for ${dry.repriced} shift(s) already worked.` : '';
    if(!await Modal.confirm(`Copy this week onto the week of ${fmtDay(addDays(ui.weekStart, 7))}? Filled days there are replaced; empty days here leave them alone.${extra}`, { title: 'Copy roster', ok: 'Copy' })) return;
    const r = await RemoteStore.call('post', '/api/admin/roster/copy-week', { week });
    if(r) undoToast(`${r.copied} days copied`);
  },
  // Full screen for the roster (phones without full screen support, like iPhone, open it in a new tab).
  rosterFull: () => {
    const w = $('#gjWrap');
    if(w?.requestFullscreen && document.fullscreenEnabled) w.requestFullscreen().catch(() => window.open('/roster.html', '_blank', 'noopener'));
    else window.open('/roster.html', '_blank', 'noopener');
  },
  rosterView: async d => { ui.rosterGrid = d.k === 'grid'; if(ui.rosterGrid) await Admin.refresh(); else Admin.render(); },
  rosterSync: async () => {
    const r = await RemoteStore.call('post', '/api/admin/roster/sync', {});
    if(r) Toast.show(r.ok ? (r.filled + r.updated ? `Roster updated: ${r.filled + r.updated} day(s) from the roster app` : 'Roster is up to date') : (r.error || r.skippedReason || 'Sync failed'), { ms: 4000 });
  },
  rosterClear: async () => {
    const week = ymd(ui.weekStart);
    const dry = await api.post('/api/admin/roster/clear-week', { week, dryRun: true }).catch(() => ({ repriced: 0 }));
    const extra = dry.repriced ? ` This changes paid times for ${dry.repriced} shift(s) already worked.` : '';
    if(!await Modal.confirm(`Remove every roster entry in this week?${extra}`, { title: 'Clear week', ok: 'Clear', typed: 'CLEAR' })) return;
    const r = await RemoteStore.call('post', '/api/admin/roster/clear-week', { week });
    if(r) undoToast(`${r.cleared} entries removed`);
  },
  press: d => Kiosk.press(d.k),
  punch: d => Kiosk.punch(d.k),
  kioskCancel: () => Kiosk.reset(true),
  openAdmin: () => Admin.loginModal(),
  openStaff: () => Staff.open(),
  staffLogout: () => Staff.logout(),
  staffTab: d => { Staff.tab = d.k; Staff.render(); window.scrollTo(0, 0); },
  staffWeek: d => Staff.loadWeek(d.k),
  staffRangeTab: () => {
    Staff.mode = 'range';
    if(!Staff.range.from){ const t = ymd(Date.now()); Staff.range = { from: addDaysYmd(t, -13), to: t }; }
    Staff.render();
  },
  staffAdjustDay: d => Staff.adjustModal(d.day, d.shift),
  modalCancel: () => Modal.close(false),
  logout: () => Admin.logout(),
  print: () => window.print(),
  tab: d => {
    const from = ui.tab;
    Modal.close(false); ui.tab = d.k; Admin.render();
    if(d.k === 'dashboard' || (from === 'roster' && !ui.rosterGrid)) Admin.refresh();   // pick up roster page edits
    if(d.k === 'settings') Admin.showMyIp();
  },
  week: d => { ui.weekStart = addDays(ui.weekStart, 7 * +d.k); Admin.render(); },
  weekToday: () => { ui.weekStart = startOfWeek(new Date()); Admin.render(); },
  toggleRow: (d, el) => {
    const open = el.closest('tr').classList.toggle('open');
    el.textContent = open ? 'Hide ▴' : 'Details ▾'; el.setAttribute('aria-expanded', String(open));
  },
  toggleDays: () => { ui.showDays = !ui.showDays; Admin.render(); },
  sort: d => { ui.sort = { k: d.k, dir: ui.sort.k === d.k ? -ui.sort.dir : (d.k === 'name' ? 1 : -1) }; Admin.render(); },
  undo: async () => {
    try{
      const r = await api.post('/api/admin/undo');
      await RemoteStore.refresh(); render();
      Toast.show(r.undone ? `Undone: ${r.undone}` : 'Nothing to undo', {ms:2500});
    }catch(e){ if(e.status !== 401) Toast.show(e.message, {ms:4000}); }
  },
  adjust: d => Dialogs.adjust(d.id),
  delAdj: async d => {
    if(await RemoteStore.call('del', `/api/admin/adjustments/${d.id}`)) Dialogs.adjust(d.emp);
  },
  addMyIp: () => {
    const box = $('#sIps'); if(!box || !Admin.myIp) return;
    const list = box.value.split(/[\s,]+/).filter(Boolean);
    if(!list.includes(Admin.myIp)) box.value = [...list, Admin.myIp].join('\n');
    Toast.show('Added. Press Save settings to keep it.', {ms:2500});
  },
  payOpen: d => {
    ui.payOpen = ui.payOpen === d.id ? null : d.id; Admin.render();
    if(ui.payOpen) $(`.pcard.open`)?.scrollIntoView({ block: 'nearest' });
  },
  payWeekDays: d => {
    const e = empById(d.emp); if(!e) return;
    Modal.open(html`<h2 id="modalTitle">${e.name} · ${fmtWeek(d.week, true)}</h2>${weekHoursHtml(e, d.week)}
      <div class="row" style="margin-top:16px"><button type="button" data-act="modalCancel">Close</button></div>`);
  },
  copyPortal: () => copyText(portalUrl(), 'Link copied'),
  copyPw: d => copyText(empById(d.id)?.portalPassword ?? '', 'Password copied'),
  linkRetry: () => { Admin.links = null; Admin.showLinks(); },
  linkCopy: d => copyText(Admin.links?.[d.k] ?? '', 'Link copied'),
  linkNew: async d => {
    if(Admin.links?.[d.k] && !await Modal.confirm(`Make a new ${d.k} link? The old link stops working straight away.`, { title: 'New link', ok: 'Make new link' })) return;
    try{ Admin.showLinks(await api.post(`/api/admin/links/${d.k}`, {})); Toast.show('New link made: copy it below'); }catch(e){ Toast.show(e.message); }
  },
  linkOff: async d => {
    if(!await Modal.confirm(`Turn off the ${d.k} link? It stops working until you make a new one.`, { title: 'Turn off link', ok: 'Turn off' })) return;
    try{ Admin.showLinks(await api.del(`/api/admin/links/${d.k}`)); Toast.show('Link turned off'); }catch(e){ Toast.show(e.message); }
  },
  copyInvite: d => {
    const e = empById(d.id); if(!e) return;
    copyText(`Hi ${e.name}, see your hours, breaks, pay and payment slips in My Portal:\n${portalUrl()}\nLogin ID: ${e.loginId}\n${e.portalPassword ? `Password: ${e.portalPassword}` : '(Ask your manager for your password.)'}`, 'Message copied');
  },
  slipOpen: d => showSlip(`/api/admin/slips/${encodeURIComponent(d.id)}`, { admin: true }),
  slipCancel: async d => {
    if(!await Modal.confirm(`Cancel payment slip No. ${String(d.id).padStart(5, '0')} (${d.total})? Its payments are removed and those weeks show as unpaid again. You can Undo this.`,
      { title: 'Cancel this payment', ok: 'Cancel payment' })) return;
    const r = await RemoteStore.call('post', `/api/admin/slips/${encodeURIComponent(d.id)}/cancel`, {});
    if(r) undoToast('Payment cancelled');
  },
  staffSlip: d => showSlip(`/api/staff/slips/${encodeURIComponent(d.id)}`),
  slipPrint: () => {
    document.body.classList.add('printslip');
    window.addEventListener('afterprint', () => document.body.classList.remove('printslip'), { once: true });
    window.print();
  },
  payTickAll: (d, el) => {
    const boxes = $$('input[name="part"]', el.closest('form')), all = boxes.every(b => b.checked);
    boxes.forEach(b => { b.checked = !all; });
  },
  reqKind: d => { ui.reqKind = d.k; Admin.render(); },
  reqFilter: d => { ui.reqFilter = d.k; Admin.render(); },
  reqApprove: async d => {
    const r = await RemoteStore.call('post', `/api/admin/${d.kind === 'leave' ? 'leave' : 'adjust'}-requests/${d.id}/approve`, {});
    if(r) undoToast(d.kind === 'leave' ? 'Leave accepted' : 'Adjustment accepted: timesheet updated');
  },
  reqDecline: d => Modal.open(html`<form data-submit="reqDeclineOk" data-kind="${d.kind}" data-id="${d.id}"><h2 id="modalTitle">Decline request</h2>
    <label for="rqReason">Reason (optional, the employee sees it)</label><input id="rqReason" name="reason" maxlength="200" autocomplete="off" autofocus>
    <div class="row" style="margin-top:18px"><button class="inv" type="submit">Decline</button><button type="button" data-act="modalCancel">Cancel</button></div></form>`),
  payMark: async d => {
    const paid = d.k === '1', name = d.method === 'bank' ? 'AC Pay' : 'C Pay';
    const r = await RemoteStore.call('post', '/api/admin/payments/mark', { empId: d.emp, week: d.week, method: d.method, paid });
    if(r?.changed) undoToast(`${name} ${paid ? 'paid' : 'set unpaid'}`);
    if(paid && r?.slipId) showSlip(`/api/admin/slips/${r.slipId}`, { admin: true });
  },
  payslip: d => downloadFile(`/api/admin/export/payslips.pdf?${weekParam()}&emp=${encodeURIComponent(d.id)}`),
  payslipsAll: () => downloadFile(`/api/admin/export/payslips.pdf?${weekParam()}&emp=all`),
  exportXlsx: () => downloadFile(`/api/admin/export/payroll.xlsx?${weekParam()}`),
  exportPdf: () => downloadFile(`/api/admin/export/payroll.pdf?${weekParam()}`),
  backup: () => downloadFile('/api/admin/backup'),
  onClockOpen: d => {
    const s = db(), sh = s.shifts.find(x => x.id === d.id); if(!sh) return;
    const now = Date.now(), b = openBreak(sh), c = Pay.shift(sh, s.settings, now);
    const row = (k, v) => html`<div><dt>${k}</dt><dd>${v}</dd></div>`;
    Modal.open(html`<h2 id="modalTitle">${empName(sh.empId)}</h2>
      <dl class="details">
        ${row('Status', b ? html`<span class="tag">ON BREAK</span> since ${fmtTime(b.start)}` : html`<span class="tag b">WORKING</span>`)}
        ${row('Clocked in', html`${fmtTime(sh.in)}${ymd(sh.in) !== ymd(now) ? html` <small>${fmtDay(sh.in)}</small>` : ''}`)}
        ${row('Time since clock-in', html`<span data-elapsed="${sh.in}"></span>`)}
        ${row('Breaks', sh.breaks.length ? sh.breaks.map(x => `${fmtTime(x.start)}–${x.end ? fmtTime(x.end) : 'now'}`).join(', ') : 'none yet')}
        ${row('Break taken', fmtMin(c.actual))}
        ${row('Hours so far', fmtHM(c.paid))}
      </dl>
      <div class="row" style="margin-top:16px"><button class="danger" data-act="forceOut" data-id="${sh.id}">Clock out now</button><button type="button" data-act="modalCancel">Close</button></div>`);
  },
  forceOut: async d => {
    const sh = db().shifts.find(x => x.id === d.id); if(!sh) return;
    const name = empName(sh.empId);
    if(!await Modal.confirm(`Clock ${name} out now? Any open break will be ended.`, { title: 'Force clock-out', ok: 'Clock out' })) return;
    if(await RemoteStore.call('post', `/api/admin/shifts/${d.id}/clock-out`)) undoToast(`${name} clocked out`);
  },
  // Settings boxes that open on a click (Private links, Break rules): remember which are open across screen refreshes.
  foldToggle: (d, el) => { ui.fold = { ...ui.fold, [d.k]: !el.parentElement.open }; },
  addRule: () => $('#rules').insertAdjacentHTML('beforeend', ruleRow({ h: '', m: '' })),
  removeRow: (d, el) => el.closest('.dyn').remove(),
  editEmp: d => Dialogs.emp(d.id),
  addEmp: () => Dialogs.empNew(),
  delEmp: async d => {
    const name = empName(d.id), s = db();
    const nShifts = s.shifts.filter(x => x.empId === d.id).length, nPay = (s.payments || []).filter(x => x.empId === d.id).length;
    const nRoster = Object.keys(s.roster || {}).filter(k => k.slice(11) === d.id).length;
    const what = [nShifts && `${nShifts} shift(s)`, nPay && `${nPay} payment(s)`, nRoster && `${nRoster} roster day(s)`].filter(Boolean).join(', ');
    const msg = what ? `Delete ${name} and their ${what}? Their hours and roster will no longer show anywhere. To keep them, set Status to Inactive in Edit instead. (You can Undo straight after.)` : `Delete ${name}?`;
    if(!await Modal.confirm(msg, { title: 'Delete employee', ok: 'Delete', typed: what ? 'DELETE' : null })) return;
    if(await RemoteStore.call('del', `/api/admin/employees/${d.id}`)) undoToast(`${name} deleted`);
  },
  suggestPin: () => {
    const used = new Set(db().employees.map(e => e.pin));
    if(used.size >= 10000) return Toast.show('No free codes left');
    let p; do p = String(crypto.getRandomValues(new Uint32Array(1))[0] % 10000).padStart(4, '0'); while(used.has(p));
    $('#ePin').value = p;
  },
  // Quick CSV exports built in the browser from the same numbers; Excel/PDF come from the server.
  exportReport: () => {
    const rows = Pay.week(db(), ui.weekStart), tier = num(db().settings.tierHours);
    const out = [['Employee', ...DAYS.map(d => d + ' paid hrs'), 'Worked hrs', 'Break deducted hrs', 'Paid hrs',
      `Hrs first ${tier}`, 'Rate 1', `Hrs after ${tier}`, 'Rate 2', 'Salary', 'Allowances', 'Deductions', 'Net pay']];
    for(const r of rows) out.push([r.e.name, ...r.days.map(d => d.toFixed(2)), r.total.toFixed(2), (r.ded / 60).toFixed(2), r.paid.toFixed(2),
      r.h1.toFixed(2), r.r1.toFixed(2), r.h2.toFixed(2), r.r2.toFixed(2), r.salary == null ? '' : r.salary.toFixed(2), r.allow.toFixed(2), r.deduct.toFixed(2), r.net.toFixed(2)]);
    download(`payroll_${ymd(ui.weekStart)}.csv`, csvBuild(out), 'text/csv');
  },
  exportShifts: () => {
    const a = +ui.weekStart, b = +addDays(ui.weekStart, 7), calc = Pay.calcAll(db(), Date.now(), { from: a, to: b });
    const out = [['Employee', 'Date', 'In', 'Out', 'Paid in', 'Paid out', 'Late min', 'Worked hrs', 'Break taken min', 'Break by rule min', 'Deducted min', 'Paid hrs']];
    for(const sh of db().shifts.filter(x => x.in >= a && x.in < b).sort((x, y) => x.in - y.in)){
      const c = calc.get(sh.id);
      out.push([empName(sh.empId), ymd(sh.in), fmtTime(sh.in), sh.out ? fmtTime(sh.out) : 'OPEN', fmtTime(c.paidIn), sh.out ? fmtTime(c.paidOut) : 'OPEN', c.lateMin,
        c.total.toFixed(2), c.actual, c.policy, c.ded, c.paid.toFixed(2)]);
    }
    download(`shifts_${ymd(ui.weekStart)}.csv`, csvBuild(out), 'text/csv');
  },
  erase: async () => {
    if(!await Modal.confirm('Erase ALL employees, shifts, adjustments, audit log and settings from the database? This cannot be undone.', { title: 'Erase all data', ok: 'Erase everything', typed: 'ERASE' })) return;
    if(await RemoteStore.call('post', '/api/admin/erase', { confirm: 'ERASE' })) Toast.show('All data erased. Admin PIN reset to 0000.', {ms:5000});
  }
};

const Changes = {
  payType: el => { el.closest('form').dataset.pay = el.value; },

  weekPick: el => { if(el.value){ ui.weekStart = startOfWeek(new Date(el.value + 'T00:00')); Admin.render(); } },
  staffWeekPick: el => { if(el.value) Staff.loadWeek(el.value); },
  staffAdjDay: el => { if(el.value) Staff.adjDay(el.value); },
  staffWeekPick: el => { if(el.value) Staff.loadWeek(el.value); },
  staffAdjShift: el => Staff.adjShift(el.value),
  importFile: el => {
    const file = el.files[0]; if(!file) return;
    const fr = new FileReader();
    fr.onload = async () => {
      let d;
      try{ d = JSON.parse(fr.result); }catch{ d = null; }
      if(!d || !Array.isArray(d.employees) || !Array.isArray(d.shifts)) return Toast.show('That file is not a valid backup', {ms:2500});
      if(!await Modal.confirm(`Replace ALL data in the database with this backup (${d.employees.length} employees, ${d.shifts.length} shifts)? The admin PIN will become the one stored in the backup.`, { title: 'Restore backup', ok: 'Restore' })) return;
      const r = await RemoteStore.call('post', '/api/admin/import', d);
      if(r) Toast.show(`Backup restored: ${r.employees} employees, ${r.shifts} shifts`, {ms:3000});
    };
    fr.readAsText(file);
    el.value = "";   // allow picking the same file again
  }
};

const Inputs = {
  paySearch: el => { ui.payQuery = el.value; const box = $('#payList'); if(box) box.innerHTML = Views.payList(); },
  empSearch: el => { ui.empQuery = el.value; $('#empRows').innerHTML = Views.empRows(); },
};

const Forms = {
  rosterAdd: async fd => {
    const time = (v, m) => parseShortTime(v, m) ?? parseShortTime(v);
    const start = time(fd.get('start'), fd.get('startM')), end = time(fd.get('end'), fd.get('endM'));
    if(!start || !end) return Toast.show('Enter times like 9.30 or 17:00', {ms:2500});
    editRosterDraft([...ui.rosterEdit.entries, { type: fd.get('type'), start, end }]);
    $('#rStart').value = ''; $('#rEnd').value = '';
  },


  staffRange: async fd => {
    const from = String(fd.get('from') || ''), to = String(fd.get('to') || '');
    if(!from || !to) return Toast.show('Choose both dates', {ms:2200});
    if(to < from) return Toast.show('The end date must be on or after the start date', {ms:2500});
    await Staff.loadRange(from, to);
  },
  payTicked: async (fd, form) => {
    const items = fd.getAll('part').map(v => { const [week, method] = String(v).split('|'); return { week, method }; });
    if(!items.length) return Toast.show('Tick at least one week', {ms:2200});
    const r = await RemoteStore.call('post', '/api/admin/payments/mark-many', { empId: form.dataset.emp, items, paidOn: fd.get('paidOn') || ymd(Date.now()) });
    if(r?.changed) undoToast(`${r.changed} marked paid · slip saved`);
    if(r?.slipId) showSlip(`/api/admin/slips/${r.slipId}`, { admin: true });
  },
  payRecord: async (fd, form) => {
    const body = { empId: form.dataset.emp, amount: fd.get('amount'), paidOn: fd.get('paidOn'), method: fd.get('method'), week: fd.get('week'), note: String(fd.get('note') ?? '').trim() };
    const r = await RemoteStore.call('post', '/api/admin/payments', body);
    if(r){ undoToast('Payment recorded · slip saved'); if(r.slipId) showSlip(`/api/admin/slips/${r.slipId}`, { admin: true }); }
  },
  reqDeclineOk: async (fd, form) => {
    const { kind, id } = form.dataset;
    Modal.close(true);
    const r = await RemoteStore.call('post', `/api/admin/${kind === 'leave' ? 'leave' : 'adjust'}-requests/${id}/decline`, { reason: String(fd.get('reason') ?? '').trim() });
    if(r) undoToast('Request declined');
  },
  confirmOk: fd => {
    if(Modal.typed && fd.get('typed') !== Modal.typed) return Toast.show(`Type ${Modal.typed} exactly to confirm`, {ms:2200});
    Modal.close(true);
  },
  staffLogin: async fd => {
    const msg = $('#staffMsg');
    try{ await api.post('/api/staff/login', { loginId: String(fd.get('loginId') ?? '').trim(), password: String(fd.get('password') ?? ''), remember: fd.get('remember') === '1' }); }
    catch(e){
      msg.textContent = e.status === 429 ? `Too many attempts — try again in ${e.data.retryAfter ?? 60}s`
        : e.status === 401 ? `Wrong login ID or password (${e.data.remaining} tries left)` : e.message;
      $('#slPw').value = ''; $('#slPw').focus();
      return;
    }
    Kiosk.reset(false);
    await Staff.open();
  },
  staffAdjustSend: async fd => {
    const body = { day: fd.get('day'), shiftId: fd.get('shiftId') || null, newIn: fd.get('newIn'), newOut: fd.get('newOut'), note: String(fd.get('note') ?? '').trim() };
    try{ await api.post('/api/staff/adjust-requests', body); }
    catch(e){ if(e.status === 401) return Staff.signedOut(); return Toast.show(e.message, {ms:3500}); }
    Modal.close(true); Toast.show('Request sent. Your manager will check it.', {ms:3000});
    Staff.reloadRequests();
  },
  staffLeave: async (fd, form) => {
    const body = { type: fd.get('type'), start: fd.get('start'), end: fd.get('end'), note: String(fd.get('note') ?? '').trim() };
    try{ await api.post('/api/staff/leave-requests', body); }
    catch(e){ if(e.status === 401) return Staff.signedOut(); return Toast.show(e.message, {ms:3500}); }
    form.reset(); Toast.show('Leave request sent', {ms:2500});
    Staff.reloadRequests();
  },
  adminLogin: async fd => {
    const msg = $('#loginMsg');
    if(Date.now() < Admin.lockUntil) return;
    try{
      await api.post('/api/auth/login', { pin: String(fd.get('pin') ?? '') });
    }catch(e){
      if(e.status === 429){
        Admin.lockUntil = Date.now() + (e.data.retryAfter ?? 60) * 1000;
        msg.innerHTML = html`Locked — try again in <span data-countdown="${Admin.lockUntil}"></span>s`;
      } else msg.textContent = e.status === 401 ? `Wrong PIN (${e.data.remaining} tries left)` : e.message;
      const i = $('#apin'); i.value = ''; i.classList.remove('shake'); void i.offsetWidth; i.classList.add('shake'); i.focus();
      return;
    }
    await Admin.enter();
  },
  adjAdd: async (fd, form) => {
    const empId = form.dataset.id, amount = num(fd.get('amount'));
    if(amount <= 0) return Toast.show('Enter an amount', {ms:1800});
    const body = { week: ymd(ui.weekStart), empId, type: fd.get('type'), label: String(fd.get('label')).trim(), amount };
    if(await RemoteStore.call('post', '/api/admin/adjustments', body)) Dialogs.adjust(empId);
  },
  rosterCopyEmp: async (fd, form) => {
    const empIds = fd.getAll('emp');
    if(!empIds.length) return Toast.show('Tick at least one employee', {ms:2000});
    const r = await RemoteStore.call('post', '/api/admin/roster/copy-week', { week: form.dataset.week, empIds });
    if(r){ Modal.close(true); undoToast(`${empIds.length} employee${empIds.length === 1 ? '' : 's'} copied to next week`); }
  },
  empAdd: async (fd, form) => {
    const body = empBody(fd), err = body.name ? validPin(body.pin) : 'Enter a name';
    if(err) return Toast.show(err, {ms:2200});
    if(await RemoteStore.call('post', '/api/admin/employees', { ...body, active: true })){
      Modal.close(true);
      Toast.show(`${body.name} added`, {ms:1500});
    }
  },
  empSave: async (fd, form) => {
    const id = form.dataset.id, body = empBody(fd), err = body.name ? validPin(body.pin, id) : 'Enter a name';
    if(err) return Toast.show(err, {ms:2200});
    // PUT replaces the record, so the form always sends every field.
    if(await RemoteStore.call('put', `/api/admin/employees/${id}`, { ...body, active: fd.get('active') === '1', fixedItems: fixedItemsFrom(fd) })) Modal.close(true);
  },
  settingsSave: async fd => {
    const body = { company: fd.get('company'), currency: fd.get('currency'), tierHours: fd.get('tierHours'),
      kioskIdleSec: fd.get('kioskIdleSec'), adminTimeoutMin: fd.get('adminTimeoutMin'), maxShiftHours: fd.get('maxShiftHours'),
      payTrackFrom: fd.get('payTrackFrom') || null, kioskIps: String(fd.get('kioskIps') ?? '').split(/[\s,]+/).filter(Boolean) };
    if(await RemoteStore.call('put', '/api/admin/settings', body)) Toast.show('Settings saved', { ms: 1500, action: { label: 'Undo', act: 'undo' } });
  },
  // Break rules have their own box at the end of Settings (opens on click) and their own Save.
  breakSave: async fd => {
    const rm = fd.getAll('rm');
    const breakRules = fd.getAll('rh').map((h, i) => ({ h: num(h), m: num(rm[i]) }));
    if(await RemoteStore.call('put', '/api/admin/settings', { breakMode: fd.get('breakMode'), breakRules }))
      Toast.show('Break rules saved', { ms: 1500, action: { label: 'Undo', act: 'undo' } });
  },
  pinChange: async (fd, form) => {
    if(fd.get('next') !== fd.get('repeat')) return Toast.show('New PINs do not match', {ms:2200});
    if(await RemoteStore.call('post', '/api/auth/pin', { current: fd.get('current'), next: fd.get('next') })){
      form.reset(); Toast.show('Admin PIN updated', {ms:2000});
    }
  }
};

function bindEvents(){
  document.addEventListener('click', ev => {
    const el = ev.target.closest('[data-act]');
    if(!el || el.disabled) return;
    Actions[el.dataset.act]?.(el.dataset, el, ev);
  });
  document.addEventListener('submit', async ev => {
    const fn = Forms[ev.target.dataset.submit]; if(!fn) return;
    ev.preventDefault();
    // Disable the form's buttons while the request is in flight to avoid double submits.
    const buttons = $$('button', ev.target).filter(b => !b.disabled);
    buttons.forEach(b => b.disabled = true);
    try{ await fn(new FormData(ev.target), ev.target); }
    finally{ buttons.forEach(b => { if(b.isConnected) b.disabled = false; }); }
  });
  document.addEventListener('change', ev => { const el = ev.target.closest('[data-change]'); if(el) Changes[el.dataset.change]?.(el); });
  document.addEventListener('input', ev => { const el = ev.target.closest('[data-input]'); if(el) Inputs[el.dataset.input]?.(el); });
  $('#modal').addEventListener('mousedown', ev => { if(ev.target === ev.currentTarget) Modal.close(false); });

  document.addEventListener('keydown', ev => {
    if(Modal.isOpen()) return Modal.onKey(ev);
    if(ev.key === 'Enter' && ev.target.matches?.('tr.click,tr.tapday')) return ev.target.click();
    if(ui.view !== 'kiosk' || ev.target.matches('input,select,textarea')) return;
    if(/^[0-9]$/.test(ev.key)) Kiosk.press(ev.key);
    else if(ev.key === 'Backspace') Kiosk.press('<');
    else if(ev.key === 'Escape') Kiosk.current ? Kiosk.reset(true) : Kiosk.press('C');
    else if(ev.key === 'Enter' && Kiosk.current && ev.target.tagName !== 'BUTTON'){ ev.preventDefault(); $('[data-primary]')?.click(); }
  });
  ['pointerdown', 'keydown'].forEach(t => document.addEventListener(t, () => { if(ui.view === 'admin') Admin.lastActive = Date.now(); }, true));

  // Pick up changes made elsewhere (kiosk punches, other admins) when the window regains focus.
  const onFocus = async () => {
    if(document.visibilityState !== 'visible') return;
    if(ui.view === 'admin') return Admin.refresh();
    if(ui.view !== 'staff') return Kiosk.loadInfo();
    if(Modal.isOpen()) return;
    if(await Staff.load()) Staff.render(); else Staff.signedOut();
  };
  document.addEventListener('visibilitychange', onFocus);
  window.addEventListener('focus', onFocus);
  window.matchMedia?.('(prefers-color-scheme: dark)').addEventListener?.('change', applyTheme);
  window.addEventListener('resize', fitRosterFrame);
  // Working inside the roster frame counts as being active (the admin lock watches this page only).
  window.addEventListener('message', e => { if(e.origin === location.origin && e.data?.tc === 'active' && ui.view === 'admin') Admin.lastActive = Date.now(); });
  api.onUnauthorized = () => { if(ui.view === 'admin') Admin.logout('Admin session expired', { sessionGone: true }); };
}

async function boot(){
  bindEvents();
  const where = location.pathname;
  const adminPage = where === '/admin' || where.startsWith('/a/') || location.hash === '#admin';
  if(adminPage) ui.view = 'gate';    // never show the clock behind the admin PIN screen
  await Kiosk.loadInfo();
  render();
  // /me (or old #me bookmarks): My Portal. /admin, the private admin link /a/<token> (or old #admin): the admin.
  if(where === '/me' || location.hash === '#me') Staff.open();
  else if(adminPage){ if(location.hash) history.replaceState(null, '', where); Admin.open(); }
  setInterval(() => {
    const now = Date.now();
    if(ui.view === 'kiosk') Kiosk.tick(now); else if(ui.view === 'admin') Admin.tick(now);
    tickLive(now);
  }, 1000);
  setInterval(() => { if(ui.view === 'kiosk') Kiosk.loadInfo(); }, 10000);
}
boot();
