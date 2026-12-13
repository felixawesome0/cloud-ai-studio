'use strict';
// Holds every connected Google account, keeps their refresh tokens encrypted at rest
// (Windows DPAPI via Electron safeStorage) and hands out fresh access tokens per account.

const fs = require('fs');
const path = require('path');
const oauth = require('./oauth');

class TokenStore {
  constructor(file, safeStorage) {
    this.file = file;
    this.safeStorage = safeStorage;
  }
  load() {
    try {
      const raw = fs.readFileSync(this.file);
      const text = this.safeStorage && this.safeStorage.isEncryptionAvailable() ? this.safeStorage.decryptString(raw) : raw.toString('utf8');
      return JSON.parse(text);
    } catch (_) {
      return null;
    }
  }
  save(obj) {
    if (!this.safeStorage || !this.safeStorage.isEncryptionAvailable()) {
      throw new Error('Windows secure storage is not available, so Google tokens cannot be stored safely.');
    }
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, this.safeStorage.encryptString(JSON.stringify(obj)));
  }
  clear() {
    try {
      fs.unlinkSync(this.file);
    } catch (_) {
      /* already gone */
    }
  }
}

/** Converts whatever is on disk (including the old single-account format) to { accounts: {email: data}, active }. */
function normalizeStore(raw) {
  if (!raw) return { accounts: {}, active: null };
  if (raw.refreshToken && raw.profile && raw.profile.email) {
    return { accounts: { [raw.profile.email]: raw }, active: raw.profile.email }; // v1.0 single account
  }
  const accounts = raw.accounts && typeof raw.accounts === 'object' ? raw.accounts : {};
  const active = raw.active && accounts[raw.active] ? raw.active : Object.keys(accounts)[0] || null;
  return { accounts, active };
}

function toPublic(email, d) {
  const p = d.profile || {};
  return {
    email,
    name: p.name || email,
    picture: p.picture || null,
    scopes: String(d.scope || '').split(/\s+/).filter(Boolean),
    connectedAt: d.connectedAt,
    needsReconnect: !!d.needsReconnect,
  };
}

class AccountManager {
  /**
   * @param {object} o
   * @param {{load,save,clear}} o.tokenStore
   * @param {() => ({clientId, clientSecret}|null)} o.getClient
   * @param {(url:string) => Promise<void>} o.openExternal
   */
  constructor({ tokenStore, getClient, openExternal, fetchImpl = (...a) => fetch(...a), onChange = () => {} }) {
    this.tokenStore = tokenStore;
    this.getClient = getClient;
    this.openExternal = openExternal;
    this.fetchImpl = fetchImpl;
    this.onChange = onChange;
    this.store = normalizeStore(tokenStore.load());
    this.access = new Map(); // email -> { accessToken, expiresAt }
    this.refreshing = new Map(); // email -> Promise
    this.pending = null;
  }

  persist() {
    if (Object.keys(this.store.accounts).length) this.tokenStore.save(this.store);
    else this.tokenStore.clear();
  }

  /** All connected accounts, in the order they were added. */
  get accounts() {
    return Object.entries(this.store.accounts)
      .sort((a, b) => (a[1].connectedAt || 0) - (b[1].connectedAt || 0))
      .map(([email, d]) => toPublic(email, d));
  }

  get activeEmail() {
    return this.store.active;
  }

  get active() {
    const e = this.store.active;
    return e && this.store.accounts[e] ? toPublic(e, this.store.accounts[e]) : null;
  }

  get(email) {
    const d = this.store.accounts[email];
    return d ? toPublic(email, d) : null;
  }

  get connecting() {
    return !!this.pending;
  }

  setActive(email) {
    if (!this.store.accounts[email]) throw new Error(`${email} is not connected.`);
    this.store.active = email;
    this.persist();
    this.onChange();
    return this.active;
  }

  requireClient() {
    const client = this.getClient();
    if (!client) {
      const e = new Error('Import your Google key first (Accounts page → Import Google key).');
      e.code = 'no_client';
      throw e;
    }
    return client;
  }

  /**
   * Opens Google's sign-in in the browser. Adds a new account, or refreshes an existing one
   * if the user picks an account that is already connected. The result becomes the active account.
   * @param {{loginHint?: string}} opts  pass an email to reconnect that specific account
   */
  async connect({ loginHint } = {}) {
    if (this.pending) throw new Error('A sign-in is already in progress in your browser.');
    const client = this.requireClient();
    const ctrl = new AbortController();
    this.pending = ctrl;
    this.onChange();
    try {
      const { tokens, profile } = await oauth.signIn(client, {
        openExternal: this.openExternal,
        signal: ctrl.signal,
        fetchImpl: this.fetchImpl,
        loginHint,
      });
      const email = profile.email;
      const prev = this.store.accounts[email];
      if (prev && prev.refreshToken && prev.refreshToken !== tokens.refreshToken) {
        oauth.revokeToken(prev.refreshToken, this.fetchImpl).catch(() => {}); // never hold two grants for one account
      }
      this.store.accounts[email] = {
        refreshToken: tokens.refreshToken,
        scope: tokens.scope,
        profile,
        connectedAt: prev ? prev.connectedAt : Date.now(),
      };
      this.store.active = email;
      this.access.set(email, { accessToken: tokens.accessToken, expiresAt: tokens.expiresAt });
      this.persist();
      return { ...toPublic(email, this.store.accounts[email]), added: !prev };
    } finally {
      this.pending = null;
      this.onChange();
    }
  }

  cancelConnect() {
    if (this.pending) this.pending.abort();
  }

  async getAccessToken(email, force = false) {
    const d = this.store.accounts[email];
    if (!d || !d.refreshToken) {
      const e = new Error(email ? `${email} is not connected.` : 'No Google account is connected.');
      e.code = 'not_connected';
      throw e;
    }
    const cached = this.access.get(email);
    if (!force && cached && cached.expiresAt - Date.now() > 60_000) return cached.accessToken;
    if (!this.refreshing.has(email)) {
      const p = (async () => {
        try {
          const t = await oauth.refreshAccessToken(this.requireClient(), d.refreshToken, this.fetchImpl);
          this.access.set(email, { accessToken: t.accessToken, expiresAt: t.expiresAt });
          if (d.needsReconnect) {
            delete d.needsReconnect;
            this.persist();
            this.onChange();
          }
          return t.accessToken;
        } catch (e) {
          if (e.code === 'invalid_grant') {
            // User revoked access in their Google account, or the token expired.
            d.needsReconnect = true;
            this.persist();
            this.onChange();
            const err = new Error(`Google access for ${email} was revoked or expired. Please reconnect that account.`);
            err.code = 'reconnect';
            throw err;
          }
          throw e;
        } finally {
          this.refreshing.delete(email);
        }
      })();
      this.refreshing.set(email, p);
    }
    return this.refreshing.get(email);
  }

  async disconnect(email) {
    const d = this.store.accounts[email];
    if (!d) return;
    delete this.store.accounts[email];
    this.access.delete(email);
    if (this.store.active === email) this.store.active = this.accounts[0] ? this.accounts[0].email : null;
    this.persist();
    this.onChange();
    if (d.refreshToken) {
      try {
        await oauth.revokeToken(d.refreshToken, this.fetchImpl);
      } catch (_) {
        /* offline: the local token is gone anyway */
      }
    }
  }
}

module.exports = { AccountManager, TokenStore, normalizeStore };
