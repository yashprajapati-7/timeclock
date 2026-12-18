// Clock-in only from approved IP addresses, and exact clock times (no rounding) from EXACT_FROM on.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { makeTestApp, loginAgent, d } from './helpers.js';
import * as Pay from '../src/shared/pay.js';
import { DEFAULT_SETTINGS } from '../src/repo.js';
import { normalizeIp } from '../src/validate.js';

test('kiosk works only from the approved IP addresses; none set = anywhere', async () => {
  const { app } = await makeTestApp();
  const a = await loginAgent(app);
  await a.post('/api/admin/employees').send({ name: 'Ann', pin: '1111', rate1: 25, rate2: 30 });
  const me = (await a.get('/api/admin/my-ip')).body.ip;
  assert.ok(me, 'admin sees this device address');
  assert.equal((await request(app).post('/api/kiosk/identify').send({ pin: '1111' })).status, 200, 'no list: allowed');

  assert.equal((await a.put('/api/admin/settings').send({ kioskIps: ['not-an-ip'] })).status, 422);
  assert.equal((await a.put('/api/admin/settings').send({ kioskIps: '203.0.113.25, 198.51.100.7' })).status, 200);
  assert.deepEqual((await a.get('/api/admin/state')).body.settings.kioskIps, ['203.0.113.25', '198.51.100.7']);
  const blocked = await request(app).post('/api/kiosk/punch').send({ pin: '1111', type: 'in' });
  assert.equal(blocked.status, 403);
  assert.match(blocked.body.error, /only allowed at work/);
  assert.equal((await request(app).get('/api/kiosk/info')).body.allowedHere, false);

  await a.put('/api/admin/settings').send({ kioskIps: ['203.0.113.25', me] });
  assert.equal((await request(app).post('/api/kiosk/punch').send({ pin: '1111', type: 'in' })).status, 200, 'approved address');
  assert.equal((await request(app).get('/api/kiosk/info')).body.allowedHere, true);
  assert.equal(normalizeIp('::ffff:10.0.0.5'), '10.0.0.5');
});

test('from EXACT_FROM on, clock times and breaks are not rounded; earlier shifts keep their rounding', () => {
  const st = { ...DEFAULT_SETTINGS, rounding: true, roundFrom: '2026-11-02', breakRoundFrom: '2026-11-02', breakRules: [] };
  const sh = (y, m, day) => ({ id: 'x', in: d(y, m, day, 9, 7), out: d(y, m, day, 17, 2), breaks: [{ start: d(y, m, day, 12), end: d(y, m, day, 12, 32) }] });
  const before = Pay.shift(sh(2026, 12, 7), st, d(2026, 12, 20));
  assert.equal(before.paidIn, d(2026, 12, 7, 9, 5), 'old week: 9:07 → 9:05');
  assert.equal(before.ded, 30, 'old week: 32 min break → 30');
  assert.equal(Pay.EXACT_FROM, '2026-12-14');
  const after = Pay.shift(sh(2026, 12, 14), st, d(2026, 12, 20));
  assert.equal(after.paidIn, d(2026, 12, 14, 9, 7), 'exact clock-in');
  assert.equal(after.paidOut, d(2026, 12, 14, 17, 2), 'exact clock-out');
  assert.equal(after.ded, 32, 'exact break');
  assert.equal(after.paid, (7 * 60 + 55 - 32) / 60);
});
