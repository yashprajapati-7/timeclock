// Pure break & pay calculation shared by the browser (/shared/pay.js) and the server.
// `data` is always { settings, employees, shifts, adj, roster? } in the legacy shape.
// Raw punches are never changed; *paid* in/out times are the clock times rounded to the nearest 5 min (not the roster).
import { MIN, num, ymd, addDays, dayIndex, atLocal, addDaysYmd, startOfWeek } from './format.js';

export const TIMED = ['CAFE', 'BAKERY', 'TRAINING'];

export function policyBreak(hours, rules){
  let m = 0;
  for(const r of [...rules].sort((a, b) => a.h - b.h)) if(hours >= r.h) m = num(r.m);
  return m;
}

// Break taken → break deducted, rounded to the nearest 5 minutes (32 → 30, 33 → 35). No break → 0.
export const BREAK_ROUND_MIN = 5;
export function roundBreak(min){
  return Math.round(min / BREAK_ROUND_MIN) * BREAK_ROUND_MIN;
}

// ----- Roster matching -----
// Rostered span on the local wall clock; an end at or before the start finishes the next day.
export function rosterSpan(entry, day){
  const S = atLocal(day, entry.start);
  const E = entry.end <= entry.start ? atLocal(addDaysYmd(day, 1), entry.end) : atLocal(day, entry.end);
  return { S, E };
}

// ----- Clock-time rounding -----
// Paid times are NOT matched to the roster: from "Rounding starts" on, the actual clock-in and clock-out
// are each rounded to the nearest 5 minutes (9:07 → 9:05, 9:08 → 9:10; 2.5 min rounds up). Raw punches never change.
export const ROUND_MIN = 5;
export const roundTime = t => Math.round(t / (ROUND_MIN * MIN)) * ROUND_MIN * MIN;
// From this Monday on, clock-in, clock-out and breaks count to the exact minute: nothing is rounded.
// Earlier shifts keep the rounding they were paid with, so past pay and payments do not change.
export const EXACT_FROM = '2026-12-14';
const exactTimes = sh => ymd(sh.in) >= EXACT_FROM;
const roundingOn = (sh, st) => !exactTimes(sh) && st.rounding !== false && !!st.roundFrom && sh.in >= atLocal(st.roundFrom, '00:00');

// Paid in/out for one shift (rounding off or before "Rounding starts" → actual times).
export function paidSpan(sh, st, now = Date.now()){
  const outRaw = sh.out ?? now;
  const res = { paidIn: sh.in, paidOut: outRaw, lateMin: 0, earlyMin: 0, overMin: 0 };
  if(!roundingOn(sh, st)) return res;
  res.paidIn = roundTime(sh.in);
  res.paidOut = roundTime(outRaw);
  if(res.paidOut < res.paidIn) res.paidOut = res.paidIn;
  return res;
}

// One shift's numbers. total = actual time worked; span = paid span; paid = span − break deduction.
// Exact shifts (from EXACT_FROM) count to the second; earlier ones count whole minutes, as they were paid.
export function shift(sh, st, now = Date.now()){
  const end = sh.out ?? now, exact = exactTimes(sh);
  const mins = ms => exact ? Math.max(0, ms) / MIN : Math.max(0, Math.round(ms / MIN));
  const totalMin = mins(end - sh.in);
  const p = paidSpan(sh, st, now);
  const spanMin = mins(p.paidOut - p.paidIn);
  // Breaks count only where they fall inside the paid span (with no roster that is the whole shift).
  const actual = sh.breaks.reduce((a, b) => {
    const s = Math.max(b.start, p.paidIn), e = Math.min(b.end ?? now, p.paidOut);
    return a + mins(e - s);
  }, 0);
  const policy = policyBreak(spanMin / 60, st.breakRules);
  // From breakRoundFrom on, only the break actually taken counts (nearest 5 min; exact from EXACT_FROM); earlier shifts keep the break mode.
  const rounded = st.breakRoundFrom && ymd(sh.in) >= st.breakRoundFrom;
  const ded = Math.min(spanMin, rounded ? (exact ? actual : roundBreak(actual))
    : st.breakMode === 'policy' ? policy : st.breakMode === 'actual' ? actual : Math.max(policy, actual));
  return { total: totalMin / 60, actual, policy, ded, paid: (spanMin - ded) / 60, open: sh.out == null,
    paidIn: p.paidIn, paidOut: p.paidOut, span: spanMin / 60, lateMin: p.lateMin, earlyMin: p.earlyMin, overMin: p.overMin,
    roster: null };
}

