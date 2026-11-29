// Staff app API: an employee signs in with their login ID and password and sees only their own shifts and pay.
// Read only: nothing here changes shifts, pay or payments.
import { Router } from 'express';
import { HttpError } from '../errors.js';
import { getSettings, getEmployee, findStaffLogin, addAudit, loadData, listPayments } from '../repo.js';
import { verifyPin } from '../auth/hash.js';
import { STAFF_COOKIE, STAFF_PERSIST_DAYS, createStaffSession, touchStaffSession, destroyStaffSession, purgeStaffSessions, parseCookies } from '../auth/sessions.js';
import { calcAll, payHistory } from '../shared/pay.js';

export function requireStaff({ db, clock }){
  return (req, res, next) => {
    const token = parseCookies(req.get('cookie'))[STAFF_COOKIE];
    const empId = touchStaffSession(db, token, clock());
    const emp = empId && getEmployee(db, empId);
    if(!emp || emp.active === false) return next(new HttpError(401, 'Please sign in'));
    req.staff = { emp, token };
    next();
  };
}

export function staffRoutes(ctx){
  const { db, clock, lockouts } = ctx;
  const r = Router();
  const cookie = (req, persist) => ({ httpOnly: true, sameSite: 'strict', path: '/', secure: req.secure,
    ...(persist ? { maxAge: STAFF_PERSIST_DAYS * 86400000 } : {}) });

  r.post('/login', async (req, res) => {
    const ip = req.ip, lock = lockouts.staff.check(ip);
    if(lock.locked) return res.status(429).json({ error: 'Too many attempts', retryAfter: lock.retryAfterSec });
    purgeStaffSessions(db, clock());
    const emp = findStaffLogin(db, String(req.body?.loginId ?? '').trim());
    // Count the attempt before the slow hash check (as the admin login does); a correct password refunds it.
    const f = lockouts.staff.fail(ip);
    if(!emp?.passwordHash || !await verifyPin(String(req.body?.password ?? ''), emp.passwordHash)){
      if(f.locked) return res.status(429).json({ error: 'Too many attempts', retryAfter: f.retryAfterSec });
      return res.status(401).json({ error: 'Wrong login ID or password', remaining: f.remaining });
    }
    lockouts.staff.reset(ip);
    const persist = req.body?.remember === true;
    res.cookie(STAFF_COOKIE, createStaffSession(db, emp.id, clock(), persist), cookie(req, persist));
    addAudit(db, { ts: clock(), actor: emp.name, action: 'Staff app login' });
    res.json({ ok: true });
  });

  const staff = requireStaff(ctx);

  r.post('/logout', staff, (req, res) => {
    destroyStaffSession(db, req.staff.token);
    res.clearCookie(STAFF_COOKIE, cookie(req, false));
    res.json({ ok: true });
  });

  // Own pay weeks (newest first) with the shifts of each week and AC Pay / C Pay status.
  r.get('/me', staff, (req, res) => {
    const now = clock(), e = req.staff.emp, st = getSettings(db), data = loadData(db);
    const h = payHistory(data, listPayments(db), e.id, now);
    const calcs = calcAll({ ...data, shifts: data.shifts.filter(s => s.empId === e.id) }, now);
    const week = w => ({
      week: w.week, tracked: w.tracked, ended: w.ended,
      ac: w.ac, c: w.c, acPaid: w.acPaid, cPaid: w.cPaid, acLeft: w.acLeft, cLeft: w.cLeft, left: w.left,
      paidHours: w.row?.paid ?? 0, net: w.row?.net ?? 0,
      shifts: (w.row?.shifts ?? []).map(s => { const c = calcs.get(s.id); return { in: s.in, out: s.out, paidIn: c.paidIn, paidOut: c.paidOut, ded: c.ded, paid: c.paid }; })
        .sort((a, b) => a.in - b.in),
    });
    res.json({ employee: { name: e.name, payType: e.payType }, company: st.company, currency: st.currency, tierHours: st.tierHours,
      overdue: h.overdue, weeks: h.weeks.map(week) });
  });

  return r;
}
