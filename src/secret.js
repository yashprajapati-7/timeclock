// Reversible encryption (AES-256-GCM) for the My Portal passwords the admin can look up in Employees.
// The key lives in a file next to the database (secret.key), not in the database, so a copied database
// or a downloaded backup alone does not reveal the passwords. SECRET_KEY (64 hex chars) overrides the file.
import { randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export function createSecret(key = randomBytes(32)){
  return {
    enc(text){
      if(text == null || text === '') return null;
      const iv = randomBytes(12), c = createCipheriv('aes-256-gcm', key, iv);
      const body = Buffer.concat([c.update(String(text), 'utf8'), c.final()]);
      return ['v1', iv.toString('base64url'), c.getAuthTag().toString('base64url'), body.toString('base64url')].join('.');
    },
    // null when missing or not readable with this key (for example a database moved without its key file).
    dec(s){
      if(!s) return null;
      try{
        const [v, iv, tag, body] = String(s).split('.');
        if(v !== 'v1') return null;
        const d = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'));
        d.setAuthTag(Buffer.from(tag, 'base64url'));
        return Buffer.concat([d.update(Buffer.from(body, 'base64url')), d.final()]).toString('utf8');
      }catch{ return null; }
    },
  };
}

// The key for a database file: SECRET_KEY, else <db folder>/secret.key (made on first use, readable by the owner only).
export function fileSecret(dbPath, env = process.env){
  if(/^[0-9a-f]{64}$/i.test(env.SECRET_KEY ?? '')) return createSecret(Buffer.from(env.SECRET_KEY, 'hex'));
  if(!dbPath || dbPath === ':memory:') return createSecret();
  const file = path.join(path.dirname(dbPath), 'secret.key');
  let key;
  try{ key = Buffer.from(fs.readFileSync(file, 'utf8').trim(), 'hex'); }catch{ /* not made yet */ }
  if(!key || key.length !== 32){
    key = randomBytes(32);
    fs.writeFileSync(file, key.toString('hex'), { mode: 0o600, flag: 'wx' });
  }
  return createSecret(key);
}
