// Data access. Rows are mapped to the legacy shapes used by pay.js and the UI.
export const DEFAULT_SETTINGS = {
  company: 'Time Clock',
  currency: '$',
  tierHours: 24,            // pay rate 1 for the first N paid hours of the week, rate 2 after
  breakMode: 'greater',     // policy | actual | greater
  breakRules: [ {h:4,m:15}, {h:5,m:30}, {h:7,m:60}, {h:10,m:90} ],
  breakRoundFrom: null,     // Monday from which only the break taken counts, rounded (pay.js roundBreak); null = off
  theme: 'auto',            // auto | light | dark
  kioskIdleSec: 20,
  adminTimeoutMin: 5,
  maxShiftHours: 14,
  defaultPin: true,
  rounding: true,           // snap/round paid times to the roster…
  roundGraceMin: 6,         // …within ±6 min of the rostered time
  roundStepMin: 15,         // otherwise round in 15-minute steps
  roundFrom: null,          // Monday from which rounding applies; null = not yet in effect (past weeks never re-priced)
  payTrackFrom: null,       // Monday from which unpaid weeks count as overdue; null = first week with a shift or payment (pay.js payTrackFrom)
  kioskIps: [],             // internet addresses the clock may be used from; [] = any
};
// Settings that may leave the server; adminPinHash never does.
export const PUBLIC_SETTINGS = Object.keys(DEFAULT_SETTINGS);

// ----- Settings -----
export function getSettings(db){
  const s = structuredClone(DEFAULT_SETTINGS);
  for(const r of db.all('SELECT key, value FROM settings')) s[r.key] = JSON.parse(r.value);
  return s;
}
export function publicSettings(db){
  const s = getSettings(db);
  return Object.fromEntries(PUBLIC_SETTINGS.map(k => [k, s[k]]));
}
export function setSettings(db, patch){
  db.tx(() => {
    for(const [k, v] of Object.entries(patch))
      db.run('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', [k, JSON.stringify(v)]);
  });
}

// ----- Employees -----
const parseItems = s => { try{ const v = JSON.parse(s ?? '[]'); return Array.isArray(v) ? v : []; }catch{ return []; } };
const toEmp = r => r && {
  id: r.id, name: r.name, pin: r.pin, rate1: r.rate1, rate2: r.rate2, active: !!r.active,
  role: r.role ?? '', payType: r.pay_type ?? 'hourly', weeklySalary: r.weekly_salary ?? null,
  email: r.email ?? '', phone: r.phone ?? '', birthday: r.birthday ?? null, startDate: r.start_date ?? null,
  fixedItems: parseItems(r.fixed_items),
  acFixed: r.ac_fixed ?? null,
  loginId: r.login_id ?? '', hasPassword: !!r.password_hash,     // the hash itself never leaves the server
};
const rate = v => v === '' || v == null ? null : Number(v);
// Column values for the employee fields beyond the original six.
const extra = e => [e.role ?? '', ['hourly', 'fixed', 'salary'].includes(e.payType) ? e.payType : 'hourly', rate(e.weeklySalary), e.email ?? '', e.phone ?? '',
  e.birthday || null, e.startDate || null, JSON.stringify(e.fixedItems ?? []), e.payType === 'hourly' || !e.payType ? rate(e.acFixed) : null];

