'use strict';
/* global cc, $, toast */
// Push-to-talk (plan §08): hold the microphone button (or press Enter on it to start / stop), speak, release.
// The clip is recorded only while you hold it, shown by a red "● Recording 0:04" indicator, then sent to
// Whisper on your Colab / Kaggle GPU (converted to 16 kHz WAV on this PC first) and put in the message box.
// Nothing is sent automatically; the recording is deleted after it is transcribed.

const VOICE = { rec: null, chunks: [], stream: null, t0: 0, timer: null, busy: false, maxMs: 120_000, at: null };
// the two message boxes: Chat and Code
const VOICE_AT = [
  { btn: 'chat-mic', box: 'chat-text', ind: 'rec-indicator', frame: 'composer' },
  { btn: 'cd-mic', box: 'dv-goal', ind: 'cd-rec', frame: 'cd-composer' },
];
VOICE.at = VOICE_AT[0];

function voiceIndicator(text, tone = 'rec') {
  const ind = $(VOICE.at.ind);
  if (!ind) return;
  ind.classList.toggle('hidden', !text);
  ind.className = `rec-indicator${text ? '' : ' hidden'} ${tone}`;
  ind.textContent = text || '';
}

async function voiceStart(at = VOICE_AT[0]) {
  if (VOICE.rec || VOICE.busy) return;
  VOICE.at = at;
  try {
    VOICE.stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
  } catch (e) {
    toast(`The microphone is not available: ${e.message}. Check Windows Settings → Privacy → Microphone.`, true);
    return;
  }
  VOICE.chunks = [];
  const type = MediaRecorder.isTypeSupported('audio/webm;codecs=opus') ? 'audio/webm;codecs=opus' : 'audio/webm';
  VOICE.rec = new MediaRecorder(VOICE.stream, { mimeType: type });
  VOICE.rec.ondataavailable = (e) => e.data && e.data.size && VOICE.chunks.push(e.data);
  VOICE.rec.start(250);
  VOICE.t0 = Date.now();
  $(VOICE.at.btn).classList.add('recording');
  $(VOICE.at.frame).classList.add('recording');
  const tick = () => {
    const s = Math.floor((Date.now() - VOICE.t0) / 1000);
    voiceIndicator(`● Recording ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')} — release to stop`);
    if (Date.now() - VOICE.t0 > VOICE.maxMs) voiceStop();
  };
  tick();
  VOICE.timer = setInterval(tick, 500);
}

async function voiceStop({ cancel = false } = {}) {
  const rec = VOICE.rec;
  if (!rec) return;
  VOICE.rec = null;
  clearInterval(VOICE.timer);
  const stopped = new Promise((r) => (rec.onstop = r));
  rec.stop();
  await stopped;
  for (const tr of VOICE.stream.getTracks()) tr.stop(); // the microphone is released right away
  $(VOICE.at.btn).classList.remove('recording');
  $(VOICE.at.frame).classList.remove('recording');
  const ms = Date.now() - VOICE.t0;
  if (cancel || ms < 400) {
    voiceIndicator('');
    if (!cancel) toast('Hold the microphone button while you speak.');
    return;
  }
  VOICE.busy = true;
  voiceIndicator('Transcribing on your GPU…', 'busy');
  try {
    const blob = new Blob(VOICE.chunks, { type: 'audio/webm' });
    const r = await cc.voiceTranscribe(new Uint8Array(await blob.arrayBuffer()));
    const box = $(VOICE.at.box);
    if (r.text) {
      box.value = `${box.value}${box.value && !/\s$/.test(box.value) ? ' ' : ''}${r.text}`;
      box.dispatchEvent(new Event('input'));
      box.focus();
    } else toast('No words were recognised. Try again a little closer to the microphone.', true);
  } catch (e) {
    toast(`Voice input failed: ${e.message}`, true);
  } finally {
    VOICE.busy = false;
    voiceIndicator('');
  }
}

function initVoice(at) {
  const b = $(at.btn);
  if (!b || !navigator.mediaDevices || typeof MediaRecorder === 'undefined') {
    if (b) b.classList.add('hidden');
    return;
  }
  b.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    b.setPointerCapture(e.pointerId);
    voiceStart(at);
  });
  b.addEventListener('pointerup', () => voiceStop());
  b.addEventListener('pointercancel', () => voiceStop({ cancel: true }));
  // keyboard: Enter / Space starts, the same key again stops (no holding needed)
  b.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    if (VOICE.rec) voiceStop();
    else voiceStart(at);
  });
  b.addEventListener('click', (e) => e.preventDefault());
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && VOICE.rec) voiceStop({ cancel: true });
  });
}

if (typeof document !== 'undefined' && document.getElementById('chat-mic')) VOICE_AT.forEach(initVoice);
