// Public kiosk API. Responses only ever describe the employee who typed their own code.
import { Router } from 'express';
import { getSettings, findEmployeeByPin, addAudit, loadData } from '../repo.js';
import { punch } from '../punch.js';
import { week, calcAll } from '../shared/pay.js';
import { startOfWeek, ymd } from '../shared/format.js';
import { normalizeIp } from '../validate.js';

export function kioskRoutes({ db, clock, lockouts }){
  const r = Router();

  r.get('/info', (req, res) => {
    const st = getSettings(db);
    const open = db.all('SELECT s.id, EXISTS(SELECT 1 FROM breaks b WHERE b.shift_id = s.id AND b.end_at IS NULL) onBreak FROM shifts s WHERE s.clock_out IS NULL');
    const onBreak = open.filter(s => s.onBreak).length;
    res.json({
      company: st.company, theme: st.theme, currency: st.currency, tierHours: st.tierHours, kioskIdleSec: st.kioskIdleSec,
      hasEmployees: !!db.get('SELECT 1 x FROM employees LIMIT 1'), allowedHere: allowedHere(req),
      onShift: open.length - onBreak, onBreak,
    });
  });

  // Clocking in only works from the approved internet addresses (Settings → Clock-in locations); none set = anywhere.
  const allowedHere = req => { const ips = getSettings(db).kioskIps || []; return !ips.length || ips.includes(normalizeIp(req.ip)); };

  // Resolves the code to an active employee, applying the per-IP keypad lockout.
  function identify(req, res){
    if(!allowedHere(req)){
      res.status(403).json({ error: 'Clock-in is only allowed at work. This device is not on an approved network.' });
      return null;
    }
    const ip = req.ip, lock = lockouts.kiosk.check(ip);
    if(lock.locked){ res.status(429).json({ error: 'Too many attempts', retryAfter: lock.retryAfterSec }); return null; }
    const emp = findEmployeeByPin(db, String(req.body?.pin ?? ''));
    if(!emp){
      const f = lockouts.kiosk.fail(ip);
      if(f.locked){
        addAudit(db, { ts: clock(), actor: 'Kiosk', action: 'Keypad locked', detail: '5 wrong codes' });
        res.status(429).json({ error: 'Too many attempts', retryAfter: f.retryAfterSec });
      } else res.status(401).json({ error: 'Code not recognised', remaining: f.remaining });
      return null;
    }
    lockouts.kiosk.reset(ip);
    return emp;
  }

  r.post('/identify', (req, res) => {
    const emp = identify(req, res);
    if(!emp) return;
    const now = clock(), data = loadData(db), today = ymd(now);
    const open = data.shifts.find(s => s.empId === emp.id && s.out == null);
    const calcs = calcAll(data, now);
    const todayPaid = data.shifts.filter(s => s.empId === emp.id && ymd(s.in) === today).reduce((a, s) => a + calcs.get(s.id).paid, 0);
    const weekPaid = week(data, startOfWeek(now), now).find(row => row.e.id === emp.id)?.paid ?? 0;
    // Only this employee's entries for today.
    const roster = (data.roster[`${today}|${emp.id}`] || []).map(({ type, start, end }) => ({ type, start, end }));
    res.json({ employee: { id: emp.id, name: emp.name }, shift: open ? { in: open.in, breaks: open.breaks } : null, todayPaid, weekPaid, roster });
  });

  r.post('/punch', (req, res) => {
    const emp = identify(req, res);
    if(!emp) return;
    const p = punch(db, emp, String(req.body?.type ?? ''), clock());
    res.json({ type: p.type, name: emp.name, at: p.at, calc: p.calc });
  });

  return r;
}
