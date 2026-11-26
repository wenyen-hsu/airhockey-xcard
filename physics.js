// Air hockey: pure physics and scoring core (no DOM, testable directly in Node)
// Coordinates are logical units. Width is fixed at W=400; height H varies (400–640).
// Player 0 owns the bottom half (y > H/2), player 1 the top half (y < H/2).
// Puck into the top goal -> player 0 scores; into the bottom goal -> player 1 scores.

export const STEP = 1 / 240; // fixed physics step (seconds)
export const MAX_STEPS_PER_UPDATE = 60; // max catch-up steps per update (avoids a burst when the tab regains focus)

export const DEFAULTS = Object.freeze({
  W: 400,
  H: 400,
  puckR: 13,
  malletR: 25,
  goalRatio: 0.42, // goal width / table width
  winScore: 7,
  maxPuckSpeed: 1150, // logical units / second
  maxMalletSpeed: 3200,
  wallRestitution: 0.9,
  malletRestitution: 0.85,
  drag: 0.32, // per-second velocity decay coefficient (exponential)
  goalPause: 0.9, // pause after a goal (seconds)
  aiSpeed: 330,
});

export const MIN_H = 400;
export const MAX_H = 640;

export function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

export function createState(opts = {}) {
  const cfg = { ...DEFAULTS, ...opts };
  cfg.H = clamp(cfg.H, MIN_H, MAX_H);
  cfg.winScore = clamp(Math.round(cfg.winScore) || DEFAULTS.winScore, 1, 21);
  const s = {
    cfg,
    mode: opts.mode === 'single' ? 'single' : 'duo',
    phase: 'play', // 'play' | 'goal' | 'over'
    phaseTime: 0,
    scores: [0, 0],
    winner: -1,
    lastScorer: -1,
    time: 0,
    acc: 0,
    puck: { x: 0, y: 0, vx: 0, vy: 0 },
    mallets: [
      { x: 0, y: 0, vx: 0, vy: 0, tx: 0, ty: 0 },
      { x: 0, y: 0, vx: 0, vy: 0, tx: 0, ty: 0 },
    ],
    ai: { stuck: 0 },
    events: [], // 'hit' | 'wall' | 'goal' | 'win'; drained by the UI to play sounds
  };
  resetPositions(s, -1);
  return s;
}

export function goalBounds(cfg) {
  const half = (cfg.W * cfg.goalRatio) / 2;
  return { left: cfg.W / 2 - half, right: cfg.W / 2 + half };
}

// Allowed range for a mallet centre; each is confined to its own half
export function malletBounds(cfg, player) {
  const r = cfg.malletR;
  const mid = cfg.H / 2;
  return player === 0
    ? { minX: r, maxX: cfg.W - r, minY: mid + r, maxY: cfg.H - r }
    : { minX: r, maxX: cfg.W - r, minY: r, maxY: mid - r };
}

function homeOf(cfg, player) {
  return { x: cfg.W / 2, y: player === 0 ? cfg.H - cfg.H * 0.16 : cfg.H * 0.16 };
}

// serveTo: -1 = face-off at dead centre; 0/1 = serve to that player (placed in their half)
export function resetPositions(s, serveTo) {
  const { cfg } = s;
  for (let p = 0; p < 2; p++) {
    const h = homeOf(cfg, p);
    const m = s.mallets[p];
    m.x = m.tx = h.x;
    m.y = m.ty = h.y;
    m.vx = m.vy = 0;
  }
  s.puck.x = cfg.W / 2;
  s.puck.y = serveTo === 0 ? cfg.H * 0.66 : serveTo === 1 ? cfg.H * 0.34 : cfg.H / 2;
  s.puck.vx = s.puck.vy = 0;
  s.ai.stuck = 0;
}

export function restart(s) {
  s.scores[0] = s.scores[1] = 0;
  s.winner = -1;
  s.lastScorer = -1;
  s.phase = 'play';
  s.phaseTime = 0;
  s.acc = 0;
  s.events.length = 0;
  // Single-player serves to the human; two-player starts at centre
  resetPositions(s, s.mode === 'single' ? 0 : -1);
}

// Set a mallet target (logical coordinates). It is clamped to that player's own half.
export function setMalletTarget(s, player, x, y) {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return;
  const b = malletBounds(s.cfg, player);
  const m = s.mallets[player];
  m.tx = clamp(x, b.minX, b.maxX);
  m.ty = clamp(y, b.minY, b.maxY);
}

// When the table height changes (iframe resized), move every object proportionally
export function resizeHeight(s, newH) {
  newH = clamp(newH, MIN_H, MAX_H);
  const old = s.cfg.H;
  if (newH === old) return;
  const k = newH / old;
  s.cfg.H = newH;
  s.puck.y *= k;
  for (let p = 0; p < 2; p++) {
    const m = s.mallets[p];
    const b = malletBounds(s.cfg, p);
    m.y = clamp(m.y * k, b.minY, b.maxY);
    m.ty = clamp(m.ty * k, b.minY, b.maxY);
    m.x = clamp(m.x, b.minX, b.maxX);
    m.tx = clamp(m.tx, b.minX, b.maxX);
  }
}

