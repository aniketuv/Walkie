'use strict';

// ------------------------------------------------------------------
// Constants
// ------------------------------------------------------------------

const ICE_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
];

const BC_KEY_PREFIX = 'webtalkie:';
const CHANNEL_COUNT = 22;
const VOL_BAR_COUNT = 12;
const GRILLE_DOTS   = 90;
const SIGNAL_BAR_IDS = ['sb1', 'sb2', 'sb3', 'sb4'];
const AudioContextClass = window.AudioContext || window.webkitAudioContext;

// ------------------------------------------------------------------
// State
// ------------------------------------------------------------------

let myCode        = generateRoomCode();
let peerCode      = null;
let pc            = null;
let localStream   = null;
let audioSender   = null;
let audioCtx      = null;
let analyser      = null;
let channel       = 7;
let isConnected   = false;
let isPTT         = false;
let broadcastCh   = null;
let pointerId     = null;

// ------------------------------------------------------------------
// DOM references
// ------------------------------------------------------------------

const dom = {
  headerStatus:  document.getElementById('headerStatus'),
  headerTime:    document.getElementById('headerTime'),
  statusDot:     document.getElementById('statusDot'),
  statusText:    document.getElementById('statusText'),
  channelNum:    document.getElementById('channelNum'),
  signalBars:    SIGNAL_BAR_IDS.map(id => document.getElementById(id)),
  volMeter:      document.getElementById('volMeter'),
  speakerGrille: document.getElementById('speakerGrille'),
  myRoomCode:    document.getElementById('myRoomCode'),
  peerCodeInput: document.getElementById('peerCodeInput'),
  connectBtn:    document.getElementById('connectBtn'),
  copyBtn:       document.getElementById('copyBtn'),
  pttBtn:        document.getElementById('pttBtn'),
  chUp:          document.getElementById('chUp'),
  chDown:        document.getElementById('chDown'),
  logBox:        document.getElementById('logBox'),
  volKnob:       document.getElementById('volKnob'),
  squelchKnob:   document.getElementById('squelchKnob'),
};

// ------------------------------------------------------------------
// Initialisation
// ------------------------------------------------------------------

function init() {
  dom.myRoomCode.textContent = myCode;
  dom.channelNum.textContent = formatChannel(channel);

  buildSpeakerGrille();
  buildVolMeter();
  initBroadcastChannel();
  startClock();
  bindEvents();
  listenForSignals(handleSignal);

  log(`Listening on room code ${myCode}. Share it to pair.`, 'success');
}

// ------------------------------------------------------------------
// Utility
// ------------------------------------------------------------------

function generateRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  return Array.from({ length: 6 }, () => chars[Math.floor(Math.random() * chars.length)]).join('');
}

function formatChannel(n) {
  return String(n).padStart(2, '0');
}

