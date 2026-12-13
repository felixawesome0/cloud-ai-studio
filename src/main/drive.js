'use strict';
// Minimal Google Drive v3 REST client (only what Colab Connect needs).
// All calls run with the drive.file scope, so they only ever touch files this app created.

const crypto = require('crypto');

const API = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
const SIMPLE_LIMIT = 4 * 1024 * 1024; // multipart is for <=5 MB; use resumable above this
const FOLDER_MIME = 'application/vnd.google-apps.folder';

class DriveError extends Error {
  constructor(message, status, reason) {
    super(message);
    this.status = status;
    this.reason = reason;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function buildMultipart(metadata, content, contentType) {
  const boundary = `cc_${crypto.randomBytes(12).toString('hex')}`;
  const head = Buffer.from(
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n` +
      `--${boundary}\r\nContent-Type: ${contentType}\r\n\r\n`
  );
  const tail = Buffer.from(`\r\n--${boundary}--`);
  return { body: Buffer.concat([head, toBuffer(content), tail]), contentType: `multipart/related; boundary=${boundary}` };
}

function toBuffer(content) {
  if (Buffer.isBuffer(content)) return content;
  if (typeof content === 'string') return Buffer.from(content, 'utf8');
  return Buffer.from(JSON.stringify(content), 'utf8');
}

class Drive {
  /**
   * @param {(force?:boolean)=>Promise<string>} getToken
   */
  constructor(getToken, fetchImpl = (...a) => fetch(...a), { retries = 4, baseDelay = 500 } = {}) {
    this.getToken = getToken;
    this.fetch = fetchImpl;
    this.retries = retries;
    this.baseDelay = baseDelay;
  }

  async request(method, url, { body, headers = {}, raw = false } = {}) {
    let forced = false;
    for (let attempt = 0; ; attempt++) {
      const token = await this.getToken(forced);
      let res;
      try {
        res = await this.fetch(url, { method, body, headers: { ...headers, Authorization: `Bearer ${token}` } });
      } catch (e) {
        if (attempt < this.retries) {
          await sleep(this.baseDelay * 2 ** attempt);
          continue;
        }
        throw new DriveError(`Network error talking to Google Drive: ${e.message}`, 0, 'network');
      }
      if (res.status === 401 && !forced) {
        forced = true;
        continue;
      }
      if ((res.status === 429 || res.status >= 500 || (res.status === 403 && (await isRateLimit(res.clone())))) && attempt < this.retries) {
        await sleep(this.baseDelay * 2 ** attempt + Math.random() * 250);
        continue;
      }
      if (!res.ok) {
        let msg = `Google Drive error (HTTP ${res.status})`;
        let reason;
        try {
          const j = await res.json();
          if (j.error) {
            msg = j.error.message || msg;
            reason = j.error.errors && j.error.errors[0] && j.error.errors[0].reason;
          }
        } catch (_) {
          /* not json */
        }
        throw new DriveError(msg, res.status, reason);
      }
      if (raw) return res;
      if (res.status === 204) return null;
      const text = await res.text();
      return text ? JSON.parse(text) : null;
    }
  }

  async createFolder(name, parentId) {
    return this.request('POST', `${API}/files?fields=id,name`, {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, mimeType: FOLDER_MIME, parents: parentId ? [parentId] : undefined }),
    });
  }

  /** Creates a file with content. metadata: { name, parents, mimeType, properties } */
  async createFile(metadata, content, contentType = 'application/json') {
    const buf = toBuffer(content);
    if (buf.length <= SIMPLE_LIMIT) {
      const mp = buildMultipart(metadata, buf, contentType);
      return this.request('POST', `${UPLOAD}/files?uploadType=multipart&fields=id,name,size`, {
        headers: { 'Content-Type': mp.contentType },
        body: mp.body,
      });
    }
    const res = await this.request('POST', `${UPLOAD}/files?uploadType=resumable&fields=id,name,size`, {
      headers: { 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Type': contentType, 'X-Upload-Content-Length': String(buf.length) },
      body: JSON.stringify(metadata),
      raw: true,
    });
    const session = res.headers.get('location');
    if (!session) throw new DriveError('Drive did not return an upload session.', 0, 'upload');
    return this.request('PUT', session, { headers: { 'Content-Type': contentType }, body: buf });
  }

  async updateContent(fileId, content, contentType = 'application/json') {
    const buf = toBuffer(content);
    const type = buf.length <= SIMPLE_LIMIT ? 'media' : 'resumable';
    if (type === 'media') {
      return this.request('PATCH', `${UPLOAD}/files/${encodeURIComponent(fileId)}?uploadType=media&fields=id`, {
        headers: { 'Content-Type': contentType },
        body: buf,
      });
    }
    const res = await this.request('PATCH', `${UPLOAD}/files/${encodeURIComponent(fileId)}?uploadType=resumable&fields=id`, {
      headers: { 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Type': contentType, 'X-Upload-Content-Length': String(buf.length) },
      body: '{}',
      raw: true,
    });
    return this.request('PUT', res.headers.get('location'), { headers: { 'Content-Type': contentType }, body: buf });
  }

  async updateMetadata(fileId, metadata) {
    return this.request('PATCH', `${API}/files/${encodeURIComponent(fileId)}?fields=id`, {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(metadata),
    });
  }

  async getMeta(fileId, fields = 'id,name,trashed,modifiedTime') {
    return this.request('GET', `${API}/files/${encodeURIComponent(fileId)}?fields=${encodeURIComponent(fields)}`);
  }

  async download(fileId) {
    const res = await this.request('GET', `${API}/files/${encodeURIComponent(fileId)}?alt=media`, { raw: true });
    return Buffer.from(await res.arrayBuffer());
  }

  async downloadJson(fileId) {
    return JSON.parse((await this.download(fileId)).toString('utf8'));
  }

  async delete(fileId) {
    return this.request('DELETE', `${API}/files/${encodeURIComponent(fileId)}`);
  }

  /** true if the file exists and is not in the trash */
  async exists(fileId) {
    if (!fileId) return false;
    try {
      const m = await this.getMeta(fileId, 'id,trashed');
      return !m.trashed;
    } catch (e) {
      if (e.status === 404) return false;
      throw e;
    }
  }
}

async function isRateLimit(res) {
  try {
    const j = await res.json();
    const r = j.error && j.error.errors && j.error.errors[0] && j.error.errors[0].reason;
    return r === 'rateLimitExceeded' || r === 'userRateLimitExceeded';
  } catch (_) {
    return false;
  }
}

module.exports = { Drive, DriveError, buildMultipart, FOLDER_MIME, SIMPLE_LIMIT };
