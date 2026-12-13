// Paid times: the clock times rounded to the nearest 5 minutes; the roster is no longer used for pay.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { paidSpan, shift, calcAll, rosterSpan, rosterWeek, roundTime } from '../src/shared/pay.js';
import { atLocal } from '../src/shared/format.js';

const DAY = '2026-10-27';
const t = (h, m = 0, s = 0) => new Date(2026, 9, 27, h, m, s).getTime();
const ST = { rounding: true, roundFrom: '2026-10-26',
  breakMode: 'policy', breakRules: [{ h: 4, m: 15 }, { h: 5, m: 30 }, { h: 7, m: 60 }, { h: 10, m: 90 }] };
const cafe = (start, end) => ({ type: 'CAFE', start, end });
const sh = (id, inTs, outTs, extra = {}) => ({ id, empId: 'e1', in: inTs, out: outTs, breaks: [], ...extra });
const paid = (inTs, outTs, st = ST, now) => paidSpan(sh('x', inTs, outTs), st, now);

test('rosterSpan builds local wall-clock times; overnight ends next day (DST safe)', () => {
  assert.deepEqual(rosterSpan(cafe('09:00', '17:00'), DAY), { S: t(9), E: t(17) });
  // Sydney DST ends 2027-04-04 03:00 → 02:00; a 22:00–06:00 entry on 04-03 must end at local 06:00 on 04-04.
  const { S, E } = rosterSpan(cafe('22:00', '06:00'), '2027-04-03');
  assert.equal(S, atLocal('2027-04-03', '22:00'));
  assert.equal(E, atLocal('2027-04-04', '06:00'));
  assert.equal(new Date(E).getHours(), 6);
});


test('clock in/out rounded to the nearest 5 minutes', () => {
  const table = [[t(9, 0), t(9, 0)], [t(9, 2), t(9, 0)], [t(9, 2, 29), t(9, 0)], [t(9, 2, 30), t(9, 5)], [t(9, 3), t(9, 5)],
    [t(9, 7), t(9, 5)], [t(9, 8), t(9, 10)], [t(16, 57, 40), t(17, 0)], [t(17, 22), t(17, 20)], [t(17, 23), t(17, 25)]];
  for(const [raw, want] of table){
    assert.equal(roundTime(raw), want, new Date(raw).toTimeString());
    assert.equal(paid(raw, t(20)).paidIn, want);
    assert.equal(paid(t(8), raw).paidOut, want);
  }
});

test('roster is ignored: no LATE / EARLY / OT, same result with or without a roster', () => {
  const data = { settings: ST, shifts: [sh('a', t(9, 8), t(16, 52))], roster: { [`${DAY}|e1`]: [cafe('09:00', '17:00')] } };
  const c = calcAll(data).get('a');
  assert.deepEqual([c.paidIn, c.paidOut, c.lateMin, c.earlyMin, c.overMin, c.roster], [t(9, 10), t(16, 50), 0, 0, 0, null]);
  assert.deepEqual(calcAll({ ...data, roster: {} }).get('a'), c);
});

test('no rounding before roundFrom or when switched off (exact times)', () => {
  assert.deepEqual(paid(t(9, 8), t(17, 3), { ...ST, roundFrom: '2026-11-02' }), { paidIn: t(9, 8), paidOut: t(17, 3), lateMin: 0, earlyMin: 0, overMin: 0 });
  assert.equal(paid(t(9, 8), t(17, 3), { ...ST, rounding: false }).paidIn, t(9, 8));
  assert.equal(paid(t(9, 8), t(17, 3), { ...ST, roundFrom: null }).paidOut, t(17, 3));
});

test('open shift rounds "now"; out never before in', () => {
  assert.equal(paid(t(9, 8), null, ST, t(12, 1)).paidOut, t(12, 0));
  const p = paid(t(9, 1), t(9, 2));
  assert.equal(p.paidOut, p.paidIn);
});

test('shift() pays the rounded span: 9:08–17:03 → 9:10–17:05 (7h55m) less the break', () => {
  const c = shift(sh('s', t(9, 8), t(17, 3)), ST);
  assert.equal(c.span, 7 + 55 / 60);
  assert.equal(c.ded, 60);
  assert.equal(c.paid, 6 + 55 / 60);
  assert.equal(c.total, 7 + 55 / 60);
});

test('rosterWeek hours use break rules; OFF counted', () => {
  const data = { settings: ST, adj: {}, shifts: [], employees: [{ id: 'e1', name: 'Ann', active: true }],
    roster: { '2026-10-26|e1': [cafe('10:00', '17:00')], '2026-10-27|e1': [cafe('09:00', '13:00'), { type: 'BAKERY', start: '17:00', end: '21:00' }],
      '2026-10-28|e1': [{ type: 'OFF', start: null, end: null }] } };
  const w = rosterWeek(data, new Date(2026, 9, 26));
  const row = w.rows.find(r => r.empId === 'e1');
  assert.deepEqual(row.days.slice(0, 3), [6, 7, 0]);
  assert.equal(row.total, 13);
  assert.equal(row.offDays, 1);
  assert.deepEqual(w.staffPerDay.slice(0, 3), [1, 1, 0]);
  assert.equal(w.total, 13);
});

