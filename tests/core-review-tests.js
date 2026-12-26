#!/usr/bin/env node
// Focused checks for the core review fixes: node tests/core-review-tests.js
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const BB = require('../tools/load-core')();

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`  ok   ${name}`); }
  catch (e) { failed++; console.log(`  FAIL ${name}\n       ${e.message}`); }
}

const C = BB.CONFIG, G = BB.geo, R = C.ROBOT_RADIUS;
const GUN = BB.assemble('Gun\nFIRE\nidle: WAIT\nJMP idle').program; // fires once, on the first tick
const DUMMY = BB.assemble('Dummy\nloop: WAIT\nJMP loop').program;

/**
 * A world with a shooter at (x, y) aiming `turret`, plus optional dummies at
 * [x, y] spots. Returns the world after construction (no ticks yet).
 */
function range({ x, y, turret, obstacles = [], dummies = [] }) {
  const entries = [{ id: 0, name: 'Gun', program: GUN }]
    .concat(dummies.map((_, i) => ({ id: i + 1, name: `Dummy${i + 1}`, program: DUMMY })));
  const w = new BB.World({ entries, seed: 1, obstacles, mud: [] });
  const place = (r, px, py) => { r.x = px; r.y = py; r.speed = r.targetSpeed = 0; r.heading = r.targetHeading = 0; };
  place(w.robots[0], x, y);
  w.robots[0].turret = w.robots[0].targetTurret = turret;
  dummies.forEach(([dx, dy], i) => place(w.robots[i + 1], dx, dy));
  w.drainEvents();
  return w;
}
/** Step until no projectiles are left (or `max` ticks); returns all events. */
function flyOut(w, max = 200) {
  const events = [];
  w.step();
  events.push(...w.drainEvents());
  for (let t = 0; t < max && w.projectiles.length; t++) { w.step(); events.push(...w.drainEvents()); }
  return events;
}

console.log('Core review fixes');

// ------------------------------------------------------------- projectiles
test('projectiles: a normal shot leaves the muzzle and moves PROJECTILE_SPEED a tick', () => {
  const w = range({ x: 100, y: 300, turret: 0 });
  w.step();
  assert.strictEqual(w.projectiles.length, 1);
  const p = w.projectiles[0];
  assert.ok(Math.abs(p.x - (100 + R + 4 + C.PROJECTILE_SPEED)) < 1e-9, `x after one tick: ${p.x}`);
  assert.ok(Math.abs(p.px - (100 + R + 4)) < 1e-9, 'trail starts at the muzzle');
  w.step();
  assert.ok(Math.abs(w.projectiles[0].x - (100 + R + 4 + 2 * C.PROJECTILE_SPEED)) < 1e-9);
});

test('projectiles: a shot hits an enemy in open space for PROJECTILE_DAMAGE, once', () => {
  const w = range({ x: 100, y: 300, turret: 0, dummies: [[300, 300]] });
  const events = flyOut(w);
  const target = w.robots[1];
  assert.strictEqual(target.health, 100 - C.PROJECTILE_DAMAGE);
  assert.strictEqual(w.robots[0].stats.hits, 1);
  const hit = events.find((e) => e.type === 'hit');
  assert.ok(hit, 'hit event');
  assert.ok(Math.abs(Math.hypot(hit.x - 300, hit.y - 300) - R) < 1e-6, 'hit is reported on the robot\'s edge');
});

test('projectiles: a glancing shot that only clips the edge of a robot still hits', () => {
  // The path passes 15.9 units from the centre: inside the radius, between old sample points.
  const w = range({ x: 100, y: 300, turret: 0, dummies: [[300, 300 + R - 0.1]] });
  flyOut(w);
  assert.strictEqual(w.robots[1].health, 100 - C.PROJECTILE_DAMAGE);
});

test('projectiles: a shot that misses a robot by a hair flies on', () => {
  const w = range({ x: 100, y: 300, turret: 0, dummies: [[300, 300 + R + 0.1]] });
  flyOut(w);
  assert.strictEqual(w.robots[1].health, 100);
});

test('projectiles: no shot slips through the corner of a bar (sweep around the corner)', () => {
  const box = { x: 300, y: 300, w: 20, h: 120 };
  let tested = 0;
  for (let a = 180; a < 300; a += 2) for (let ta = 0; ta < 90; ta += 1) {
    const x = 300 + Math.cos(a * G.DEG) * (R + 0.01), y = 300 + Math.sin(a * G.DEG) * (R + 0.01);
    if (G.circleRectPush(x, y, R, box)) continue;
    const dx = Math.cos(ta * G.DEG), dy = Math.sin(ta * G.DEG);
    if (G.rayRect(x, y, dx, dy, box) === Infinity) continue;
    tested++;
    const w = range({ x, y, turret: ta, obstacles: [box] });
    const spark = flyOut(w).find((e) => e.type === 'spark');
    assert.strictEqual(w.projectiles.length, 0, `a=${a} turret=${ta}: projectile still flying past the bar`);
    assert.ok(spark && G.pointInRect(spark.x, spark.y, box), `a=${a} turret=${ta}: spark on the bar`);
  }
  assert.ok(tested > 500, `enough rays tried (${tested})`);
});

