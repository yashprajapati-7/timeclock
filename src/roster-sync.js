// Automatic sync from the GJ06 roster app (where the rosters are made), so Time Clock always has the latest roster
// without anyone pressing Import. Runs on start and every few minutes (server.js), and from Roster → "Sync now".
// Safe by design:
//   - only after a first import has linked the staff (settings.rosterImport); never creates staff
//   - never overwrites or refills a cell typed or cleared in Time Clock (roster.manual, roster_hand)
//   - today and later: brought up to date with the roster app
//   - past days: only empty cells are filled, and never in a week already paid to that person (keeps paid weeks as paid)
// Each run is written to the audit log when it changes something; the last result is kept in settings.rosterSync.
import * as R from './repo.js';
import { planImport } from './roster-import.js';
import { fetchOldRoster } from './routes/roster.js';
import { ymd, startOfWeek } from './shared/format.js';

const weekOf = day => ymd(startOfWeek(new Date(day + 'T00:00')));

// Decides which planned cells the sync may write. Pure apart from reading the current roster.
export function syncCells(db, plan, now){
  const today = ymd(now), paid = new Set(R.listPayments(db).map(p => `${p.empId}|${p.week}`));
  const out = [], skipped = { manual: 0, past: 0, paid: 0 };
  for(const c of plan.cells){
    if(!c.empId || !c.changed) continue;
    if(R.rosterCellIsManual(db, c.empId, c.day)){ skipped.manual++; continue; }
    if(c.day < today){
      if(R.getRosterCell(db, c.empId, c.day).length){ skipped.past++; continue; }
      if(paid.has(`${c.empId}|${weekOf(c.day)}`)){ skipped.paid++; continue; }
    }
    out.push(c);
  }
  return { cells: out, skipped };
}

export async function syncRoster({ db, fetch: fetchImpl = globalThis.fetch, url, now = Date.now() }){
  const s = R.getSettings(db);
  if(!s.rosterImport) return { ok: false, skippedReason: 'Not linked yet: import the roster once first' };
  let result;
  try{
    const src = await fetchOldRoster(fetchImpl, url);
    const plan = planImport(src, { ...R.loadData(db), now }, {});
    result = db.tx(() => {
      const { cells, skipped } = syncCells(db, plan, now);
      let filled = 0, updated = 0;
      for(const c of cells){
        if(R.getRosterCell(db, c.empId, c.day).length) updated++; else filled++;
        R.replaceRosterCell(db, c.empId, c.day, c.entries);
      }
      const r = { ok: true, at: now, filled, updated, lastDay: plan.lastDay,
        skippedManual: skipped.manual, skippedPaid: skipped.paid, unknownStaff: plan.toCreate.map(x => x.name).concat(plan.ambiguous) };
      R.setSettings(db, { rosterSync: r });
      if(filled + updated) R.addAudit(db, { ts: now, actor: 'System', action: 'Roster sync',
        detail: `${filled} filled, ${updated} updated from the roster app (up to ${plan.lastDay})` });
      return r;
    });
  }catch(e){
    result = { ok: false, at: now, error: e.message };
    R.setSettings(db, { rosterSync: { ...(s.rosterSync || {}), ok: false, at: now, error: e.message } });
  }
  return result;
}

// Starts the timer. Returns a stop function (tests, shutdown).
export function startRosterSync({ db, url, minutes, fetch: fetchImpl, log = console }){
  if(!(minutes > 0)) return () => {};
  const run = () => syncRoster({ db, url, fetch: fetchImpl }).then(r => {
    if(r.ok && r.filled + r.updated) log.log(`Roster sync: ${r.filled} filled, ${r.updated} updated`);
    else if(!r.ok && r.error) log.error(`Roster sync failed: ${r.error}`);
  }).catch(e => log.error(`Roster sync failed: ${e.message}`));
  const first = setTimeout(run, 5000); first.unref?.();
  const t = setInterval(run, minutes * 60 * 1000); t.unref?.();
  return () => { clearTimeout(first); clearInterval(t); };
}
