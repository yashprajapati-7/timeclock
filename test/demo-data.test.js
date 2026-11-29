// Demo employee script: adds Yash Prajapati with a staff login, shifts and payments; runs once; removes cleanly.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { memDb, d } from './helpers.js';
import { addDemo, removeDemo, findDemo, DEMO } from '../scripts/demo-data.js';
import * as R from '../src/repo.js';
import * as Pay from '../src/shared/pay.js';
import { createApp } from '../src/app.js';

test('demo data: shifts, overdue and staff login; second run changes nothing; remove cleans up', async () => {
  const db = memDb(), now = d(2026, 11, 26, 12);            // Thursday
  R.createEmployee(db, { id: 'x', name: 'Other', pin: '2424', active: true }, 0);
  const r = await addDemo(db, now);
  assert.notEqual(r.pin, '2424', 'picks a free kiosk code');
  assert.equal(await addDemo(db, now), null);
  const e = findDemo(db);
  assert.equal(e.loginId, 'yash'); assert.equal(e.hasPassword, true);
  assert.equal(R.listShifts(db, { empId: e.id }).length, 3 * 5 + 3, '3 full weeks + Mon–Wed this week');
  const h = Pay.payHistory(R.loadData(db), R.listPayments(db), e.id, now);
  assert.equal(h.weeks[0].week, '2026-11-23');
  // Default break rules: 8.5 h span − 60 min = 7.5 paid h a day, 37.5 a week → AC 24 × 25 = 600, C 13.5 × 30 = 405.
  assert.deepEqual([h.weeks[1].ac, h.weeks[1].c], [600, 405]);
  assert.equal(h.overdue, 405 + 600 + 405, '2 weeks ago C Pay, last week both');
  assert.equal(h.weeks.find(w => w.week === '2026-11-02').left, 0, '3 weeks ago fully paid');
  assert.equal(e.acFixed, 600, 'demo uses a fixed AC Pay');
  const app = createApp({ db, clock: () => now });
  assert.equal((await request(app).post('/api/staff/login').send({ loginId: DEMO.loginId, password: DEMO.password })).status, 200);
  assert.equal(removeDemo(db, now), true);
  assert.equal(findDemo(db), null);
  for(const t of ['shifts', 'payments', 'roster']) assert.equal(db.get(`SELECT COUNT(*) n FROM ${t}`).n, 0, t);
  assert.equal(R.listEmployees(db).length, 1);
});
