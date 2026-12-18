// My Portal requests: staff ask for clock-time adjustments and leave; the admin accepts or declines them.
// Also the staff week timesheet and "Mark ticked paid" on the Payments tab.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { makeTestApp, loginAgent, d } from './helpers.js';
import { LEAVE_TYPES } from '../src/shared/requests.js';

const WEEK = '2026-10-26';   // the test clock starts Fri 30 Oct 2026, 12:00

async function setup(){
  const t = await makeTestApp();
  const a = await loginAgent(t.app);
  await a.put('/api/admin/settings').send({ breakRules: [] });
  const ann = (await a.post('/api/admin/employees').send({ name: 'Ann', pin: '1111', rate1: 25, rate2: 30, loginId: 'ann', password: 'secret12', email: 'ann@example.com' })).body.id;
  const mon = (await a.post('/api/admin/shifts').send({ empId: ann, in: d(2026, 10, 26, 9), out: d(2026, 10, 26, 17), breaks: [{ start: d(2026, 10, 26, 12), end: d(2026, 10, 26, 12, 30) }] })).body.id;
  await a.post('/api/admin/shifts').send({ empId: ann, in: d(2026, 10, 27, 9), out: d(2026, 10, 27, 13), breaks: [] });
  const s = request.agent(t.app);
  assert.equal((await s.post('/api/staff/login').send({ loginId: 'ann', password: 'secret12' })).status, 200);
  return { ...t, a, s, ann, mon };
}
const state = async a => (await a.get('/api/admin/state')).body;

test('staff week: paid hours per day and the week total; details in /me', async () => {
  const { s } = await setup();
  const w = (await s.get(`/api/staff/week?week=2026-10-28`)).body;
  assert.equal(w.week, WEEK, 'any day picks its Monday');
  assert.equal(w.days.length, 7);
  assert.equal(w.days[0].hours, 7.5, 'Mon 9–17 less a 30 min break taken (greater of policy and actual)');
  assert.equal(w.days[1].hours, 4);
  assert.equal(w.total, 11.5);
  assert.equal(w.days[0].shifts.length, 1);
  const me = (await s.get('/api/staff/me')).body;
  assert.equal(me.employee.email, 'ann@example.com');
  assert.equal(me.employee.loginId, 'ann');
  assert.equal(typeof me.balance, 'number');
});

test('adjustment request: pending until accepted, then the shift changes; undo puts it back', async () => {
  const { a, s, mon } = await setup();
  const bad = [
    [{ day: '2026-10-26', shiftId: mon, newIn: '08:00', newOut: '17:00', note: '' }, 'note required'],
    [{ day: '2026-11-05', newIn: '08:00', newOut: '17:00', note: 'x' }, 'future day'],
    [{ day: '2026-10-26', newIn: '8am', newOut: '17:00', note: 'x' }, 'bad time'],
    [{ day: '2026-10-27', shiftId: mon, newIn: '08:00', newOut: '17:00', note: 'x' }, 'shift on another day'],
  ];
  for(const [body, why] of bad) assert.equal((await s.post('/api/staff/adjust-requests').send(body)).status, 422, why);

  const r = await s.post('/api/staff/adjust-requests').send({ day: '2026-10-26', shiftId: mon, newIn: '08:00', newOut: '17:00', note: 'Started early' });
  assert.equal(r.status, 200);
  assert.equal((await s.post('/api/staff/adjust-requests').send({ day: '2026-10-26', shiftId: mon, newIn: '08:00', newOut: '17:00', note: 'again' })).status, 409, 'one pending per shift');
  let st = await state(a);
  assert.equal(st.adjustRequests[0].status, 'pending');
  assert.equal(st.adjustRequests[0].origIn, d(2026, 10, 26, 9));
  assert.equal(st.shifts.find(x => x.id === mon).in, d(2026, 10, 26, 9), 'nothing changes yet');

  assert.equal((await a.post(`/api/admin/adjust-requests/${r.body.id}/approve`).send({})).status, 200);
  st = await state(a);
  const sh = st.shifts.find(x => x.id === mon);
  assert.equal(sh.in, d(2026, 10, 26, 8)); assert.equal(sh.out, d(2026, 10, 26, 17));
  assert.equal(sh.breaks.length, 1, 'break inside the new times is kept');
  assert.equal(st.adjustRequests[0].status, 'approved');
  assert.equal((await a.post(`/api/admin/adjust-requests/${r.body.id}/approve`).send({})).status, 409, 'already decided');
  assert.equal((await s.get('/api/staff/week?week=2026-10-26')).body.days[0].hours, 8.5);

  assert.equal((await a.post('/api/admin/undo').type('json')).body.undone, 'Accept adjustment');
  st = await state(a);
  assert.equal(st.shifts.find(x => x.id === mon).in, d(2026, 10, 26, 9));
  assert.equal(st.adjustRequests[0].status, 'pending');
});

