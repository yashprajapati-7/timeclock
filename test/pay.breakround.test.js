import { test } from 'node:test';
import assert from 'node:assert/strict';
import { d } from './helpers.js';
import { roundBreak, shift } from '../src/shared/pay.js';

const rules = [{h:4,m:15},{h:5,m:30},{h:7,m:60},{h:10,m:90}];
const st = { breakMode: 'greater', breakRules: rules, breakRoundFrom: '2026-11-02' };

test('roundBreak: within 2 min of 15/30/45… → that figure, otherwise up to the next 5', () => {
  const table = { 0: 0, 2: 0, 3: 5, 6: 10, 13: 15, 17: 15, 18: 20, 20: 20, 27: 30, 28: 30, 30: 30, 32: 30,
    33: 35, 35: 35, 36: 40, 40: 40, 41: 45, 43: 45, 47: 45, 48: 50, 58: 60, 62: 60, 63: 65 };
  for(const [taken, counted] of Object.entries(table)) assert.equal(roundBreak(Number(taken)), counted, `${taken} min`);
});

const sixHours = (day, breakMin) => ({ in: d(2026,11,day,9), out: d(2026,11,day,15),
  breaks: breakMin ? [{ start: d(2026,11,day,12), end: d(2026,11,day,12,breakMin) }] : [] });

test('from breakRoundFrom: no break → nothing deducted; a break is rounded (rule not used)', () => {
  assert.equal(shift(sixHours(3, 0), st).ded, 0);
  assert.equal(shift(sixHours(3, 0), st).paid, 6);
  assert.equal(shift(sixHours(3, 29), st).ded, 30);
  assert.equal(shift(sixHours(3, 33), st).ded, 35);
  assert.equal(shift(sixHours(3, 12), st).ded, 15);    // only rounding, not the 30-min rule
  assert.equal(shift(sixHours(3, 29), st).actual, 29); // the real break is still shown
});

test('before breakRoundFrom (or when unset) the break mode still applies', () => {
  assert.equal(shift(sixHours(1, 0), st).ded, 30);     // Sun 1 Nov: old rule
  assert.equal(shift(sixHours(3, 0), { ...st, breakRoundFrom: null }).ded, 30);
});
