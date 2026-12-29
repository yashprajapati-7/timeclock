import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { makeTestApp, loginAgent } from './helpers.js';
import * as R from '../src/repo.js';
import { ROOT } from '../src/config.js';
import { createSecret, fileSecret } from '../src/secret.js';

async function setup(){
  const x = await makeTestApp();
  const a = await loginAgent(x.app);
  const emp = (await a.post('/api/admin/employees').send({ name: 'AKA', pin: '1111', rate1: 20 })).body.id;
  return { ...x, a, emp };
}
const tokenOf = url => url.split('/').at(-1);

test('admin link: signs in without the PIN and opens the admin; a new link cancels the old one', async () => {
  const { app, a } = await setup();
  assert.deepEqual((await a.get('/api/admin/links')).body, { admin: null, roster: null });
  assert.equal((await request(app).get('/a/whatever')).status, 404);

  const made = (await a.post('/api/admin/links/admin').send({})).body;
  assert.match(made.admin, /^http:\/\/127\.0\.0\.1:\d+\/a\/[\w-]{43}$/);
  const b = request.agent(app);
  const open = await b.get('/a/' + tokenOf(made.admin));
  assert.equal(open.status, 200, 'the link stays in the address bar, so a bookmark keeps it');
  assert.match(open.text, /<title>Time Clock Admin<\/title>/);
  assert.ok(open.text.includes(`/a/${tokenOf(made.admin)}/manifest.webmanifest`));
  assert.equal(open.headers['cache-control'], 'no-store');
  assert.equal((await b.get('/api/auth/me')).status, 200);
  assert.equal((await b.get('/api/admin/state')).status, 200);

  const again = (await a.post('/api/admin/links/admin').send({})).body;
  assert.notEqual(again.admin, made.admin);
  assert.equal((await request(app).get('/a/' + tokenOf(made.admin))).status, 404, 'old link no longer works');
  assert.equal((await b.get('/api/admin/state')).status, 401, 'sessions from the old link are signed out');
  assert.equal((await a.get('/api/admin/state')).status, 200, 'the admin who made it stays in');

  await a.delete('/api/admin/links/admin').type('json');
  assert.equal((await request(app).get('/a/' + tokenOf(again.admin))).status, 404);
  assert.match((await request(app).get('/admin')).text, /<title>Time Clock Admin<\/title>/);
});

test('roster link: the roster page and roster data only, no admin and no staff changes', async () => {
  const { app, a, db, emp } = await setup();
  const url = (await a.post('/api/admin/links/roster').send({})).body.roster;
  const t = tokenOf(url);
  const page = await request(app).get('/r/' + t);
  assert.equal(page.status, 200);
  assert.match(page.text, /GJ 06 Roster/);
  assert.equal(page.headers['x-robots-tag'], 'noindex, nofollow');

  const r = request(app);
  const data = (await r.get(`/api/rlink/${t}`)).body;
  assert.equal(data.rosterOnly, true);
  assert.deepEqual(data.employees.map(e => e.name), ['AKA']);
  assert.equal(JSON.stringify(data).includes('1111'), false, 'no clock-in codes');
  assert.equal((await r.put(`/api/rlink/${t}/cells`).send({ cells: { [`2026-11-02_${emp}`]: [{ type: 'OFF' }] } })).status, 200);
  assert.equal(R.getRosterCell(db, emp, '2026-11-02')[0].type, 'OFF');
  assert.equal((await a.get('/api/admin/audit?q=edit roster')).body[0].actor, 'Roster link');

  assert.equal((await r.post(`/api/rlink/${t}/staff`).send({ name: 'X' })).status, 403);
  assert.equal((await r.put(`/api/rlink/${t}/staff/${emp}`).send({ name: 'X' })).status, 403);
  assert.equal((await r.delete(`/api/rlink/${t}/staff/${emp}`).type('json')).status, 403);
  assert.equal(R.getEmployee(db, emp).name, 'AKA');
  assert.equal((await r.get('/api/admin/state')).status, 401, 'the roster link is not an admin sign-in');

  assert.equal((await r.get('/api/rlink/wrong')).status, 401);
  assert.equal((await r.get('/r/wrong')).status, 404);
  await a.post('/api/admin/links/roster').send({});
  assert.equal((await r.get(`/api/rlink/${t}`)).status, 401, 'old roster link stops working');
});