test('adjustment for a day with no shift creates one when accepted; decline keeps the timesheet', async () => {
  const { a, s, ann } = await setup();
  const add = (await s.post('/api/staff/adjust-requests').send({ day: '2026-10-28', newIn: '22:00', newOut: '06:00', note: 'Forgot to clock in' })).body.id;
  const no = (await s.post('/api/staff/adjust-requests').send({ day: '2026-10-29', newIn: '09:00', newOut: '12:00', note: 'Worked' })).body.id;
  assert.equal((await a.post(`/api/admin/adjust-requests/${no}/decline`).send({ reason: 'Not rostered' })).status, 200);
  assert.equal((await a.post(`/api/admin/adjust-requests/${add}/approve`).send({})).status, 200);
  const st = await state(a), mine = st.shifts.filter(x => x.empId === ann);
  assert.equal(mine.length, 3);
  const night = mine.find(x => x.in === d(2026, 10, 28, 22));
  assert.equal(night.out, d(2026, 10, 29, 6), 'out before in ends the next day');
  const mineReqs = (await s.get('/api/staff/requests')).body.adjust;
  assert.equal(mineReqs.find(x => x.id === no).status, 'declined');
  assert.equal(mineReqs.find(x => x.id === no).reason, 'Not rostered');
});

test('leave request: types from one list, accept / decline, staff see the status', async () => {
  const { app, a, s } = await setup();
  assert.ok(LEAVE_TYPES.some(([k]) => k === 'annual'));
  assert.equal((await s.post('/api/staff/leave-requests').send({ type: 'holiday', start: '2026-11-10', end: '2026-11-12' })).status, 422);
  assert.equal((await s.post('/api/staff/leave-requests').send({ type: 'annual', start: '2026-11-12', end: '2026-11-10' })).status, 422);
  const id = (await s.post('/api/staff/leave-requests').send({ type: 'annual', start: '2026-11-10', end: '2026-11-12', note: 'Trip' })).body.id;
  const id2 = (await s.post('/api/staff/leave-requests').send({ type: 'sick', start: '2026-10-30', end: '2026-10-30' })).body.id;
  assert.equal((await state(a)).leaveRequests.filter(x => x.status === 'pending').length, 2);
  await a.post(`/api/admin/leave-requests/${id}/approve`).send({});
  await a.post(`/api/admin/leave-requests/${id2}/decline`).send({ reason: 'Need a certificate' });
  const mine = (await s.get('/api/staff/requests')).body.leave;
  assert.equal(mine.find(x => x.id === id).status, 'approved');
  assert.equal(mine.find(x => x.id === id2).reason, 'Need a certificate');
  assert.equal((await request(app).get('/api/staff/requests')).status, 401, 'signed out: no requests');
});

test('mark ticked paid: several weeks and parts in one undoable action', async () => {
  const { a, ann } = await setup();
  for(const day of [19, 20, 21, 22]) await a.post('/api/admin/shifts').send({ empId: ann, in: d(2026, 10, day, 9), out: d(2026, 10, day, 17), breaks: [] });
  const r = await a.post('/api/admin/payments/mark-many').send({ empId: ann, paidOn: '2026-10-30',
    items: [{ week: '2026-10-19', method: 'bank' }, { week: '2026-10-19', method: 'cash' }, { week: WEEK, method: 'bank' }, { week: WEEK, method: 'bank' }] });
  assert.deepEqual(r.body, { ok: true, changed: 3, slipId: 1 }, 'duplicates ignored');
  let pays = (await state(a)).payments;
  assert.equal(pays.length, 3);
  assert.ok(pays.every(p => p.paidOn === '2026-10-30'));
  assert.equal((await a.post('/api/admin/payments/mark-many').send({ empId: ann, items: [{ week: WEEK, method: 'bank' }] })).body.changed, 0, 'nothing left');
  assert.equal((await a.post('/api/admin/payments/mark-many').send({ empId: ann, items: [] })).status, 422);
  assert.equal((await a.post('/api/admin/undo').type('json')).body.undone, 'Mark paid');
  pays = (await state(a)).payments;
  assert.equal(pays.length, 0);
});

test('deleting an employee takes their requests; undo brings them back', async () => {
  const { a, s, ann } = await setup();
  await s.post('/api/staff/leave-requests').send({ type: 'annual', start: '2026-11-10', end: '2026-11-12' });
  await a.delete(`/api/admin/employees/${ann}`).type('json');
  assert.equal((await state(a)).leaveRequests.length, 0);
  await a.post('/api/admin/undo').type('json');
  assert.equal((await state(a)).leaveRequests.length, 1);
});
