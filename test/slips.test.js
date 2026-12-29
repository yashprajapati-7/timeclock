// Payment slips saved with each payment, unpaid weeks counted from the first week worked, and exact seconds.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { makeTestApp, loginAgent, d } from './helpers.js';
import * as Pay from '../src/shared/pay.js';
import { DEFAULT_SETTINGS } from '../src/repo.js';

const WEEK = '2026-10-26';   // the test clock starts Fri 30 Oct 2026, 12:00

async function setup(){
  const t = await makeTestApp();
  const a = await loginAgent(t.app);
  await a.put('/api/admin/settings').send({ breakRules: [] });
  const add = (name, pin, login) => a.post('/api/admin/employees').send({ name, pin, rate1: 25, rate2: 30, loginId: login, password: 'secret12' });
  const ann = (await add('Ann', '1111', 'ann')).body.id, bob = (await add('Bob', '2222', 'bob')).body.id;
  // Last week (19 Oct): 2 days; this week (26 Oct): Monday.
  for(const day of [19, 20]) await a.post('/api/admin/shifts').send({ empId: ann, in: d(2026, 10, day, 9), out: d(2026, 10, day, 17), breaks: [] });
  await a.post('/api/admin/shifts').send({ empId: ann, in: d(2026, 10, 26, 9), out: d(2026, 10, 26, 13), breaks: [{ start: d(2026, 10, 26, 11), end: d(2026, 10, 26, 11, 15) }] });
  const s = request.agent(t.app);
  assert.equal((await s.post('/api/staff/login').send({ loginId: 'ann', password: 'secret12' })).status, 200);
  const b = request.agent(t.app);
  assert.equal((await b.post('/api/staff/login').send({ loginId: 'bob', password: 'secret12' })).status, 200);
  return { ...t, a, s, b, ann, bob };
}
const state = async a => (await a.get('/api/admin/state')).body;

test('with no payment recorded yet, finished weeks already worked show as owed', async () => {
  const { a, ann } = await setup();
  const st = await state(a);
  const h = Pay.payHistory(st, st.payments, ann, d(2026, 10, 30, 12));
  assert.equal(h.overdueWeeks.map(w => w.week).join(), '2026-10-19', 'last week counts, not only this week');
  assert.equal(h.overdue, 16 * 25);
  assert.equal(Pay.payTrackFrom({}, [], d(2026, 10, 30), st.shifts), '2026-10-19');
  assert.equal(Pay.payTrackFrom({ payTrackFrom: '2026-10-26' }, [], d(2026, 10, 30), st.shifts), '2026-10-26', 'the setting still wins');
  assert.equal(Pay.payTrackFrom({}, [{ week: '2026-10-26' }], d(2026, 10, 30), st.shifts), '2026-10-19', 'a later payment does not hide earlier weeks');
});

test('marking weeks paid saves a slip with the hours by day; staff see only their own; undo removes it', async () => {
  const { a, s, b, ann } = await setup();
  const r = await a.post('/api/admin/payments/mark-many').send({ empId: ann, paidOn: '2026-10-30',
    items: [{ week: '2026-10-19', method: 'bank' }, { week: WEEK, method: 'bank' }] });
  assert.equal(r.body.changed, 2);
  const st = await state(a);
  assert.equal(st.slips.length, 1);
  assert.deepEqual(st.slips[0].weeks, ['2026-10-19', WEEK]);
  assert.ok(st.payments.every(p => p.slipId === r.body.slipId));

  const sl = (await a.get(`/api/admin/slips/${r.body.slipId}`)).body;
  assert.equal(sl.total, 16 * 25 + 3.75 * 25);
  assert.equal(sl.data.name, 'Ann');
  const [w1, w2] = sl.data.weeks;
  assert.equal(w1.hours, 16);
  assert.equal(w1.days[0].shifts[0].hours, 8);
  assert.equal(w1.days[2].shifts.length, 0);
  assert.equal(w2.days[0].shifts[0].breakMin, 15);
  assert.equal(w2.hours, 3.75);
  assert.equal(w1.bank, 400);
  assert.equal(w1.left, 0);

  assert.equal((await s.get('/api/staff/slips')).body.length, 1);
  assert.equal((await s.get(`/api/staff/slips/${r.body.slipId}`)).body.total, sl.total);
  assert.equal((await b.get(`/api/staff/slips/${r.body.slipId}`)).status, 404, 'not someone else\'s');
  assert.equal((await b.get('/api/staff/slips')).body.length, 0);
  assert.equal((await a.get('/api/admin/slips/999')).status, 404);

  assert.equal((await a.post('/api/admin/undo').type('json')).body.undone, 'Mark paid');
  assert.equal((await state(a)).slips.length, 0);
  assert.equal((await state(a)).payments.length, 0);
});

test('recording a payment saves a slip; removing its last payment removes the slip, undo brings both back', async () => {
  const { a, ann } = await setup();
  const r = await a.post('/api/admin/payments').send({ empId: ann, week: '2026-10-19', method: 'cash', amount: 100, paidOn: '2026-10-29', note: 'part' });
  assert.ok(r.body.id && r.body.slipId);
  const sl = (await a.get(`/api/admin/slips/${r.body.slipId}`)).body;
  assert.equal(sl.data.cash, 100);
  assert.equal(sl.data.weeks[0].left, 300, '400 for the week, 100 paid');
  assert.equal(sl.data.note, 'part');
  await a.delete(`/api/admin/payments/${r.body.id}`).type('json');
  assert.equal((await state(a)).slips.length, 0);
  await a.post('/api/admin/undo').type('json');
  assert.equal((await state(a)).slips.length, 1);
  // The paid switch saves a slip too, and setting it unpaid drops it.
  const m = await a.post('/api/admin/payments/mark').send({ empId: ann, week: WEEK, method: 'bank', paid: true });
  assert.ok(m.body.slipId > r.body.slipId, 'slip numbers are never reused');
  await a.post('/api/admin/payments/mark').send({ empId: ann, week: WEEK, method: 'bank', paid: false });
  assert.equal((await state(a)).slips.length, 1);
});