function moveMallet(s, p, dt) {
  const { cfg } = s;
  const m = s.mallets[p];
  let dx = m.tx - m.x;
  let dy = m.ty - m.y;
  const d = Math.hypot(dx, dy);
  const maxD = cfg.maxMalletSpeed * dt;
  if (d > maxD) {
    dx = (dx / d) * maxD;
    dy = (dy / d) * maxD;
  }
  m.x += dx;
  m.y += dy;
  m.vx = dx / dt;
  m.vy = dy / dt;
}

function capPuckSpeed(s) {
  const pk = s.puck;
  const sp = Math.hypot(pk.vx, pk.vy);
  if (sp > s.cfg.maxPuckSpeed) {
    const k = s.cfg.maxPuckSpeed / sp;
    pk.vx *= k;
    pk.vy *= k;
  }
}

function collideMallet(s, p) {
  const { cfg } = s;
  const pk = s.puck;
  const m = s.mallets[p];
  const minD = cfg.puckR + cfg.malletR;
  let nx = pk.x - m.x;
  let ny = pk.y - m.y;
  let d = Math.hypot(nx, ny);
  if (d >= minD) return false;
  if (d < 1e-6) {
    // Fully overlapping: push away toward the opponent
    nx = 0;
    ny = p === 0 ? -1 : 1;
    d = 1;
  }
  nx /= d;
  ny /= d;
  pk.x = m.x + nx * minD;
  pk.y = m.y + ny * minD;
  const rvx = pk.vx - m.vx;
  const rvy = pk.vy - m.vy;
  const vn = rvx * nx + rvy * ny;
  if (vn < 0) {
    const j = -(1 + cfg.malletRestitution) * vn;
    pk.vx += j * nx;
    pk.vy += j * ny;
    capPuckSpeed(s);
    if (-vn > 40) s.events.push('hit');
  }
  return true;
}

// Returns -1 (no goal) or the index of the scoring player
function collideWalls(s) {
  const { cfg } = s;
  const pk = s.puck;
  const r = cfg.puckR;
  const e = cfg.wallRestitution;
  const g = goalBounds(cfg);
  let bounced = false;

  const inMouth = pk.x > g.left && pk.x < g.right;
  const beyondTop = pk.y < r;
  const beyondBottom = pk.y > cfg.H - r;

  if ((beyondTop || beyondBottom) && inMouth) {
    // Inside the goal mouth: no bounce; the posts (either side of the mouth) limit x instead
    const pastLine = pk.y < 0 || pk.y > cfg.H;
    if (pastLine) {
      if (pk.x < g.left + r) {
        pk.x = g.left + r;
        if (pk.vx < 0) pk.vx = -pk.vx * e;
      } else if (pk.x > g.right - r) {
        pk.x = g.right - r;
        if (pk.vx > 0) pk.vx = -pk.vx * e;
      }
    }
    if (pk.y < -r) return 0;
    if (pk.y > cfg.H + r) return 1;
  } else {
    if (beyondTop) {
      pk.y = r;
      if (pk.vy < 0) {
        pk.vy = -pk.vy * e;
        bounced = true;
      }
    } else if (beyondBottom) {
      pk.y = cfg.H - r;
      if (pk.vy > 0) {
        pk.vy = -pk.vy * e;
        bounced = true;
      }
    }
  }

  if (pk.x < r) {
    pk.x = r;
    if (pk.vx < 0) {
      pk.vx = -pk.vx * e;
      bounced = true;
    }
  } else if (pk.x > cfg.W - r) {
    pk.x = cfg.W - r;
    if (pk.vx > 0) {
      pk.vx = -pk.vx * e;
      bounced = true;
    }
  }
  if (bounced && Math.hypot(pk.vx, pk.vy) > 60) s.events.push('wall');
  return -1;
}

