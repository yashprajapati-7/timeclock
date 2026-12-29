# Time Clock

Employee time-clock **kiosk** + **admin** app with a real database, PDF and Excel exports.

- Staff clock in/out and take breaks on the kiosk with a 4-digit code.
- Admins manage employees, shifts, break rules, tiered pay (Rate 1 for the first N hours a week, Rate 2 after), allowances/deductions, and see a live dashboard, alerts, a shift timeline and a full audit log, with undo.
- Everything is stored in a **SQLite database** (`data/timeclock.db`) on the server.
- Exports: **Excel** payroll workbook (Payroll / Shifts / Adjustments sheets), **PDF** weekly payroll report, **PDF** timesheet + payslip per employee, CSV (payroll, shifts, audit log) and a JSON backup.

## Requirements

- Windows, macOS or Linux with **Node.js 22.13 or newer** (`node -v`). Nothing to compile: the database uses Node's built-in `node:sqlite`.

## Install and run

```bash
npm install
npm start
```

Open **http://localhost:3000**. The kiosk appears; tap **Admin** and sign in with the default admin PIN **`0000`**. Change it straight away under Admin → Settings → Change admin PIN (the dashboard keeps reminding you until you do).

Stop the server with `Ctrl+C`.

## Moving your data from the old browser-only version

The old app kept everything inside the browser that opened `index.html`. To bring it across:

1. Open the **same `index.html` you have always used** — same file, same browser. (A copy at another path, or another browser, cannot see your data.)
2. Admin → Settings → **Download backup**. Keep the `.json` file safe.
3. Start this app (`npm start`), sign in as admin with `0000`, go to Settings → **Restore from backup** and pick the file.
   Or from a terminal: `npm run import -- path\to\timeclock_backup.json` (add `--replace` if the database already has data).
4. Check the employees, shifts and the Weekly Report. The admin PIN is now the one from your old app.
5. **Only then delete** the old `index.html` if you want to. Nothing in this project moves or changes it.

Both old backup formats (v1 and v2) are accepted.

## Where the data lives

| What | Where |
|---|---|
| Database | `data/timeclock.db` |
| Write-ahead log | `data/timeclock.db-wal` and `data/timeclock.db-shm` — part of the database while the server runs. **Never copy only the `.db` file of a running server**; use Download backup or a snapshot. |
| Automatic snapshots | `data/backups/timeclock-YYYY-MM-DD.db` |

**Snapshots** are taken when the server starts and every 24 hours; the newest 14 are kept (`BACKUP_KEEP`). To restore one: stop the server, copy the snapshot over `data/timeclock.db` (delete `timeclock.db-wal` / `-shm` first), start again.

You can also download a portable JSON backup any time from Admin → Settings → Download backup.

## Roster and pay rounding

**GJ 06 Roster.** The Roster tab shows the GJ 06 Roster page (`public/roster.html`): the same screens and buttons as the old roster app (Roster, Overview and Staff tabs, OFF / Delivery / Bake / Bakery YC, Cafe or Bakery shifts, Training, Calculator, Copy, Clear All, PDF). The difference is where it saves: every change goes straight into Time Clock's database, not the browser, so it stays until you change it. Only the days you change are sent, so two phones editing different days do not overwrite each other, and Time Clock's **Undo** works for roster edits. On the Staff tab, **Add** makes a Time Clock employee with a new clock-in code (set their pay rates in Employees), and **Delete** sets the person Inactive, so their hours, pay and past roster are kept. **Full screen** shows the roster on the whole screen (**Exit full screen** at the top goes back); on phones without full screen, such as iPhone, it opens in a new tab (`/roster.html`, admin sign-in needed).

The **Roster** tab is the weekly staff × day grid (Cafe, Bakery, Training, Delivery, Bake, Bakery YC, Off). Tap a day to add shifts: type the time on the number pad (`9.30`, `5`, or `17:00`) and tap **AM** or **PM** next to it or use the presets, press **Done**, then **Save roster** to store the changes. You can also copy a week forward, clear a week, or download the **Roster PDF**. It is the roster to send to staff: one page in the same layout as the old GJ06 roster PDF (logo, "Roaster for;"), with no hours. **Copy employee** copies only the people you tick onto next week.

**Sync from the roster app.** Time Clock copies the roster in from the GJ06 roster app by itself every 10 minutes (and when it starts), so you don't need to import it. The Roster page shows when it last synced and has a **Sync now** link. The rules keep your data safe:

- Today and later days are brought up to date with the roster app.
- Past days are only filled when they are empty, and never in a week already paid to that person.
- A day you changed in Time Clock (edited, copied or cleared) is never overwritten or filled in again. Rosters stored before the sync was added are kept too.
- Staff who are in the roster app but not in Time Clock are listed and skipped, never added.

