/*
  Architecture
  - Server (Express + SQLite) is the source of truth; this file only renders and calls /api.
  - RemoteStore: cached /api/admin/state for the admin views; Kiosk only talks to /api/kiosk.
  - Pay / format helpers are the same modules the server uses (/shared/*.js), so numbers always match.
  - Views: render functions returning auto-escaped `html` templates.
  - Actions / Forms / Changes / Inputs: one delegated listener per event type (data-act, data-submit, …).
*/
import { H, MIN, DAYS, pad, num, clamp, trunc, ymd, toLocalInput, fromLocalInput, fmtTime, fmtDay, fmtStamp,
  fmtHM, fmtMin, fmtElapsed, money as fmtMoney, startOfWeek, addDays, addDaysYmd, csvBuild, parseShortTime, rosterLabel } from '/shared/format.js';
import * as Pay from '/shared/pay.js';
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
const ui = { rosterDraft: {}, view: 'kiosk', tab: 'dashboard', weekStart: startOfWeek(new Date()), shiftFilter: '', empQuery: '', auditQuery: '', auditRows: [], sort: { k: 'name', dir: 1 } };

function applyTheme(){ document.documentElement.dataset.theme = 'light'; }   // one light theme everywhere
function render(){ applyTheme(); ui.view === 'kiosk' ? Kiosk.render() : ui.view === 'staff' ? Staff.render() : Admin.render(); }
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
        <div class="row tight"><button class="sm" data-act="openStaff">My pay</button><button class="sm" data-act="openAdmin">Admin</button></div></header>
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
    $('#onnow').textContent = !info ? 'Connecting…' : info.hasEmployees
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

// ---------- Staff app (own shifts and payments, read only) ----------
// Opened with "My pay" on the clock screen; the address ends in #me so a phone bookmark opens it straight away.
const Staff = {
  data: null, week: null,
  loginModal(msg = ''){
    Modal.open(html`<form data-submit="staffLogin"><h2 id="modalTitle">My pay</h2>
      <label for="slId">Login ID</label><input id="slId" name="loginId" autocomplete="username" autocapitalize="none" spellcheck="false" autofocus required>
      <label for="slPw" style="margin-top:12px">Password</label><input id="slPw" name="password" type="password" autocomplete="current-password" required>
      <label class="check" style="margin-top:12px"><input type="checkbox" name="remember" value="1"> Keep me signed in on this phone</label>
      <p class="muted" id="staffMsg" aria-live="polite">${msg}</p>
      <div class="row"><button class="inv" type="submit">Sign in</button><button type="button" data-act="modalCancel">Cancel</button></div></form>`);
  },
  // Loads /api/staff/me; false when signed out.
  async load(){
    try{ Staff.data = await api.get('/api/staff/me'); }
    catch(e){ if(e.status === 401){ Staff.data = null; return false; } Toast.show(e.message, {ms:3000}); }
    if(!Staff.data.weeks.some(w => w.week === Staff.week)) Staff.week = Staff.data.weeks[0]?.week ?? null;
    return true;
  },
  async open(){
    if(!await Staff.load()) return Staff.loginModal();
    ui.view = 'staff'; if(location.hash !== '#me') history.replaceState(null, '', '#me');
    Modal.close(true); render();
  },
  async logout(){
    await api.post('/api/staff/logout').catch(() => {});
    Staff.data = null; ui.view = 'kiosk'; history.replaceState(null, '', location.pathname);
    await Kiosk.loadInfo(); render();
  },
  status(due, given, left, w){
    if(!(due > 0) && !(given > 0)) return html`<span class="muted">–</span>`;
    if(left <= 0) return html`<span class="tag ok">PAID</span>`;
    if(given > 0) return html`<span class="tag brk">PART PAID · ${money(left)} left</span>`;
    return w.ended && w.tracked ? html`<span class="tag late">OVERDUE</span>` : html`<span class="tag">NOT PAID YET</span>`;
  },
  render(){
    const d = Staff.data; if(!d) return;
    const cur = (code) => fmtMoney(code, d.currency);
    const w = d.weeks.find(x => x.week === Staff.week);
    app.className = 'staff'; delete app.dataset.tab;
    app.innerHTML = html`
      <header class="bar"><div class="brand">${d.company}<span class="hide-sm"> · My pay</span></div>
        <button class="sm" data-act="staffLogout">Sign out</button></header>
      <main class="wrap staffwrap">
        <h2 class="title">${d.employee.name}</h2>
        ${d.overdue > 0 ? html`<div class="paycard overdue"><b>Overdue: ${cur(d.overdue)}</b><br><small>Pay still owed for weeks that have finished.</small></div>` : ''}
        ${d.weeks.length ? html`<label for="stWeek">Week</label>
          <select id="stWeek" data-change="staffWeek">${d.weeks.map(x => html`<option value="${x.week}" ${x.week === Staff.week ? 'selected' : ''}>Week of ${fmtDay(new Date(x.week + 'T00:00'))}${x.tracked && x.ended && x.left > 0 ? ' · overdue' : ''}</option>`)}</select>` : html`<p class="muted">No shifts yet.</p>`}
        ${w ? html`
          <div class="paycard">
            <p style="margin-top:0">Paid hours <b>${fmtHM(w.paidHours)}</b> · total pay <b>${cur(w.net)}</b></p>
            ${w.tracked ? html`
              <div class="paypart"><span class="pname">AC Pay</span><b class="pamt">${cur(w.ac)}</b>${Staff.status(w.ac, w.acPaid, w.acLeft, w)}</div>
              <div class="paypart"><span class="pname">C Pay</span><b class="pamt">${cur(w.c)}</b>${Staff.status(w.c, w.cPaid, w.cLeft, w)}</div>`
            : html`<p class="muted" style="margin:0">Payments were not tracked for this week.</p>`}
          </div>
          <div class="tablewrap"><table class="stack">
            <thead><tr><th class="l">Day</th><th>Paid times</th><th>Break</th><th>Paid</th></tr></thead>
            <tbody>${w.shifts.length ? w.shifts.map(sh => html`<tr>
              <td class="l head">${fmtDay(sh.in)}</td>
              <td data-label="Paid times">${fmtTime(sh.paidIn)}–${sh.out ? fmtTime(sh.paidOut) : 'on shift'}</td>
              <td data-label="Break">${fmtMin(sh.ded)}</td><td data-label="Paid"><b>${fmtHM(sh.paid)}</b></td></tr>`)
              : html`<tr><td class="l" colspan="4"><span class="muted">No shifts this week.</span></td></tr>`}</tbody>
          </table></div>` : ''}
      </main>`;
  }
};

