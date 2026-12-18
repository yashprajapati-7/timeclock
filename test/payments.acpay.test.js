// AC Pay (bank: first tierHours + allowances − deductions) and C Pay (cash: hours after), the Paid / Unpaid switch,
// overdue weeks, and the staff app (own shifts and payments with a login ID and password).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { makeTestApp, loginAgent, d, memDb } from './helpers.js';
import * as Pay from '../src/shared/pay.js';
import * as R from '../src/repo.js';
import { exportBackup, importBackup } from '../src/backup.js';
import { createApp } from '../src/app.js';

const WEEK = '2026-10-26';   // the test clock starts Fri 30 Oct 2026, 12:00

async function setup(){
  const t = await makeTestApp();
  const a = await loginAgent(t.app);
  await a.put('/api/admin/settings').send({ breakRules: [] });          // no break deduction: easy numbers
  const ann = (await a.post('/api/admin/employees').send({ name: 'Ann', pin: '1111', rate1: 25, rate2: 30 })).body.id;
  const fay = (await a.post('/api/admin/employees').send({ name: 'Fay', pin: '2222', rate1: 20, rate2: 20, payType: 'fixed' })).body.id;
  // Ann: Mon–Thu 9:00–17:00 = 32h → first 24h × 25 = 600 (AC), 8h × 30 = 240 (C)
  for(const day of [26, 27, 28, 29]) await a.post('/api/admin/shifts').send({ empId: ann, in: d(2026, 10, day, 9), out: d(2026, 10, day, 17), breaks: [] });
  await a.post('/api/admin/shifts').send({ empId: fay, in: d(2026, 10, 26, 9), out: d(2026, 10, 26, 14), breaks: [] });
  return { ...t, a, ann, fay };
}
const payments = async a => (await a.get('/api/admin/state')).body.payments;
const mark = (a, empId, method, paid, week = WEEK) => a.post('/api/admin/payments/mark').send({ empId, week, method, paid });

test('split: AC Pay = first tier hours (or salary) + allowances, C Pay = hours after − deductions; fixed rate all cash', () => {
  const row = (payType, o) => ({ e: { payType }, gross: 0, p1: 0, p2: 0, allow: 0, deduct: 0, net: 0, ...o });
  assert.deepEqual(Pay.split(row('hourly', { gross: 840, p1: 600, p2: 240, allow: 20, deduct: 5, net: 855 })), { ac: 620, c: 235 }, 'rent comes off cash');
  assert.deepEqual(Pay.split(row('fixed', { gross: 100, p1: 100, net: 100 })), { ac: 0, c: 100 });
  assert.deepEqual(Pay.split(row('salary', { gross: 900, net: 900 })), { ac: 900, c: 0 });
  // A deduction bigger than the C part takes the rest off the AC part.
  assert.deepEqual(Pay.split(row('hourly', { gross: 300, p1: 100, p2: 200, deduct: 150, net: 150 })), { ac: 100, c: 50 });
  assert.deepEqual(Pay.split(row('hourly', { gross: 640, p1: 571.74, p2: 68.26, deduct: 68.26, net: 571.74 })), { ac: 571.74, c: 0 }, 'AC Pay never cut');
  // Rent is only taken from the cash: week() caps it at the cash part, the rest is not taken (deductShort).
  const data = { settings: { tierHours: 24, breakRules: [], breakMode: 'actual' }, adj: {},
    employees: [{ id: 'p', name: 'P', payType: 'hourly', rate1: null, rate2: 22, acFixed: 571.74, active: true,
      fixedItems: [{ type: 'deduction', label: 'rent', amount: 220, from: '2026-01-05', to: null }] }],
    shifts: [{ id: 's', empId: 'p', in: new Date(2026, 11, 7, 9).getTime(), out: new Date(2026, 11, 7, 9).getTime() + 28.25 * 3600000, breaks: [] }] };
  const r = Pay.week(data, new Date(2026, 11, 7))[0];
  assert.equal(Math.round(r.p2 * 100) / 100, 93.5);
  assert.deepEqual([Math.round(r.deduct * 100) / 100, r.deductShort, r.deductFull], [93.5, 126.5, 220]);
  assert.deepEqual(Pay.split(r), { ac: 571.74, c: 0 }, 'AC Pay stays in full');
  const x = Pay.splitDetail(r, 24);
  assert.equal(x.acLabel, 'Fixed AC Pay (first 24h)');
  assert.deepEqual([x.acBase, x.cBase, x.fromCash, x.short, x.ac, x.c, x.dedName], [571.74, 93.5, 93.5, 126.5, 571.74, 0, 'rent']);
  // Salary staff have no cash part, so nothing is taken from them.
  const sal = Pay.week({ ...data, employees: [{ ...data.employees[0], payType: 'salary', weeklySalary: 900 }] }, new Date(2026, 11, 7))[0];
  assert.deepEqual([sal.deduct, sal.deductShort, Pay.split(sal).ac], [0, 220, 900]);
});

