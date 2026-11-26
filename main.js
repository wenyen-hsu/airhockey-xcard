// Air hockey: rendering, input (multi-touch via Pointer Events), menus. Physics lives in physics.js.
import {
  createState, restart, update, setMalletTarget, resizeHeight, resetPositions,
  goalBounds, clamp, MIN_H, MAX_H, DEFAULTS,
} from './physics.js';

const $ = (id) => document.getElementById(id);
const canvas = $('game');
const ctx = canvas.getContext('2d');
const stage = $('stage');
const params = new URLSearchParams(location.search);
const POSTER = params.get('card') === '1';

const COLORS = { p0: '#ff5d6c', p1: '#38d6e8', puck: '#f7f9ff', line: 'rgba(190,215,255,0.38)' };
const WIN_CHOICES = [3, 5, 7, 11];

const ui = {
  screen: 'menu', // 'menu' | 'play' | 'pause' | 'over'
  mode: params.get('mode') === 'single' ? 'single' : 'duo',
  winScore: DEFAULTS.winScore,
  sound: false,
  scale: 1,
  dpr: 1,
  flash: 0,
};
{
  const w = parseInt(params.get('win') || '', 10);
  if (w >= 1 && w <= 21) ui.winScore = w;
}

let state = createState({ mode: ui.mode, winScore: ui.winScore });

// ---------- Layout: adapts to the iframe / window size ----------
function layout() {
  const vw = Math.max(1, document.documentElement.clientWidth || window.innerWidth);
  const vh = Math.max(1, document.documentElement.clientHeight || window.innerHeight);
  const W = state.cfg.W;
  // Table width is fixed at 400 logical units; height follows the frame aspect ratio within 400–640 to fill the frame
  const H = Math.round(clamp((vh / vw) * W, MIN_H, MAX_H));
  resizeHeight(state, H);
  const scale = Math.min(vw / W, vh / H);
  const cssW = Math.floor(W * scale);
  const cssH = Math.floor(H * scale);
  const dpr = Math.min(window.devicePixelRatio || 1, 3);
  canvas.style.width = cssW + 'px';
  canvas.style.height = cssH + 'px';
  const bw = Math.round(cssW * dpr);
  const bh = Math.round(cssH * dpr);
  if (canvas.width !== bw) canvas.width = bw;
  if (canvas.height !== bh) canvas.height = bh;
  ui.scale = cssW / W;
  ui.dpr = dpr;
  const u = clamp(Math.min(vw / 82, vh / 64), 2.4, 9);
  document.documentElement.style.setProperty('--u', u.toFixed(3) + 'px');
  // Pause button sits at the right end of the centre line
  const pb = $('pauseBtn');
  const size = u * 7;
  pb.style.left = Math.round((vw + cssW) / 2 - size - u) + 'px';
  pb.style.top = Math.round(vh / 2 - size / 2) + 'px';
  render();
}

function toLogical(e) {
  const r = canvas.getBoundingClientRect();
  return { x: (e.clientX - r.left) / ui.scale, y: (e.clientY - r.top) / ui.scale };
}

// ---------- Input: each finger (pointerId) is bound to one mallet ----------
const owners = new Map(); // pointerId -> player index

function playerFor(pt) {
  if (state.mode === 'single') return 0;
  return pt.y >= state.cfg.H / 2 ? 0 : 1;
}
function isTaken(player) {
  for (const p of owners.values()) if (p === player) return true;
  return false;
}

canvas.addEventListener('pointerdown', (e) => {
  e.preventDefault();
  if (ui.screen !== 'play') return;
  const pt = toLogical(e);
  const player = playerFor(pt);
  if (isTaken(player)) return; // another finger already controls this mallet
  owners.set(e.pointerId, player);
  try { canvas.setPointerCapture(e.pointerId); } catch { /* synthetic events may have no pointer to capture */ }
  setMalletTarget(state, player, pt.x, pt.y);
});

canvas.addEventListener('pointermove', (e) => {
  if (ui.screen !== 'play') return;
  const pt = toLogical(e);
  if (owners.has(e.pointerId)) {
    e.preventDefault();
    setMalletTarget(state, owners.get(e.pointerId), pt.x, pt.y);
  } else if (e.pointerType === 'mouse' && state.mode === 'single' && !isTaken(0)) {
    // Single-player: the mouse steers without holding a button
    setMalletTarget(state, 0, pt.x, pt.y);
  }
});