// Simple computer opponent (player 1, top half)
export function aiThink(s, dt) {
  const { cfg } = s;
  const pk = s.puck;
  const m = s.mallets[1];
  const mid = cfg.H / 2;
  const home = homeOf(cfg, 1);
  let gx;
  let gy;
  const puckInMyHalf = pk.y < mid + cfg.puckR;
  if (puckInMyHalf) {
    const speed = Math.hypot(pk.vx, pk.vy);
    if (speed < 25) s.ai.stuck += dt;
    else s.ai.stuck = 0;
    if (pk.y < m.y - 4) {
      // Puck is behind the mallet (near its own goal): go around the side first to avoid pushing it into its own net
      const side = pk.x < cfg.W / 2 ? 1 : -1;
      gx = pk.x + side * (cfg.malletR + cfg.puckR + 6);
      gy = pk.y - 2;
    } else {
      // Strike downward from above and behind the puck; offset slightly so it rebounds toward the centre
      const bias = pk.x < cfg.W / 2 ? -5 : 5;
      gx = pk.x + bias;
      gy = pk.y - cfg.puckR * 0.5;
    }
    if (s.ai.stuck > 1.5) {
      // Puck is stuck: wiggle side to side to knock it free
      gx = pk.x + Math.sin(s.time * 9) * (cfg.malletR + cfg.puckR);
      gy = pk.y + 4;
    }
  } else {
    s.ai.stuck = 0;
    // Fall back: track the puck's x and guard the goal
    gx = cfg.W / 2 + (pk.x - cfg.W / 2) * 0.55;
    gy = home.y;
  }
  // Approach the target at a limited speed (the computer cannot teleport)
  const b = malletBounds(cfg, 1);
  gx = clamp(gx, b.minX, b.maxX);
  gy = clamp(gy, b.minY, b.maxY);
  let dx = gx - m.x;
  let dy = gy - m.y;
  const d = Math.hypot(dx, dy);
  const maxD = cfg.aiSpeed * dt;
  if (d > maxD) {
    dx = (dx / d) * maxD;
    dy = (dy / d) * maxD;
  }
  setMalletTarget(s, 1, m.x + dx, m.y + dy);
}

// Advance one fixed step
export function step(s, dt = STEP) {
  const { cfg } = s;
  s.time += dt;
  if (s.phase === 'over') return;

  if (s.mode === 'single') aiThink(s, dt);
  moveMallet(s, 0, dt);
  moveMallet(s, 1, dt);

  if (s.phase === 'goal') {
    s.phaseTime += dt;
    if (s.phaseTime >= cfg.goalPause) {
      s.phase = 'play';
      s.phaseTime = 0;
    }
    return;
  }

  const pk = s.puck;
  pk.x += pk.vx * dt;
  pk.y += pk.vy * dt;
  const k = Math.exp(-cfg.drag * dt);
  pk.vx *= k;
  pk.vy *= k;

  collideMallet(s, 0);
  collideMallet(s, 1);
  const scorer = collideWalls(s);
  // After a wall pushes the puck back it may overlap a mallet again (pinch): resolve once more, letting the puck slide clear
  if (scorer < 0) {
    const a = collideMallet(s, 0);
    const b = collideMallet(s, 1);
    if (a || b) clampPuckInside(s);
  }

  if (scorer >= 0) {
    s.scores[scorer] += 1;
    s.lastScorer = scorer;
    s.events.push('goal');
    if (s.scores[scorer] >= cfg.winScore) {
      s.phase = 'over';
      s.winner = scorer;
      s.events.push('win');
      pk.vx = pk.vy = 0;
    } else {
      s.phase = 'goal';
      s.phaseTime = 0;
      // Serve to the side that conceded
      resetPositionsKeepTargets(s, 1 - scorer);
    }
  }
}

// Last resort when pinched: the puck centre must stay on the table (except inside a goal mouth)
function clampPuckInside(s) {
  const { cfg } = s;
  const pk = s.puck;
  const r = cfg.puckR;
  const g = goalBounds(cfg);
  pk.x = clamp(pk.x, r, cfg.W - r);
  const inMouth = pk.x > g.left && pk.x < g.right;
  if (!inMouth) pk.y = clamp(pk.y, r, cfg.H - r);
}

function resetPositionsKeepTargets(s, serveTo) {
  // After a goal only the puck resets; mallets stay put (fingers may still be down)
  const { cfg } = s;
  s.puck.x = cfg.W / 2;
  s.puck.y = serveTo === 0 ? cfg.H * 0.66 : cfg.H * 0.34;
  s.puck.vx = s.puck.vy = 0;
  s.ai.stuck = 0;
  // If a mallet sits right on the serve spot, nudge it away so the puck is not launched at the serve
  for (let p = 0; p < 2; p++) {
    const m = s.mallets[p];
    const minD = cfg.puckR + cfg.malletR + 2;
    if (Math.hypot(m.x - s.puck.x, m.y - s.puck.y) < minD) {
      const h = homeOf(cfg, p);
      m.x = h.x;
      m.y = h.y;
      m.vx = m.vy = 0;
    }
  }
}

// Frame-rate independent: accumulate elapsed time and advance in fixed steps. Returns the number of steps taken.
export function update(s, elapsed) {
  if (!(elapsed > 0)) return 0;
  s.acc += Math.min(elapsed, STEP * MAX_STEPS_PER_UPDATE);
  let n = 0;
  while (s.acc >= STEP - 1e-9) {
    step(s, STEP);
    s.acc -= STEP;
    n++;
  }
  if (s.acc < 0) s.acc = 0;
  return n;
}
