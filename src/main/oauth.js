'use strict';
// Google OAuth 2.0 for installed (desktop) apps: system browser + loopback redirect + PKCE.
// https://developers.google.com/identity/protocols/oauth2/native-app
//
// This module has no Electron dependency so it can be unit-tested with plain Node.

const http = require('http');
const crypto = require('crypto');

const AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
const REVOKE_ENDPOINT = 'https://oauth2.googleapis.com/revoke';
const USERINFO_ENDPOINT = 'https://openidconnect.googleapis.com/v1/userinfo';

// drive.file = "only the files this app creates or the user opens with it".
// It is the narrowest Google permission that lets the app hand work to Colab
// (Colab notebooks and job files live in Drive). It does NOT expose the rest of the user's Drive.
const DRIVE_FILE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
const SCOPES = ['openid', 'email', 'profile', DRIVE_FILE_SCOPE];

class OAuthError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code;
  }
}

function b64url(buf) {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function createPkce() {
  const verifier = b64url(crypto.randomBytes(32));
  const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
  return { verifier, challenge };
}

function buildAuthUrl({ clientId, redirectUri, challenge, state, loginHint }) {
  const p = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: SCOPES.join(' '),
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state,
    access_type: 'offline', // we need a refresh token so the user signs in once
    // select_account: always show Google's account chooser so users can add a different account.
    prompt: 'select_account consent',
    include_granted_scopes: 'false',
  });
  if (loginHint) p.set('login_hint', loginHint);
  return `${AUTH_ENDPOINT}?${p.toString()}`;
}

const PAGE = (title, body, ok) => `<!doctype html><html><head><meta charset="utf-8">
<title>${title}</title><meta name="viewport" content="width=device-width,initial-scale=1">
<style>body{font-family:Segoe UI,system-ui,sans-serif;background:#0f1115;color:#e8eaed;display:grid;place-items:center;height:100vh;margin:0}
.c{max-width:440px;padding:32px;border-radius:14px;background:#1a1d24;text-align:center}
h1{font-size:20px;margin:0 0 8px;color:${ok ? '#7ee2a8' : '#ff8a80'}}p{color:#aab0bb;line-height:1.5}</style></head>
<body><div class="c"><h1>${title}</h1><p>${body}</p></div></body></html>`;

/**
 * Opens Google's sign-in page in the user's default browser and waits for the redirect.
 * Resolves with { code, redirectUri, verifier }.
 */
function waitForAuthCode(client, { openExternal, signal, timeoutMs = 5 * 60 * 1000, loginHint } = {}) {
  return new Promise((resolve, reject) => {
    const { verifier, challenge } = createPkce();
    const state = b64url(crypto.randomBytes(16));
    let settled = false;
    let timer;

    const server = http.createServer((req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (url.pathname !== '/') {
        res.writeHead(404).end();
        return;
      }
      const err = url.searchParams.get('error');
      const code = url.searchParams.get('code');
      const gotState = url.searchParams.get('state');
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Connection', 'close');
      if (gotState !== state) {
        res.writeHead(400).end(PAGE('Sign-in failed', 'The response did not match this sign-in attempt. Return to Colab Connect and try again.', false));
        return; // ignore stray requests, keep waiting
      }
      if (err) {
        res.writeHead(200).end(PAGE('Sign-in cancelled', 'No access was granted. You can close this tab and return to Colab Connect.', false));
        finish(new OAuthError(err === 'access_denied' ? 'You cancelled the Google sign-in.' : `Google returned an error: ${err}`, err));
        return;
      }
      if (!code) {
        res.writeHead(400).end(PAGE('Sign-in failed', 'No authorization code was returned.', false));
        return;
      }
      res.writeHead(200).end(PAGE('Account connected', 'Your Google account is now connected to Colab Connect. You can close this tab.', true));
      finish(null, { code, verifier });
    });

    function finish(error, value) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
      server.close();
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      if (error) reject(error);
      else resolve({ ...value, redirectUri: server._redirectUri });
    }
    function onAbort() {
      finish(new OAuthError('Sign-in was cancelled.', 'cancelled'));
    }

    if (signal) {
      if (signal.aborted) return onAbort();
      signal.addEventListener('abort', onAbort);
    }

    server.on('error', (e) => finish(e));
    // Loopback on an OS-assigned port (allowed for "Desktop app" OAuth clients).
    server.listen(0, '127.0.0.1', async () => {
      const { port } = server.address();
      server._redirectUri = `http://127.0.0.1:${port}`;
      timer = setTimeout(() => finish(new OAuthError('Timed out waiting for Google sign-in.', 'timeout')), timeoutMs);
      const url = buildAuthUrl({ clientId: client.clientId, redirectUri: server._redirectUri, challenge, state, loginHint });
      try {
        await openExternal(url);
      } catch (e) {
        finish(e);
      }
    });
  });
}