// ---------- Admin ----------
const Admin = {
  lastActive: 0, refreshedAt: 0, lockUntil: 0,
  tabs: [['dashboard','Dashboard'],['roster','Roster'],['report','Weekly Report'],['shifts','Adjustment'],['employees','Employees'],['payments','Payments'],['audit','Audit Log'],['settings','Settings']],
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
    ui.view = 'kiosk';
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
  render(){
    if(!db()) return;
    const s = db(), undoLabel = RemoteStore.undoLabel;
    app.className = 'admin'; app.dataset.tab = ui.tab;   // per-tab colour accent
    app.innerHTML = html`
      <header class="bar noprint"><div class="brand">${s.settings.company}<span class="hide-sm"> · Admin</span></div>
        <div class="row tight">
          ${undoLabel ? html`<button class="sm" data-act="undo" title="Undo: ${undoLabel}" aria-label="Undo ${undoLabel}">↶<span class="hide-sm"> Undo ${trunc(undoLabel, 18)}</span></button>` : ''}
          <button class="sm inv" data-act="logout">Lock<span class="hide-sm"> · Back to clock</span></button>
        </div></header>
      <nav class="tabs noprint" role="tablist">${Admin.tabs.map(([k, l]) => html`<button role="tab" aria-selected="${ui.tab === k}" class="${ui.tab === k ? 'on' : ''}" style="--tab:var(--c-${k});--tab-soft:var(--c-${k}-soft)" data-act="tab" data-k="${k}">${l}</button>`)}</nav>
      <main class="wrap">${Views[ui.tab]()}</main>`;
    tickLive();
  },
  async loadAudit(){
    try{ ui.auditRows = await api.get(`/api/admin/audit?limit=300&q=${encodeURIComponent(ui.auditQuery.trim())}`); }catch{ ui.auditRows = []; }
    const body = $('#auditRows'); if(body) body.innerHTML = Views.auditRows();
  }
};

