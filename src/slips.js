// Payment slips: when payments are recorded, a copy of what they pay for (each week's hours by day, rates and the
// AC Pay / C Pay split) is saved with them, so the slip reads the same later even if rates or shifts change.
import { payWeek, shift as calcShift, splitDetail } from './shared/pay.js';
import { ymd, addDays } from './shared/format.js';
import * as R from './repo.js';

const cents = v => Math.round(v * 100) / 100;

// The saved content of one slip. `paid` are the new payments ({ week, method, amount }) on this slip.
export function slipData(data, payments, emp, paid, { paidOn, note = '', now = Date.now() }){
  const st = data.settings, byWeek = new Map();
  for(const p of paid) byWeek.set(p.week, [...(byWeek.get(p.week) ?? []), p]);
  const weeks = [...byWeek.keys()].sort().map(week => {
    const ws = new Date(week + 'T00:00'), w = payWeek(data, payments, emp.id, ws, now), r = w.row;
    const mine = byWeek.get(week), sum = m => cents(mine.filter(p => p.method === m).reduce((a, p) => a + p.amount, 0));
    const days = Array.from({ length: 7 }, (_, i) => ymd(addDays(ws, i))).map(day => {
      const shifts = (r?.shifts ?? []).filter(s => ymd(s.in) === day).sort((a, b) => a.in - b.in).map(s => {
        const c = calcShift(s, st, now);
        return { in: s.in, out: s.out, breakMin: Math.round(c.ded), worked: c.total, hours: c.paid };
      });
      return { day, shifts, hours: shifts.reduce((a, s) => a + s.hours, 0) };
    });
    return { week, days, hours: r?.paid ?? 0, payType: emp.payType, tier: Number(st.tierHours) || 0,
      h1: r?.h1 ?? 0, h2: r?.h2 ?? 0, r1: r?.r1 ?? 0, r2: r?.r2 ?? 0, p1: r?.p1 ?? 0, p2: r?.p2 ?? 0, acFixed: r?.acFixed ?? null,
      salary: r?.salary ?? null, allow: r?.allow ?? 0, deduct: r?.deduct ?? 0, gross: r?.gross ?? 0, net: r?.net ?? 0,
      ac: w.ac, c: w.c, split: r ? splitDetail(r, Number(st.tierHours) || 0) : null, bank: sum('bank'), cash: sum('cash'),
      left: cents(Math.max(0, w.ac + w.c - w.acPaid - w.cPaid - sum('bank') - sum('cash'))) };
  });
  const bank = cents(paid.filter(p => p.method === 'bank').reduce((a, p) => a + p.amount, 0));
  const cash = cents(paid.filter(p => p.method === 'cash').reduce((a, p) => a + p.amount, 0));
  return { company: st.company, currency: st.currency, name: emp.name, role: emp.role ?? '', paidOn, note,
    weeks, bank, cash, total: cents(bank + cash) };
}

// Inside an undoable change: add the payments and one slip for them. Returns { slipId, ids } (ids: the new payments).
export function recordWithSlip(db, touch, emp, list, { paidOn, note = '', now }){
  const data = R.loadData(db), before = R.listPayments(db);
  const d = slipData(data, before, emp, list, { paidOn, note, now });
  const slipId = R.addSlip(db, { empId: emp.id, paidOn, total: d.total, data: d }, now);
  touch('pay_slips', slipId, { created: true });
  const ids = list.map(p => {
    const id = R.addPayment(db, p, now);
    R.setPaymentSlip(db, id, slipId);
    touch('payments', id, { created: true });
    return id;
  });
  return { slipId, ids };
}

// Inside an undoable change, after payments were removed: drop the slips none of whose payments are left.
export function dropEmptySlips(db, touch, slipIds){
  for(const id of new Set(slipIds.filter(x => x != null)))
    if(!R.slipPaymentCount(db, id) && R.getSlip(db, id)){ touch('pay_slips', id); R.deleteSlip(db, id); }
}
