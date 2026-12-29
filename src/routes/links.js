// Private links that work without the admin PIN (Settings → Private links):
//   /a/<token>  signs this browser in to the admin, then opens it
//   /r/<token>  opens the GJ 06 Roster page; its data comes from /api/rlink/<token> (roster only, no pay or staff details)
// Each token is 32 random bytes kept in settings (adminLinkToken, rosterLinkToken). Making a new link cancels the old one.
import { Router } from 'express';
import { randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import { manifest } from '../pages.js';
import { HttpError } from '../errors.js';
import * as R from '../repo.js';
import { COOKIE, createSession, destroyAllSessions } from '../auth/sessions.js';
import { gjRosterRoutes } from './gj-roster.js';

export const LINK_KEYS = { admin: 'adminLinkToken', roster: 'rosterLinkToken' };
export const LINK_PATHS = { admin: '/a/', roster: '/r/' };
export const newToken = () => randomBytes(32).toString('base64url');
const h = s => createHash('sha256').update(String(s)).digest();
export function linkValid(db, kind, token){
  const saved = R.getSettings(db)[LINK_KEYS[kind]];
  return !!saved && !!token && timingSafeEqual(h(saved), h(token));
}
const notValid = res => res.status(404).type('text/plain')
  .send('This link is not valid any more. Ask the admin for the new link.');
// Private pages: never cached, never indexed, the token never sent on to other sites.
const privateHeaders = res => res.set({ 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex, nofollow', 'Referrer-Policy': 'no-referrer' });

// The link stays in the address bar (no redirect), so a bookmark or home-screen icon keeps working without the PIN.
export function linkPages({ db, clock, lockouts, page }){
  const r = Router();
  const mf = (kind, t) => `${LINK_PATHS[kind]}${t}/manifest.webmanifest`;
  r.get('/a/:token', (req, res) => {
    privateHeaders(res);
    const lock = lockouts.admin.check(req.ip);
    if(lock.locked) return res.status(429).type('text/plain').send('Too many attempts, try again in a minute.');
    if(!linkValid(db, 'admin', req.params.token)){ lockouts.admin.fail(req.ip); return notValid(res); }
    res.cookie(COOKIE, createSession(db, clock()), { httpOnly: true, sameSite: 'strict', path: '/', secure: req.secure });
    R.addAudit(db, { ts: clock(), actor: 'Admin', action: 'Admin login', detail: 'private admin link' });
    res.type('html').send(page('index', 'admin', mf('admin', req.params.token)));
  });
  r.get('/r/:token', (req, res) => {
    privateHeaders(res);
    if(!linkValid(db, 'roster', req.params.token)) return notValid(res);
    res.type('html').send(page('roster', 'roster', mf('roster', req.params.token)));
  });
  // Home-screen manifests for the private links: the icon opens the link itself.
  for(const kind of ['admin', 'roster']) r.get(`${LINK_PATHS[kind]}:token/manifest.webmanifest`, (req, res) => {
    privateHeaders(res);
    if(!linkValid(db, kind, req.params.token)) return notValid(res);
    res.type('application/manifest+json').send(JSON.stringify(manifest(kind, LINK_PATHS[kind] + req.params.token)));
  });
  return r;
}

// /api/rlink/:token/* — the roster page's data for the private roster link.
export function linkRoutes(ctx){
  const r = Router({ mergeParams: true });
  r.use((req, res, next) => {
    privateHeaders(res);
    if(!linkValid(ctx.db, 'roster', req.params.token)) return next(new HttpError(401, 'This roster link is not valid any more'));
    next();
  });
  r.use(gjRosterRoutes(ctx, { rosterOnly: true }));
  return r;
}

// /api/admin/links — show, make and turn off the private links.
export function linkAdminRoutes({ db, clock }){
  const r = Router();
  const audit = (action, detail) => R.addAudit(db, { ts: clock(), actor: 'Admin', action, detail });
  const out = req => {
    const s = R.getSettings(db), base = `${req.protocol}://${req.get('host')}`;
    return Object.fromEntries(Object.keys(LINK_KEYS).map(k => [k, s[LINK_KEYS[k]] ? base + LINK_PATHS[k] + s[LINK_KEYS[k]] : null]));
  };
  const kindOf = req => { if(!LINK_KEYS[req.params.kind]) throw new HttpError(404, 'Unknown link'); return req.params.kind; };
  r.get('/', (req, res) => res.json(out(req)));
  r.post('/:kind', (req, res) => {
    const kind = kindOf(req);
    R.setSettings(db, { [LINK_KEYS[kind]]: newToken() });
    if(kind === 'admin') destroyAllSessions(db, { except: req.session.key });   // anyone in through the old link is signed out
    audit('Private link', `New ${kind} link made (the old one no longer works)`);
    res.json(out(req));
  });
  r.delete('/:kind', (req, res) => {
    const kind = kindOf(req);
    db.run('DELETE FROM settings WHERE key = ?', LINK_KEYS[kind]);
    if(kind === 'admin') destroyAllSessions(db, { except: req.session.key });
    audit('Private link', `${kind} link turned off`);
    res.json(out(req));
  });
  return r;
}