export const listEmployees = db => db.all('SELECT * FROM employees ORDER BY created_at, rowid').map(toEmp);
export const getEmployee = (db, id) => toEmp(db.get('SELECT * FROM employees WHERE id = ?', id));
export const findEmployeeByPin = (db, pin) => toEmp(db.get('SELECT * FROM employees WHERE pin = ? AND active = 1', String(pin)));
export function createEmployee(db, e, now){
  db.run(`INSERT INTO employees (id, name, pin, rate1, rate2, active, created_at,
      role, pay_type, weekly_salary, email, phone, birthday, start_date, fixed_items, ac_fixed, login_id, password_hash, password_enc) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [e.id, e.name, e.pin, rate(e.rate1), rate(e.rate2), e.active === false ? 0 : 1, now, ...extra(e),
      e.loginId || null, e.loginId && e.passwordHash ? e.passwordHash : null, e.loginId && e.passwordHash ? e.passwordEnc ?? null : null]);
}
// The password hash is kept unless it is passed; clearing the login ID also clears the password.
export function updateEmployee(db, id, e){
  db.run(`UPDATE employees SET name = ?, pin = ?, rate1 = ?, rate2 = ?, active = ?,
      role = ?, pay_type = ?, weekly_salary = ?, email = ?, phone = ?, birthday = ?, start_date = ?, fixed_items = ?, ac_fixed = ?,
      login_id = ?, password_hash = CASE WHEN ? IS NULL THEN NULL ELSE COALESCE(?, password_hash) END,
      password_enc = CASE WHEN ? IS NULL THEN NULL WHEN ? IS NOT NULL THEN ? ELSE password_enc END WHERE id = ?`,
    [e.name, e.pin, rate(e.rate1), rate(e.rate2), e.active === false ? 0 : 1, ...extra(e),
      e.loginId || null, e.loginId || null, e.passwordHash ?? null,
      e.loginId || null, e.passwordHash ?? null, e.passwordHash ? e.passwordEnc ?? null : null, id]);
}
export const loginTaken = (db, loginId, exceptId = '') =>
  !!loginId && !!db.get('SELECT 1 x FROM employees WHERE login_id = ? COLLATE NOCASE AND id <> ?', [loginId, exceptId]);
// Active employee with this staff login, including the password hash (server-side use only).
export function findStaffLogin(db, loginId){
  const r = db.get('SELECT * FROM employees WHERE login_id = ? COLLATE NOCASE AND active = 1', String(loginId));
  return r ? { ...toEmp(r), passwordHash: r.password_hash } : null;
}
export const passwordHashes = db => new Map(db.all('SELECT id, password_hash FROM employees WHERE password_hash IS NOT NULL').map(r => [r.id, r.password_hash]));
// Encrypted My Portal passwords by employee id (admin only; see src/secret.js).
export const passwordEncs = db => new Map(db.all('SELECT id, password_enc FROM employees WHERE password_enc IS NOT NULL').map(r => [r.id, r.password_enc]));
export const deleteEmployee = (db, id) => db.run('DELETE FROM employees WHERE id = ?', id);
export const employeeHasShifts = (db, id) => !!db.get('SELECT 1 x FROM shifts WHERE emp_id = ? LIMIT 1', id);

// ----- Shifts & breaks -----
// Breaks are loaded with one JOIN using the shift query's own WHERE (no "IN (?,?,…)" list, which SQLite caps at 32,766).
function shiftsWhere(db, where, params, order = ''){
  const rows = db.all(`SELECT s.* FROM shifts s WHERE ${where}${order}`, params);
  if(!rows.length) return [];
  const byShift = new Map(rows.map(r => [r.id, { id: r.id, empId: r.emp_id, in: r.clock_in, out: r.clock_out, breaks: [], otApproved: !!r.ot_ok }]));
  for(const b of db.all(`SELECT b.shift_id, b.start_at, b.end_at FROM breaks b JOIN shifts s ON s.id = b.shift_id WHERE ${where} ORDER BY b.start_at`, params))
    byShift.get(b.shift_id).breaks.push({ start: b.start_at, end: b.end_at });
  return [...byShift.values()];
}
export const getShift = (db, id) => shiftsWhere(db, 's.id = ?', [id])[0] ?? null;
export function listShifts(db, { from = -Infinity, to = Infinity, empId } = {}){
  const where = ['s.clock_in >= ?', 's.clock_in < ?'], p = [from === -Infinity ? -8.64e15 : from, to === Infinity ? 8.64e15 : to];
  if(empId){ where.push('s.emp_id = ?'); p.push(empId); }
  return shiftsWhere(db, where.join(' AND '), p, ' ORDER BY s.clock_in');
}
export const openShiftFor = (db, empId) => shiftsWhere(db, 's.emp_id = ? AND s.clock_out IS NULL', [empId])[0] ?? null;
export function saveShift(db, sh){
  db.tx(() => {
    db.run(`INSERT INTO shifts (id, emp_id, clock_in, clock_out, ot_ok) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET emp_id = excluded.emp_id, clock_in = excluded.clock_in, clock_out = excluded.clock_out, ot_ok = excluded.ot_ok`,
      [sh.id, sh.empId, sh.in, sh.out ?? null, sh.otApproved ? 1 : 0]);
    db.run('DELETE FROM breaks WHERE shift_id = ?', sh.id);
    for(const b of sh.breaks || []) db.run('INSERT INTO breaks (shift_id, start_at, end_at) VALUES (?, ?, ?)', [sh.id, b.start, b.end ?? null]);
  });
}
export const deleteShift = (db, id) => db.run('DELETE FROM shifts WHERE id = ?', id);

// ----- Adjustments ('YYYY-MM-DD|empId' -> [{id,type,label,amount}]) -----
export function listAdjustments(db){
  const map = {};
  for(const r of db.all('SELECT * FROM adjustments ORDER BY week_start, emp_id, position, id'))
    (map[`${r.week_start}|${r.emp_id}`] ||= []).push({ id: r.id, type: r.type, label: r.label, amount: r.amount });
  return map;
}
export const getAdjustment = (db, id) => db.get('SELECT * FROM adjustments WHERE id = ?', Number(id)) ?? null;
export function addAdjustment(db, a){
  const pos = db.get('SELECT COALESCE(MAX(position), -1) + 1 p FROM adjustments WHERE week_start = ? AND emp_id = ?', [a.week, a.empId]).p;
  return Number(db.run('INSERT INTO adjustments (week_start, emp_id, type, label, amount, position) VALUES (?, ?, ?, ?, ?, ?)',
    [a.week, a.empId, a.type, a.label, a.amount, a.position ?? pos]).lastInsertRowid);
}
export const deleteAdjustment = (db, id) => db.run('DELETE FROM adjustments WHERE id = ?', Number(id));

// ----- Payments (cash / bank given to staff, per pay week) -----
const toPayment = r => ({ id: r.id, empId: r.emp_id, week: r.week_start, paidOn: r.paid_on, method: r.method, amount: r.amount, note: r.note, createdAt: r.created_at,
  slipId: r.slip_id ?? null });
export const listPayments = db => db.all('SELECT * FROM payments ORDER BY week_start, paid_on, id').map(toPayment);
export const getPayment = (db, id) => db.get('SELECT * FROM payments WHERE id = ?', Number(id)) ?? null;
export const addPayment = (db, p, now) => Number(db.run(
  'INSERT INTO payments (emp_id, week_start, paid_on, method, amount, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  [p.empId, p.week, p.paidOn, p.method, p.amount, p.note ?? '', p.createdAt ?? now]).lastInsertRowid);
export const deletePayment = (db, id) => db.run('DELETE FROM payments WHERE id = ?', Number(id));
export const setPaymentSlip = (db, id, slipId) => db.run('UPDATE payments SET slip_id = ? WHERE id = ?', [slipId, Number(id)]);

// ----- Payment slips (a saved copy of what was paid and the hours behind it) -----
const toSlip = (r, full) => ({ id: r.id, empId: r.emp_id, paidOn: r.paid_on, total: r.total, createdAt: r.created_at,
  ...(full ? { data: JSON.parse(r.data) } : { weeks: JSON.parse(r.data).weeks.map(w => w.week) }) });
export const listSlips = (db, empId) => (empId
  ? db.all('SELECT * FROM pay_slips WHERE emp_id = ? ORDER BY paid_on DESC, id DESC', empId)
  : db.all('SELECT * FROM pay_slips ORDER BY paid_on DESC, id DESC')).map(r => toSlip(r, false));
export const getSlip = (db, id) => { const r = db.get('SELECT * FROM pay_slips WHERE id = ?', Number(id)); return r ? toSlip(r, true) : null; };
export const addSlip = (db, s, now) => Number(db.run('INSERT INTO pay_slips (emp_id, paid_on, total, data, created_at) VALUES (?, ?, ?, ?, ?)',
  [s.empId, s.paidOn, s.total, JSON.stringify(s.data), now]).lastInsertRowid);
export const deleteSlip = (db, id) => db.run('DELETE FROM pay_slips WHERE id = ?', Number(id));
export const slipPaymentCount = (db, slipId) => db.get('SELECT COUNT(*) n FROM payments WHERE slip_id = ?', Number(slipId)).n;
export const employeeHasPayments = (db, empId) => !!db.get('SELECT 1 x FROM payments WHERE emp_id = ? LIMIT 1', empId);

// ----- Roster ('YYYY-MM-DD|empId' -> [{id,type,start,end}], like adjustments) -----
const toEntry = r => ({ id: r.id, type: r.type, start: r.start_hm, end: r.end_hm });
export function listRoster(db, { from, to } = {}){
  const where = [], p = [];
  if(from){ where.push('day >= ?'); p.push(from); }
  if(to){ where.push('day <= ?'); p.push(to); }
  const map = {};
  for(const r of db.all(`SELECT * FROM roster ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY day, emp_id, position, id`, p))
    (map[`${r.day}|${r.emp_id}`] ||= []).push(toEntry(r));
  return map;
}
export const getRosterCell = (db, empId, day) =>
  db.all('SELECT * FROM roster WHERE emp_id = ? AND day = ? ORDER BY position, id', [empId, day]).map(toEntry);
export const rosterCellIsManual = (db, empId, day) =>
  !!db.get('SELECT 1 x FROM roster WHERE emp_id = ? AND day = ? AND manual = 1 LIMIT 1', [empId, day])
  || !!db.get('SELECT 1 x FROM roster_hand WHERE emp_id = ? AND day = ?', [empId, day]);
export const markRosterHand = (db, empId, day) => db.run('INSERT OR IGNORE INTO roster_hand (emp_id, day) VALUES (?, ?)', [empId, day]);
export const rosterRowIdsInRange = (db, fromDay, toDay) =>
  db.all('SELECT id FROM roster WHERE day >= ? AND day <= ? ORDER BY id', [fromDay, toDay]).map(r => r.id);
// Replaces one staff × day cell; returns the row ids removed and added (for undo).
// manual: typed in Time Clock (the roster-app sync then leaves the cell alone).
export function replaceRosterCell(db, empId, day, entries, { manual = false } = {}){
  return db.tx(() => {
    const removedIds = db.all('SELECT id FROM roster WHERE emp_id = ? AND day = ? ORDER BY id', [empId, day]).map(r => r.id);
    db.run('DELETE FROM roster WHERE emp_id = ? AND day = ?', [empId, day]);
    if(manual) markRosterHand(db, empId, day);
    const addedIds = entries.map((e, i) => Number(db.run(
      'INSERT INTO roster (emp_id, day, type, start_hm, end_hm, position, manual) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [empId, day, e.type, e.start ?? null, e.end ?? null, i, manual ? 1 : 0]).lastInsertRowid));
    return { removedIds, addedIds };
  });
}

// ----- Staff requests (My Portal): time adjustments and leave -----
const toAdjReq = r => ({ id: r.id, empId: r.emp_id, day: r.day, shiftId: r.shift_id, origIn: r.orig_in, origOut: r.orig_out,
  newIn: r.new_in, newOut: r.new_out, note: r.note, status: r.status, reason: r.reason, createdAt: r.created_at, decidedAt: r.decided_at });
const toLeaveReq = r => ({ id: r.id, empId: r.emp_id, type: r.type, start: r.start_day, end: r.end_day, note: r.note,
  status: r.status, reason: r.reason, createdAt: r.created_at, decidedAt: r.decided_at });
export const listAdjustRequests = (db, empId) => (empId
  ? db.all('SELECT * FROM adjust_requests WHERE emp_id = ? ORDER BY created_at DESC, id DESC', empId)
  : db.all('SELECT * FROM adjust_requests ORDER BY created_at DESC, id DESC')).map(toAdjReq);
export const getAdjustRequest = (db, id) => { const r = db.get('SELECT * FROM adjust_requests WHERE id = ?', Number(id)); return r ? toAdjReq(r) : null; };
export const addAdjustRequest = (db, a, now) => Number(db.run(
  'INSERT INTO adjust_requests (emp_id, day, shift_id, orig_in, orig_out, new_in, new_out, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  [a.empId, a.day, a.shiftId ?? null, a.origIn ?? null, a.origOut ?? null, a.newIn, a.newOut, a.note, now]).lastInsertRowid);
export const decideAdjustRequest = (db, id, { status, reason = '', shiftId }, now) => db.run(
  'UPDATE adjust_requests SET status = ?, reason = ?, decided_at = ?, shift_id = COALESCE(?, shift_id) WHERE id = ?',
  [status, reason, now, shiftId ?? null, Number(id)]);
export const listLeaveRequests = (db, empId) => (empId
  ? db.all('SELECT * FROM leave_requests WHERE emp_id = ? ORDER BY created_at DESC, id DESC', empId)
  : db.all('SELECT * FROM leave_requests ORDER BY created_at DESC, id DESC')).map(toLeaveReq);
export const getLeaveRequest = (db, id) => { const r = db.get('SELECT * FROM leave_requests WHERE id = ?', Number(id)); return r ? toLeaveReq(r) : null; };
export const addLeaveRequest = (db, l, now) => Number(db.run(
  'INSERT INTO leave_requests (emp_id, type, start_day, end_day, note, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  [l.empId, l.type, l.start, l.end, l.note, now]).lastInsertRowid);
export const decideLeaveRequest = (db, id, { status, reason = '' }, now) => db.run(
  'UPDATE leave_requests SET status = ?, reason = ?, decided_at = ? WHERE id = ?', [status, reason, now, Number(id)]);
export const pendingCount = (db, table, empId) => db.get(`SELECT COUNT(*) n FROM ${table} WHERE emp_id = ? AND status = 'pending'`, empId).n;

// ----- Audit -----
export function addAudit(db, { ts, actor, action, detail = '' }){
  db.run('INSERT INTO audit (ts, actor, action, detail) VALUES (?, ?, ?, ?)', [ts, actor, action, String(detail ?? '')]);
}
export function listAudit(db, { q = '', limit } = {}){
  const like = `%${String(q).toLowerCase().replace(/[\\%_]/g, c => '\\' + c)}%`;
  const sql = `SELECT ts, actor, action, detail FROM audit
    WHERE lower(actor || ' ' || action || ' ' || detail) LIKE ? ESCAPE '\\' ORDER BY ts DESC, id DESC`;
  return limit ? db.all(sql + ' LIMIT ?', [like, Number(limit)]) : db.all(sql, like);
}

// Everything pay.js needs, in the legacy shape.
export function loadData(db){
  return { settings: getSettings(db), employees: listEmployees(db), shifts: listShifts(db), adj: listAdjustments(db), roster: listRoster(db) };
}