// Map(shiftId → shift calc) for every shift (optionally only those clocking in within [from, to)).
export function calcAll(data, now = Date.now(), { from = -Infinity, to = Infinity } = {}){
  const out = new Map();
  for(const sh of data.shifts) if(sh.in >= from && sh.in < to) out.set(sh.id, shift(sh, data.settings, now));
  return out;
}

export function week(data, ws, now = Date.now()){
  const a = +ws, b = +addDays(ws, 7), key = ymd(ws), tier = num(data.settings.tierHours);
  const calcs = calcAll(data, now, { from: a, to: b });
  const rows = [];
  for(const e of data.employees){
    const shifts = data.shifts.filter(x => x.empId === e.id && x.in >= a && x.in < b);
    const adj = data.adj[`${key}|${e.id}`] || [];
    if(!shifts.length && !adj.length && e.active === false) continue;
    const days = Array(7).fill(0); let total = 0, ded = 0, paid = 0, open = false, late = 0, lateMin = 0;
    for(const sh of shifts){
      const c = calcs.get(sh.id);
      days[dayIndex(sh.in)] += c.paid;
      total += c.total; ded += c.ded; paid += c.paid; open ||= c.open;
      if(c.lateMin > num(data.settings.roundGraceMin)){ late++; lateMin += c.lateMin; }
    }
    const h1 = Math.min(paid, tier), h2 = Math.max(0, paid - tier);
    const r1 = num(e.rate1), r2 = e.payType === 'fixed' ? r1 : num(e.rate2);   // fixed rate: one rate for all hours
    // Salaried staff get their fixed weekly amount (from their start date on); hours are tracked but not priced.
    const salaried = e.payType === 'salary';
    const salary = salaried ? (!e.startDate || e.startDate <= ymd(addDays(ws, 6)) ? num(e.weeklySalary) : 0) : null;
    // Fixed AC Pay: hourly staff paid a set weekly amount for the first tier hours (every week they work), Rate 2 after.
    const acFixed = e.payType === 'hourly' && e.acFixed != null ? num(e.acFixed) : null;
    const p1 = salaried ? 0 : acFixed != null ? (paid > 0 ? acFixed : 0) : h1 * r1, p2 = salaried ? 0 : h2 * r2, gross = salaried ? salary : p1 + p2;
    // Recurring items apply in their weeks, but only when there is pay that week (no allowance for a week off).
    const fixed = (e.fixedItems || []).filter(f => f.from <= key && (!f.to || key <= f.to) && (paid > 0 || salary > 0));
    const sum = (type, list) => list.filter(x => x.type === type).reduce((acc, x) => acc + num(x.amount), 0);
    const allow = sum('allowance', adj) + sum('allowance', fixed), deductFull = sum('deduction', adj) + sum('deduction', fixed);
    // Deductions (e.g. rent) are only ever taken from the cash part (C Pay), never from AC Pay: when the cash is less
    // than the rent, only the cash is taken and the rest is not taken that week (deductShort).
    const cashPart = e.payType === 'fixed' ? gross + allow : p2;
    const deduct = Math.min(deductFull, Math.max(0, cashPart)), deductShort = Math.round((deductFull - deduct) * 100) / 100;
    const items = [...fixed, ...adj].map(x => ({ type: x.type, label: x.label, amount: num(x.amount) }));
    rows.push({ e, shifts, days, total, ded, paid, h1, h2, r1, r2, p1, p2, acFixed, gross, salary, fixed, items, allow, deduct, deductFull, deductShort,
      net: gross + allow - deduct, open, late, lateMin });
  }
  return rows;
}