function release(e) { owners.delete(e.pointerId); }
canvas.addEventListener('pointerup', release);
canvas.addEventListener('pointercancel', release);
canvas.addEventListener('lostpointercapture', release);

// Block page scrolling, zooming and the long-press menu (a backstop on top of CSS touch-action:none)
document.addEventListener('touchmove', (e) => { if (e.cancelable) e.preventDefault(); }, { passive: false });
canvas.addEventListener('touchstart', (e) => { if (e.cancelable) e.preventDefault(); }, { passive: false });
for (const t of ['gesturestart', 'gesturechange', 'gestureend', 'contextmenu', 'dblclick', 'selectstart', 'dragstart']) {
  document.addEventListener(t, (e) => e.preventDefault());
}
document.addEventListener('wheel', (e) => { e.preventDefault(); }, { passive: false });

document.addEventListener('keydown', (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.key === 'Escape' || e.key === 'p' || e.key === 'P') {
    if (ui.screen === 'play') pauseGame();
    else if (ui.screen === 'pause') resumeGame();
  } else if ((e.key === 'Enter' || e.key === ' ') && !(e.target instanceof HTMLButtonElement)) {
    e.preventDefault();
    if (ui.screen === 'menu') startGame();
    else if (ui.screen === 'over') startGame();
    else if (ui.screen === 'pause') resumeGame();
  }
});

// ---------- Sound (off by default; the AudioContext is only created after the user flips the toggle) ----------
let audio = null;
function beep(freq, dur, type = 'square', vol = 0.06) {
  if (!ui.sound || !audio) return;
  const t = audio.currentTime;
  const o = audio.createOscillator();
  const g = audio.createGain();
  o.type = type;
  o.frequency.setValueAtTime(freq, t);
  g.gain.setValueAtTime(vol, t);
  g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  o.connect(g).connect(audio.destination);
  o.start(t);
  o.stop(t + dur);
}
function playEvent(ev) {
  if (ev === 'hit') beep(520, 0.06);
  else if (ev === 'wall') beep(300, 0.04, 'triangle');
  else if (ev === 'goal') { beep(660, 0.12, 'sawtooth'); setTimeout(() => beep(880, 0.18, 'sawtooth'), 110); }
  else if (ev === 'win') { [523, 659, 784, 1047].forEach((f, i) => setTimeout(() => beep(f, 0.2, 'triangle', 0.08), i * 130)); }
}
$('soundBtn').addEventListener('click', () => {
  ui.sound = !ui.sound;
  if (ui.sound) {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (AC) {
      audio = audio || new AC();
      if (audio.state === 'suspended') audio.resume().catch(() => {});
    } else ui.sound = false;
  }
  $('soundBtn').textContent = ui.sound ? 'Sound: On' : 'Sound: Off';
  $('soundBtn').setAttribute('aria-pressed', String(ui.sound));
  if (ui.sound) beep(660, 0.08);
});

// ---------- Menus and flow ----------
function names() {
  return state.mode === 'single' ? ['You', 'Computer'] : ['Bottom', 'Top'];
}
function scoreText() {
  const n = names();
  return `${n[0]} ${state.scores[0]} – ${state.scores[1]} ${n[1]}`;
}
function show(screen) {
  ui.screen = screen;
  $('menu').hidden = screen !== 'menu';
  $('pause').hidden = screen !== 'pause';
  $('over').hidden = screen !== 'over';
  $('pauseBtn').hidden = screen !== 'play';
  document.body.dataset.screen = screen;
  owners.clear();
}
function syncMenu() {
  for (const b of $('modeSeg').children) {
    const on = b.dataset.mode === ui.mode;
    b.classList.toggle('on', on);
    b.setAttribute('aria-pressed', String(on));
  }
  for (const b of $('winSeg').children) {
    const on = Number(b.dataset.win) === ui.winScore;
    b.classList.toggle('on', on);
    b.setAttribute('aria-pressed', String(on));
  }
  $('hint').textContent = ui.mode === 'single'
    ? 'Drag or move the mouse to control the bottom mallet'
    : 'Hold and drag the mallet on your own half';
}
function startGame() {
  const H = state.cfg.H;
  state = createState({ mode: ui.mode, winScore: ui.winScore, H });
  restart(state);
  lastT = 0;
  $('live').textContent = `Game on. First to ${ui.winScore} wins.`;
  show('play');
}
function pauseGame() {
  if (ui.screen !== 'play') return;
  $('pauseScore').textContent = scoreText();
  show('pause');
}
function resumeGame() {
  lastT = 0;
  show('play');
}
function toMenu() {
  resetPositions(state, -1);
  state.scores[0] = state.scores[1] = 0;
  state.phase = 'play';
  syncMenu();
  show('menu');
}
function gameOver() {
  const n = names();
  let title;
  if (state.mode === 'single') title = state.winner === 0 ? 'You Win!' : 'Computer Wins';
  else title = `${n[state.winner]} Player Wins!`;
  $('overTitle').textContent = title;
  $('overTitle').style.color = state.winner === 0 ? COLORS.p0 : COLORS.p1;
  $('overScore').textContent = scoreText();
  $('live').textContent = `${title} ${scoreText()}`;
  show('over');
}