test('Paid / Unpaid switch records and removes AC Pay and C Pay; undo works', async () => {
  const { a, ann, fay } = await setup();
  assert.deepEqual((await mark(a, ann, 'bank', true)).body, { ok: true, changed: 1, slipId: 1 });
  assert.deepEqual((await mark(a, ann, 'bank', true)).body, { ok: true, changed: 0 }, 'already paid: nothing added');
  await mark(a, ann, 'cash', true);
  let p = await payments(a);
  assert.deepEqual(p.map(x => [x.method, x.amount, x.week, x.paidOn]), [['bank', 600, WEEK, '2026-10-30'], ['cash', 240, WEEK, '2026-10-30']]);
  // A part payment, then Paid only adds what is left.
  await mark(a, ann, 'cash', false);
  await a.post('/api/admin/payments').send({ empId: ann, week: WEEK, method: 'cash', amount: 40, paidOn: '2026-10-30' });
  await mark(a, ann, 'cash', true);
  assert.deepEqual((await payments(a)).filter(x => x.method === 'cash').map(x => x.amount), [40, 200]);
  // Unpaid removes every payment of that part; undo puts them back.
  assert.equal((await mark(a, ann, 'cash', false)).body.changed, 2);
  assert.equal((await payments(a)).filter(x => x.method === 'cash').length, 0);
  assert.match((await a.post('/api/admin/undo').send({})).body.undone, /C Pay unpaid/);
  assert.equal((await payments(a)).filter(x => x.method === 'cash').length, 2);
  // Fixed-rate staff have no AC Pay; their C Pay is all of it.
  assert.equal((await mark(a, fay, 'bank', true)).body.changed, 0);
  await mark(a, fay, 'cash', true);
  assert.deepEqual((await payments(a)).filter(x => x.empId === fay).map(x => [x.method, x.amount]), [['cash', 100]]);
  assert.equal((await mark(a, ann, 'bank', true, '2026-10-27')).status, 422, 'week must be a Monday');
  assert.equal((await mark(a, ann, 'cheque', true)).status, 422);
});

test('overdue: finished tracked weeks with pay still to give', async () => {
  const { a, db, ann, clock } = await setup();
  await mark(a, ann, 'bank', true);                         // first payment → tracking starts this week
  const now = clock() + 7 * 86400000;                       // a week later this week has ended
  let h = Pay.payHistory(R.loadData(db), R.listPayments(db), ann, now);
  assert.equal(h.overdue, 240);
  assert.deepEqual(h.overdueWeeks.map(w => [w.week, w.acLeft, w.cLeft]), [[WEEK, 0, 240]]);
  // Still the current week: not overdue yet.
  assert.equal(Pay.payHistory(R.loadData(db), R.listPayments(db), ann, clock()).overdue, 0);
  await mark(a, ann, 'cash', true);
  h = Pay.payHistory(R.loadData(db), R.listPayments(db), ann, now);
  assert.equal(h.overdue, 0);
  // The setting moves the start: weeks before it never count as overdue.
  R.setSettings(db, { payTrackFrom: '2026-11-02' });
  R.deletePayment(db, R.listPayments(db)[0].id);
  assert.equal(Pay.payHistory(R.loadData(db), R.listPayments(db), ann, now).overdue, 0);
});

test('staff app: login ID + password, own shifts and AC/C status only, sessions end on password change', async () => {
  const { app, a, ann, fay } = await setup();
  const emp = (await a.get('/api/admin/state')).body.employees.find(e => e.id === ann);
  const body = { name: 'Ann', pin: '1111', rate1: 25, rate2: 30, active: true };
  assert.equal((await a.put(`/api/admin/employees/${ann}`).send({ ...body, password: 'secret12' })).status, 422, 'password needs a login ID');
  assert.equal((await a.put(`/api/admin/employees/${ann}`).send({ ...body, loginId: 'ann', password: '123' })).status, 422, 'too short');
  assert.equal((await a.put(`/api/admin/employees/${ann}`).send({ ...body, loginId: 'Ann', password: 'secret12' })).status, 200);
  assert.equal((await a.put(`/api/admin/employees/${fay}`).send({ name: 'Fay', pin: '2222', rate1: 20, rate2: 20, payType: 'fixed', loginId: 'ANN' })).status, 422, 'login ID taken (any case)');
  const st = (await a.get('/api/admin/state')).body.employees.find(e => e.id === ann);
  assert.equal(st.loginId, 'Ann'); assert.equal(st.hasPassword, true);
  assert.ok(!JSON.stringify(await a.get('/api/admin/state').then(r => r.body)).includes('scrypt'), 'hash never sent to the browser');
  assert.equal(emp.hasPassword, false);

  assert.equal((await request(app).get('/api/staff/me')).status, 401);
  const wrong = await request(app).post('/api/staff/login').send({ loginId: 'ann', password: 'nope' });
  assert.equal(wrong.status, 401); assert.equal(wrong.body.remaining, 4);
  const s = request.agent(app);
  assert.equal((await s.post('/api/staff/login').send({ loginId: 'ann', password: 'secret12', remember: true })).status, 200);
  await mark(a, ann, 'bank', true);
  const me = (await s.get('/api/staff/me')).body;
  assert.equal(me.employee.name, 'Ann');
  assert.equal(me.weeks[0].week, WEEK);
  assert.equal(me.weeks[0].shifts.length, 4, 'only her own shifts');
  assert.deepEqual([me.weeks[0].ac, me.weeks[0].acLeft, me.weeks[0].c, me.weeks[0].cLeft], [600, 0, 240, 240]);
  assert.equal((await s.get('/api/admin/state')).status, 401, 'staff session is not an admin session');

  // Saving the employee without a password keeps it; a new password signs the staff app out.
  await a.put(`/api/admin/employees/${ann}`).send({ ...body, loginId: 'Ann' });
  assert.equal((await s.get('/api/staff/me')).status, 200);
  await a.put(`/api/admin/employees/${ann}`).send({ ...body, loginId: 'Ann', password: 'another1' });
  assert.equal((await s.get('/api/staff/me')).status, 401);
  assert.equal((await s.post('/api/staff/login').send({ loginId: 'ann', password: 'secret12' })).status, 401);
  assert.equal((await s.post('/api/staff/login').send({ loginId: 'ann', password: 'another1' })).status, 200);
  // Inactive staff cannot use it.
  await a.put(`/api/admin/employees/${ann}`).send({ ...body, loginId: 'Ann', active: false });
  assert.equal((await s.get('/api/staff/me')).status, 401);
  assert.equal((await s.post('/api/staff/login').send({ loginId: 'ann', password: 'another1' })).status, 401);
});

