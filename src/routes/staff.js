// Staff app API (My Portal): an employee signs in with their login ID and password and sees only their own shifts and pay.
// Staff never change shifts, pay or payments here: they only send adjustment and leave requests, which an admin accepts or declines.
import { Router } from 'express';
import { HttpError } from '../errors.js';
import { getSettings, getEmployee, findStaffLogin, addAudit, loadData, listPayments, listShifts, getShift,
  listAdjustRequests, addAdjustRequest, listLeaveRequests, addLeaveRequest, pendingCount, listSlips, getSlip } from '../repo.js';
import { validateAdjustRequest, validateLeaveRequest } from '../validate.js';
import { ymd, startOfWeek, addDays, addDaysYmd, fmtDay } from '../shared/format.js';
import { leaveLabel } from '../shared/requests.js';
import { verifyPin } from '../auth/hash.js';
import { STAFF_COOKIE, STAFF_PERSIST_DAYS, createStaffSession, touchStaffSession, destroyStaffSession, purgeStaffSessions, parseCookies } from '../auth/sessions.js';
import { calcAll, payHistory, payWeek, splitDetail } from '../shared/pay.js';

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
    // Balance: everything still to be paid for tracked weeks, this week included.
    const tracked = h.weeks.filter(w => w.tracked), sum = f => Math.round(tracked.reduce((a, w) => a + f(w), 0) * 100) / 100;
    const balance = sum(w => w.left), earned = sum(w => w.ac + w.c), paid = sum(w => w.acPaid + w.cPaid);
    res.json({ employee: { name: e.name, payType: e.payType, role: e.role, email: e.email, phone: e.phone,
        birthday: e.birthday, startDate: e.startDate, loginId: e.loginId },
      company: st.company, currency: st.currency, tierHours: st.tierHours,
      overdue: h.overdue, balance, earned, paid, weeks: h.weeks.map(week) });
  });

  // One week's timesheet: paid hours per day (by clock-in day) and the shifts behind them.
  // Days from..to (inclusive) with each shift's in, out, break and hours; and the pay of every week they touch.
  const sheet = (e, from, to, now) => {
    const a = +new Date(from + 'T00:00'), b = +new Date(addDaysYmd(to, 1) + 'T00:00');
    const shifts = listShifts(db, { from: a, to: b, empId: e.id }), st = getSettings(db);
    const calcs = calcAll({ settings: st, shifts }, now);
    const days = [];
    for(let d = from; d <= to; d = addDaysYmd(d, 1)) days.push({ day: d, hours: 0, shifts: [] });
    for(const sh of shifts){
      const d = days.find(x => x.day === ymd(sh.in)), c = calcs.get(sh.id);
      if(!d) continue;
      d.hours += c.paid;
      d.shifts.push({ id: sh.id, in: sh.in, out: sh.out, paid: c.paid, breakMin: Math.round(c.ded),
        breaks: sh.breaks.map(x => ({ start: x.start, end: x.end })) });
    }
    // Pay for each week: what it comes to, what was paid (and when) and what is left.
    const data = loadData(db), pays = listPayments(db), weeks = [];
    for(let w0 = ymd(startOfWeek(new Date(from + 'T00:00'))); w0 <= to; w0 = addDaysYmd(w0, 7)){
      const w = payWeek(data, pays, e.id, new Date(w0 + 'T00:00'), now);
      weeks.push({ week: w0, amount: w ? w.ac + w.c : 0, paid: w ? w.acPaid + w.cPaid : 0, left: w?.left ?? 0,
        split: w?.row ? splitDetail(w.row, Number(st.tierHours) || 0) : null,
        payments: (w?.payments ?? []).map(p => ({ paidOn: p.paidOn, method: p.method, amount: p.amount })) });
    }
    return { from, to, today: ymd(now), days, total: days.reduce((t, d) => t + d.hours, 0), weeks };
  };

  // One week's timesheet (Mon–Sun of the given day) and its pay.
  r.get('/week', staff, (req, res) => {
    const now = clock(), q = String(req.query.week ?? '');
    const ws = /^\d{4}-\d{2}-\d{2}$/.test(q) ? startOfWeek(new Date(q + 'T00:00')) : startOfWeek(now);
    if(Number.isNaN(+ws)) throw new HttpError(422, 'Week must be a date (YYYY-MM-DD)');
    const sh = sheet(req.staff.emp, ymd(ws), ymd(addDays(ws, 6)), now);
    res.json({ week: sh.from, ...sh, pay: sh.weeks[0] });
  });

  // Any date range (up to 93 days): the same timesheet and the pay of each week in it.
  r.get('/range', staff, (req, res) => {
    const from = String(req.query.from ?? ''), to = String(req.query.to ?? ''), ok = x => /^\d{4}-\d{2}-\d{2}$/.test(x) && !Number.isNaN(+new Date(x + 'T00:00'));
    if(!ok(from) || !ok(to)) throw new HttpError(422, 'Choose a start and end date');
    if(to < from) throw new HttpError(422, 'The end date must be on or after the start date');
    if(addDaysYmd(from, 92) < to) throw new HttpError(422, 'Choose up to 3 months at a time');
    res.json(sheet(req.staff.emp, from, to, clock()));
  });

  // Own payment slips: the list, and one in full (only their own).
  r.get('/slips', staff, (req, res) => res.json(listSlips(db, req.staff.emp.id)));
  r.get('/slips/:id', staff, (req, res) => {
    const sl = getSlip(db, req.params.id);
    if(!sl || sl.empId !== req.staff.emp.id) throw new HttpError(404, 'Payment slip not found');
    res.json(sl);
  });

  r.get('/requests', staff, (req, res) => {
    res.json({ adjust: listAdjustRequests(db, req.staff.emp.id), leave: listLeaveRequests(db, req.staff.emp.id) });
  });

  const MAX_PENDING = 20;
  // A request to change one day's clock-in / clock-out. Nothing changes until an admin accepts it.
  r.post('/adjust-requests', staff, (req, res) => {
    const now = clock(), e = req.staff.emp, st = getSettings(db);
    const a = validateAdjustRequest(req.body, { today: ymd(now), maxHours: st.maxShiftHours });
    let orig = null;
    if(a.shiftId){
      orig = getShift(db, a.shiftId);
      if(!orig || orig.empId !== e.id || ymd(orig.in) !== a.day) throw new HttpError(422, 'That shift is not on this day');
    }
    if(pendingCount(db, 'adjust_requests', e.id) >= MAX_PENDING) throw new HttpError(422, 'You have too many requests waiting; ask your manager');
    if(listAdjustRequests(db, e.id).some(x => x.status === 'pending' && x.day === a.day && (x.shiftId ?? null) === a.shiftId))
      throw new HttpError(409, 'You already asked to change this day; wait for a reply');
    const id = addAdjustRequest(db, { ...a, empId: e.id, origIn: orig?.in ?? null, origOut: orig?.out ?? null }, now);
    addAudit(db, { ts: now, actor: e.name, action: 'Adjustment requested', detail: `${fmtDay(a.newIn)}: ${a.note}` });
    res.json({ id });
  });

  r.post('/leave-requests', staff, (req, res) => {
    const now = clock(), e = req.staff.emp, l = validateLeaveRequest(req.body);
    if(l.end < addDaysYmd(ymd(now), -31)) throw new HttpError(422, 'That leave is too far in the past');
    if(pendingCount(db, 'leave_requests', e.id) >= MAX_PENDING) throw new HttpError(422, 'You have too many requests waiting; ask your manager');
    const id = addLeaveRequest(db, { ...l, empId: e.id }, now);
    addAudit(db, { ts: now, actor: e.name, action: 'Leave requested', detail: `${leaveLabel(l.type)} ${l.start} to ${l.end}` });
    res.json({ id });
  });

  return r;
}