$('modeSeg').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-mode]');
  if (!b) return;
  ui.mode = b.dataset.mode;
  syncMenu();
});
$('winSeg').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-win]');
  if (!b) return;
  ui.winScore = Number(b.dataset.win);
  syncMenu();
});
$('startBtn').addEventListener('click', startGame);
$('againBtn').addEventListener('click', startGame);
$('menuBtn').addEventListener('click', toMenu);
$('pauseBtn').addEventListener('click', pauseGame);
$('resumeBtn').addEventListener('click', resumeGame);
$('quitBtn').addEventListener('click', toMenu);
document.addEventListener('visibilitychange', () => { if (document.hidden) pauseGame(); });

// ---------- Drawing ----------
function drawDisc(x, y, r, color, knob) {
  ctx.beginPath();
  ctx.arc(x, y + 2, r, 0, Math.PI * 2);
  ctx.fillStyle = 'rgba(0,0,0,0.35)';
  ctx.fill();
  ctx.beginPath();
  ctx.arc(x, y, r, 0, Math.PI * 2);
  ctx.fillStyle = color;
  ctx.fill();
  if (knob) {
    ctx.beginPath();
    ctx.arc(x, y, r * 0.62, 0, Math.PI * 2);
    ctx.strokeStyle = 'rgba(255,255,255,0.55)';
    ctx.lineWidth = 2.5;
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(x, y, r * 0.3, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(255,255,255,0.85)';
    ctx.fill();
  } else {
    ctx.beginPath();
    ctx.arc(x, y, r * 0.55, 0, Math.PI * 2);
    ctx.strokeStyle = '#ffd34d';
    ctx.lineWidth = 2.5;
    ctx.stroke();
  }
}

function drawScore(value, x, y, color, flip) {
  ctx.save();
  ctx.translate(x, y);
  if (flip) ctx.rotate(Math.PI);
  ctx.font = '800 54px system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.globalAlpha = 0.5;
  ctx.fillStyle = color;
  ctx.fillText(String(value), 0, 0);
  ctx.restore();
}

function render() {
  const { W, H } = state.cfg;
  const k = ui.scale * ui.dpr;
  ctx.setTransform(k, 0, 0, k, 0, 0);
  const mid = H / 2;
  const g = goalBounds(state.cfg);

  // Table surface
  const bg = ctx.createLinearGradient(0, 0, 0, H);
  bg.addColorStop(0, '#0d2a52');
  bg.addColorStop(0.5, '#0c1c40');
  bg.addColorStop(1, '#3a1430');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, W, H);

  // Markings
  ctx.strokeStyle = COLORS.line;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(0, mid);
  ctx.lineTo(W, mid);
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(W / 2, mid, 44, 0, Math.PI * 2);
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(W / 2, 0, (g.right - g.left) / 2 + 14, 0, Math.PI);
  ctx.stroke();
  ctx.beginPath();
  ctx.arc(W / 2, H, (g.right - g.left) / 2 + 14, Math.PI, Math.PI * 2);
  ctx.stroke();

  // Rails and goals
  ctx.lineWidth = 6;
  ctx.strokeStyle = 'rgba(230,240,255,0.85)';
  ctx.beginPath();
  ctx.moveTo(g.left, 0); ctx.lineTo(0, 0); ctx.lineTo(0, H); ctx.lineTo(g.left, H);
  ctx.moveTo(g.right, 0); ctx.lineTo(W, 0); ctx.lineTo(W, H); ctx.lineTo(g.right, H);
  ctx.stroke();
  ctx.lineWidth = 8;
  ctx.strokeStyle = COLORS.p1;
  ctx.beginPath(); ctx.moveTo(g.left, 0); ctx.lineTo(g.right, 0); ctx.stroke();
  ctx.strokeStyle = COLORS.p0;
  ctx.beginPath(); ctx.moveTo(g.left, H); ctx.lineTo(g.right, H); ctx.stroke();

  // Scores (in two-player mode the top player's number is flipped to face the person opposite)
  if (!POSTER) {
    drawScore(state.scores[0], 46, mid + 42, COLORS.p0, false);
    drawScore(state.scores[1], 46, mid - 42, COLORS.p1, state.mode === 'duo');
  }

  // Puck and mallets
  const pk = state.puck;
  drawDisc(pk.x, pk.y, state.cfg.puckR, COLORS.puck, false);
  drawDisc(state.mallets[0].x, state.mallets[0].y, state.cfg.malletR, COLORS.p0, true);
  drawDisc(state.mallets[1].x, state.mallets[1].y, state.cfg.malletR, COLORS.p1, true);

  // Goal banner
  if (state.phase === 'goal' && ui.screen === 'play') {
    const c = state.lastScorer === 0 ? COLORS.p0 : COLORS.p1;
    ctx.save();
    ctx.globalAlpha = 0.16;
    ctx.fillStyle = c;
    ctx.fillRect(0, 0, W, H);
    ctx.globalAlpha = 1;
    ctx.translate(W / 2, mid);
    if (state.mode === 'duo' && state.lastScorer === 1) ctx.rotate(Math.PI);
    ctx.font = '800 40px system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.lineWidth = 6;
    ctx.strokeStyle = 'rgba(4,8,22,0.8)';
    ctx.strokeText('Goal!', 0, 0);
    ctx.fillStyle = c;
    ctx.fillText('Goal!', 0, 0);
    ctx.restore();
  }
}