Each sync that changes something is written to the audit log as "Roster sync".

Pay does **not** use the roster. When **Rounding starts** (Settings → Pay rules) is set to a Monday, shifts from that week on are paid from the actual clock times, each rounded to the **nearest 5 minutes**:

- Clock-in 9:02 → 9:00, 9:03 → 9:05, 9:07 → 9:05, 9:08 → 9:10.
- Clock-out 17:22 → 17:20, 17:23 → 17:25.
- Before that Monday, or with rounding Off → exact clock times.

The roster is still used for planning, the Roster PDF and the kiosk's "Rostered today", but changing it never changes pay. Raw clock times are never changed: the Shifts page shows actual and paid times side by side. **Note:** check rounding against your award / Fair Work obligations before relying on it; you can switch it off at any time.

When **Break rounding starts** (Settings → Break rules) is set to a Monday, shifts from that day on deduct only the break actually taken, rounded to the **nearest 5 minutes**:

- No break taken → nothing deducted (the break rule is not used).
- 32 → 30, 33 → 35, 37 → 35, 38 → 40.

## Private links

The clock screen only shows **My Portal**; there is no Admin button. Admin opens in two ways:

- `/admin` asks for the admin PIN on a plain PIN screen (the clock is not shown behind it). It asks again after every refresh, and **Lock** goes back to the PIN screen.
- The **admin link** (Settings → Private links) opens the admin page, which also asks for the admin PIN. A link alone cannot open the admin.

The **roster link** opens only the GJ 06 Roster. It can see and change the roster, but cannot see pay, clock-in codes or staff details, and cannot add or change staff.

**Icons.** Each address has its own name and icon, so bookmarks and phone home-screen icons (Chrome menu → **Add to Home screen**) are easy to tell apart: **Time Clock** (`/`, black clock), **My Portal** (`/me`, blue person), **Time Clock Admin** (`/admin` and the admin link, brown lock) and **GJ 06 Roster** (the roster link, green calendar). The private links stay in the address bar, so a bookmark or home-screen icon of a link opens it again (the roster link with no PIN, the admin link with the PIN).

**Open** (next to each link in Settings) opens it in a new tab. Opening the admin link signs this browser out of the admin, so the PIN is asked again. Anyone with a link can use it, so keep it private. **Make new link** stops the old one at once. **Turn off** stops a link until you make a new one. Each use is in the audit log ("Admin login", "Roster link").

## Deleting an employee

Employees → open the person → **Delete**. This works even when they have shifts or payments: everything that belongs to them (shifts, breaks, payments, adjustments, roster) is removed with them, so their hours drop out of every report. If they have history you must type `DELETE` to confirm. **Undo** straight afterwards brings it all back. To keep their history instead, set them **Inactive**.

## Payments

The **Payments** tab lists every employee by name with what they are owed. Tap a name to open it:

- **Hours worked by week**: hours, pay, paid and still to pay for each week. Tap a week to see each day (clock-in, clock-out, break, hours).
- **Earned / Paid / Owing**, the unpaid AC Pay / C Pay parts to tick and **Mark ticked paid**, **Record a payment** of any amount, and the paid weeks (tap a part to set it unpaid).
- **Marked paid by mistake?** Press **Undo** on the message that appears (or the Undo button at the top), tap that part in Paid weeks to set it unpaid, or open its payment slip and press **Cancel this payment**: that removes the payment and its slip, and the weeks show as unpaid again (this can be undone too).
- **Payment slips**: every time a payment is recorded (ticked, recorded or switched to Paid), a numbered **payment slip** is saved in the database. It keeps a copy of the hours by day, rates, pay for each week and what was paid by bank and cash, so it reads the same later even if rates or shifts change. Open it to view or **Print / Save PDF**. Staff see their own slips in My Portal → My Pay. Setting a payment unpaid (or removing it) removes its slip when none of its payments are left; Undo brings it back.

Each employee is on one of three kinds of pay (Employees → Pay type):

- **AC Pay**: a **fixed AC Pay amount** for the first 24 hours (paid in full every week they work, even a short week), then **Rate after 24h** per hour. Leave the fixed amount blank to pay Rate 1 per hour for the first 24 hours instead.
- **Fixed salary**: the weekly salary (paid as AC Pay).
- **Cash**: their cash rate × every hour (all C Pay).

So a week is split into **AC Pay** (bank) = the fixed amount (or first-24h pay, or salary) plus allowances, and **C Pay** (cash) = pay for the hours after 24 minus deductions such as rent, or all of it for cash staff. A deduction is only ever taken from the cash, never from AC Pay: when the cash part is less than the rent, only the cash is taken and the rest of the rent is not taken that week (the app shows it as "not taken"). The app shows how each week is split (**How the pay is split**: AC Pay in full; hours after 24 − rent = C Pay) in the week's days in Payments, on the payment slip and in My Portal, and the unpaid / paid parts say "after rent $…".