// ---------- Views ----------
const kpi = (k, v, cls = '') => html`<div class="kpi ${cls}"><div class="v">${v}</div><div class="k">${k}</div></div>`;
const rateCell = v => v === '' || v == null ? html`<b>not set</b>` : money(num(v));
function weekNav(){
  const end = addDays(ui.weekStart, 6);
  return html`<div class="row weeknav noprint">
    <button class="sm" data-act="week" data-k="-1">◀ Prev</button>
    <b>${fmtDay(ui.weekStart)} – ${fmtDay(end)} ${end.getFullYear()}</b>
    <button class="sm" data-act="week" data-k="1">Next ▶</button>
    <button class="sm" data-act="weekToday">This week</button>
    <input type="date" style="width:auto" value="${ymd(ui.weekStart)}" data-change="weekPick" aria-label="Jump to week">
  </div>`;
}
function breakRow(b){
  return html`<div class="grid dyn">
    <div><label>Break start</label><input type="datetime-local" name="bs" value="${toLocalInput(b?.start)}"></div>
    <div><label>Break end</label><input type="datetime-local" name="be" value="${toLocalInput(b?.end)}"></div>
    <button type="button" class="sm" data-act="removeRow" aria-label="Remove break">✕</button></div>`;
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
      <option value="hourly">Hourly (two rates)</option><option value="fixed" ${e.payType === 'fixed' ? 'selected' : ''}>Fixed rate (same for all hours)</option><option value="salary" ${e.payType === 'salary' ? 'selected' : ''}>Fixed weekly salary</option></select></div>
    <div class="pay-hourly pay-fixed"><label for="${p}R1"><span class="pay-hourly">Rate first ${tier}h</span><span class="pay-fixed">Rate, all hours</span> (${st.currency}/h)</label><input id="${p}R1" name="rate1" type="number" step="0.01" min="0" value="${v(e.rate1)}"></div>
    <div class="pay-hourly"><label for="${p}R2">Rate after ${tier}h (${st.currency}/h)</label><input id="${p}R2" name="rate2" type="number" step="0.01" min="0" value="${v(e.rate2)}"></div>
    <div class="pay-salary"><label for="${p}Sal">Weekly salary (${st.currency})</label><input id="${p}Sal" name="weeklySalary" type="number" step="0.01" min="0" value="${v(e.weeklySalary)}"></div>
    <div><label for="${p}Mail">Email</label><input id="${p}Mail" name="email" type="email" value="${v(e.email)}" autocomplete="off"></div>
    <div><label for="${p}Phone">Phone</label><input id="${p}Phone" name="phone" type="tel" value="${v(e.phone)}" autocomplete="off"></div>
    <div><label for="${p}Bday">Birthday</label><input id="${p}Bday" name="birthday" type="date" value="${v(e.birthday)}"></div>
    <div><label for="${p}Start">Start date</label><input id="${p}Start" name="startDate" type="date" value="${v(e.startDate)}"></div>
  </div>
  <h3 style="margin:8px 0">Staff app login</h3>
  <p class="muted" style="margin-top:0">With a login ID and password they can see their own shifts and payments on their phone (tap <b>My pay</b> on the clock screen).</p>
  <div class="grid">
    <div><label for="${p}Login">Login ID</label><input id="${p}Login" name="loginId" value="${v(e.loginId)}" autocomplete="off" autocapitalize="none" spellcheck="false" placeholder="e.g. ann"></div>
    <div><label for="${p}Pw">${e.hasPassword ? 'New password' : 'Password'}</label><input id="${p}Pw" name="password" type="password" autocomplete="new-password" minlength="6"
      placeholder="${e.hasPassword ? 'leave blank to keep' : 'at least 6 characters'}"></div>
  </div>`;
}
const empBody = fd => {
  const payType = ['salary', 'fixed'].includes(fd.get('payType')) ? fd.get('payType') : 'hourly';
  return { name: String(fd.get('name')).trim(), pin: String(fd.get('pin')).trim(), payType,
    rate1: fd.get('rate1'), rate2: payType === 'fixed' ? fd.get('rate1') : fd.get('rate2'), weeklySalary: payType === 'salary' ? fd.get('weeklySalary') : null,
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

const clock12 = ts => { const d = new Date(ts); return `${d.getHours()}:${pad(d.getMinutes())}`; };
// "9:15–17:00 LATE 8m" style summary of how a shift was paid against the roster.
function paidTimes(sh, c){
  if(!c) return '';
  if(!c.roster) return html`${fmtTime(c.paidIn)}–${sh.out ? fmtTime(c.paidOut) : '…'} ${db().settings.roundFrom && ymd(sh.in) >= db().settings.roundFrom ? html`<span class="tag">UNROSTERED</span>` : ''}`;
  return html`${fmtTime(c.paidIn)}–${sh.out ? fmtTime(c.paidOut) : '…'}
    ${c.lateMin > num(db().settings.roundGraceMin) ? html`<span class="tag late">LATE ${c.lateMin}m</span>` : ''}
    ${c.overMin ? html`<span class="tag brk" title="Overtime (paid)">OT ${c.overMin}m</span>` : ''}
    ${c.earlyMin ? html`<span class="tag brk">EARLY ${c.earlyMin}m</span>` : ''}`;
}

// One part of a pay week (AC Pay = bank, C Pay = cash) with its Paid / Unpaid switch.
function payPart(w, method){
  const ac = method === 'bank', due = ac ? w.ac : w.c, given = ac ? w.acPaid : w.cPaid, left = ac ? w.acLeft : w.cLeft;
  if(!(due > 0) && !(given > 0)) return '';
  const state = left <= 0 ? 'paid' : given > 0 ? 'part' : 'unpaid';
  return html`<div class="paypart">
    <span class="pname">${ac ? 'AC Pay' : 'C Pay'}</span><b class="pamt">${money(due)}</b>
    <span class="seg" role="group" aria-label="${ac ? 'AC Pay' : 'C Pay'} paid or unpaid">
      <button class="${state !== 'paid' ? 'on' : ''}" data-act="payMark" data-week="${w.week}" data-method="${method}" data-k="0" aria-pressed="${state !== 'paid'}">Unpaid</button>
      <button class="${state === 'paid' ? 'on' : ''}" data-act="payMark" data-week="${w.week}" data-method="${method}" data-k="1" aria-pressed="${state === 'paid'}">Paid</button></span>
    ${state === 'part' ? html`<small>${money(given)} given · ${money(left)} left</small>` : ''}</div>`;
}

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
          ${open.length ? html`<div class="tablewrap" style="box-shadow:none"><table class="stack">
            <thead><tr><th class="l">Employee</th><th>Rostered</th><th>In</th><th>Elapsed</th><th class="l">Status</th><th>Break</th><th></th></tr></thead>
            <tbody>${open.map(sh => { const b = openBreak(sh), c = calcs.get(sh.id) ?? Pay.shift(sh, s.settings, now); return html`<tr>
              <td class="l head">${empName(sh.empId)}${c.lateMin > num(s.settings.roundGraceMin) ? html` <span class="tag late">LATE</span>` : ''}</td>
              <td data-label="Rostered">${c.roster ? `${c.roster.start}–${c.roster.end}` : html`<span class="muted">–</span>`}</td>
              <td data-label="In">${fmtTime(sh.in)}${ymd(sh.in) !== ymd(now) ? html` <small>${fmtDay(sh.in)}</small>` : ''}</td>
              <td data-label="Elapsed" data-elapsed="${sh.in}"></td>
              <td class="l" data-label="Status">${b ? html`<span class="tag">ON BREAK</span>` : html`<span class="tag b">WORKING</span>`}</td>
              <td data-label="Break">${fmtMin(c.actual)}</td>
              <td data-label=""><button class="sm" data-act="forceOut" data-id="${sh.id}">Clock out</button></td></tr>`; })}</tbody>
          </table></div>` : html`<span class="muted">Nobody is clocked in.</span>`}
        </div>
        <div class="section"><h3>Coming up · 7 days</h3>
          ${soon.length ? html`<ul class="alerts">${soon.map(u => html`<li class="lvl-low"><span>${u.kind === 'birthday' ? '🎂' : '🎉'} <b>${u.name}</b> · ${u.kind === 'birthday' ? 'birthday' : `${u.years}-year work anniversary`}</span>
            <b>${u.inDays === 0 ? 'TODAY' : u.inDays === 1 ? 'tomorrow' : `in ${u.inDays} days`}</b></li>`)}</ul>`
            : html`<span class="muted">No birthdays or anniversaries this week.</span>`}
        </div>
      </div>`;
  },

  roster(){
    const s = db(), w = Pay.rosterWeek(rosterWithDrafts(s), ui.weekStart), today = ymd(Date.now()), changes = draftKeys().length;
    return html`${weekNav()}
      <div class="row noprint actions-grid">
        ${changes ? html`<button class="inv save-roster" data-act="rosterSaveAll">Save roster (${changes})</button><button data-act="rosterDiscard">Discard</button>` : ''}
        <button class="inv" data-act="rosterCopy">Copy to next week</button>
        <button class="inv" data-act="rosterCopyEmp">Copy employee</button>
        <button data-act="rosterPdf">Roster PDF</button>
        <button data-act="rosterClear">Clear week</button>
      </div>
      ${s.settings.rounding !== false && s.settings.roundFrom ? '' : html`<div class="row"><button class="inv" data-act="rosterStartLate">Start late check</button></div>`}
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
      <h2 class="title">Weekly hours & pay · ${fmtDay(ui.weekStart)} – ${fmtDay(end)} ${end.getFullYear()}</h2>
      <div class="tablewrap"><table class="stack">
        <thead><tr>${th('name', 'Employee', 'l')}${ui.showDays ? DAYS.map((d, i) => html`<th>${i ? d : html`<button class="thbtn" data-act="toggleDays" title="Hide days">◂ ${d}</button>`}</th>`)
            : html`<th><button class="thbtn" data-act="toggleDays" title="Show every day">Week ▸</button></th>`}${th('total', 'Worked')}<th>Break</th>${th('paid', 'Paid hrs')}
          <th>First ${tier}h</th><th>After ${tier}h</th><th>Salary</th><th>+ Allow.</th><th>− Deduct.</th>${th('net', 'Net pay')}<th class="toggle"></th><th class="noprint"></th></tr></thead>
        <tbody>
        ${rows.length ? rows.map(r => html`<tr class="fold">
          <td class="l head"><a href="#" class="lnk" style="color:inherit;font-weight:700" data-act="showShifts" data-id="${r.e.id}">${r.e.name}</a>${r.open ? html` <span class="tag b">ON</span>` : ''}${r.late ? html` <span class="tag late" title="${r.lateMin} min late in total">LATE×${r.late}</span>` : ''}</td>
          ${ui.showDays ? r.days.map((d, i) => html`<td class="d" data-label="${DAYS[i]}">${d ? fmtHM(d) : html`<span class="muted">–</span>`}</td>`)
            : html`<td class="d hide-sm" data-label="Week">${r.days.filter(Boolean).length} day${r.days.filter(Boolean).length === 1 ? '' : 's'}</td>`}
          <td data-label="Worked">${fmtHM(r.total)}</td><td data-label="Break">${fmtMin(r.ded)}</td><td data-label="Paid hrs"><b>${fmtHM(r.paid)}</b><br class="hide-sm"><small class="hide-sm">${r.paid.toFixed(2)}h</small></td>
          <td data-label="First ${tier}h"><span>${r.h1.toFixed(2)}h × ${r.r1 ? money(r.r1) : html`<b>?</b>`}<br><small>${money(r.p1)}</small></span></td>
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
  payments(){
    const s = db(), now = Date.now(), staff = [...s.employees].filter(e => e.active !== false || (s.payments || []).some(p => p.empId === e.id))
      .sort((a, b) => a.name.localeCompare(b.name));
    const owed = new Map(staff.map(e => [e.id, Pay.payHistory(s, s.payments, e.id, now).overdue]));
    const emp = ui.payEmp && empById(ui.payEmp);
    const picker = html`<div class="row"><select style="max-width:360px" data-change="payEmp" aria-label="Choose employee">
        <option value="">Choose employee…</option>
        ${staff.map(e => html`<option value="${e.id}" ${ui.payEmp === e.id ? 'selected' : ''}>${e.name}${owed.get(e.id) > 0 ? ` · overdue ${money(owed.get(e.id))}` : ''}</option>`)}
      </select></div>`;
    if(!emp) return html`${picker}<p class="muted">Choose an employee to see their pay.</p>`;
    const w = Pay.payWeek(s, s.payments, emp.id, ui.weekStart, now), h = Pay.payHistory(s, s.payments, emp.id, now);
    const earlier = h.overdueWeeks.filter(x => x.week !== w.week);
    return html`${picker}${weekNav()}
      <div class="paycard">
        <h2 class="title">${emp.name} · week of ${fmtDay(ui.weekStart)}</h2>
        <p class="muted" style="margin-top:0">${w.row ? html`Paid hours <b>${fmtHM(w.row.paid)}</b> · net pay <b>${money(w.row.net)}</b>` : 'No hours this week.'}</p>
        ${payPart(w, 'bank')}${payPart(w, 'cash')}
        ${w.payments.length ? html`<details class="paylog"><summary>Payments recorded (${w.payments.length})</summary>
          ${w.payments.map(p => html`<div class="row tight paylog-row"><span>${fmtDay(new Date(p.paidOn + 'T00:00'))} · ${p.method === 'bank' ? 'AC Pay' : 'C Pay'} · <b>${money(p.amount)}</b>${p.note ? html` · <small>${p.note}</small>` : ''}</span>
            <button class="sm" data-act="payDel" data-id="${p.id}" aria-label="Remove payment">✕</button></div>`)}</details>` : ''}
        <div class="row" style="margin-top:12px"><button class="sm" data-act="payRecord" data-id="${emp.id}">+ Part payment</button></div>
      </div>
      <div class="paycard ${h.overdue > 0 ? 'overdue' : ''}">
        <h3>Overdue ${h.overdue > 0 ? html`· <b>${money(h.overdue)}</b>` : ''}</h3>
        ${earlier.length ? earlier.map(x => html`<div class="owed">
            <a href="#" class="lnk" data-act="payWeekGo" data-week="${x.week}">Week of ${fmtDay(new Date(x.week + 'T00:00'))}</a> · <b>${money(x.left)}</b>
            ${payPart(x, 'bank')}${payPart(x, 'cash')}</div>`)
          : html`<p class="muted" style="margin:0">${w.ended && w.left > 0 ? 'Only this week is still to pay.' : 'Nothing overdue.'}</p>`}
      </div>`;
  },

  // Adjustment: pick one employee, then fix their 7 days for the week.
  shifts(){
    const s = db(), now = Date.now(), emp = ui.shiftFilter && empById(ui.shiftFilter);
    const picker = html`<div class="row"><select style="max-width:360px" data-change="shiftFilter" aria-label="Choose employee">
        <option value="">Choose employee…</option>
        ${[...s.employees].sort((a, b) => (a.active === false) - (b.active === false) || a.name.localeCompare(b.name))
          .map(e => html`<option value="${e.id}" ${ui.shiftFilter === e.id ? 'selected' : ''}>${e.name}${e.active === false ? ' (inactive)' : ''}</option>`)}
      </select></div>`;
    if(!emp) return html`${picker}<p class="muted">Choose an employee to see and fix their 7 days.</p>`;
    const a = +ui.weekStart, b = +addDays(ui.weekStart, 7);
    const list = s.shifts.filter(x => x.empId === emp.id && x.in >= a && x.in < b).sort((x, y) => x.in - y.in);
    const calcs = Pay.calcAll(s, now, { from: a, to: b });
    const total = list.reduce((t, x) => t + calcs.get(x.id).paid, 0), today = ymd(now);
    return html`${picker}${weekNav()}
      <div class="days">${DAYS.map((dn, i) => {
        const day = ymd(addDays(ui.weekStart, i)), mine = list.filter(x => ymd(x.in) === day);
        const roster = (s.roster[`${day}|${emp.id}`] || []).map(rosterLabel).join(' · ');
        return html`<div class="day ${day === today ? 'today' : ''}">
          <div class="dhead"><b>${dn} ${day.slice(8)}/${day.slice(5, 7)}</b>${roster ? html` <small class="muted">rostered ${roster}</small>` : ''}
            <span class="dpaid">${mine.length ? fmtHM(mine.reduce((t, x) => t + calcs.get(x.id).paid, 0)) : ''}</span>
            <button class="sm" data-act="addShiftDay" data-day="${day}">+ Add</button></div>
          ${mine.length ? mine.map(sh => { const c = calcs.get(sh.id); return html`<div class="dshift">
            <span><b>${fmtTime(sh.in)}–${sh.out ? fmtTime(sh.out) : html`<span class="tag b">ON CLOCK</span>`}</b>
              · break ${fmtMin(c.ded)} · paid <b>${fmtHM(c.paid)}</b><br><small>Paid times ${paidTimes(sh, c)}</small></span>
            <span class="row tight"><button class="sm" data-act="editShift" data-id="${sh.id}">Edit</button><button class="sm" data-act="delShift" data-id="${sh.id}" aria-label="Delete shift">✕</button></span></div>`; })
          : html`<div class="dshift muted">No shift</div>`}
        </div>`;
      })}</div>
      <p><b>Week total paid: ${fmtHM(total)}</b></p>`;
  },

  employees(){
    return html`<div class="row">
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
      ? (e.weeklySalary == null ? html`<b>not set</b>` : html`${money(num(e.weeklySalary))}<small>/wk</small>`)
      : e.payType === 'fixed' ? html`${rateCell(e.rate1)} <small>all hours</small>` : html`${rateCell(e.rate1)} / ${rateCell(e.rate2)}`;
    return html`${list.map(e => html`<tr class="click" data-act="editEmp" data-id="${e.id}" tabindex="0" title="Open ${e.name}">
      <td class="l"><b>${e.name}</b>
        ${soon.get(e.id + 'birthday') ? html` <span class="tag ok" title="Birthday soon">🎂</span>` : ''}
        ${soon.get(e.id + 'anniversary') ? html` <span class="tag ok" title="Work anniversary soon">🎉 ${soon.get(e.id + 'anniversary').years}Y</span>` : ''}</td>
      <td>${pay(e)}</td>
      <td class="l">${e.active === false ? html`<span class="tag">INACTIVE</span>` : html`<span class="tag b">ACTIVE</span>`}</td></tr>`)}`;
  },
  audit(){
    return html`<div class="row">
        <input type="search" placeholder="Search log…" value="${ui.auditQuery}" data-input="auditSearch" style="max-width:320px" aria-label="Search audit log">
        <button class="sm" data-act="exportAudit">Export CSV</button>
      </div>
      <div class="tablewrap"><table class="stack">
        <thead><tr><th class="l">When</th><th class="l">Who</th><th class="l">Action</th><th class="l">Detail</th></tr></thead>
        <tbody id="auditRows">${Views.auditRows()}</tbody>
      </table></div>`;
  },
  auditRows(){
    const list = ui.auditRows;
    if(!list.length) return html`<tr><td class="l" colspan="4"><span class="muted">${ui.auditQuery.trim() ? 'No matches.' : 'Nothing logged yet.'}</span></td></tr>`;
    return html`${list.map(a => html`<tr><td class="l" data-label="When">${fmtStamp(a.ts)}</td><td class="l" data-label="Who">${a.actor}</td><td class="l" data-label="Action"><b>${a.action}</b></td><td class="l wrap-text" data-label="Detail">${a.detail}</td></tr>`)}`;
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
        <div class="section"><h3>Break rules</h3>
          <div id="rules">${st.breakRules.map(ruleRow)}</div>
          <div class="row"><button type="button" class="sm" data-act="addRule">+ Add rule</button></div>
          <label for="sMode">How to deduct the break</label>
          <select id="sMode" name="breakMode" style="max-width:520px">
            ${opt('greater', st.breakMode, 'Whichever is MORE: break by rule or actual break taken')}
            ${opt('policy', st.breakMode, 'Always the break by rule')}
            ${opt('actual', st.breakMode, 'Only the actual break taken (clocked)')}
          </select>
          <label for="sBrFrom">Break rounding starts (Monday)</label>
          <input id="sBrFrom" name="breakRoundFrom" type="date" value="${st.breakRoundFrom ?? ''}" style="max-width:220px">
          <p class="muted" style="margin:0">${st.breakRoundFrom ? `From ${fmtDay(new Date(st.breakRoundFrom + 'T00:00'))}: only the break taken counts. No break → nothing deducted · within 2 min of 15/30/45/60 → that figure (28–32 → 30) · otherwise up to the next 5 min (33 → 35, 38 → 40). The rule above is not used.` : 'Off: the break is deducted as chosen above. Pick a Monday to count only the break taken, rounded.'}</p>
        </div>
        <div class="section"><h3>Pay rules (roster)</h3><div class="grid">
          <div><label for="sRound">Round to the roster</label><select id="sRound" name="rounding"><option value="1">On</option><option value="0" ${st.rounding === false ? 'selected' : ''}>Off (pay actual times)</option></select></div>
          <div><label for="sFrom">Rounding starts (Monday)</label><input id="sFrom" name="roundFrom" type="date" value="${st.roundFrom ?? ''}" placeholder="${ymd(addDays(startOfWeek(new Date()), 7))}"></div>
          <div><label for="sGrace">Grace (minutes either side)</label><input id="sGrace" name="roundGraceMin" type="number" min="0" max="30" step="1" value="${st.roundGraceMin}"></div>
          <div><label for="sStep">Round late/early in steps of</label><select id="sStep" name="roundStepMin">${[1, 5, 10, 15, 30].map(n => html`<option value="${n}" ${st.roundStepMin === n ? 'selected' : ''}>${n} min</option>`)}</select></div>
        </div>
        <p class="muted" style="margin:0">${st.roundFrom ? `In effect from ${fmtDay(new Date(st.roundFrom + 'T00:00'))}. Example for a 9:00 start: 9:05 → paid from 9:00 · 9:08 → paid from ${clock12(Pay.paidSpan({ in: new Date(2000, 0, 3, 9, 8).getTime(), out: new Date(2000, 0, 3, 17).getTime(), breaks: [] }, { first: true, last: false, S: new Date(2000, 0, 3, 9).getTime(), E: 0 }, st).paidIn)}` : 'Not in effect yet: pick the Monday it should start from. Earlier weeks are never re-priced.'}</p></div>
        <div class="section"><h3>Payments</h3><div class="grid">
          <div><label for="sPayFrom">Overdue counted from (Monday)</label><input id="sPayFrom" name="payTrackFrom" type="date" value="${st.payTrackFrom ?? ''}"></div>
        </div>
        <p class="muted" style="margin:0">AC Pay (bank) = pay for the first ${num(st.tierHours)}h + allowances − deductions · C Pay (cash) = pay after ${num(st.tierHours)}h. Fixed-rate staff: all C Pay.
          ${st.payTrackFrom ? '' : ' Empty: unpaid weeks count as overdue from the first week a payment was recorded.'}</p></div>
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
      <div class="section"><h3>Backup</h3>
        <div class="row tight"><button data-act="backup">Download backup</button>
          <label class="btn" style="margin:0">Restore from backup<input type="file" accept=".json,application/json" class="sr" data-change="importFile"></label>
          <button data-act="erase">Erase all data</button></div>
      </div>`;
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
      <p style="margin-top:0"><b>${e.name}</b> · week of ${fmtDay(ui.weekStart)}</p>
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
  payRecord(empId){
    const s = db(), e = empById(empId); if(!e) return;
    const r = Pay.week(s, ui.weekStart).find(x => x.e.id === empId);
    const given = (s.payments || []).filter(p => p.week === ymd(ui.weekStart) && p.empId === empId).reduce((a, p) => a + p.amount, 0);
    const left = Math.max(0, Math.round(((r?.net ?? 0) - given) * 100) / 100), fixed = e.payType === 'fixed';
    Modal.open(html`<form data-submit="payAdd" data-id="${empId}"><h2 id="modalTitle">Part payment</h2>
      <p style="margin-top:0"><b>${e.name}</b> · pay for week of ${fmtDay(ui.weekStart)} · still to pay <b>${money(left)}</b></p>
      <div class="grid">
        <div><label for="pAmt">Amount</label><input id="pAmt" name="amount" type="number" step="0.01" min="0.01" value="${left ? left.toFixed(2) : ''}" required autofocus></div>
        <div><label for="pMethod">Paid by</label><select id="pMethod" name="method">${fixed ? html`<option value="cash">C Pay · cash (fixed rate)</option>`
          : html`<option value="bank">AC Pay · bank</option><option value="cash">C Pay · cash</option>`}</select></div>
        <div><label for="pDate">Date given</label><input id="pDate" name="paidOn" type="date" value="${ymd(new Date())}" required></div>
        <div><label for="pNote">Note</label><input id="pNote" name="note" maxlength="200" placeholder="optional"></div>
      </div>
      <div class="row"><button class="inv" type="submit">Save</button><button type="button" data-act="modalCancel">Cancel</button></div></form>`);
  },
  shift(id, day){
    const s = db();
    if(!s.employees.length) return Toast.show('Add an employee first', {ms:2000});
    const sh = id ? s.shifts.find(x => x.id === id) : null;
    if(id && !sh) return;
    const sel = sh ? sh.empId : ui.shiftFilter, c = sh ? Pay.calcAll(s, Date.now()).get(sh.id) : null;
    // A new shift on a day starts from that day's rostered times (else 9:00, no finish).
    const ros = !sh && day ? (s.roster[`${day}|${sel}`] || []).find(e => e.start && e.end) : null;
    const span = ros ? Pay.rosterSpan(ros, day) : null;
    const defIn = span ? span.S : day ? new Date(day + 'T09:00').getTime() : +ui.weekStart + 9 * H;
    Modal.open(html`<form data-submit="shiftSave" data-id="${id || ''}">
      <h2 id="modalTitle">${sh ? 'Edit' : 'Add'} shift</h2>
      <div class="grid one"><div><label for="fEmp">Employee</label><select id="fEmp" name="empId">
        ${s.employees.map(e => html`<option value="${e.id}" ${sel === e.id ? 'selected' : ''}>${e.name}${e.active === false ? ' (inactive)' : ''}</option>`)}</select></div></div>
      <div class="grid two">
        <div><label for="fIn">Clock in</label><input type="datetime-local" id="fIn" name="in" value="${toLocalInput(sh ? sh.in : defIn)}" required></div>
        <div><label for="fOut">Clock out <small>(optional)</small></label><input type="datetime-local" id="fOut" name="out" value="${toLocalInput(sh ? sh.out : span?.E)}"></div>
      </div>
      <div id="brows">${(sh?.breaks || []).map(b => breakRow(b))}</div>
      <div class="row"><button type="button" class="sm" data-act="addBreakRow">+ Add break</button></div>
      ${c ? html`<p class="muted">${c.roster ? html`Rostered ${c.roster.type} ${c.roster.start}–${c.roster.end} · paid ${paidTimes(sh, c)}<br>` : ''}Worked ${fmtHM(c.total)} − deducted ${fmtMin(c.ded)} = paid <b>${fmtHM(c.paid)}</b></p>` : ''}
      <div class="row"><button class="inv" type="submit">Save</button><button type="button" data-act="modalCancel">Cancel</button>
        ${sh ? html`<button type="button" data-act="delShift" data-id="${sh.id}">Delete</button>` : ''}</div>
    </form>`);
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
    const has = db().shifts.some(s => s.empId === id);
    const paid = Pay.week(db(), startOfWeek(new Date())).find(r => r.e.id === id)?.paid ?? 0;
    Modal.open(html`<form data-submit="empSave" data-id="${id}" data-pay="${e.payType || 'hourly'}"><h2 id="modalTitle">${e.name}</h2>
      <p class="muted" style="margin-top:0">Paid this week <b>${fmtHM(paid)}</b> · <a href="#" class="lnk" data-act="empShifts" data-id="${id}">Adjustment</a></p>
      ${empFields(e, 'm')}
      <div class="grid one"><div><label for="mAct">Status</label><select id="mAct" name="active"><option value="1">Active</option><option value="0" ${e.active === false ? 'selected' : ''}>Inactive (cannot clock in)</option></select></div></div>
      <h3 style="margin:8px 0">Fixed weekly allowances & deductions</h3>
      <div id="fixedItems">${(e.fixedItems || []).map(f => fixedItemRow(f))}</div>
      <div class="row"><button type="button" class="sm" data-act="addFixedItem">+ Add fixed item</button></div>
      <div class="row"><button class="inv" type="submit">Save</button><button type="button" data-act="modalCancel">Cancel</button>
        ${has ? '' : html`<button type="button" data-act="delEmp" data-id="${id}">Delete</button>`}</div>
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
  rosterStartLate: async () => {
    const from = ymd(startOfWeek(new Date()));
    if(!await Modal.confirm(`Start late check from ${fmtDay(new Date(from + 'T00:00'))}?`, { title: 'Start late check', ok: 'Start' })) return;
    if(await RemoteStore.call('put', '/api/admin/settings', { rounding: true, roundFrom: from })) Toast.show('Late check is on', {ms:2000});
  },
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
  modalCancel: () => Modal.close(false),
  logout: () => Admin.logout(),
  print: () => window.print(),
  tab: d => {
    Modal.close(false); ui.tab = d.k; Admin.render();
    if(d.k === 'audit') Admin.loadAudit();
    if(d.k === 'dashboard') Admin.refresh();
  },
  week: d => { ui.weekStart = addDays(ui.weekStart, 7 * +d.k); Admin.render(); },
  weekToday: () => { ui.weekStart = startOfWeek(new Date()); Admin.render(); },
  toggleRow: (d, el) => {
    const open = el.closest('tr').classList.toggle('open');
    el.textContent = open ? 'Hide ▴' : 'Details ▾'; el.setAttribute('aria-expanded', String(open));
  },
  toggleDays: () => { ui.showDays = !ui.showDays; Admin.render(); },
  sort: d => { ui.sort = { k: d.k, dir: ui.sort.k === d.k ? -ui.sort.dir : (d.k === 'name' ? 1 : -1) }; Admin.render(); },
  showShifts: (d, el, ev) => { ev.preventDefault(); ui.shiftFilter = d.id; ui.tab = 'shifts'; Admin.render(); },
  empShifts: (d, el, ev) => { Modal.close(false); Actions.showShifts(d, el, ev); },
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
  payRecord: d => Dialogs.payRecord(d.id),
  payMark: async d => {
    const paid = d.k === '1', name = d.method === 'bank' ? 'AC Pay' : 'C Pay';
    const r = await RemoteStore.call('post', '/api/admin/payments/mark', { empId: ui.payEmp, week: d.week, method: d.method, paid });
    if(r?.changed) undoToast(`${name} ${paid ? 'paid' : 'set unpaid'}`);
  },
  payWeekGo: (d, el, ev) => { ev.preventDefault(); ui.weekStart = new Date(d.week + 'T00:00'); Admin.render(); },
  payDel: async d => {
    if(await Modal.confirm('Remove this payment from the record?', { title: 'Remove payment', ok: 'Remove' })) await RemoteStore.call('del', `/api/admin/payments/${d.id}`);
  },
  payslip: d => downloadFile(`/api/admin/export/payslips.pdf?${weekParam()}&emp=${encodeURIComponent(d.id)}`),
  payslipsAll: () => downloadFile(`/api/admin/export/payslips.pdf?${weekParam()}&emp=all`),
  exportXlsx: () => downloadFile(`/api/admin/export/payroll.xlsx?${weekParam()}`),
  exportPdf: () => downloadFile(`/api/admin/export/payroll.pdf?${weekParam()}`),
  exportAudit: () => downloadFile('/api/admin/export/audit.csv'),
  backup: () => downloadFile('/api/admin/backup'),
  addShift: () => Dialogs.shift(),
  addShiftDay: d => Dialogs.shift(null, d.day),
  editShift: d => Dialogs.shift(d.id),
  delShift: async d => {
    const sh = db().shifts.find(x => x.id === d.id); if(!sh) return;
    if(!await Modal.confirm(`Delete the shift for ${empName(sh.empId)} · ${fmtDay(sh.in)} ${fmtTime(sh.in)}?`, { title: 'Delete shift', ok: 'Delete' })) return;
    if(await RemoteStore.call('del', `/api/admin/shifts/${d.id}`)) undoToast('Shift deleted');
  },
  forceOut: async d => {
    const sh = db().shifts.find(x => x.id === d.id); if(!sh) return;
    const name = empName(sh.empId);
    if(!await Modal.confirm(`Clock ${name} out now? Any open break will be ended.`, { title: 'Force clock-out', ok: 'Clock out' })) return;
    if(await RemoteStore.call('post', `/api/admin/shifts/${d.id}/clock-out`)) undoToast(`${name} clocked out`);
  },
  addBreakRow: () => $('#brows').insertAdjacentHTML('beforeend', breakRow()),
  addRule: () => $('#rules').insertAdjacentHTML('beforeend', ruleRow({ h: '', m: '' })),
  removeRow: (d, el) => el.closest('.dyn').remove(),
  editEmp: d => Dialogs.emp(d.id),
  addEmp: () => Dialogs.empNew(),
  delEmp: async d => {
    const name = empName(d.id);
    if(!await Modal.confirm(`Delete ${name}?`, { title: 'Delete employee', ok: 'Delete' })) return;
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
  shiftFilter: el => { ui.shiftFilter = el.value; Admin.render(); },
  payEmp: el => { ui.payEmp = el.value; Admin.render(); },
  staffWeek: el => { Staff.week = el.value; Staff.render(); },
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

let auditT;
const Inputs = {
  empSearch: el => { ui.empQuery = el.value; $('#empRows').innerHTML = Views.empRows(); },
  auditSearch: el => { ui.auditQuery = el.value; clearTimeout(auditT); auditT = setTimeout(Admin.loadAudit, 250); }
};

const Forms = {
  rosterAdd: async fd => {
    const time = (v, m) => parseShortTime(v, m) ?? parseShortTime(v);
    const start = time(fd.get('start'), fd.get('startM')), end = time(fd.get('end'), fd.get('endM'));
    if(!start || !end) return Toast.show('Enter times like 9.30 or 17:00', {ms:2500});
    editRosterDraft([...ui.rosterEdit.entries, { type: fd.get('type'), start, end }]);
    $('#rStart').value = ''; $('#rEnd').value = '';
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
    await RemoteStore.refresh();
    Admin.lastActive = Date.now(); Admin.refreshedAt = Date.now(); Kiosk.reset(false);
    Object.assign(ui, { view: 'admin', tab: 'dashboard', weekStart: startOfWeek(new Date()) });
    Modal.close(true); render();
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
  payAdd: async (fd, form) => {
    const amount = num(fd.get('amount'));
    if(amount <= 0) return Toast.show('Enter an amount', {ms:1800});
    const body = { week: ymd(ui.weekStart), empId: form.dataset.id, method: fd.get('method') === 'bank' ? 'bank' : 'cash', amount,
      paidOn: String(fd.get('paidOn')), note: String(fd.get('note') ?? '').trim() };
    if(await RemoteStore.call('post', '/api/admin/payments', body)){ Modal.close(false); Toast.show('Payment recorded', {ms:1800}); }
  },
  shiftSave: async (fd, form) => {
    const id = form.dataset.id || null, empId = fd.get('empId');
    const tin = fromLocalInput(fd.get('in')), tout = fromLocalInput(fd.get('out'));
    if(!tin) return Toast.show('Clock-in time is required', {ms:2000});
    if(tout && tout <= tin) return Toast.show('Clock-out must be after clock-in', {ms:2000});
    const bs = fd.getAll('bs'), be = fd.getAll('be'), breaks = [];
    for(let i = 0; i < bs.length; i++){
      const start = fromLocalInput(bs[i]), end = fromLocalInput(be[i]);
      if(start) breaks.push({ start, end });
    }
    // The server re-validates everything (inside shift, no overlaps, no clash) and answers 422 with the reason.
    const body = { empId, in: tin, out: tout, breaks };
    const ok = id ? await RemoteStore.call('put', `/api/admin/shifts/${id}`, body) : await RemoteStore.call('post', '/api/admin/shifts', body);
    if(ok){ Modal.close(true); undoToast('Shift saved'); }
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
    const rm = fd.getAll('rm');
    const breakRules = fd.getAll('rh').map((h, i) => ({ h: num(h), m: num(rm[i]) }));
    const body = { company: fd.get('company'), currency: fd.get('currency'), tierHours: fd.get('tierHours'),
      breakMode: fd.get('breakMode'), breakRules, kioskIdleSec: fd.get('kioskIdleSec'), adminTimeoutMin: fd.get('adminTimeoutMin'), maxShiftHours: fd.get('maxShiftHours'),
      rounding: fd.get('rounding') === '1', roundFrom: fd.get('roundFrom') || null, payTrackFrom: fd.get('payTrackFrom') || null, breakRoundFrom: fd.get('breakRoundFrom') || null, roundGraceMin: fd.get('roundGraceMin'), roundStepMin: Number(fd.get('roundStepMin')) };
    if(await RemoteStore.call('put', '/api/admin/settings', body)) Toast.show('Settings saved', { ms: 1500, action: { label: 'Undo', act: 'undo' } });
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
    if(ev.key === 'Enter' && ev.target.matches?.('tr.click')) return ev.target.click();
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
    if(await Staff.load()) Staff.render(); else { ui.view = 'kiosk'; render(); Staff.loginModal('Signed out — please sign in again'); }
  };
  document.addEventListener('visibilitychange', onFocus);
  window.addEventListener('focus', onFocus);
  window.matchMedia?.('(prefers-color-scheme: dark)').addEventListener?.('change', applyTheme);
  api.onUnauthorized = () => { if(ui.view === 'admin') Admin.logout('Admin session expired', { sessionGone: true }); };
}

async function boot(){
  bindEvents();
  await Kiosk.loadInfo();
  render();
  if(location.hash === '#me') Staff.open();     // staff phone bookmark: straight to My pay (or its sign-in)
  setInterval(() => {
    const now = Date.now();
    if(ui.view === 'kiosk') Kiosk.tick(now); else if(ui.view === 'admin') Admin.tick(now);
    tickLive(now);
  }, 1000);
  setInterval(() => { if(ui.view === 'kiosk') Kiosk.loadInfo(); }, 10000);
}
boot();
