import { Router } from 'express';
import { randomUUID } from 'node:crypto';
import { HttpError, ValidationError } from '../errors.js';
import * as R from '../repo.js';
import { validatePin, validateEmployee, validateShift, validateSettings, validateAdjustment, validatePayment, validateStaffPassword, validateReason, normalizeIp } from '../validate.js';
import { leaveLabel } from '../shared/requests.js';
import { hashPin } from '../auth/hash.js';
import { destroyStaffSessionsFor } from '../auth/sessions.js';
import { payWeek } from '../shared/pay.js';
import { normalizeBackup, importBackup, exportBackup } from '../backup.js';
import { ensureAdminPin } from './auth.js';
import { clamp, fmtDay, hm, money, ymd, startOfWeek } from '../shared/format.js';
import { snapshotBefore } from '../snapshot.js';
import { recordWithSlip, dropEmptySlips } from '../slips.js';

export function adminRoutes({ db, clock, undo, mailer, backupDir, secret }){
  const r = Router();
  const audit = (action, detail = '') => R.addAudit(db, { ts: clock(), actor: 'Admin', action, detail });
  const mustGet = (getter, id, what) => { const x = getter(db, id); if(!x) throw new HttpError(404, `${what} not found`); return x; };
  const shiftLabel = s => `${R.getEmployee(db, s.empId)?.name ?? '(deleted)'} · ${fmtDay(s.in)} ${hm(s.in)}–${s.out ? hm(s.out) : 'open'}`;
  // Run an undoable mutation for this admin session and log it.
  const change = (req, action, fn) => undo.run(req.session.key, action, touch => {
    const detail = fn(touch);
    audit(action, detail);
    return detail;
  });

  r.get('/state', (req, res) => {
    const pws = R.passwordEncs(db);
    res.json({ settings: R.publicSettings(db), shifts: R.listShifts(db),
      employees: R.listEmployees(db).map(e => ({ ...e, portalPassword: secret.dec(pws.get(e.id)) })),
      adj: R.listAdjustments(db), roster: R.listRoster(db), payments: R.listPayments(db), undoLabel: undo.label(req.session.key),
      adjustRequests: R.listAdjustRequests(db), leaveRequests: R.listLeaveRequests(db), slips: R.listSlips(db),
      mailConfigured: !!mailer?.configured, rosterSync: R.getSettings(db).rosterSync ?? null });
  });

  // This browser's internet address as the server sees it (to approve it for clock-in).
  r.get('/my-ip', (req, res) => res.json({ ip: normalizeIp(req.ip) }));

  r.get('/audit', (req, res) => {
    res.json(R.listAudit(db, { q: String(req.query.q ?? ''), limit: clamp(Math.trunc(Number(req.query.limit)) || 300, 1, 5000) }));
  });

  // ----- Employees -----
  // Staff app login: a login ID must be free; a password is only hashed when one is typed (blank keeps the old one).
  const staffLogin = async (body, e, id = '') => {
    if(R.loginTaken(db, e.loginId, id)) throw new ValidationError('That login ID is already used by another employee');
    const pw = String(body?.password ?? '');
    if(!pw) return null;
    if(!e.loginId) throw new ValidationError('Enter a login ID for the password');
    const ok = validateStaffPassword(pw);
    return { passwordHash: await hashPin(ok), passwordEnc: secret.enc(ok) };   // enc: so the admin can look it up later
  };

  r.post('/employees', async (req, res) => {
    const e = validateEmployee(req.body);
    validatePin(e.pin, R.listEmployees(db));
    const pw = await staffLogin(req.body, e);
    const id = randomUUID();
    change(req, 'Add employee', touch => {
      R.createEmployee(db, { id, ...e, ...pw }, clock());
      touch('employees', id, { created: true });
      return e.name;
    });
    res.json({ id });
  });

  r.put('/employees/:id', async (req, res) => {
    const before = mustGet(R.getEmployee, req.params.id, 'Employee');
    const e = validateEmployee(req.body);
    validatePin(e.pin, R.listEmployees(db), req.params.id);
    const pw = await staffLogin(req.body, e, req.params.id), passwordHash = pw?.passwordHash;
    change(req, 'Edit employee', touch => {
      touch('employees', req.params.id);
      R.updateEmployee(db, req.params.id, { ...e, ...pw });
      // A new login ID, new password or deactivation signs the employee out of the staff app.
      if(passwordHash || (e.loginId ?? '').toLowerCase() !== before.loginId.toLowerCase() || !e.active) destroyStaffSessionsFor(db, req.params.id);
      return e.name + (passwordHash ? ' (staff password set)' : '');
    });
    res.json({ ok: true });
  });

  // Deletes the employee with everything that belongs to them (shifts, breaks, payments, adjustments, roster).
  // Every row is snapshotted first, so Undo brings it all back.
  r.delete('/employees/:id', (req, res) => {
    const e = mustGet(R.getEmployee, req.params.id, 'Employee');
    change(req, 'Delete employee', touch => {
      for(const a of db.all('SELECT id FROM adjustments WHERE emp_id = ?', e.id)) touch('adjustments', a.id);
      for(const x of db.all('SELECT id FROM roster WHERE emp_id = ?', e.id)) touch('roster', x.id);
      for(const p of db.all('SELECT id FROM payments WHERE emp_id = ?', e.id)) touch('payments', p.id);
      for(const x of db.all('SELECT id FROM pay_slips WHERE emp_id = ?', e.id)) touch('pay_slips', x.id);
      for(const x of db.all('SELECT id FROM adjust_requests WHERE emp_id = ?', e.id)) touch('adjust_requests', x.id);
      for(const x of db.all('SELECT id FROM leave_requests WHERE emp_id = ?', e.id)) touch('leave_requests', x.id);
      for(const sh of db.all('SELECT id FROM shifts WHERE emp_id = ?', e.id)) touch('shifts', sh.id);
      touch('employees', e.id);
      db.run('DELETE FROM payments WHERE emp_id = ?', e.id);
      db.run('DELETE FROM shifts WHERE emp_id = ?', e.id);   // breaks go with them (ON DELETE CASCADE)
      R.deleteEmployee(db, e.id);
      return e.name;
    });
    destroyStaffSessionsFor(db, e.id);
    res.json({ ok: true });
  });

  // ----- Settings -----
  r.put('/settings', (req, res) => {
    const patch = validateSettings(req.body);
    const keys = Object.keys(patch);
    if(!keys.length) return res.json({ ok: true });
    if(keys.length === 1 && keys[0] === 'theme'){      // theme toggles are not undoable (as before)
      R.setSettings(db, patch);
      audit('Theme', patch.theme);
    } else change(req, 'Update settings', touch => {
      keys.forEach(k => touch('settings', k));
      R.setSettings(db, patch);
      return keys.join(', ');
    });
    res.json({ ok: true });
  });

  // ----- Shifts -----
  const checkedShift = (body, id) => {
    const input = { empId: body?.empId, in: body?.in, out: body?.out ?? null, breaks: body?.breaks ?? [], otApproved: body?.otApproved };
    if(!R.getEmployee(db, input.empId)) throw new ValidationError('Choose an employee');
    const others = R.listShifts(db, { empId: input.empId }).filter(s => s.id !== id);
    return validateShift(input, others);
  };

  r.post('/shifts', (req, res) => {
    const s = { id: randomUUID(), ...checkedShift(req.body) };
    change(req, 'Add shift', touch => { R.saveShift(db, s); touch('shifts', s.id, { created: true }); return shiftLabel(s); });
    res.json({ id: s.id });
  });

  r.put('/shifts/:id', (req, res) => {
    mustGet(R.getShift, req.params.id, 'Shift');
    const s = { id: req.params.id, ...checkedShift(req.body, req.params.id) };
    change(req, 'Edit shift', touch => { touch('shifts', s.id); R.saveShift(db, s); return shiftLabel(s); });
    res.json({ ok: true });
  });

  r.delete('/shifts/:id', (req, res) => {
    const s = mustGet(R.getShift, req.params.id, 'Shift');
    change(req, 'Delete shift', touch => { touch('shifts', s.id); R.deleteShift(db, s.id); return shiftLabel(s); });
    res.json({ ok: true });
  });

  r.post('/shifts/:id/clock-out', (req, res) => {
    const s = mustGet(R.getShift, req.params.id, 'Shift');
    if(s.out != null) throw new HttpError(409, 'Shift is already closed');
    const now = clock();
    change(req, 'Force clock-out', touch => {
      touch('shifts', s.id);
      for(const b of s.breaks) if(b.end == null) b.end = now;
      R.saveShift(db, { ...s, out: now });
      return `${R.getEmployee(db, s.empId)?.name ?? '(deleted)'} at ${hm(now)}`;
    });
    res.json({ ok: true });
  });

  // ----- Adjustments -----
  r.post('/adjustments', (req, res) => {
    const a = validateAdjustment(req.body);
    const emp = mustGet(R.getEmployee, a.empId, 'Employee');
    const currency = R.getSettings(db).currency;
    let id;
    change(req, 'Add adjustment', touch => {
      id = R.addAdjustment(db, a);
      touch('adjustments', id, { created: true });
      return `${emp.name}: ${a.type} "${a.label}" ${money(a.amount, currency)}`;
    });
    res.json({ id });
  });

  r.delete('/adjustments/:id', (req, res) => {
    const a = mustGet(R.getAdjustment, req.params.id, 'Adjustment');
    const currency = R.getSettings(db).currency;
    change(req, 'Remove adjustment', touch => {
      touch('adjustments', a.id);
      R.deleteAdjustment(db, a.id);
      return `${R.getEmployee(db, a.emp_id)?.name ?? ''}: ${a.type} "${a.label}" ${money(a.amount, currency)}`;
    });
    res.json({ ok: true });
  });

  // ----- Payments -----
  const payLabel = p => `${R.getEmployee(db, p.empId ?? p.emp_id)?.name ?? '(deleted)'}: ${p.method} ${money(p.amount, R.getSettings(db).currency)}`
    + ` on ${p.paidOn ?? p.paid_on} for week of ${p.week ?? p.week_start}`;
  r.post('/payments', (req, res) => {
    const emp = mustGet(R.getEmployee, req.body?.empId, 'Employee');
    const p = validatePayment(req.body, emp);
    let out;
    change(req, 'Record payment', touch => {
      out = recordWithSlip(db, touch, emp, [p], { paidOn: p.paidOn, note: p.note, now: clock() });
      return payLabel(p);
    });
    res.json({ id: out.ids[0], slipId: out.slipId });
  });

  // Paid / Unpaid toggle for one part of a pay week: AC Pay (bank) or C Pay (cash).
  // Paid records what is still left of that part as one payment dated today; Unpaid removes that part's payments.
  r.post('/payments/mark', (req, res) => {
    const emp = mustGet(R.getEmployee, req.body?.empId, 'Employee');
    const method = req.body?.method, paid = req.body?.paid === true;
    if(!['bank', 'cash'].includes(method)) throw new ValidationError('Choose AC Pay or C Pay');
    const week = String(req.body?.week ?? '');
    if(!/^\d{4}-\d{2}-\d{2}$/.test(week) || ymd(startOfWeek(new Date(week + 'T00:00'))) !== week) throw new ValidationError('Week must be a Monday (YYYY-MM-DD)');
    const w = payWeek(R.loadData(db), R.listPayments(db), emp.id, new Date(week + 'T00:00'), clock());
    const name = method === 'bank' ? 'AC Pay' : 'C Pay';
    if(paid){
      const left = method === 'bank' ? w.acLeft : w.cLeft;
      if(!(left > 0)) return res.json({ ok: true, changed: 0 });
      const p = validatePayment({ empId: emp.id, week, method, amount: left, paidOn: ymd(clock()), note: `${name} marked paid` }, emp);
      let slipId;
      change(req, `${name} paid`, touch => { ({ slipId } = recordWithSlip(db, touch, emp, [p], { paidOn: p.paidOn, now: clock() })); return payLabel(p); });
      return res.json({ ok: true, changed: 1, slipId });
    }
    const rows = w.payments.filter(p => p.method === method);
    if(!rows.length) return res.json({ ok: true, changed: 0 });
    change(req, `${name} unpaid`, touch => {
      for(const p of rows){ touch('payments', p.id); R.deletePayment(db, p.id); }
      dropEmptySlips(db, touch, rows.map(p => p.slipId));
      return `${emp.name}: ${name} for week of ${week} set unpaid`;
    });
    res.json({ ok: true, changed: rows.length });
  });

  // "Mark ticked paid": several unpaid parts (week × AC Pay / C Pay) of one employee at once, as one undoable action.
  // Each part is paid what is still left of it, dated paidOn.
  r.post('/payments/mark-many', (req, res) => {
    const emp = mustGet(R.getEmployee, req.body?.empId, 'Employee');
    const items = Array.isArray(req.body?.items) ? req.body.items.slice(0, 200) : [];
    if(!items.length) throw new ValidationError('Tick at least one week');
    const paidOn = String(req.body?.paidOn || ymd(clock())), note = String(req.body?.note ?? '').trim();
    const data = R.loadData(db), pays = R.listPayments(db), list = [];
    for(const it of items){
      if(!['bank', 'cash'].includes(it?.method)) throw new ValidationError('Choose AC Pay or C Pay');
      const week = String(it.week ?? '');
      if(!/^\d{4}-\d{2}-\d{2}$/.test(week) || ymd(startOfWeek(new Date(week + 'T00:00'))) !== week) throw new ValidationError('Week must be a Monday (YYYY-MM-DD)');
      if(list.some(p => p.week === week && p.method === it.method)) continue;
      const w = payWeek(data, pays, emp.id, new Date(week + 'T00:00'), clock());
      const left = it.method === 'bank' ? w.acLeft : w.cLeft;
      if(left > 0) list.push(validatePayment({ empId: emp.id, week, method: it.method, amount: left, paidOn,
        note: note || `${it.method === 'bank' ? 'AC Pay' : 'C Pay'} marked paid` }, emp));
    }
    if(!list.length) return res.json({ ok: true, changed: 0 });
    const total = list.reduce((a, p) => a + p.amount, 0);
    let slipId;
    change(req, 'Mark paid', touch => {
      ({ slipId } = recordWithSlip(db, touch, emp, list, { paidOn: list[0].paidOn, note, now: clock() }));
      return `${emp.name}: ${list.length} part(s), ${money(total, R.getSettings(db).currency)} on ${paidOn}`;
    });
    res.json({ ok: true, changed: list.length, slipId });
  });

  r.delete('/payments/:id', (req, res) => {
    const p = mustGet(R.getPayment, req.params.id, 'Payment');
    change(req, 'Remove payment', touch => {
      touch('payments', p.id);
      R.deletePayment(db, p.id);
      dropEmptySlips(db, touch, [p.slip_id]);
      return payLabel(p);
    });
    res.json({ ok: true });
  });

  // Cancel a payment recorded by mistake: removes every payment on this slip and the slip (Undo brings them back).
  r.post('/slips/:id/cancel', (req, res) => {
    const sl = mustGet(R.getSlip, req.params.id, 'Payment slip');
    const rows = db.all('SELECT id FROM payments WHERE slip_id = ?', sl.id);
    change(req, 'Cancel payment', touch => {
      for(const p of rows){ touch('payments', p.id); R.deletePayment(db, p.id); }
      touch('pay_slips', sl.id); R.deleteSlip(db, sl.id);
      return `${sl.data.name}: slip ${sl.id}, ${money(sl.total, sl.data.currency)} paid ${sl.paidOn} cancelled`;
    });
    res.json({ ok: true, removed: rows.length });
  });

  // One payment slip in full (the list in /state has only the summary).
  r.get('/slips/:id', (req, res) => res.json(mustGet(R.getSlip, req.params.id, 'Payment slip')));

  // ----- Staff requests (My Portal) -----
  const pending = (getter, id, what) => {
    const x = mustGet(getter, id, what);
    if(x.status !== 'pending') throw new HttpError(409, `This request was already ${x.status}`);
    return x;
  };
  // Accept: the shift gets the requested clock-in / clock-out (a new shift when there was none); breaks outside it are dropped.
  r.post('/adjust-requests/:id/approve', (req, res) => {
    const a = pending(R.getAdjustRequest, req.params.id, 'Request');
    const emp = mustGet(R.getEmployee, a.empId, 'Employee');
    const old = a.shiftId ? R.getShift(db, a.shiftId) : null;
    const id = old?.id ?? randomUUID();
    const breaks = (old?.breaks ?? []).filter(b => b.start >= a.newIn && b.start < a.newOut)
      .map(b => ({ start: b.start, end: b.end == null ? null : Math.min(b.end, a.newOut) })).filter(b => b.end == null || b.end > b.start);
    const others = R.listShifts(db, { empId: emp.id }).filter(s => s.id !== id);
    const sh = { id, ...validateShift({ empId: emp.id, in: a.newIn, out: a.newOut, breaks, otApproved: old?.otApproved }, others) };
    change(req, 'Accept adjustment', touch => {
      touch('shifts', id, { created: !old });
      touch('adjust_requests', a.id);
      R.saveShift(db, sh);
      R.decideAdjustRequest(db, a.id, { status: 'approved', shiftId: id }, clock());
      return shiftLabel(sh);
    });
    res.json({ ok: true, shiftId: id });
  });

  r.post('/adjust-requests/:id/decline', (req, res) => {
    const a = pending(R.getAdjustRequest, req.params.id, 'Request'), reason = validateReason(req.body?.reason);
    change(req, 'Decline adjustment', touch => {
      touch('adjust_requests', a.id);
      R.decideAdjustRequest(db, a.id, { status: 'declined', reason }, clock());
      return `${R.getEmployee(db, a.empId)?.name ?? '(deleted)'} · ${a.day}${reason ? ` · ${reason}` : ''}`;
    });
    res.json({ ok: true });
  });

  for(const [verb, status] of [['approve', 'approved'], ['decline', 'declined']]){
    r.post(`/leave-requests/:id/${verb}`, (req, res) => {
      const l = pending(R.getLeaveRequest, req.params.id, 'Request'), reason = status === 'declined' ? validateReason(req.body?.reason) : '';
      change(req, status === 'approved' ? 'Accept leave' : 'Decline leave', touch => {
        touch('leave_requests', l.id);
        R.decideLeaveRequest(db, l.id, { status, reason }, clock());
        return `${R.getEmployee(db, l.empId)?.name ?? '(deleted)'} · ${leaveLabel(l.type)} ${l.start} to ${l.end}${reason ? ` · ${reason}` : ''}`;
      });
      res.json({ ok: true });
    });
  }

  // ----- Undo -----
  r.post('/undo', (req, res) => res.json({ undone: undo.undo(req.session.key) }));

  // ----- Backup / import / erase (not undoable; they clear every undo stack) -----
  r.get('/backup', (req, res) => {
    audit('Backup downloaded');
    res.attachment(`timeclock_backup_${ymd(clock())}.json`).type('application/json').send(JSON.stringify(exportBackup(db), null, 1));
  });

  r.post('/import', async (req, res) => {
    normalizeBackup(req.body);                     // 422 before touching anything
    snapshotBefore(db, backupDir, 'import', clock());   // a failed safety copy stops the import (500)
    const counts = await importBackup(db, req.body, { now: clock() });
    // importBackup clears sessions; keep the importing admin signed in.
    db.run('INSERT INTO sessions (token_hash, created_at, last_seen) VALUES (?, ?, ?)', [req.session.key, clock(), clock()]);
    undo.clearAll();
    res.json(counts);
  });

  r.post('/erase', async (req, res) => {
    if(req.body?.confirm !== 'ERASE') throw new ValidationError('Type ERASE to confirm');
    snapshotBefore(db, backupDir, 'erase', clock());
    db.tx(() => {
      for(const t of ['breaks', 'adjustments', 'roster', 'payments', 'pay_slips', 'shifts', 'employees', 'settings', 'audit']) db.run(`DELETE FROM ${t}`);
    });
    await ensureAdminPin(db, clock());
    audit('Erase all data');
    undo.clearAll();
    res.json({ ok: true });
  });

  return r;
}
