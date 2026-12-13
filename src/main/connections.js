'use strict';
// Server connections for the Dev studio: SSH (run commands), SFTP and FTP (upload files).
// Passwords, key passphrases and deploy tokens are encrypted on this PC (Windows DPAPI via Electron
// safeStorage). SSH host keys are remembered on first connect and checked every time after that.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

class ConnectionStore {
  /** @param {{load():object|null, save(o):void}} tokenStore  encrypted at rest */
  constructor(tokenStore) {
    this.tokens = tokenStore;
    const d = tokenStore.load() || {};
    this.data = { connections: Array.isArray(d.connections) ? d.connections : [], tokens: d.tokens && typeof d.tokens === 'object' ? d.tokens : {} };
  }

  save() {
    this.tokens.save(this.data);
  }

  /** Public view: never includes secrets. */
  list() {
    return this.data.connections.map((c) => ({ id: c.id, name: c.name, type: c.type, host: c.host, port: c.port, user: c.user, auth: c.auth, keyPath: c.keyPath || '', remoteDir: c.remoteDir || '', secure: !!c.secure, hasSecret: !!c.secret, fingerprint: c.fingerprint || null }));
  }

  get(id) {
    const c = this.data.connections.find((x) => x.id === id || x.name === id);
    if (!c) throw new Error(`No saved connection "${id}". Add it in the Code → Servers.`);
    return c;
  }

  upsert(input) {
    const type = ['ssh', 'ftp'].includes(input.type) ? input.type : 'ssh';
    const host = String(input.host || '').trim();
    if (!/^[\w.-]+$/.test(host)) throw new Error('Enter a valid host name or IP address.');
    const prev = input.id ? this.data.connections.find((x) => x.id === input.id) : null;
    const c = {
      id: prev ? prev.id : crypto.randomBytes(6).toString('hex'),
      name: String(input.name || host).trim().slice(0, 60),
      type,
      host,
      port: Number(input.port) || (type === 'ssh' ? 22 : 21),
      user: String(input.user || '').trim(),
      auth: type === 'ssh' && input.auth === 'key' ? 'key' : 'password',
      keyPath: input.auth === 'key' ? String(input.keyPath || '').trim() : '',
      remoteDir: String(input.remoteDir || '').trim(),
      secure: type === 'ftp' && !!input.secure,
      secret: input.secret ? String(input.secret) : prev ? prev.secret : '',
      fingerprint: prev && prev.host === host && prev.port === (Number(input.port) || prev.port) ? prev.fingerprint : null,
    };
    if (!c.user) throw new Error('Enter the user name.');
    if (c.auth === 'key' && !fs.existsSync(c.keyPath)) throw new Error('The private key file was not found.');
    const i = this.data.connections.findIndex((x) => x.id === c.id);
    if (i >= 0) this.data.connections[i] = c;
    else this.data.connections.push(c);
    this.save();
    return this.list().find((x) => x.id === c.id);
  }

  remove(id) {
    this.data.connections = this.data.connections.filter((c) => c.id !== id);
    this.save();
  }

  setFingerprint(id, fp) {
    const c = this.data.connections.find((x) => x.id === id);
    if (c) {
      c.fingerprint = fp;
      this.save();
    }
  }

  /** Deploy tokens (Vercel, Netlify…), encrypted like passwords. */
  setToken(name, value) {
    if (value) this.data.tokens[name] = String(value);
    else delete this.data.tokens[name];
    this.save();
  }

  token(name) {
    return this.data.tokens[name] || '';
  }

  tokenNames() {
    return Object.keys(this.data.tokens);
  }
}

// ------------------------------------------------------------------ SSH / SFTP
function sshConnect(store, c, { Client = require('ssh2').Client, timeoutMs = 20000 } = {}) {
  return new Promise((resolve, reject) => {
    const conn = new Client();
    let newFp = null;
    const opts = {
      host: c.host,
      port: c.port,
      username: c.user,
      readyTimeout: timeoutMs,
      keepaliveInterval: 15000,
      hostHash: 'sha256',
      hostVerifier: (hash) => {
        const fp = `SHA256:${Buffer.from(hash, 'hex').toString('base64').replace(/=+$/, '')}`;
        if (c.fingerprint && c.fingerprint !== fp) return false; // changed host key: refuse (possible attack)
        if (!c.fingerprint) newFp = fp;
        return true;
      },
    };
    if (c.auth === 'key') {
      opts.privateKey = fs.readFileSync(c.keyPath);
      if (c.secret) opts.passphrase = c.secret;
    } else opts.password = c.secret;
    conn
      .on('ready', () => {
        if (newFp) store.setFingerprint(c.id, newFp);
        resolve(conn);
      })
      .on('error', (e) => {
        if (/host key|verification failed|handshake failed/i.test(e.message) && c.fingerprint) {
          reject(new Error(`The server's host key changed (expected ${c.fingerprint}). If you rebuilt the server, remove and re-add the connection; otherwise this could be an attack.`));
        } else reject(new Error(`SSH to ${c.host}: ${e.message}`));
      })
      .connect(opts);
  });
}