// ---------- Main loop (physics advances in fixed steps, independent of the display refresh rate) ----------
let lastT = 0;
function frame(t) {
  if (ui.screen === 'play') {
    const dt = lastT ? Math.min((t - lastT) / 1000, 0.1) : 0;
    lastT = t;
    update(state, dt);
    if (state.events.length) {
      for (const ev of state.events) {
        playEvent(ev);
        if (ev === 'goal') $('live').textContent = `Goal! ${scoreText()}`;
      }
      state.events.length = 0;
    }
    if (state.phase === 'over') gameOver();
  } else {
    lastT = 0;
  }
  render();
  requestAnimationFrame(frame);
}

// ---------- Boot ----------
if (POSTER) {
  document.body.classList.add('poster');
  layout();
  const { W, H } = state.cfg;
  state.mallets[0].x = W * 0.36; state.mallets[0].y = H * 0.83;
  state.mallets[1].x = W * 0.66; state.mallets[1].y = H * 0.17;
  state.puck.x = W * 0.6; state.puck.y = H * 0.68;
}
syncMenu();
show('menu');
layout();
window.addEventListener('resize', layout);
if (window.visualViewport) window.visualViewport.addEventListener('resize', layout);
if (typeof ResizeObserver === 'function') new ResizeObserver(layout).observe(stage);
requestAnimationFrame(frame);

// Read-only state snapshot for automated tests and debugging; it cannot alter the game
window.__airhockey = Object.freeze({
  snapshot() {
    const r = canvas.getBoundingClientRect();
    return JSON.parse(JSON.stringify({
      screen: ui.screen,
      mode: state.mode,
      phase: state.phase,
      scores: state.scores,
      winner: state.winner,
      winScore: state.cfg.winScore,
      W: state.cfg.W,
      H: state.cfg.H,
      puck: state.puck,
      mallets: state.mallets.map((m) => ({ x: m.x, y: m.y })),
      pointers: owners.size,
      sound: ui.sound,
      audioCreated: audio !== null,
      scale: ui.scale,
      rect: { left: r.left, top: r.top, width: r.width, height: r.height },
    }));
  },
});