function timestamp() {
  return new Date().toLocaleTimeString('en', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

// ------------------------------------------------------------------
// Clock
// ------------------------------------------------------------------

function startClock() {
  const tick = () => { dom.headerTime.textContent = new Date().toLocaleTimeString('en', { hour12: false }); };
  tick();
  setInterval(tick, 1000);
}

// ------------------------------------------------------------------
// Logging
// ------------------------------------------------------------------

function log(message, type = 'info') {
  const entry = document.createElement('div');
  entry.className = `log-entry ${type}`;
  entry.textContent = `[${timestamp()}] ${message}`;
  dom.logBox.appendChild(entry);
  dom.logBox.scrollTop = dom.logBox.scrollHeight;
}

// ------------------------------------------------------------------
// Status display
// ------------------------------------------------------------------

function setStatus(text, state) {
  dom.statusText.textContent    = text;
  dom.headerStatus.textContent  = text;
  dom.statusDot.className       = state ? `status-dot ${state}` : 'status-dot';
  updateSignalBars(state === 'connected' ? 4 : state === 'transmitting' ? 3 : 0);
}

function updateSignalBars(lit) {
  dom.signalBars.forEach((bar, i) => bar.classList.toggle('lit', i < lit));
}

// ------------------------------------------------------------------
// Speaker grille
// ------------------------------------------------------------------

function buildSpeakerGrille() {
  const fragment = document.createDocumentFragment();
  for (let i = 0; i < GRILLE_DOTS; i++) {
    const dot = document.createElement('div');
    dot.className = 'speaker-dot';
    fragment.appendChild(dot);
  }
  dom.speakerGrille.appendChild(fragment);
}

function setGrilleActive(active) {
  dom.speakerGrille.classList.toggle('active', active);
}

// ------------------------------------------------------------------
// Volume meter
// ------------------------------------------------------------------

const volBarEls = [];

function buildVolMeter() {
  const fragment = document.createDocumentFragment();
  for (let i = 0; i < VOL_BAR_COUNT; i++) {
    const bar = document.createElement('div');
    bar.className = 'vol-bar';
    fragment.appendChild(bar);
    volBarEls.push(bar);
  }
  dom.volMeter.appendChild(fragment);
}

function updateVolMeter(level) {
  const filled = Math.round(level * VOL_BAR_COUNT);
  volBarEls.forEach((bar, i) => {
    const height = 4 + i * 1.5;
    if (i < filled) {
      bar.style.height     = `${height}px`;
      bar.style.background = i < VOL_BAR_COUNT * 0.6 ? '#7dff5a'
                           : i < VOL_BAR_COUNT * 0.8 ? '#f5a623'
                           : '#c0392b';
    } else {
      bar.style.height     = '4px';
      bar.style.background = 'rgba(125, 255, 90, 0.1)';
    }
  });
}

// ------------------------------------------------------------------
// Audio analysis
// ------------------------------------------------------------------

function startLocalAnalysis(stream) {
  if (!AudioContextClass) return;
  if (!audioCtx) audioCtx = new AudioContextClass();
  const source = audioCtx.createMediaStreamSource(stream);
  analyser = audioCtx.createAnalyser();
  analyser.fftSize = 256;
  source.connect(analyser);

  const data = new Uint8Array(analyser.frequencyBinCount);

  function tick() {
    if (!isPTT) { updateVolMeter(0); return; }
    analyser.getByteTimeDomainData(data);
    let sum = 0;
    for (let i = 0; i < data.length; i++) {
      const v = (data[i] - 128) / 128;
      sum += v * v;
    }
    updateVolMeter(Math.min(Math.sqrt(sum / data.length) * 5, 1));
    requestAnimationFrame(tick);
  }
  tick();
}

function startRemoteAnalysis(stream) {
  if (!AudioContextClass) return;
  const remoteCtx      = new AudioContextClass();
  const src            = remoteCtx.createMediaStreamSource(stream);
  const remoteAnalyser = remoteCtx.createAnalyser();
  remoteAnalyser.fftSize = 256;
  src.connect(remoteAnalyser);

  const data = new Uint8Array(remoteAnalyser.frequencyBinCount);

  function tick() {
    remoteAnalyser.getByteTimeDomainData(data);
    let sum = 0;
    for (let i = 0; i < data.length; i++) {
      const v = (data[i] - 128) / 128;
      sum += v * v;
    }
    const rms = Math.sqrt(sum / data.length);
    if (rms > 0.01) {
      setGrilleActive(true);
      updateVolMeter(Math.min(rms * 5, 1));
      setStatus('RX', 'transmitting');
    } else {
      setGrilleActive(false);
      updateVolMeter(0);
      if (isConnected) setStatus('CONNECTED', 'connected');
    }
    requestAnimationFrame(tick);
  }
  tick();
}

// ------------------------------------------------------------------
// Push-to-Talk
// ------------------------------------------------------------------

async function startPTT() {
  if (!isConnected) { log('Not connected — pair with a peer first.', 'warn'); return; }
  if (isPTT) return;
  isPTT = true;
  dom.pttBtn.classList.add('pressing');
  setGrilleActive(true);
  setStatus('TX', 'transmitting');

  if (!localStream) {
    try {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        throw new Error('getUserMedia is not supported in this browser');
      }
      localStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      startLocalAnalysis(localStream);
    } catch (err) {
      log(`Mic access denied: ${err.message}`, 'error');
      stopPTT();
      return;
    }
  }

  localStream.getAudioTracks().forEach(t => { t.enabled = true; });

  if (pc && pc.signalingState !== 'closed') {
    const track = localStream.getAudioTracks()[0];
    if (!audioSender) {
      audioSender = pc.addTrack(track, localStream);
      log('Mic track added — transmitting', 'success');
    } else {
      audioSender.replaceTrack(track);
    }
    sendToPeer({ type: 'ptt', state: 'on', ch: channel });
  }
}

function stopPTT() {
  if (!isPTT) return;
  isPTT = false;
  dom.pttBtn.classList.remove('pressing');
  setGrilleActive(false);
  setStatus(isConnected ? 'CONNECTED' : 'STANDBY', isConnected ? 'connected' : '');
  updateVolMeter(0);

  if (localStream) {
    localStream.getAudioTracks().forEach(t => { t.enabled = false; });
    sendToPeer({ type: 'ptt', state: 'off', ch: channel });
  }
}

// ------------------------------------------------------------------
// Channel control
// ------------------------------------------------------------------

function changeChannel(direction) {
  channel = ((channel - 1 + direction + CHANNEL_COUNT) % CHANNEL_COUNT) + 1;
  dom.channelNum.textContent = formatChannel(channel);
  if (isConnected) sendToPeer({ type: 'channel', ch: channel });
}

// ------------------------------------------------------------------
// Room code copy
// ------------------------------------------------------------------

function copyRoomCode() {
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(myCode)
      .then(() => log('Room code copied to clipboard.', 'success'))
      .catch(() => fallbackCopyRoomCode());
    return;
  }
  fallbackCopyRoomCode();
}

