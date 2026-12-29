import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeTestApp, loginAgent } from './helpers.js';
import * as R from '../src/repo.js';
import { syncRoster, startRosterSync } from '../src/roster-sync.js';
import { openDb, migrate } from '../src/db.js';
import { migrations } from '../src/migrations.js';
import { loadConfig } from '../src/config.js';

// Fake clock: Fri 30 Oct 2026 12:00 → today is 2026-10-30.
const CAFE = (start, end) => ({ type: 'shift', category: 'CAFE', start, end });
const source = () => ({
  employees: [{ id: 1, name: 'AKA' }, { id: 2, name: 'BOB' }, { id: 3, name: 'ZED' }],
  shifts: {
    '2026-10-27_1': [CAFE('09:00', '15:00')],   // past, empty here → filled
    '2026-10-28_1': [CAFE('11:00', '19:00')],   // past, already has a roster here → kept
    '2026-10-30_1': [CAFE('08:00', '12:00')],   // today, empty → filled
    '2026-11-02_1': [CAFE('12:00', '20:00')],   // future, differs → updated
    '2026-11-03_2': [CAFE('06:00', '10:00')],   // future, typed in Time Clock → kept
    '2026-10-20_2': [CAFE('09:00', '17:00')],   // past, week already paid → kept
    '2026-11-04_3': [CAFE('09:00', '17:00')],   // not in Time Clock → never created
  },
});
const jsonFetch = (body, calls = []) => async url => { calls.push(url); return new Response(JSON.stringify(body), { status: 200 }); };
const cell = (db, emp, day) => R.getRosterCell(db, emp, day).map(e => `${e.type} ${e.start ?? ''}-${e.end ?? ''}`).join(',');

async function setup(fetch = jsonFetch(source())){
  const x = await makeTestApp({ fetch });
  const a = await loginAgent(x.app);
  const e1 = (await a.post('/api/admin/employees').send({ name: 'AKA', pin: '1111', rate1: 20 })).body.id;
  const e2 = (await a.post('/api/admin/employees').send({ name: 'BOB', pin: '2222', rate1: 20 })).body.id;
  R.replaceRosterCell(x.db, e1, '2026-10-28', [{ type: 'CAFE', start: '09:00', end: '17:00' }]);
  R.replaceRosterCell(x.db, e1, '2026-11-02', [{ type: 'CAFE', start: '09:00', end: '17:00' }]);
  assert.equal((await a.put(`/api/admin/roster/${e2}/2026-11-03`).send({ entries: [{ type: 'CAFE', start: '10:00', end: '14:00' }] })).status, 200);
  assert.equal((await a.post('/api/admin/payments').send({ empId: e2, week: '2026-10-19', paidOn: '2026-10-26', method: 'cash', amount: 50 })).status, 200);
  R.setSettings(x.db, { rosterImport: { offsetDays: 0, idMap: {} } });
  return { ...x, a, e1, e2 };
}

test('sync fills and updates from the roster app but keeps past, typed and paid days', async () => {
  const { a, db, e1, e2 } = await setup();
  const r = (await a.post('/api/admin/roster/sync').send({})).body;
  assert.equal(r.ok, true);
  assert.equal(r.filled, 2);
  assert.equal(r.updated, 1);
  assert.equal(r.skippedManual, 1);
  assert.equal(r.skippedPaid, 1);
  assert.deepEqual(r.unknownStaff, ['ZED']);
  assert.equal(cell(db, e1, '2026-10-27'), 'CAFE 09:00-15:00');
  assert.equal(cell(db, e1, '2026-10-28'), 'CAFE 09:00-17:00');
  assert.equal(cell(db, e1, '2026-10-30'), 'CAFE 08:00-12:00');
  assert.equal(cell(db, e1, '2026-11-02'), 'CAFE 12:00-20:00');
  assert.equal(cell(db, e2, '2026-11-03'), 'CAFE 10:00-14:00');
  assert.equal(cell(db, e2, '2026-10-20'), '');
  assert.equal(R.listEmployees(db).length, 2);

  const s = (await a.get('/api/admin/state')).body;
  assert.equal(s.rosterSync.ok, true);
  assert.equal(s.rosterSync.lastDay, '2026-11-04');
  assert.match((await a.get('/api/admin/audit?q=roster sync')).body[0].detail, /2 filled, 1 updated/);

  const again = (await a.post('/api/admin/roster/sync').send({})).body;
  assert.equal(again.filled + again.updated, 0);
});