**Owing** is everything still to pay for weeks that have finished. It counts from Settings → Payments → **Overdue counted from** (a Monday); left empty, it counts from the first week anyone clocked in (or was paid), so no worked week is left out. If older weeks were already paid outside the app, set that date to the first week not yet paid. Payments are kept in backups, and an employee with payment history can only be set Inactive, not deleted.

## Clock-in locations (IP addresses)

Admin → Settings → **Clock-in locations** lists the internet (IP) addresses the clock may be used from, for example the shop's Wi-Fi. Open the admin on a device at work and press **+ Add this device's address**, then **Save settings**. From any other network the keypad answers "Clock-in is only allowed at work". Leave the list empty to allow anywhere. If the shop's internet address changes, add the new one.

## Exact clock times

From Monday 14 December 2026 on, clock-in, clock-out and breaks count exactly (to the second): nothing is rounded and nothing is matched to the roster (`EXACT_FROM` in `src/shared/pay.js`). Earlier weeks keep the nearest-5-minute rounding they were paid with, so past pay and payments do not change. The break rules in Settings still decide how much break is deducted.

## Staff app (My Portal)

**Passwords in Employees.** When you set a My Portal password, it is kept, encrypted, and shown in the employee's entry under **Current password** with a **Copy** button, and **Copy message** includes it. The encryption key is the file `secret.key` next to the database (or `SECRET_KEY`), so a copied database or a downloaded backup alone does not reveal passwords. Passwords set before this change cannot be shown: set a new one to see it.

Staff use **My Portal** on their phone. In the employee's details set a **Login ID** and **Password** (6+ characters; leave the password blank later to keep it). Send them the **My Portal link** shown at the top of Admin → Employees (the app's address followed by **`/me`**, e.g. `https://…/me`); **Copy link** copies it, and **Copy message** in an employee's details copies a short message with the link and their login ID. The link opens My Portal straight away (or tap **My Portal** on the clock screen). "Keep me signed in on this phone" keeps them signed in for 30 days; otherwise they are signed out after 15 idle minutes. A new password, a changed login ID or setting them Inactive signs them out; 5 wrong passwords lock the sign-in for 60 seconds.

My Portal has four tabs:

- **My Pay**: their remaining balance (one figure), tabs **Last week** / **This week** / **Date range** (any From–To dates, up to 3 months), a short **weeks** list in the balance card (✅ paid in full, ❌ still to pay with the amount; pick one to open it), and the timesheet (tap a day, marked ✎, to request a change for that day and shift with the times already filled in; there is no separate Request adjustment button): date, clock-in, clock-out, break and hours for each shift, total hours, then for each week the pay, paid (with dates, bank or cash) and remaining; tap **How your pay is split** to see AC Pay and C Pay with the rent. **My payment slips** lists every payment with its slip. **Request adjustment** asks to change one day's clock-in and clock-out (current times are filled in; a note is required). Nothing changes until an admin accepts it; their requests show below with Pending / Approved / Declined.
- **My Details**: their details, read only (ask the manager to change them).
- **Request Leave**: leave type, start and end date and a note; their leave requests with status. The leave types are listed in one place, `src/shared/requests.js` (`LEAVE_TYPES`).
- **My Rewards**: a placeholder, ready for points and rewards later.

There is no Adjustment or Audit Log tab: shift changes go through requests. Admin → **Requests** lists adjustment and leave requests (filters: Pending, Approved, Declined, All; the tab shows how many are waiting). **Accept** on an adjustment changes that shift's clock-in / clock-out (or adds the shift when there was none), so hours and pay are recalculated; **Decline** leaves the timesheet alone and can give a reason the employee sees. Both can be undone.

Admin → **Payments** lists every employee with what is owed (overdue weeks), when it has been owed since and when they were last paid. Tap a name to see earned, paid and owing, tick the unpaid AC Pay / C Pay parts that were paid and press **Mark ticked paid**, record a payment of any amount, or tap a paid part to set it unpaid.

## Employees, payslips and reminders

Employees can be paid **hourly** (Rate 1 for the first N hours a week, Rate 2 after), a **fixed rate** (one rate for every hour) or a **fixed weekly salary**. Each can have an email, phone, birthday, start date and **fixed weekly allowances/deductions** that apply automatically every week they are paid. The dashboard shows birthdays and work anniversaries coming up in the next 7 days.

Payslips are no longer emailed from the app (staff see their pay in **My Portal**); the Weekly Report still downloads payslip PDFs. The email set-up below is kept for reference only.