test('My Portal password is kept (encrypted) and shown to the admin only', async () => {
  const { a, db, emp, app } = await setup();
  const e = R.getEmployee(db, emp);
  const put = body => a.put(`/api/admin/employees/${emp}`).send({ ...e, ...body });
  assert.equal((await put({ loginId: 'aka', password: 'secret12' })).status, 200);
  const raw = db.get('SELECT password_enc, password_hash FROM employees WHERE id = ?', emp);
  assert.ok(raw.password_enc && !raw.password_enc.includes('secret12'), 'stored encrypted');
  const st = (await a.get('/api/admin/state')).body;
  assert.equal(st.employees[0].portalPassword, 'secret12');

  assert.equal((await request(app).post('/api/staff/login').send({ loginId: 'aka', password: 'secret12' })).status, 200);
  await put({ loginId: 'aka', password: '' });
  assert.equal((await a.get('/api/admin/state')).body.employees[0].portalPassword, 'secret12', 'blank keeps it');
  await put({ loginId: 'aka', password: 'newpass99' });
  assert.equal((await a.get('/api/admin/state')).body.employees[0].portalPassword, 'newpass99');
  await put({ loginId: '', password: '' });
  assert.equal((await a.get('/api/admin/state')).body.employees[0].portalPassword, null, 'no login, no password');

  const staff = request.agent(app);
  assert.equal(JSON.stringify((await a.get('/api/admin/backup')).body).includes('newpass99'), false, 'not in the backup download');
  assert.equal((await staff.get('/api/staff/me')).status, 401);
});

test('secret: round trip, wrong key, key file made once', () => {
  const s = createSecret();
  assert.equal(s.dec(s.enc('hello')), 'hello');
  assert.equal(createSecret().dec(s.enc('hello')), null);
  assert.equal(s.enc(''), null);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-key-'));
  const dbPath = path.join(dir, 't.db');
  const one = fileSecret(dbPath, {}), two = fileSecret(dbPath, {});
  assert.equal(two.dec(one.enc('x')), 'x');
  assert.ok(fs.existsSync(path.join(dir, 'secret.key')));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('the clock screen has no Admin button; /admin and the links open it', () => {
  const js = fs.readFileSync(path.join(ROOT, 'public/app.js'), 'utf8');
  assert.ok(!js.includes('data-act="openAdmin">Admin</button>'));
  assert.ok(js.includes("location.hash === '#admin'"));
  assert.ok(js.includes('id="linkBox"'));
});

test('each address has its own name, icon and home-screen manifest; private manifests open the link itself', async () => {
  const { app, a } = await setup();
  const r = request(app);
  const pages = { '/': ['Time Clock', 'clock'], '/me': ['My Portal', 'portal'], '/admin': ['Time Clock Admin', 'admin'], '/roster.html': ['GJ 06 Roster', 'roster'] };
  for(const [url, [title, icon]] of Object.entries(pages)){
    const p = await r.get(url);
    assert.equal(p.status, 200, url);
    assert.ok(p.text.includes(`<title>${title}</title>`), `${url} title`);
    assert.equal(p.text.match(/<title>/g).length, 1, `${url} one title`);
    assert.ok(p.text.includes(`/icons/${icon}.svg`) && p.text.includes(`/icons/${icon}-192.png`), `${url} icon`);
    const mf = /rel="manifest" href="([^"]+)"/.exec(p.text)[1];
    const m = (await r.get(mf)).body;
    assert.equal(m.name, title);
    assert.equal(m.start_url, url === '/roster.html' ? '/roster.html' : url);
    assert.deepEqual(m.icons.map(i => i.src), [`/icons/${icon}-192.png`, `/icons/${icon}-512.png`]);
  }
  for(const f of ['clock', 'portal', 'admin', 'roster']) for(const s of ['.svg', '-192.png', '-512.png'])
    assert.equal((await r.get(`/icons/${f}${s}`)).status, 200, f + s);

  const links = (await a.post('/api/admin/links/roster').send({})).body;
  const t = tokenOf(links.roster);
  const page = (await r.get('/r/' + t)).text;
  assert.ok(page.includes(`/r/${t}/manifest.webmanifest`) && page.includes('/icons/roster.svg'));
  const m = (await r.get(`/r/${t}/manifest.webmanifest`)).body;
  assert.equal(m.start_url, '/r/' + t);
  assert.equal((await r.get('/r/wrong/manifest.webmanifest')).status, 404);
  const adm = (await a.post('/api/admin/links/admin').send({})).body;
  assert.equal((await r.get(`/a/${tokenOf(adm.admin)}/manifest.webmanifest`)).body.start_url, '/a/' + tokenOf(adm.admin));
});
