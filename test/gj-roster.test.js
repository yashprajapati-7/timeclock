import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import request from 'supertest';
import { makeTestApp, loginAgent } from './helpers.js';
import * as R from '../src/repo.js';
import { ROOT } from '../src/config.js';

async function setup(){
  const x = await makeTestApp();
  const a = await loginAgent(x.app);
  const emp = (await a.post('/api/admin/employees').send({ name: 'AKA', pin: '1111', rate1: 20, role: 'Barista' })).body.id;
  return { ...x, a, emp };
}

test('the roster page reads Time Clock data in its own format', async () => {
  const { a, db, emp } = await setup();
  R.replaceRosterCell(db, emp, '2026-11-02', [{ type: 'BAKERY', start: '05:00', end: '13:00' }, { type: 'TRAINING', start: '14:00', end: '15:00' }]);
  R.replaceRosterCell(db, emp, '2026-11-03', [{ type: 'BAKERY YC' }]);
  const r = (await a.get('/api/admin/gj-roster')).body;
  assert.deepEqual(r.employees, [{ id: emp, name: 'AKA', role: 'Barista' }]);
  assert.deepEqual(r.shifts[`2026-11-02_${emp}`], [{ type: 'shift', category: 'BAKERY', start: '05:00', end: '13:00' }, { type: 'TRAINING', start: '14:00', end: '15:00' }]);
  assert.deepEqual(r.shifts[`2026-11-03_${emp}`], [{ type: 'BAKERY YC' }]);
});

test('saving changed days stores them in the database, undoable, and the sync leaves them alone', async () => {
  const { a, db, emp } = await setup();
  const r = await a.put('/api/admin/gj-roster/cells').send({ cells: {
    [`2026-11-02_${emp}`]: [{ type: 'shift', category: 'CAFE', start: '09:00', end: '17:00' }],
    [`2026-11-03_${emp}`]: [{ type: 'OFF' }],
  } });
  assert.equal(r.status, 200);
  assert.equal(r.body.saved, 2);
  assert.deepEqual(R.getRosterCell(db, emp, '2026-11-02').map(e => [e.type, e.start, e.end]), [['CAFE', '09:00', '17:00']]);
  assert.equal(R.rosterCellIsManual(db, emp, '2026-11-02'), true);

  await a.put('/api/admin/gj-roster/cells').send({ cells: { [`2026-11-03_${emp}`]: [] } });
  assert.deepEqual(R.getRosterCell(db, emp, '2026-11-03'), []);
  assert.equal(R.rosterCellIsManual(db, emp, '2026-11-03'), true, 'a cleared day is not filled in again');

  assert.equal((await a.get('/api/admin/state')).body.undoLabel, 'Edit roster');
  await a.post('/api/admin/undo').type('json');
  assert.equal(R.getRosterCell(db, emp, '2026-11-03')[0].type, 'OFF');
});

test('bad days are refused and nothing is saved', async () => {
  const { a, db, emp } = await setup();
  const bad = async cells => (await a.put('/api/admin/gj-roster/cells').send({ cells })).status;
  assert.equal(await bad({ [`2026-02-30_${emp}`]: [{ type: 'OFF' }] }), 422);
  assert.equal(await bad({ '2026-11-02_nobody': [{ type: 'OFF' }] }), 404);
  assert.equal(await bad({ [`2026-11-02_${emp}`]: [{ type: 'shift', category: 'CAFE', start: '9', end: '5' }] }), 422);
  assert.equal(await bad({ [`2026-11-04_${emp}`]: [{ type: 'OFF' }], [`2026-11-05_${emp}`]: [{ type: 'NOPE' }] }), 422);
  assert.deepEqual(R.listRoster(db), {});
});

test('staff: add gives a clock-in code, edit renames, remove sets Inactive and keeps the roster', async () => {
  const { a, db, emp } = await setup();
  const add = (await a.post('/api/admin/gj-roster/staff').send({ name: '  SMRITI ', role: '' })).body;
  assert.equal(add.name, 'SMRITI');
  assert.match(add.pin, /^\d{4}$/);
  assert.notEqual(add.pin, '1111');
  assert.equal(R.getEmployee(db, add.id).active, true);

  assert.equal((await a.put(`/api/admin/gj-roster/staff/${emp}`).send({ name: 'AKA K', role: 'Cafe' })).status, 200);
  const e = R.getEmployee(db, emp);
  assert.equal(e.name, 'AKA K');
  assert.equal(e.role, 'Cafe');
  assert.equal(e.pin, '1111');
  assert.equal(e.rate1, 20);

  R.replaceRosterCell(db, emp, '2026-11-02', [{ type: 'OFF' }]);
  assert.equal((await a.delete(`/api/admin/gj-roster/staff/${emp}`).type('json')).status, 200);
  assert.equal(R.getEmployee(db, emp).active, false);
  assert.equal(R.getRosterCell(db, emp, '2026-11-02').length, 1);
  assert.deepEqual((await a.get('/api/admin/gj-roster')).body.employees.map(x => x.name), ['SMRITI']);
  assert.equal((await a.post('/api/admin/gj-roster/staff').send({ name: ' ' })).status, 422);
});

test('the roster page needs the admin sign-in; the page may be framed by Time Clock only', async () => {
  const { app } = await setup();
  assert.equal((await request(app).get('/api/admin/gj-roster')).status, 401);
  assert.equal((await request(app).put('/api/admin/gj-roster/cells').send({ cells: {} })).status, 401);
  const page = await request(app).get('/roster.html');
  assert.equal(page.status, 200);
  assert.equal(page.headers['x-frame-options'], 'SAMEORIGIN');
});

test('roster page keeps the GJ 06 layout and saves to the database', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public/roster.html'), 'utf8');
  for(const s of ['GJ 06 Roster', "showPage('overview')", "showPage('staff')", 'applyPreset(\'BAKERY YC\')', 'applyTraining()', 'openCalc()', 'savePDF()', 'copyToNextWeek()', 'clearWeek()', 'print-logo-img'])
    assert.ok(html.includes(s), s);
  assert.ok(html.includes("'/api/admin/gj-roster'"));
  assert.ok(!html.includes('localStorage'), 'not stored in the browser');
  assert.ok(!html.includes('toISOString().slice(0,10)'), 'days are local dates');
  const js = fs.readFileSync(path.join(ROOT, 'public/app.js'), 'utf8');
  assert.ok(js.includes('src="/roster.html"'));
});
