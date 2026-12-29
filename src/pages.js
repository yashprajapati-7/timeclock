// The app's pages, each with its own name, icon and home-screen manifest, so the links look different when
// bookmarked or added to a phone's home screen:
//   /          Time Clock (the clock)          black, clock
//   /me        My Portal                       blue, person
//   /admin     Time Clock Admin (asks the PIN) brown, lock      /a/<token> the same, signed in by the private link
//   /r/<token> GJ 06 Roster (private link)     green, calendar  /roster.html the same, for the admin
// The pages are public/index.html and public/roster.html with the <head> icon lines swapped in.
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from './config.js';

export const KINDS = {
  clock:  { name: 'Time Clock', short: 'Clock', color: '#111111' },
  portal: { name: 'My Portal', short: 'My Portal', color: '#2563eb' },
  admin:  { name: 'Time Clock Admin', short: 'Admin', color: '#7c2d12' },
  roster: { name: 'GJ 06 Roster', short: 'Roster', color: '#0f766e' },
};
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

export function headLinks(kind, manifestUrl){
  const k = KINDS[kind];
  return `<title>${esc(k.name)}</title>
<link rel="icon" href="/icons/${kind}.svg" type="image/svg+xml">
<link rel="icon" href="/icons/${kind}-192.png" sizes="192x192" type="image/png">
<link rel="apple-touch-icon" href="/icons/${kind}-192.png">
<link rel="manifest" href="${esc(manifestUrl)}">
<meta name="theme-color" content="${k.color}">
<meta name="application-name" content="${esc(k.short)}">`;
}

// start: the address the home-screen icon opens (for private links: the link itself).
export function manifest(kind, start){
  const k = KINDS[kind];
  return { id: start, name: k.name, short_name: k.short, start_url: start, scope: '/', display: 'standalone',
    background_color: k.color, theme_color: k.color,
    icons: [192, 512].map(s => ({ src: `/icons/${kind}-${s}.png`, sizes: `${s}x${s}`, type: 'image/png', purpose: 'any maskable' })) };
}

// The page files are read once; <title> and the icon line are replaced per page.
export function pageMaker(root = ROOT){
  const files = {
    index: fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8'),
    roster: fs.readFileSync(path.join(root, 'public', 'roster.html'), 'utf8'),
  };
  return (file, kind, manifestUrl) => files[file]
    .replace(/<title>[^<]*<\/title>/, '')
    .replace(/<link rel="icon" href="data:,">|<!--HEAD-ICONS-->/, headLinks(kind, manifestUrl));
}