// A week row worth a payslip: hours, a salary, or an allowance/deduction.
export const hasPay = r => r.paid > 0 || (r.salary ?? 0) > 0 || r.allow > 0 || r.deduct > 0;

// ----- AC Pay (bank) and C Pay (cash) -----
const cents = v => Math.round(v * 100) / 100;
// AC Pay = pay for the first tierHours (or the fixed AC amount, or the salary) plus allowances; C Pay = pay for the hours after.
// Deductions (e.g. rent) come off C Pay (cash) only, never AC Pay (week() already caps them at the cash part).
// Fixed-rate staff are paid all in cash.
export function split(r){
  if(r.e.payType === 'fixed') return { ac: 0, c: cents(Math.max(0, r.net)) };
  return { ac: cents(Math.max(0, r.gross - r.p2 + r.allow)), c: cents(Math.max(0, r.p2 - r.deduct)) };
}

// How the split is worked out, for showing it: what each part starts from, how much of the deductions (e.g. rent)
// comes off C Pay (cash), and how much was not taken because the cash was less (short). Same rule as split().
export function splitDetail(r, tier = 24){
  const { ac, c } = split(r), names = (r.items || []).filter(x => x.type === 'deduction').map(x => x.label).filter(Boolean);
  const dedName = names.length ? [...new Set(names)].join(' + ') : 'deductions';
  const short = cents(r.deductShort ?? 0);
  if(r.e.payType === 'fixed') return { cashOnly: true, ac, c, cBase: cents(r.gross), allow: cents(r.allow), fromCash: cents(r.deduct), short, dedName };
  const acBase = cents(r.gross - r.p2), cBase = cents(r.p2), fromCash = cents(Math.min(r.deduct, Math.max(0, cBase)));
  const acLabel = r.e.payType === 'salary' ? 'Weekly salary' : r.acFixed != null ? `Fixed AC Pay (first ${tier}h)` : `First ${tier}h pay`;
  return { cashOnly: false, acLabel, tier, h2: r.h2, r2: r.r2, ac, c, acBase, cBase, allow: cents(r.allow), fromCash, short, dedName };
}

// First pay week that counts towards "overdue": the setting, else the first week anyone clocked in or was paid,
// else this week. (Not just "the first payment": with no payment recorded yet, earlier worked weeks must still show as owed.)
export function payTrackFrom(settings, payments, now = Date.now(), shifts = []){
  if(settings.payTrackFrom) return settings.payTrackFrom;
  const firstIn = shifts.reduce((m, s) => Math.min(m, s.in), Infinity);
  const firsts = [...(payments || []).map(p => p.week), ...(firstIn < Infinity ? [ymd(startOfWeek(firstIn))] : [])].sort();
  return firsts[0] || ymd(startOfWeek(now));
}

// One employee's pay week: AC/C due, what was given (bank → AC, cash → C) and what is left.
export function payWeek(data, payments, empId, ws, now = Date.now()){
  const e = data.employees.find(x => x.id === empId);
  if(!e) return null;
  const key = ymd(ws), own = { ...data, employees: [e], shifts: data.shifts.filter(s => s.empId === empId) };
  const r = week(own, ws, now)[0] ?? null;
  const mine = (payments || []).filter(p => p.empId === empId && p.week === key);
  const given = m => cents(mine.filter(p => p.method === m).reduce((a, p) => a + p.amount, 0));
  const { ac, c } = r ? split(r) : { ac: 0, c: 0 }, acPaid = given('bank'), cPaid = given('cash');
  const thisWeek = ymd(startOfWeek(now)), from = payTrackFrom(data.settings, payments, now, data.shifts);
  return { week: key, row: r, ac, c, acPaid, cPaid, acLeft: cents(Math.max(0, ac - acPaid)), cLeft: cents(Math.max(0, c - cPaid)),
    left: cents(Math.max(0, ac + c - acPaid - cPaid)), payments: mine,
    tracked: key >= from, ended: key < thisWeek, has: !!(r && hasPay(r)) || mine.length > 0 };
}

