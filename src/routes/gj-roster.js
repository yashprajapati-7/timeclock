// /api/admin/gj-roster/* — the data behind the GJ 06 Roster page (public/roster.html), stored in Time Clock's database.
// The page keeps the old roster app's own format: {employees:[{id,name,role}], shifts:{'YYYY-MM-DD_<empId>': entry[]}}
// where an entry is {type:'shift', category:'CAFE'|'BAKERY', start, end} | {type:'TRAINING', start, end} | {type:'OFF'|'DELIVERY'|'BAKE'|'BAKERY YC'}.
// Mounted behind requireAdmin. Every write is undoable (Time Clock's Undo) and in the audit log.
import { Router } from 'express';
import { randomInt, randomUUID } from 'node:crypto';
import { HttpError, ValidationError } from '../errors.js';
import * as R from '../repo.js';
import { validateRosterEntries } from '../validate.js';
import { sourceEntries } from '../roster-import.js';
import { destroyStaffSessionsFor } from '../auth/sessions.js';
import { ymd, fmtDay } from '../shared/format.js';
import { describeEntries } from './roster.js';

// Time Clock entry → roster page entry.
export const toGj = e => e.type === 'CAFE' || e.type === 'BAKERY'
  ? { type: 'shift', category: e.type, start: e.start, end: e.end }
  : e.type === 'TRAINING' ? { type: 'TRAINING', start: e.start, end: e.end } : { type: e.type };

const KEY = /^(\d{4}-\d{2}-\d{2})_(.+)$/;
const cleanName = s => String(s ?? '').trim().replace(/\s+/g, ' ').slice(0, 60);

// rosterOnly: the private roster link. It can read and edit the roster but not add, change or remove staff.
export function gjRosterRoutes({ db, clock, undo }, { rosterOnly = false } = {}){
  const r = Router();
  const actor = rosterOnly ? 'Roster link' : 'Admin';
  const audit = (action, detail) => R.addAudit(db, { ts: clock(), actor, action, detail });
  const undoKey = req => req.session?.key ?? 'roster-link';
  const activeStaff = () => R.listEmployees(db).filter(e => e.active);

  r.get('/', (req, res) => {
    const shifts = {};
    for(const [key, list] of Object.entries(R.listRoster(db))) shifts[`${key.slice(0, 10)}_${key.slice(11)}`] = list.map(toGj);
    res.json({ employees: activeStaff().map(e => ({ id: e.id, name: e.name, role: e.role || '' })), shifts, rosterOnly });
  });

  // Saves only the days that changed: {cells: {'YYYY-MM-DD_<empId>': entry[]}} (an empty list clears the day).
  r.put('/cells', (req, res) => {
    const cells = req.body?.cells;
    if(!cells || typeof cells !== 'object' || Array.isArray(cells)) throw new ValidationError('Nothing to save');
    const list = Object.entries(cells);
    if(!list.length) return res.json({ ok: true, saved: 0 });
    if(list.length > 500) throw new ValidationError('Too many days at once');
    const plan = list.map(([key, raw]) => {
      const m = KEY.exec(key);
      if(!m || ymd(new Date(m[1] + 'T00:00')) !== m[1]) throw new ValidationError(`Not a real day: ${key}`);
      const emp = R.getEmployee(db, m[2]);
      if(!emp) throw new HttpError(404, 'Staff member not found');
      let entries;
      try{ entries = validateRosterEntries(sourceEntries(Array.isArray(raw) ? raw : [])); }
      catch(e){ throw new ValidationError(`${emp.name}: ${e.message}`); }
      return { emp, day: m[1], entries };
    });
    undo.run(undoKey(req), 'Edit roster', touch => {
      for(const { emp, day, entries } of plan){
        for(const e of R.getRosterCell(db, emp.id, day)) touch('roster', e.id);
        const { addedIds } = R.replaceRosterCell(db, emp.id, day, entries, { manual: true });
        addedIds.forEach(id => touch('roster', id, { created: true }));
      }
      audit('Edit roster', plan.length === 1
        ? `${plan[0].emp.name} · ${fmtDay(new Date(plan[0].day + 'T00:00'))}: ${describeEntries(plan[0].entries)}`
        : `${plan.length} days (${[...new Set(plan.map(p => p.emp.name))].join(', ')})`);
    });
    res.json({ ok: true, saved: plan.length });
  });

  if(rosterOnly){
    r.use('/staff', (req, res, next) => next(new HttpError(403, 'Staff can only be changed in the Time Clock admin')));
    return r;
  }

  // Staff tab. Adding makes a Time Clock employee with a new clock-in code (rates are set later in Employees).
  r.post('/staff', (req, res) => {
    const name = cleanName(req.body?.name), role = cleanName(req.body?.role);
    if(!name) throw new ValidationError('Name is required');
    const used = new Set(R.listEmployees(db).map(e => e.pin));
    if(used.size >= 9999) throw new ValidationError('No free 4-digit codes left');
    let pin;
    do pin = String(randomInt(10000)).padStart(4, '0'); while(pin === '0000' || used.has(pin));
    const id = randomUUID();
    undo.run(req.session.key, 'Add employee', touch => {
      R.createEmployee(db, { id, name, pin, role, active: true }, clock());
      touch('employees', id, { created: true });
      audit('Add employee', `${name} (from the roster)`);
    });
    res.json({ id, name, role, pin });
  });

  const mustEmp = id => { const e = R.getEmployee(db, id); if(!e) throw new HttpError(404, 'Staff member not found'); return e; };

  r.put('/staff/:id', (req, res) => {
    const e = mustEmp(req.params.id), name = cleanName(req.body?.name), role = cleanName(req.body?.role);
    if(!name) throw new ValidationError('Name is required');
    undo.run(req.session.key, 'Edit employee', touch => {
      touch('employees', e.id);
      R.updateEmployee(db, e.id, { ...e, name, role });
      audit('Edit employee', `${name} (from the roster)`);
    });
    res.json({ ok: true });
  });

  // "Delete" on the roster page takes the person off the roster by setting them Inactive.
  // Their shifts, pay, payments and past roster stay; set them Active again in Employees.
  r.delete('/staff/:id', (req, res) => {
    const e = mustEmp(req.params.id);
    undo.run(req.session.key, 'Edit employee', touch => {
      touch('employees', e.id);
      R.updateEmployee(db, e.id, { ...e, active: false });
      audit('Edit employee', `${e.name} set inactive (removed from the roster)`);
    });
    destroyStaffSessionsFor(db, e.id);
    res.json({ ok: true });
  });

  return r;
}