**Emailing payslips** used [Brevo](https://www.brevo.com) (free plan ≈300 emails/day), because Railway's Hobby plan blocks normal email (SMTP):

1. Create a free Brevo account and add your sender address under *Senders & IPs* (verify it).
2. Create an API key (*SMTP & API → API keys*). Under *Security → Authorised IPs*, turn IP blocking **off** for this key — Railway's address changes.
3. Set `BREVO_API_KEY` and `MAIL_FROM` (and optionally `MAIL_FROM_NAME`, `MAIL_REPLY_TO`) on the server.
4. Send yourself one payslip first (Weekly Report → **Email**) and check it arrives in the inbox, not spam. A Gmail address as `MAIL_FROM` may be flagged by Gmail; a small domain of your own (e.g. `payroll@yourshop.com.au`, verified in Brevo) is the reliable option.

Each send is written to the audit log; "Email all payslips" shows when that week was last sent and cannot run twice at once.

## Settings (environment variables)

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `3000` | HTTP port |
| `HOST` | `127.0.0.1` | Interface to listen on. Only this computer can connect by default. |
| `DB_PATH` | `data/timeclock.db` | Database file |
| `BACKUP_DIR` | `data/backups` | Snapshot folder |
| `BACKUP_KEEP` | `14` | Snapshots to keep |
| `TZ` | system | Timezone used for days, weeks and roster times. On Railway this is set: `TZ=Australia/Sydney`. |
| `BREVO_API_KEY` | – | Brevo API key for payslip emails (keep it secret; set it as a Railway variable) |
| `MAIL_FROM` | – | Verified Brevo sender address |
| `MAIL_FROM_NAME`, `MAIL_REPLY_TO` | – | Optional sender name and reply-to address |
| `ROSTER_IMPORT_URL` | old roster app | Roster app address that the roster is synced from |
| `ROSTER_SYNC_MIN` | `10` | Minutes between automatic roster syncs; `0` turns the sync off |

Before upgrading a live database the server saves a copy next to it (`timeclock-premigrate-v1-….db`).

On Windows PowerShell: `$env:PORT=8080; npm start`.

### Kiosk on a tablet or another computer

Start with `HOST=0.0.0.0` (PowerShell: `$env:HOST="0.0.0.0"; npm start`) and open `http://<this-computer's-IP>:3000` on the tablet. Only do this on a network you trust: anyone on it can reach the kiosk, and the admin area is protected only by the admin PIN (5 wrong tries lock it for 60 seconds).

### Start automatically when Windows boots

Use **Task Scheduler** → Create Task → Trigger "At startup" → Action "Start a program":
- Program: `node`
- Arguments: `--disable-warning=ExperimentalWarning src/server.js`
- Start in: this project folder

## Security

- Admin PIN stored as a salted **scrypt** hash; old-app hashes are upgraded on first login.
- Admin sessions use an HttpOnly, SameSite=Strict cookie and expire after the idle time set in Settings (default 5 minutes).
- 5 wrong admin PINs → 60 s lockout; 5 wrong kiosk codes → 30 s lockout; both are written to the audit log.
- The kiosk API only ever returns the name and hours of the employee whose code was typed — never rates, codes or other staff.
- Every state-changing API call must be JSON (cross-site form posts are rejected).

## Development

```bash
npm test
```

Runs the whole suite with Node's built-in test runner (unit, API, export and end-to-end tests).

| Folder | Contents |
|---|---|
| `src/shared/` | Pay and formatting code used by **both** the server and the browser |
| `src/` | Express app, database, auth, validation, undo, backup, snapshots |
| `src/reports/` | Report model, Excel (`exceljs`) and PDF (`pdfkit`) generation |
| `public/` | The web UI (`index.html`, `app.js`, `api.js`) |
| `scripts/import-backup.js` | `npm run import` |
| `test/` | Tests and fixtures |

### API overview

| Method & path | Who | Purpose |
|---|---|---|
| `GET /api/kiosk/info` | anyone | Company, theme, on-shift counts |
| `POST /api/kiosk/identify` `{pin}` | anyone | Who is this code |
| `POST /api/kiosk/punch` `{pin,type}` | anyone | `in` / `bs` / `be` / `out` |
| `POST /api/auth/login` `{pin}` · `/logout` · `GET /me` · `POST /pin` | admin | Session and PIN |
| `GET /api/admin/state` · `GET /audit` | admin | Data for the admin screens |
| `POST/PUT/DELETE /api/admin/employees`, `/shifts`, `/adjustments`; `PUT /settings` | admin | Changes (undoable) |
| `POST /api/admin/shifts/:id/clock-out` · `POST /undo` | admin | Force clock-out, undo |
| `GET /api/admin/backup` · `POST /import` · `POST /erase` | admin | Backup and restore |
| `GET /api/admin/export/payroll.xlsx` · `payroll.pdf` · `payslips.pdf?emp=` · `audit.csv` | admin | Exports (`?week=YYYY-MM-DD`) |