// Every tracked week (and the last `back` weeks) for one employee, newest first, plus the overdue total
// (what is still to pay for weeks that have finished).
export function payHistory(data, payments, empId, now = Date.now(), { back = 8 } = {}){
  const thisWeek = ymd(startOfWeek(now)), from = payTrackFrom(data.settings, payments, now, data.shifts);
  let key = [from, addDaysYmd(thisWeek, -7 * back)].sort()[0];
  const weeks = [];
  for(; key <= thisWeek; key = addDaysYmd(key, 7)){
    const w = payWeek(data, payments, empId, new Date(key + 'T00:00'), now);
    if(w?.has) weeks.push(w);
  }
  weeks.reverse();
  const overdueWeeks = weeks.filter(w => w.tracked && w.ended && w.left > 0);
  return { weeks, overdueWeeks, overdue: cents(overdueWeeks.reduce((a, w) => a + w.left, 0)) };
}

export function totals(rows){
  const keys = ['total','ded','paid','h1','h2','p1','p2','gross','allow','deduct','net'];
  const T = Object.fromEntries(keys.map(k => [k, 0])); T.days = Array(7).fill(0);
  for(const r of rows){ keys.forEach(k => T[k] += r[k]); r.days.forEach((d, i) => T.days[i] += d); }
  return T;
}

// Birthdays and work anniversaries from today to `days` ahead (active staff only).
export function upcoming(employees, now = Date.now(), days = 7){
  const today = new Date(now); today.setHours(0, 0, 0, 0);
  const out = [];
  const next = (dateStr) => {
    const [, m, d] = dateStr.split('-').map(Number);
    for(const y of [today.getFullYear(), today.getFullYear() + 1]){
      let dt = new Date(y, m - 1, d);
      if(dt.getMonth() !== m - 1) dt = new Date(y, m - 1, 28);       // 29 Feb → 28 Feb in non-leap years
      if(dt >= today) return dt;
    }
  };
  for(const e of employees){
    if(e.active === false) continue;
    for(const [kind, field] of [['birthday', 'birthday'], ['anniversary', 'startDate']]){
      if(!e[field]) continue;
      const dt = next(e[field]), inDays = Math.round((dt - today) / 86400000);
      const years = dt.getFullYear() - Number(e[field].slice(0, 4));
      if(inDays > days || (kind === 'anniversary' && years < 1)) continue;
      out.push({ empId: e.id, name: e.name, kind, date: ymd(dt), inDays, ...(kind === 'anniversary' ? { years } : {}) });
    }
  }
  return out.sort((a, b) => a.inDays - b.inDays || a.name.localeCompare(b.name));
}

// Rostered hours per person and staff per day for one week (break rules applied to each day's total).
export function rosterWeek(data, ws){
  const days = Array.from({ length: 7 }, (_, i) => ymd(addDays(ws, i)));
  const rows = [], staffPerDay = Array(7).fill(0);
  for(const e of data.employees){
    const cells = days.map(dd => (data.roster || {})[`${dd}|${e.id}`] || []);
    if(e.active === false && !cells.some(c => c.length)) continue;
    const hours = cells.map(entries => {
      const mins = entries.filter(x => TIMED.includes(x.type) && x.start && x.end)
        .reduce((acc, x) => { const { S, E } = rosterSpan(x, '2000-01-03'); return acc + (E - S) / MIN; }, 0);
      return mins ? (mins - policyBreak(mins / 60, data.settings.breakRules)) / 60 : 0;
    });
    hours.forEach((h, i) => { if(h > 0) staffPerDay[i]++; });
    rows.push({ empId: e.id, name: e.name, cells, days: hours, total: hours.reduce((x, y) => x + y, 0),
      offDays: cells.filter(c => c.some(x => x.type === 'OFF')).length });
  }
  return { days, rows, staffPerDay, total: rows.reduce((acc, r) => acc + r.total, 0) };
}