test('staff app: a short session expires after 15 idle minutes; 5 wrong passwords lock the sign-in', async () => {
  const { app, a, ann, clock } = await setup();
  await a.put(`/api/admin/employees/${ann}`).send({ name: 'Ann', pin: '1111', rate1: 25, rate2: 30, loginId: 'ann', password: 'secret12' });
  const s = request.agent(app);
  await s.post('/api/staff/login').send({ loginId: 'ann', password: 'secret12' });
  clock.advance(16 * 60000);
  assert.equal((await s.get('/api/staff/me')).status, 401);
  for(let i = 0; i < 4; i++) await request(app).post('/api/staff/login').send({ loginId: 'ann', password: 'x' });
  assert.equal((await request(app).post('/api/staff/login').send({ loginId: 'ann', password: 'x' })).status, 429);
  assert.equal((await request(app).post('/api/staff/login').send({ loginId: 'ann', password: 'secret12' })).status, 429);
});

test('backup keeps staff logins and passwords', async () => {
  const { a, db, ann, clock } = await setup();
  await a.put(`/api/admin/employees/${ann}`).send({ name: 'Ann', pin: '1111', rate1: 25, rate2: 30, loginId: 'ann', password: 'secret12' });
  const json = JSON.parse(JSON.stringify(exportBackup(db)));
  assert.match(json.employees.find(e => e.id === ann).passwordHash, /^scrypt\$/);
  const db2 = memDb();
  await importBackup(db2, json);
  const app2 = createApp({ db: db2, clock });
  assert.equal((await request(app2).post('/api/staff/login').send({ loginId: 'ann', password: 'secret12' })).status, 200);
});

test('fixed AC Pay: a set weekly bank amount for the first 24h (also in short weeks), Rate 2 per hour after', async () => {
  const { a, db } = await setup();
  const id = (await a.post('/api/admin/employees').send({ name: 'Yas', pin: '3333', rate1: 25, rate2: 30, acFixed: 650 })).body.id;
  assert.equal(R.getEmployee(db, id).acFixed, 650);
  const ws = new Date(WEEK + 'T00:00');
  // 20 h (under 24): still the full fixed amount, no C Pay.
  for(const day of [26, 27]) await a.post('/api/admin/shifts').send({ empId: id, in: d(2026, 10, day, 8), out: d(2026, 10, day, 18), breaks: [] });
  let w = Pay.payWeek(R.loadData(db), [], id, ws, d(2026, 10, 30, 12));
  assert.deepEqual([w.ac, w.c, w.row.net], [650, 0, 650]);
  // 30 h: fixed 650 AC + 6 h × 30 = 180 C.
  await a.post('/api/admin/shifts').send({ empId: id, in: d(2026, 10, 28, 8), out: d(2026, 10, 28, 18), breaks: [] });
  w = Pay.payWeek(R.loadData(db), [], id, ws, d(2026, 10, 30, 12));
  assert.deepEqual([w.ac, w.c, w.row.net], [650, 180, 830]);
  // No hours that week: nothing due.
  assert.equal(Pay.payWeek(R.loadData(db), [], id, new Date('2026-11-02T00:00'), d(2026, 11, 6, 12)).ac, 0);
  // Not hourly: the fixed amount is dropped.
  await a.put(`/api/admin/employees/${id}`).send({ name: 'Yas', pin: '3333', rate1: 25, rate2: 25, payType: 'fixed', acFixed: 650 });
  assert.equal(R.getEmployee(db, id).acFixed, null);
});