test('projectiles: the reported repro (corner chord under 2 units) now sparks on the bar', () => {
  const box = { x: 300, y: 300, w: 20, h: 120 };
  const x = 300 + Math.cos(212 * G.DEG) * (R + 0.01), y = 300 + Math.sin(212 * G.DEG) * (R + 0.01);
  const w = range({ x, y, turret: 15, obstacles: [box] });
  const events = flyOut(w);
  const spark = events.find((e) => e.type === 'spark');
  assert.ok(spark, 'spark event');
  assert.ok(G.pointInRect(spark.x, spark.y, box), `spark at the bar surface (${spark.x}, ${spark.y})`);
  assert.ok(Math.abs(spark.x - 300) < 1e-6 || Math.abs(spark.y - 300) < 1e-6, 'spark on the bar\'s edge');
});

test('projectiles: a corner between the body and the muzzle stops the shot', () => {
  // The bar's corner is 17 units from the centre on this line; the muzzle (20 units) is already past it.
  const box = { x: 300, y: 300, w: 20, h: 120 };
  const w = range({ x: 301, y: 283, turret: 93, obstacles: [box] });
  assert.strictEqual(G.circleRectPush(301, 283, R, box), null, 'robot is clear of the bar');
  const events = flyOut(w, 1);
  assert.strictEqual(w.projectiles.length, 0, 'projectile is stopped in the muzzle gap');
  const spark = events.find((e) => e.type === 'spark');
  assert.ok(spark && Math.hypot(spark.x - 301, spark.y - 283) < R + 4, 'spark between the body and the muzzle');
});

test('projectiles: a robot touching the arena wall sparks on the wall, not outside it', () => {
  const w = range({ x: R, y: 300, turret: 180 });
  const events = flyOut(w, 1);
  assert.strictEqual(w.projectiles.length, 0);
  const spark = events.find((e) => e.type === 'spark');
  assert.ok(spark && Math.abs(spark.x) < 1e-9 && spark.y === 300, `spark at x=0 (${spark && spark.x})`);
});

test('projectiles: shooting away from a wall the robot is touching is not blocked', () => {
  const box = { x: 300, y: 300, w: 20, h: 120 };
  const w = range({ x: 300 - R - 0.01, y: 360, turret: 180, obstacles: [box] });
  w.step();
  assert.strictEqual(w.projectiles.length, 1, 'projectile flies away from the bar');
});

test('projectiles: a shot along a bar face, just clear of it, flies past', () => {
  const box = { x: 300, y: 300, w: 20, h: 120 };
  const w = range({ x: 200, y: 299.9, turret: 0, obstacles: [box] });
  for (let t = 0; t < 20; t++) w.step();
  assert.strictEqual(w.projectiles.length, 1);
  assert.ok(w.projectiles[0].x > 320, 'got past the bar');
});

test('projectiles: an enemy in front of a bar is hit, one behind it is shielded', () => {
  const box = { x: 300, y: 250, w: 20, h: 100 };
  const front = range({ x: 100, y: 300, turret: 0, obstacles: [box], dummies: [[300 - R - 1, 300]] });
  flyOut(front);
  assert.strictEqual(front.robots[1].health, 100 - C.PROJECTILE_DAMAGE, 'enemy in front takes the hit');
  const behind = range({ x: 100, y: 300, turret: 0, obstacles: [box], dummies: [[320 + R + 1, 300]] });
  flyOut(behind);
  assert.strictEqual(behind.robots[1].health, 100, 'enemy behind the bar is safe');
});

test('projectiles: the nearer of two enemies on the line is hit, whatever their order', () => {
  for (const spots of [[[250, 300], [400, 300]], [[400, 300], [250, 300]]]) {
    const w = range({ x: 100, y: 300, turret: 0, dummies: spots });
    flyOut(w);
    const near = w.robots.find((r) => r.x === 250), far = w.robots.find((r) => r.x === 400);
    assert.strictEqual(near.health, 100 - C.PROJECTILE_DAMAGE);
    assert.strictEqual(far.health, 100);
  }
});

// ---------------------------------------------------- name-line regex
/** Best-of-3 time to assemble `src`, in ms. */
function timeAssemble(src) {
  let best = Infinity;
  for (let i = 0; i < 3; i++) {
    const t = process.hrtime.bigint();
    BB.assemble(src);
    best = Math.min(best, Number(process.hrtime.bigint() - t) / 1e6);
  }
  return best;
}