test('deleting an employee takes their slips; undo brings them back', async () => {
  const { a, ann } = await setup();
  await a.post('/api/admin/payments/mark').send({ empId: ann, week: '2026-10-19', method: 'bank', paid: true });
  await a.delete(`/api/admin/employees/${ann}`).type('json');
  assert.equal((await state(a)).slips.length, 0);
  await a.post('/api/admin/undo').type('json');
  assert.equal((await state(a)).slips.length, 1);
});

test('exact shifts count to the second, not whole minutes per piece', () => {
  const st = { ...DEFAULT_SETTINGS, rounding: true, roundFrom: '2026-11-02', breakRoundFrom: '2026-11-02', breakRules: [] };
  const at = (h, m, s) => d(2026, 12, 14, h, m) + s * 1000;
  const sh = { id: 'x', in: at(9, 36, 45), out: at(14, 12, 16), breaks: [{ start: at(11, 35, 9), end: at(11, 50, 9) }] };
  const c = Pay.shift(sh, st, d(2026, 12, 20));
  const exact = (sh.out - sh.in - 15 * 60000) / 3600000;
  assert.ok(Math.abs(c.paid - exact) < 1e-9, `${c.paid} vs ${exact}`);
  assert.equal(c.ded, 15);
});

test('My Portal week: in, out, break and hours per shift, the week pay, paid and remaining; totals in /me; /me link', async () => {
  const { a, s, ann, app } = await setup();
  await a.post('/api/admin/payments').send({ empId: ann, week: WEEK, method: 'cash', amount: 30, paidOn: '2026-10-30' });
  const w = (await s.get(`/api/staff/week?week=${WEEK}`)).body;
  const sh = w.days[0].shifts[0];
  assert.equal(sh.in, d(2026, 10, 26, 9));
  assert.equal(sh.out, d(2026, 10, 26, 13));
  assert.equal(sh.breakMin, 15);
  assert.equal(sh.breaks.length, 1);
  assert.equal(sh.paid, 3.75);
  assert.equal(w.pay.amount, 3.75 * 25);
  assert.equal(w.pay.paid, 30);
  assert.equal(w.pay.left, 3.75 * 25 - 30);
  assert.deepEqual(w.pay.payments, [{ paidOn: '2026-10-30', method: 'cash', amount: 30 }]);
  const me = (await s.get('/api/staff/me')).body;
  assert.equal(me.earned, 16 * 25 + 3.75 * 25);
  assert.equal(me.paid, 30);
  assert.equal(me.balance, me.earned - me.paid);
  const r = await request(app).get('/me');
  assert.equal(r.status, 200);
  assert.match(r.text, /<title>My Portal<\/title>/);
});

test('My Portal date range: days, shifts and the pay of each week in it; bad ranges are refused', async () => {
  const { s } = await setup();
  const r = (await s.get('/api/staff/range?from=2026-10-19&to=2026-10-27')).body;
  assert.equal(r.days.length, 9);
  assert.equal(r.days[0].shifts[0].paid, 8);
  assert.equal(r.total, 16 + 3.75);
  assert.deepEqual(r.weeks.map(w => [w.week, w.amount]), [['2026-10-19', 400], ['2026-10-26', 3.75 * 25]]);
  assert.equal((await s.get('/api/staff/range?from=2026-10-27&to=2026-10-19')).status, 422);
  assert.equal((await s.get('/api/staff/range?from=2026-01-01&to=2026-10-19')).status, 422, 'up to 3 months');
  assert.equal((await s.get('/api/staff/range?from=x&to=2026-10-19')).status, 422);
  assert.equal((await request((await makeTestApp()).app).get('/api/staff/range?from=2026-10-19&to=2026-10-20')).status, 401);
  const w = (await s.get('/api/staff/week?week=2026-10-28')).body;
  assert.equal(w.week, WEEK);
  assert.equal(w.pay.amount, 3.75 * 25);
});

test('cancel a payment marked paid by mistake: its payments and slip go, undo brings them back', async () => {
  const { a, ann } = await setup();
  const r = await a.post('/api/admin/payments/mark-many').send({ empId: ann, paidOn: '2026-10-30',
    items: [{ week: '2026-10-19', method: 'bank' }, { week: WEEK, method: 'bank' }] });
  const c = await a.post(`/api/admin/slips/${r.body.slipId}/cancel`).type('json');
  assert.equal(c.body.removed, 2);
  let st = await state(a);
  assert.equal(st.payments.length, 0);
  assert.equal(st.slips.length, 0);
  assert.equal((await a.post('/api/admin/undo').type('json')).body.undone, 'Cancel payment');
  st = await state(a);
  assert.equal(st.payments.length, 2);
  assert.equal(st.slips.length, 1);
  assert.equal((await a.post('/api/admin/slips/999/cancel').type('json')).status, 404);
});
