'use strict';
// Clips and sound for the Studio: cut to length, and made small enough for a Kaggle job (its program carries the files).
const fs = require('fs');
const path = require('path');
const { ffmpeg, duration, hasAudio } = require('./videoStudio');

const beside = (file, ext) => path.join(path.dirname(file), `${path.basename(file, path.extname(file))}s${ext}`);

/** The first `secs` seconds, in good quality. */
async function trim(src, to, secs) {
  const sound = /\.(mp3|wav|flac|ogg|m4a|opus)$/i.test(src);
  await ffmpeg(['-i', src, '-t', String(secs), ...(sound ? [] : ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '17', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-movflags', '+faststart']), to], { timeoutMs: 10 * 60_000 });
}

/**
 * A copy that is at most `bytes` long. @returns {Promise<string>} the new file (the old one is removed)
 * @param {{secs:number, kind:'video'|'audio'}} o
 */
async function shrinkClip(file, bytes, { secs, kind }) {
  const len = secs || (await duration(file)) || 1;
  if (kind === 'audio') {
    const to = beside(file, '.mp3');
    const kbps = Math.max(16, Math.min(192, Math.floor((bytes * 8 * 0.93) / len / 1000)));
    await ffmpeg(['-i', file, '-vn', '-ac', kbps < 64 ? '1' : '2', '-b:a', `${kbps}k`, to], { timeoutMs: 10 * 60_000 });
    fs.rmSync(file, { force: true });
    return to;
  }
  const to = beside(file, '.mp4');
  const voice = (await hasAudio(file)) ? 48 : 0;
  let kbps = Math.floor((bytes * 8 * 0.92) / len / 1000) - voice;
  for (let i = 0; i < 4; i++) {
    const side = kbps > 900 ? 960 : kbps > 450 ? 768 : kbps > 200 ? 640 : 480; // fewer pixels when there are few bits
    const common = ['-i', file, '-vf', `scale='min(${side},iw)':'min(${side},ih)':force_original_aspect_ratio=decrease:force_divisible_by=2`, '-c:v', 'libx264', '-preset', 'slow', '-pix_fmt', 'yuv420p', '-b:v', `${Math.max(40, kbps)}k`];
    const log = beside(file, '-pass');
    await ffmpeg([...common, '-pass', '1', '-passlogfile', log, '-an', '-f', 'null', process.platform === 'win32' ? 'NUL' : '/dev/null'], { timeoutMs: 10 * 60_000 });
    await ffmpeg([...common, '-pass', '2', '-passlogfile', log, ...(voice ? ['-c:a', 'aac', '-b:a', `${voice}k`, '-ac', '1'] : ['-an']), '-movflags', '+faststart', to], { timeoutMs: 10 * 60_000 });
    if (fs.statSync(to).size <= bytes) break;
    kbps = Math.floor(kbps * 0.8);
  }
  fs.rmSync(file, { force: true });
  return to;
}

/** A picture that is at most `bytes` long. A painted mask keeps its sharp edges (PNG). */
function shrinkImage(nativeImage, file, bytes, mask) {
  const img = nativeImage.createFromPath(file);
  if (img.isEmpty()) throw new Error(`“${path.basename(file)}” could not be read as a picture.`);
  const { width, height } = img.getSize();
  let buf = null;
  const to = beside(file, mask ? '.png' : '.jpg');
  for (const [side, q] of [[0, 94], [0, 88], [2048, 90], [1600, 88], [1280, 85], [1024, 82], [768, 80], [512, 75]]) {
    const im = side && Math.max(width, height) > side ? img.resize(width >= height ? { width: side, quality: 'best' } : { height: side, quality: 'best' }) : img;
    buf = mask ? im.toPNG() : im.toJPEG(q);
    if (buf.length <= bytes) break;
  }
  fs.rmSync(file, { force: true });
  fs.writeFileSync(to, buf);
  return to;
}

module.exports = { trim, shrinkClip, shrinkImage, length: duration };