function fallbackCopyRoomCode() {
  const input = document.createElement('input');
  input.value = myCode;
  input.style.position = 'fixed';
  input.style.top = '-9999px';
  document.body.appendChild(input);
  input.select();
  try {
    const ok = document.execCommand('copy');
    log(ok ? 'Room code copied to clipboard.' : `Copy failed — your code is: ${myCode}`, ok ? 'success' : 'warn');
  } catch (err) {
    log(`Copy failed — your code is: ${myCode}`, 'warn');
  } finally {
    document.body.removeChild(input);
  }
}

// ------------------------------------------------------------------
// Knob drag interaction
// ------------------------------------------------------------------

function initKnob(el) {
  let dragging   = false;
  let startY     = 0;
  let startAngle = 0;
  let angle      = 0;

  const clamp    = a => Math.max(-45, Math.min(225, a));
  const setAngle = a => { angle = clamp(a); el.style.transform = `rotate(${angle}deg)`; };

  const begin = y => {
    dragging = true;
    startY = y;
    startAngle = angle;
  };

  const move = y => {
    if (dragging) setAngle(startAngle - (y - startY) * 1.5);
  };

  const end = () => { dragging = false; };

  if (window.PointerEvent) {
    el.addEventListener('pointerdown', e => {
      begin(e.clientY);
      e.preventDefault();
    });

    document.addEventListener('pointermove', e => { move(e.clientY); });
    document.addEventListener('pointerup', end);
    document.addEventListener('pointercancel', end);
    return;
  }

  el.addEventListener('mousedown', e => { begin(e.clientY); e.preventDefault(); });
  document.addEventListener('mousemove', e => { move(e.clientY); });
  document.addEventListener('mouseup', end);
  el.addEventListener('touchstart', e => { begin(e.touches[0].clientY); }, { passive: true });
  document.addEventListener('touchmove', e => { move(e.touches[0].clientY); }, { passive: true });
  document.addEventListener('touchend', end);
  document.addEventListener('touchcancel', end);
}