/** Runs a command over SSH: { code, out }. */
async function sshExec(store, id, command, { cwd, timeoutMs = 10 * 60_000, onOutput = () => {}, Client } = {}) {
  const c = store.get(id);
  if (c.type !== 'ssh') throw new Error(`${c.name} is an FTP connection; commands need SSH.`);
  const conn = await sshConnect(store, c, Client ? { Client } : {});
  try {
    return await new Promise((resolve, reject) => {
      const full = cwd ? `cd ${shq(cwd)} && ${command}` : command;
      conn.exec(full, (err, stream) => {
        if (err) return reject(err);
        let out = '';
        const timer = setTimeout(() => {
          stream.close();
          out += '\n[stopped: took too long]';
        }, timeoutMs);
        const add = (d) => {
          out += d;
          if (out.length > 300_000) out = out.slice(-150_000);
          onOutput(out);
        };
        stream.on('data', add);
        stream.stderr.on('data', add);
        stream.on('close', (code) => {
          clearTimeout(timer);
          resolve({ code: code == null ? -1 : code, out });
        });
      });
    });
  } finally {
    conn.end();
  }
}
const shq = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;

/** Files under a folder (skips node_modules, .git and other heavy folders). */
function walk(dir, base = dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (['node_modules', '.git', '.venv', '__pycache__', '.next', '.cache'].includes(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, base, out);
    else if (e.isFile()) out.push({ abs: p, rel: path.relative(base, p).split(path.sep).join('/') });
  }
  return out;
}

/** Uploads a file or folder over SFTP. */
async function sftpUpload(store, id, local, remoteDir, { onProgress = () => {}, Client } = {}) {
  const c = store.get(id);
  const remote = String(remoteDir || c.remoteDir || '').replace(/\/+$/, '') || '.';
  const conn = await sshConnect(store, c, Client ? { Client } : {});
  try {
    const sftp = await new Promise((res, rej) => conn.sftp((e, s) => (e ? rej(e) : res(s))));
    const files = fs.statSync(local).isDirectory() ? walk(local) : [{ abs: local, rel: path.basename(local) }];
    const made = new Set();
    const mkdirp = async (dir) => {
      const parts = dir.split('/').filter(Boolean);
      let cur = dir.startsWith('/') ? '' : '.';
      for (const p of parts) {
        cur = cur === '.' ? p : `${cur}/${p}`;
        if (made.has(cur)) continue;
        await new Promise((res) => sftp.mkdir(cur, () => res())); // exists: fine
        made.add(cur);
      }
    };
    let n = 0;
    for (const f of files) {
      const dest = `${remote}/${f.rel}`;
      await mkdirp(dest.split('/').slice(0, -1).join('/') || remote);
      await new Promise((res, rej) => sftp.fastPut(f.abs, dest, (e) => (e ? rej(new Error(`${f.rel}: ${e.message}`)) : res())));
      onProgress(++n, files.length, f.rel);
    }
    return { files: files.length, remote };
  } finally {
    conn.end();
  }
}

// ------------------------------------------------------------------ FTP / FTPS
async function ftpClient(c, { ftp = require('basic-ftp') } = {}) {
  const client = new ftp.Client(30_000);
  await client.access({ host: c.host, port: c.port, user: c.user, password: c.secret, secure: c.secure ? true : false });
  return client;
}

async function ftpUpload(store, id, local, remoteDir, { onProgress = () => {}, ftp } = {}) {
  const c = store.get(id);
  if (c.type !== 'ftp') return sftpUpload(store, id, local, remoteDir, { onProgress });
  const remote = String(remoteDir || c.remoteDir || '/').replace(/\/+$/, '') || '/';
  const client = await ftpClient(c, ftp ? { ftp } : {});
  try {
    const files = fs.statSync(local).isDirectory() ? walk(local) : [{ abs: local, rel: path.basename(local) }];
    let n = 0;
    for (const f of files) {
      const dir = `${remote}/${f.rel}`.split('/').slice(0, -1).join('/') || '/';
      await client.ensureDir(dir);
      await client.uploadFrom(f.abs, `${remote}/${f.rel}`);
      onProgress(++n, files.length, f.rel);
    }
    return { files: files.length, remote };
  } finally {
    client.close();
  }
}

/** Upload with whichever protocol the connection uses. */
const upload = (store, id, local, remoteDir, o) => (store.get(id).type === 'ftp' ? ftpUpload(store, id, local, remoteDir, o) : sftpUpload(store, id, local, remoteDir, o));

/** Checks a connection: SSH runs `echo ok` and reports the system; FTP lists the folder. */
async function testConnection(store, id, deps = {}) {
  const c = store.get(id);
  if (c.type === 'ssh') {
    const r = await sshExec(store, id, 'echo connected && uname -a 2>/dev/null || ver', deps);
    return { ok: r.code === 0, text: r.out.trim().slice(0, 500), fingerprint: store.get(id).fingerprint };
  }
  const client = await ftpClient(c, deps.ftp ? { ftp: deps.ftp } : {});
  try {
    const list = await client.list(c.remoteDir || '/');
    return { ok: true, text: `Connected. ${list.length} item(s) in ${c.remoteDir || '/'}.` };
  } finally {
    client.close();
  }
}

module.exports = { ConnectionStore, sshExec, sftpUpload, ftpUpload, upload, testConnection, walk, shq };
