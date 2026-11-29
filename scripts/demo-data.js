// Demo employee "Yash Prajapati" with a staff app login, 4 weeks of shifts and some payments, to try the
// Adjustment / Payments tabs and the My pay staff app.
// Usage: node scripts/demo-data.js            add (does nothing if the demo employee already exists)
//        node scripts/demo-data.js --remove   remove the demo employee and everything of theirs
//        add --db <path> to use another database file
import { randomUUID } from 'node:crypto';
import { loadConfig } from '../src/config.js';
import { openDb, migrate } from '../src/db.js';
import * as R from '../src/repo.js';
import { hashPin } from '../src/auth/hash.js';
import { startOfWeek, addDays, ymd } from '../src/shared/format.js';
import * as Pay from '../src/shared/pay.js';

export const DEMO = { name: 'Yash Prajapati', loginId: 'yash', password: 'yash1234', rate1: 25, rate2: 30, acFixed: 600 };
const at = (day, h, m = 0) => { const d = new Date(day); d.setHours(h, m, 0, 0); return d.getTime(); };

export function findDemo(db){
  return R.listEmployees(db).find(e => e.loginId.toLowerCase() === DEMO.loginId && e.name === DEMO.name) ?? null;
}

export function removeDemo(db, now = Date.now()){
  const e = findDemo(db);
  if(!e) return false;
  db.tx(() => {
    for(const t of ['payments', 'shifts', 'roster', 'adjustments', 'staff_sessions']) db.run(`DELETE FROM ${t} WHERE emp_id = ?`, e.id);
    R.deleteEmployee(db, e.id);
    R.addAudit(db, { ts: now, actor: 'System', action: 'Demo data removed', detail: DEMO.name });
  });
  return true;
}

// Mon–Fri 9:00–17:30 with a 30-minute break (paid hours follow the break rules; over 24 h a week → some C Pay),
// for the last 3 weeks and this week up to yesterday. Payments: 3 weeks ago all paid, 2 weeks ago only AC Pay paid,
// last week nothing paid (so both show as overdue), this week not paid yet.
export async function addDemo(db, now = Date.now()){
  if(findDemo(db)) return null;
  if(R.loginTaken(db, DEMO.loginId)) throw new Error(`Login ID "${DEMO.loginId}" is already used by another employee`);
  const used = new Set(R.listEmployees(db).map(e => e.pin));
  const pin = ['2424', ...Array.from({ length: 10000 }, (_, i) => String(i).padStart(4, '0'))].find(p => !used.has(p));
  const passwordHash = await hashPin(DEMO.password);
  const id = randomUUID(), thisWeek = startOfWeek(now), today = ymd(now);
  db.tx(() => {
    R.createEmployee(db, { id, name: DEMO.name, pin, rate1: DEMO.rate1, rate2: DEMO.rate2, acFixed: DEMO.acFixed, active: true, payType: 'hourly',
      loginId: DEMO.loginId, passwordHash }, now);
    for(let w = -3; w <= 1; w++){
      const ws = addDays(thisWeek, 7 * w);
      for(let d = 0; d < 5; d++){
        const day = addDays(ws, d), key = ymd(day);
        R.replaceRosterCell(db, id, key, [{ type: 'CAFE', start: '09:00', end: '17:30' }]);
        if(w > 0 || key >= today) continue;
        R.saveShift(db, { id: randomUUID(), empId: id, in: at(day, 9), out: at(day, 17, 30), breaks: [{ start: at(day, 12, 30), end: at(day, 13) }] });
      }
    }
    // Pay exactly what the app works out for those weeks (it depends on the break and rounding settings).
    const data = R.loadData(db), due = w => Pay.payWeek(data, [], id, addDays(thisWeek, 7 * w), now);
    const pay = (w, method) => {
      const x = due(w), amount = method === 'bank' ? x.ac : x.c;
      if(amount > 0) R.addPayment(db, { empId: id, week: x.week, paidOn: ymd(addDays(thisWeek, 7 * w + 7)), method, amount, note: 'demo' }, now);
    };
    pay(-3, 'bank'); pay(-3, 'cash');
    pay(-2, 'bank');
    R.addAudit(db, { ts: now, actor: 'System', action: 'Demo data added', detail: `${DEMO.name} (login ${DEMO.loginId}, code ${pin})` });
  });
  return { id, pin };
}

if(import.meta.url === `file://${process.argv[1].replace(/\\/g, '/')}` || process.argv[1]?.endsWith('demo-data.js')){
  const args = process.argv.slice(2);
  const db = openDb(args.includes('--db') ? args[args.indexOf('--db') + 1] : loadConfig().dbPath);
  migrate(db);
  try{
    if(args.includes('--remove')) console.log(removeDemo(db) ? `Removed ${DEMO.name}.` : `${DEMO.name} (demo) not found.`);
    else{
      const r = await addDemo(db);
      console.log(r ? `Added ${DEMO.name}: kiosk code ${r.pin}, staff login "${DEMO.loginId}" / password "${DEMO.password}".`
        : `${DEMO.name} (demo) already exists; nothing changed.`);
    }
  }catch(e){ console.error(e.message); process.exitCode = 1; }
  finally{ db.close(); }
}