// ------------------------------------------------------------------
// WebRTC peer connection
// ------------------------------------------------------------------

function createPeerConnection(targetCode) {
  const connection = new RTCPeerConnection({ iceServers: ICE_SERVERS });

  connection.onicecandidate = event => {
    if (event.candidate) {
      sendTo(targetCode, { type: 'ice', candidate: event.candidate });
    }
  };

  connection.onconnectionstatechange = () => {
    log(`Connection state: ${connection.connectionState}`);

    if (connection.connectionState === 'connected') {
      isConnected = true;
      setStatus('CONNECTED', 'connected');
      log('Link established — ready to transmit.', 'success');
    }

    if (['disconnected', 'failed', 'closed'].includes(connection.connectionState)) {
      isConnected = false;
      setStatus('STANDBY', '');
      log('Link lost.', 'error');
    }
  };

  connection.ontrack = event => {
    log('Remote audio received.', 'success');
    const audio = new Audio();
    audio.srcObject = event.streams[0];
    audio.play().catch(() => {});
    startRemoteAnalysis(event.streams[0]);
  };

  return connection;
}

async function connectToPeer() {
  const input = dom.peerCodeInput.value.trim().toUpperCase();

  if (!input || input.length < 4) { log('Enter a valid peer room code.', 'warn'); return; }
  if (input === myCode)           { log('Cannot connect to yourself.', 'warn'); return; }

  peerCode = input;
  log(`Connecting to ${peerCode}…`);
  setStatus('LINKING', '');

  if (pc) { pc.close(); pc = null; }
  if (!window.RTCPeerConnection) {
    log('WebRTC is not available in this browser.', 'error');
    setStatus('STANDBY', '');
    return;
  }

  try {
    pc = createPeerConnection(peerCode);
    const offer = await pc.createOffer({ offerToReceiveAudio: true });
    await pc.setLocalDescription(offer);
    sendTo(peerCode, { type: 'offer', sdp: pc.localDescription });
    log('Offer sent, waiting for answer…');
  } catch (err) {
    log(`Failed to start connection: ${err.message}`, 'error');
    setStatus('STANDBY', '');
  }
}

// ------------------------------------------------------------------
// Signaling — BroadcastChannel + localStorage
// ------------------------------------------------------------------

function initBroadcastChannel() {
  try {
    broadcastCh = new BroadcastChannel('webtalkie-signal');
  } catch (_) {
    broadcastCh = null;
  }
}

function sendSignal(msg) {
  msg._from = myCode;
  msg._ts   = Date.now();

  const key = `${BC_KEY_PREFIX}${msg._to}:${msg._ts}`;

  try {
    localStorage.setItem(key, JSON.stringify(msg));
    setTimeout(() => { try { localStorage.removeItem(key); } catch (_) {} }, 30000);
  } catch (_) {}

  if (broadcastCh) broadcastCh.postMessage(msg);
}

function sendTo(targetCode, msg) {
  msg._to = targetCode;
  sendSignal(msg);
}

function sendToPeer(msg) {
  if (peerCode) sendTo(peerCode, msg);
}

function listenForSignals(callback) {
  if (broadcastCh) {
    broadcastCh.onmessage = event => {
      const msg = event.data;
      if (msg._to === myCode) callback(msg);
    };
  }

  setInterval(() => {
    const prefix = `${BC_KEY_PREFIX}${myCode}:`;
    Object.keys(localStorage)
      .filter(k => k.startsWith(prefix))
      .forEach(k => {
        try {
          const msg = JSON.parse(localStorage.getItem(k));
          localStorage.removeItem(k);
          callback(msg);
        } catch (_) {}
      });
  }, 300);
}

// ------------------------------------------------------------------
// Signal handler
// ------------------------------------------------------------------