test('assembler: blank-line padding scales linearly when line 1 looks like code', () => {
  // Line 1 "loop: FIRE" / "Jmp there" makes the assembler search the rest of the file. That search
  // used to rescan every following blank line from each line start: 8x the lines took ~64x the time.
  // Compare growth, not absolute times, so a slow machine doesn't fail it.
  for (const first of ['loop: FIRE', 'Jmp there']) {
    const src = (n) => `${first}\n${' \t \n'.repeat(n)}WAIT`;
    timeAssemble(src(1000)); // warm up
    const small = Math.max(timeAssemble(src(10000)), 0.5);
    const big = timeAssemble(src(80000));
    assert.ok(big / small < 30, `${first}: 8x the lines took ${(big / small).toFixed(1)}x the time (${small.toFixed(1)} -> ${big.toFixed(1)} ms)`);
  }
});

test('assembler: code on the name line is still recognised the same way', () => {
  const warned = (src) => BB.assemble(src).warnings.some((w) => w.line === 1 && /only your robot's name/.test(w.message));
  assert.ok(warned('main: FIRE\nWAIT'), 'label + code');
  assert.ok(warned('Call Me\n  me:  FIRE\n  WAIT'), 'jump to a label defined below (indented)');
  assert.ok(warned('top: Rover\n\n  start: JMP top ; again'), 'a label something jumps to');
  assert.ok(!warned('Destroyer: Mk 2\nFIRE'), 'a real name with a colon');
  assert.ok(!warned('Call Me\nFIRE'), 'a name that reads like a jump');
  // A jump split over two lines is not a jump to the label.
  assert.ok(!warned('top: Rover\nJMP\ntop\nWAIT'), 'JMP and its label on separate lines');
});

// ------------------------------------------------------------ CLI
const HEADLESS = path.join(__dirname, '..', 'tools', 'headless.js');
const ROOT = path.join(__dirname, '..');
/** Run the CLI without a shell, so wildcards arrive as typed (like PowerShell). */
const cli = (...args) => spawnSync(process.execPath, [HEADLESS, ...args], { cwd: ROOT, encoding: 'utf8' });
const robotsIn = (out) => out.split('\n').filter((l) => /^ {2}\S.*hp=/.test(l)).map((l) => l.trim().split(/\s+/)[0]);

test('cli: examples/*.asm typed literally (PowerShell) runs every example, sorted', () => {
  const res = cli('examples/*.asm');
  assert.strictEqual(res.status, 0, res.stderr);
  const names = fs.readdirSync(path.join(ROOT, 'examples')).filter((f) => f.endsWith('.asm')).sort();
  assert.strictEqual(robotsIn(res.stdout).length, names.length);
  assert.deepStrictEqual(cli('examples/*.asm').stdout, res.stdout, 'same order and result every run');
  const listed = cli(...names.map((n) => `examples/${n}`));
  assert.strictEqual(listed.stdout, res.stdout, 'same as the shell-expanded list');
});

test('cli: ? wildcards, backslashes and folders with spaces', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bb cli '));
  try {
    const sub = path.join(dir, 'my bots');
    fs.mkdirSync(sub);
    for (const n of ['hunter', 'sentinel']) fs.copyFileSync(path.join(ROOT, 'examples', `${n}.asm`), path.join(sub, `${n}.asm`));
    fs.writeFileSync(path.join(sub, 'notes.txt'), 'not a robot');
    const res = cli(`${sub}${path.sep}*.asm`);
    assert.strictEqual(res.status, 0, res.stderr);
    assert.deepStrictEqual(robotsIn(res.stdout), ['Hunter', 'Sentinel']);
    const q = cli(`${sub.split(path.sep).join('/')}/h?nter.asm`, `${sub}${path.sep}sentinel.asm`);
    assert.strictEqual(q.status, 0, q.stderr);
    assert.deepStrictEqual(robotsIn(q.stdout), ['Hunter', 'Sentinel']);
    if (process.platform === 'win32') {
      const back = cli(`${sub.replace(/\//g, '\\')}\\S*.ASM`);
      assert.strictEqual(back.status, 0, back.stderr);
      assert.deepStrictEqual(robotsIn(back.stdout), ['Sentinel'], 'Windows wildcards ignore case');
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('cli: wildcards that match nothing, or sit in a folder name, say so', () => {
  const none = cli('examples/*.robot');
  assert.strictEqual(none.status, 2);
  assert.match(none.stderr, /no files match examples\/\*\.robot/);
  const folder = cli('exam*/hunter.asm');
  assert.strictEqual(folder.status, 2);
  assert.match(folder.stderr, /only work in the file name/);
  const missingDir = cli('no-such-folder/*.asm');
  assert.strictEqual(missingDir.status, 2);
  assert.match(missingDir.stderr, /no folder no-such-folder/);
  const missing = cli('examples/nope.asm');
  assert.strictEqual(missing.status, 2);
  assert.match(missing.stderr, /can't find examples\/nope\.asm/);
});

test('FRONT: driving along an obstacle the robot is touching is not blocked', () => {
  const box = { x: 300, y: 300, w: 140, h: 20 };
  const front = (x, y, heading) => {
    const w = range({ x, y, turret: 0, obstacles: [box] });
    w.robots[0].heading = heading;
    return w.sense(w.robots[0], BB.ISA.SENSOR_MAP.FRONT.id);
  };
  // Along each face, exactly touching or a rounding error in or out: free all the way to the arena wall.
  for (const off of [0, 1e-13, -1e-13]) {
    assert.strictEqual(front(340, 300 - R + off, 0), C.ARENA_W - 340 - R, 'top, right');
    assert.strictEqual(front(340, 300 - R + off, 180), 340 - R, 'top, left');
    assert.strictEqual(front(340, 320 + R + off, 0), C.ARENA_W - 340 - R, 'bottom, right');
    assert.strictEqual(front(300 - R + off, 310, 90), C.ARENA_H - 310 - R, 'left, down');
    assert.strictEqual(front(440 + R + off, 310, 270), 310 - R, 'right, up');
  }
  assert.strictEqual(front(340, 300 - R, 90), 0, 'into the face is still blocked');
  assert.strictEqual(front(340, 300 - R, 1), 0, 'and so is a slight angle into it');
  assert.ok(front(340, 300 - R, 270) > 0, 'driving away is free');
  assert.strictEqual(front(340, 200, 90), 84, 'the distance to a face ahead is unchanged');
});

test('assembler: ATAN2 on the name line is recognised as code', () => {
  const res = BB.assemble('ATAN2 R0, R1, R2\nWAIT');
  assert.ok(res.warnings.some((x) => x.line === 1 && /won't run as code/.test(x.message)));
});

test('tournament: places go by survival, then health, then who lasted longest; equals share', () => {
  const place = (bots) => BB.tournament.placements({ robots: bots.map(([id, health, diedTick = null]) => ({ id, health, diedTick, alive: diedTick === null })) })
    .map((p) => p.robot.id + p.place).join(' ');
  assert.strictEqual(place([['a', 0, 50], ['b', 40], ['c', 0, 90]]), 'b1 c2 a3');
  assert.strictEqual(place([['a', 30], ['b', 60], ['c', 30], ['d', 0, 5]]), 'b1 a2 c2 d4', 'time limit');
  assert.strictEqual(place([['a', 0, 70], ['b', 0, 70], ['c', 0, 10]]), 'a1 b1 c3', 'destroyed together');
});

test('tournament: a real match gives every robot a place, with the winner first', () => {
  const entries = BB.EXAMPLES.map((ex, id) => { const c = BB.assemble(ex.source); return { id, name: c.name, program: c.program }; });
  for (let seed = 1; seed <= 5; seed++) {
    const w = new BB.World({ entries, seed });
    while (!w.over) w.step();
    const p = BB.tournament.placements(w);
    assert.strictEqual(p.length, entries.length);
    if (w.winner) assert.strictEqual(p[0].robot, w.winner);
    const deaths = w.log.filter((l) => l.kind === 'death').map((l) => l.tick).reverse();
    assert.deepStrictEqual(p.filter((x) => !x.robot.alive).map((x) => x.robot.diedTick), deaths, 'latest destroyed first');
  }
});

test('tournament: standings add 3/2/1, break ties on 1st places, and share a rank when level', () => {
  const rows = BB.tournament.standings([
    { name: 'a', places: [2, 2, 2] }, { name: 'b', places: [1, 1, 4] }, { name: 'c', places: [4, null, 1] }, { name: 'd', places: [1, 4, null] },
  ]);
  assert.deepStrictEqual(rows.map((r) => [r.name, r.points, r.wins, r.rank]), [['b', 6, 2, 1], ['a', 6, 0, 2], ['c', 3, 1, 3], ['d', 3, 1, 3]]);
});

test('assembler: a name made only of invisible characters is an error, like no name', () => {
  for (const name of ['​​', '⠀', 'ㅤ ㅤ', ' ', '‍️', '; ​']) {
    assert.match((BB.assemble(name + '\nWAIT').errors[0] || {}).message || '', /must contain the robot's name/, escape(name));
  }
  for (const name of ['Bot', '👨‍👩‍👧', 'مرحبا', '日本語', '​Bot', 'हिन्दी', '!']) {
    const res = BB.assemble(name + '\nWAIT');
    assert.deepStrictEqual(res.errors, [], name);
    assert.strictEqual(res.name, name);
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
