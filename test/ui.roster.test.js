// UI source checks for the roster/pay-rules screens (plan Tasks 33–42). Behaviour is covered by the API tests.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from '../src/config.js';

const js = fs.readFileSync(path.join(ROOT, 'public/app.js'), 'utf8');
const css = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
const has = (s, what = s) => assert.ok(js.includes(s), `app.js should contain: ${what}`);

test('admin shell: Roster tab, colour classes, kiosk stays plain', () => {
  has("['roster','Roster']");
  has("app.className = 'admin'");
  has("app.className = ''");
  has('style="--tab:var(--c-${k});--tab-soft:var(--c-${k}-soft)"', 'per-tab colour');
});

test('roster page: grid, cell editor, copy/clear/pdf; no old-roster import or hours PDF', () => {
  for(const s of ['class="roster-grid"', 'data-act="rosterCell"', 'data-submit="rosterAdd"', 'data-act="rosterPreset"',
    '/api/admin/roster/copy-week', 'rosterCopyEmp', '/api/admin/roster/clear-week', '/api/admin/export/roster.pdf', 'parseShortTime'])
    has(s);
  for(const s of ['Import old roster', 'Hours PDF', '/api/admin/roster/import', 'roster-hours.pdf']) assert.ok(!js.includes(s), `removed: ${s}`);
  assert.match(css, /\.roster-grid[^{]*\{[^}]*border-collapse:separate/);
  assert.match(css, /\.roster-grid [^{]*\.rname[^{]*\{[^}]*position:sticky/);
});

test('employees: pay type, salary, contact, dates, fixed items', () => {
  for(const n of ['payType', 'weeklySalary', 'email', 'phone', 'birthday', 'startDate']) has(`name="${n}"`);
  has('value="fixed"', 'fixed rate pay type');
  has('data-act="addFixedItem"');
  // Compact list: name, pay, status; a click opens the full details.
  has('<tr class="click" data-act="editEmp"');
  has('data-act="addEmp"');
  has('empNew()');
});

test('report: Gross removed, salary and late shown, payslips not emailed', () => {
  assert.ok(!js.includes("th('gross'"));
  assert.ok(!js.includes('data-label="Gross"'));
  assert.doesNotMatch(js.slice(js.indexOf('const SORTS'), js.indexOf('const SORTS') + 200), /gross/);
  has('data-label="Salary"');
  has('data-act="payslip"');
  for(const s of ['/api/admin/payslips/email', 'data-act="emailAll"', 'data-act="emailPayslip"']) assert.ok(!js.includes(s), `removed: ${s}`);
});

test('dashboard has no hours charts; no Adjustment or Audit Log tab', () => {
  for(const s of ['Paid hours by day', 'Paid hours by employee', 'function barChart', 'function timeline',
    "['shifts','Adjustment']", "['audit','Audit Log']", 'data-act="addShiftDay"', 'data-submit="shiftSave"']) assert.ok(!js.includes(s), `removed: ${s}`);
});

test('payments: every employee as a card, tick the ones paid, record a payment; My Portal', () => {
  assert.ok(!js.includes('data-change="payEmp"'), 'no employee dropdown on Payments');
  has('data-act="payOpen"'); has('data-submit="payTicked"'); has('data-submit="payRecord"');
  has('data-act="payWeekDays"'); has('data-act="slipOpen"'); has('data-act="staffSlip"'); has('data-act="slipPrint"'); has('/api/staff/slips'); has('Payment slips'); has('data-act="copyPortal"'); has('data-act="copyInvite"'); has('<th>Break</th>'); has('Remaining balance'); has('data-act="staffRangeTab"'); has('/api/staff/range'); has('data-act="slipCancel"'); has('data-act="onClockOpen"');
  has('/api/admin/payments/mark-many');
  has('Owed to staff');
  has("'AC Pay'"); has("'C Pay'");
  has('data-act="payMark"');
  has('/api/admin/payments/mark');
  has('Pay.payHistory(');
  has('name="payTrackFrom"');
  has('data-act="openStaff"');
  has('/api/staff/login'); has('/api/staff/me'); has('/api/staff/logout');
  has('name="loginId"'); has('name="password"');
  has('My Portal');
  for(const t of ["['pay', 'My Pay']", "['details', 'My Details']", "['leave', 'Request Leave']", "['rewards', 'My Rewards']"]) has(t);
  has('data-act="staffAdjustDay"'); has('/api/staff/adjust-requests'); has('/api/staff/leave-requests');
  has("['requests','Requests']"); has('data-act="reqApprove"'); has('data-act="reqDecline"');
});

test('shifts, dashboard, settings, kiosk', () => {
  has('<th>Hours</th>');   // My Pay timesheet: Date and Hours worked only
  assert.ok(!js.includes('OT ${c.overMin}m'), 'no roster-based OT tag');
  assert.ok(!js.includes('name="otApproved"'), 'no approve-overtime box');
  has('Coming up');
  has('Pay.upcoming(');
  assert.ok(!js.includes('<h3>Alerts'), 'dashboard alerts panel removed');
  for(const s of ['name="roundFrom"', 'name="roundGraceMin"', 'name="breakRoundFrom"', 'Round clock in/out']) assert.ok(!js.includes(s), `no rounding setting: ${s}`);
  has('name="kioskIps"'); has('/api/admin/my-ip');
  has('Rostered today');
});

test('roster edits are drafts until "Save roster"; no late check on the roster page', () => {
  has('data-act="rosterSave"');
  has('function editRosterDraft');
  has('data-act="rosterSaveAll"');
  has('data-act="rosterDiscard"');
  has('function saveRoster');
  assert.ok(!js.includes('data-act="rosterStartLate"'));
  assert.ok(!js.includes('Late check is off.'), 'no instruction text');
  assert.doesNotMatch(js, /rosterPreset: d => saveRosterCell/);
});