async function handleSignal(msg) {
  const from = msg._from;

  if (msg.type === 'offer') {
    log(`Incoming call from ${from}`);
    if (pc) pc.close();
    peerCode = from;
    pc = createPeerConnection(from);

    await pc.setRemoteDescription(new RTCSessionDescription(msg.sdp));
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    sendTo(from, { type: 'answer', sdp: pc.localDescription });
    log('Answer sent.');
    return;
  }

  if (msg.type === 'answer') {
    if (pc && pc.signalingState !== 'stable') {
      await pc.setRemoteDescription(new RTCSessionDescription(msg.sdp));
      log('Handshake complete.');
    }
    return;
  }

  if (msg.type === 'ice') {
    if (pc) {
      try {
        await pc.addIceCandidate(new RTCIceCandidate(msg.candidate));
      } catch (err) {
        log(`ICE error: ${err.message}`, 'warn');
      }
    }
    return;
  }

  if (msg.type === 'ptt') {
    if (msg.state === 'on') {
      setStatus('INCOMING', 'transmitting');
      setGrilleActive(true);
      log(`[CH${msg.ch || channel}] Incoming transmission…`, 'warn');
    } else {
      if (isConnected) setStatus('CONNECTED', 'connected');
      setGrilleActive(false);
      log(`[CH${msg.ch || channel}] Transmission ended.`);
    }
    return;
  }

  if (msg.type === 'channel') {
    channel = msg.ch;
    dom.channelNum.textContent = formatChannel(channel);
    log(`Peer switched to channel ${msg.ch}.`, 'warn');
  }
}

// ------------------------------------------------------------------
// Event binding
// ------------------------------------------------------------------

function bindEvents() {
  // PTT button
  if (window.PointerEvent) {
    dom.pttBtn.addEventListener('pointerdown', e => {
      e.preventDefault();
      pointerId = e.pointerId;
      startPTT();
    });
    dom.pttBtn.addEventListener('pointerup', e => {
      if (pointerId !== null && e.pointerId === pointerId) {
        e.preventDefault();
        stopPTT();
        pointerId = null;
      }
    });
    dom.pttBtn.addEventListener('pointercancel', () => { stopPTT(); pointerId = null; });
    dom.pttBtn.addEventListener('pointerout', () => {
      if (isPTT) stopPTT();
      pointerId = null;
    });
  } else {
    dom.pttBtn.addEventListener('mousedown',  e => { e.preventDefault(); startPTT(); });
    dom.pttBtn.addEventListener('mouseup',    e => { e.preventDefault(); stopPTT(); });
    dom.pttBtn.addEventListener('mouseleave', ()  => { if (isPTT) stopPTT(); });
    dom.pttBtn.addEventListener('touchstart', e => { e.preventDefault(); startPTT(); }, { passive: false });
    dom.pttBtn.addEventListener('touchend',   e => { e.preventDefault(); stopPTT(); },  { passive: false });
    dom.pttBtn.addEventListener('touchcancel', e => { e.preventDefault(); stopPTT(); },  { passive: false });
  }

  // Spacebar shortcut
  document.addEventListener('keydown', e => { if (e.code === 'Space' && !e.repeat) { e.preventDefault(); startPTT(); } });
  document.addEventListener('keyup',   e => { if (e.code === 'Space') stopPTT(); });

  // Channel buttons
  dom.chUp.addEventListener('click',   () => changeChannel(1));
  dom.chDown.addEventListener('click', () => changeChannel(-1));

  // Connect button
  dom.connectBtn.addEventListener('click', connectToPeer);
  dom.peerCodeInput.addEventListener('keydown', e => { if (e.key === 'Enter') connectToPeer(); });

  // Copy button
  dom.copyBtn.addEventListener('click', copyRoomCode);

  // Knobs
  initKnob(dom.volKnob);
  initKnob(dom.squelchKnob);
}

// ------------------------------------------------------------------
// Entry point
// ------------------------------------------------------------------

document.addEventListener('DOMContentLoaded', init);