async function postForm(fetchImpl, url, params) {
  const res = await fetchImpl(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params).toString(),
  });
  let data = {};
  try {
    data = await res.json();
  } catch (_) {
    /* empty body */
  }
  if (!res.ok) {
    const e = new OAuthError(data.error_description || data.error || `HTTP ${res.status}`, data.error || `http_${res.status}`);
    e.status = res.status;
    throw e;
  }
  return data;
}

function normalizeTokens(data) {
  return {
    accessToken: data.access_token,
    expiresAt: Date.now() + (Number(data.expires_in) || 3600) * 1000,
    refreshToken: data.refresh_token,
    scope: data.scope || '',
  };
}

async function exchangeCode(client, { code, verifier, redirectUri }, fetchImpl = fetch) {
  const data = await postForm(fetchImpl, TOKEN_ENDPOINT, {
    code,
    client_id: client.clientId,
    client_secret: client.clientSecret,
    redirect_uri: redirectUri,
    grant_type: 'authorization_code',
    code_verifier: verifier,
  });
  return normalizeTokens(data);
}

async function refreshAccessToken(client, refreshToken, fetchImpl = fetch) {
  const data = await postForm(fetchImpl, TOKEN_ENDPOINT, {
    client_id: client.clientId,
    client_secret: client.clientSecret,
    refresh_token: refreshToken,
    grant_type: 'refresh_token',
  });
  return normalizeTokens(data);
}

async function revokeToken(token, fetchImpl = fetch) {
  const res = await fetchImpl(`${REVOKE_ENDPOINT}?token=${encodeURIComponent(token)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  });
  return res.ok;
}

async function fetchUserInfo(accessToken, fetchImpl = fetch) {
  const res = await fetchImpl(USERINFO_ENDPOINT, { headers: { Authorization: `Bearer ${accessToken}` } });
  if (!res.ok) throw new OAuthError(`Could not read your Google profile (HTTP ${res.status}).`, 'userinfo');
  return res.json();
}

function hasDriveFileScope(scope) {
  return String(scope || '').split(/\s+/).includes(DRIVE_FILE_SCOPE);
}

/** Full interactive sign-in. Returns { tokens, profile }. */
async function signIn(client, { openExternal, signal, fetchImpl = fetch, loginHint } = {}) {
  const auth = await waitForAuthCode(client, { openExternal, signal, loginHint });
  const tokens = await exchangeCode(client, auth, fetchImpl);
  if (!hasDriveFileScope(tokens.scope)) {
    // Google's granular consent lets users untick permissions. Without drive.file we can't talk to Colab.
    revokeToken(tokens.refreshToken || tokens.accessToken, fetchImpl).catch(() => {});
    throw new OAuthError(
      'The Colab permission was not granted. Please connect again and leave the Google Drive (Colab files) box ticked.',
      'scope_missing'
    );
  }
  if (!tokens.refreshToken) {
    throw new OAuthError('Google did not return a long-lived token. Remove Colab Connect at myaccount.google.com/permissions and connect again.', 'no_refresh');
  }
  const profile = await fetchUserInfo(tokens.accessToken, fetchImpl);
  return { tokens, profile };
}

module.exports = {
  SCOPES,
  DRIVE_FILE_SCOPE,
  OAuthError,
  createPkce,
  buildAuthUrl,
  waitForAuthCode,
  exchangeCode,
  refreshAccessToken,
  revokeToken,
  fetchUserInfo,
  hasDriveFileScope,
  signIn,
};