test('a roster day changed in Time Clock after a sync stays as typed', async () => {
  const { a, db, e1 } = await setup();
  await a.post('/api/admin/roster/sync').send({});
  await a.put(`/api/admin/roster/${e1}/2026-11-02`).send({ entries: [{ type: 'OFF' }] });
  await a.post('/api/admin/roster/sync').send({});
  assert.equal(cell(db, e1, '2026-11-02'), 'OFF -');
});

test('days and weeks cleared in Time Clock are not filled in again', async () => {
  const { a, db, e1 } = await setup();
  await a.post('/api/admin/roster/sync').send({});
  await a.put(`/api/admin/roster/${e1}/2026-10-30`).send({ entries: [] });
  await a.post('/api/admin/roster/clear-week').send({ week: '2026-11-02' });
  const r = (await a.post('/api/admin/roster/sync').send({})).body;
  assert.equal(r.filled + r.updated, 0);
  assert.equal(cell(db, e1, '2026-10-30'), '');
  assert.equal(cell(db, e1, '2026-11-02'), '');
});

test('rosters stored before the sync existed are kept (migration 9)', () => {
  const db = openDb(':memory:');
  migrate(db, migrations.slice(0, 8));
  db.run("INSERT INTO employees (id, name, pin, rate1, rate2, active, created_at) VALUES ('e1', 'AKA', '1111', 0, 0, 1, 1)");
  db.run("INSERT INTO roster (emp_id, day, type, position) VALUES ('e1', '2026-11-02', 'OFF', 0)");
  migrate(db);
  assert.equal(R.rosterCellIsManual(db, 'e1', '2026-11-02'), true);
});

test('copied weeks count as typed in Time Clock', async () => {
  const { a, db, e1 } = await setup();
  R.replaceRosterCell(db, e1, '2026-10-26', [{ type: 'OFF' }]);
  await a.post('/api/admin/roster/copy-week').send({ week: '2026-10-26' });
  assert.equal(R.rosterCellIsManual(db, e1, '2026-11-02'), true);
  assert.equal(R.rosterCellIsManual(db, e1, '2026-10-26'), false);
});

test('sync needs a first import, and reports a failed fetch without changing anything', async () => {
  const x = await makeTestApp({ fetch: jsonFetch(source()) });
  assert.match((await syncRoster({ db: x.db, fetch: jsonFetch(source()), url: 'http://x', now: x.clock() })).skippedReason, /import the roster once/);

  const { a, db } = await setup(async () => { throw new Error('down'); });
  const before = JSON.stringify(R.listRoster(db));
  const r = (await a.post('/api/admin/roster/sync').send({})).body;
  assert.equal(r.ok, false);
  assert.match(r.error, /Could not reach/);
  assert.equal(JSON.stringify(R.listRoster(db)), before);
  assert.equal((await a.get('/api/admin/state')).body.rosterSync.ok, false);
});

test('timer setting: 10 minutes by default, 0 turns it off', () => {
  assert.equal(loadConfig({}).rosterSyncMin, 10);
  assert.equal(loadConfig({ ROSTER_SYNC_MIN: '0' }).rosterSyncMin, 0);
  assert.equal(loadConfig({ ROSTER_SYNC_MIN: '5' }).rosterSyncMin, 5);
  const stop = startRosterSync({ db: null, url: 'x', minutes: 0 });
  stop();
});
