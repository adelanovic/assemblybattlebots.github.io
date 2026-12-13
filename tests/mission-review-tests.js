#!/usr/bin/env node
// Focused checks for the mission review fixes: node tests/mission-review-tests.js
'use strict';
const assert = require('assert');
const BB = require('../tools/load-core')();

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`  ok   ${name}`); }
  catch (e) { failed++; console.log(`  FAIL ${name}\n       ${e.message}`); }
}

const M = (id) => BB.MISSIONS.find((m) => m.id === id);
const SEEDS = [1, 2, 3, 7, 42];

/** Play mission `id` with `src` to the end and return its world. */
function playWorld(id, src, seed = 1) {
  const def = M(id), c = BB.assemble(src);
  assert.deepStrictEqual(c.errors, [], `${id}: unexpected assembly errors`);
  const w = BB.buildMission(def, c, seed);
  for (let t = 0; t <= def.maxTicks && !w.over; t++) w.step();
  assert.ok(w.mission.result, `${id} ends with a result`);
  return w;
}
const play = (id, src, seed) => playWorld(id, src, seed).mission.result;

console.log('Mission review fixes');

// ------------------------------------------------------------------ boss
const boss = M('boss');
const bossDodge = (lines) => boss.starter.replace('; <- add your two dodge lines from Mission 5', lines);

test('boss: the official solution and the hint answer pass on every seed', () => {
  for (const seed of SEEDS) {
    assert.ok(play('boss', boss.solution, seed).ok, `solution seed ${seed}`);
    assert.ok(play('boss', bossDodge('TURN 90\n    SPEED 5'), seed).ok, `hint seed ${seed}`);
  }
});

test('boss: half a dodge (SPEED only, no turning) no longer wins by sitting at a wall', () => {
  for (const speed of [3, 4, 5]) for (const seed of SEEDS) {
    const r = play('boss', bossDodge(`SPEED ${speed}`), seed);
    assert.ok(!r.ok, `SPEED ${speed} seed ${seed} should fail`);
    assert.match(r.text, /stopped moving \(stuck against a wall\?\).*keep turning/, `SPEED ${speed}: ${r.text}`);
  }
});

test('boss: TURN alone, or no dodge at all, still fails', () => {
  assert.ok(!play('boss', bossDodge('TURN 90')).ok, 'TURN only');
  assert.match(play('boss', boss.starter).text, /Too many hits/, 'starter keeps its message');
});

test('boss: driving to a wall and parking there is not dodging', () => {
  const park = boss.starter.replace('main:\n', 'main:\n    GET  R7, Y\n    CMP  R7, 570\n    JGE  stay\n    SPEED 5\n    JMP  go\nstay:\n    SPEED 0\ngo:\n');
  assert.match(play('boss', park).text, /stopped moving/);
});

test('boss: sensible TURN + SPEED answers, and other ways of changing direction, still win', () => {
  for (const turn of [10, 30, 45, 60, 90, -90, 120, 180]) for (const speed of [3, 4, 5]) {
    assert.ok(play('boss', bossDodge(`TURN ${turn}\n    SPEED ${speed}`)).ok, `TURN ${turn}, SPEED ${speed}`);
  }
  for (const lines of [
    'SPEED 5\n    TURN 90', // the two lines in the other order
    'TURN 90\n    SPEED -3', // backward
    'GET  R3, THREAT_ANGLE\n    ADD  R3, 90\n    HEAD R3\n    SPEED 5', // sideways to the bullet
    'RAND R3, 360\n    HEAD R3\n    SPEED 5', // a random new direction
  ]) assert.ok(play('boss', bossDodge(lines)).ok, lines);
  // Stopping again when no bullet is coming is still dodging.
  const calm = bossDodge('TURN 90\n    SPEED 5').replace('JE   dodge_done ', 'JE   calm      ')
    .replace('dodge_done:\n    RET', 'dodge_done:\n    RET\ncalm:\n    SPEED 0\n    RET');
  assert.notStrictEqual(calm, bossDodge('TURN 90\n    SPEED 5'));
  assert.ok(play('boss', calm).ok, 'stop when safe');
});

// ------------------------------------------------------------------ graduate
const grad = M('graduate');
const withMove = (body) => grad.solution.replace(/move:[\s\S]*?move_done:\n {4}RET/, `move:\n${body}\n    RET`);

test('graduate: the official solutions pass on every seed', () => {
  for (const seed of SEEDS) {
    assert.ok(play('graduate', grad.solution, seed).ok, `solution seed ${seed}`);
    assert.ok(play('graduate', grad.withDodge, seed).ok, `with dodge seed ${seed}`);
  }
});

test('graduate: a move without a FRONT decision does not pass, even when it beats Rival', () => {
  const lazy = withMove('    SPEED 3');
  assert.notStrictEqual(lazy, grad.solution);
  for (const seed of SEEDS) {
    const w = playWorld('graduate', lazy, seed);
    assert.ok(!w.robots[1].alive, 'the lazy robot really does destroy Rival (the bug)');
    assert.ok(!w.mission.result.ok, `seed ${seed}`);
    assert.match(w.mission.result.text, /never checks FRONT/);
  }
  // Half answers: reading FRONT without deciding, or a decision that never runs.
  for (const body of [
    '    SPEED 3\n    GET  R0, FRONT',
    '    SPEED 3\n    GET  R0, FRONT\n    CMP  R0, 80',
    '    SPEED 3\n    RET\n    GET  R0, FRONT\n    CMP  R0, 80\n    JG   move_done\n    TURN 90\nmove_done:',
    '    SPEED 3\n    GET  R0, FRONT\n    CMP  R1, 80\n    JG   move_done\n    TURN 90\nmove_done:', // compares the wrong box
  ]) assert.match(play('graduate', withMove(body)).text, /never checks FRONT/, body);
});

test('graduate: other correct ways to write the FRONT check pass', () => {
  for (const body of [
    '    SPEED 3\n    GET  R5, FRONT\n    CMP  R5, 80\n    JG   move_done\n    TURN 90\nmove_done:',
    '    SPEED 3\n    GET  R0, FRONT\n    CMP  80, R0\n    JL   move_done\n    TURN 90\nmove_done:',
    '    SPEED 3\n    GET  R0, FRONT\n    CMP  R0, 80\n    JL   too_close\n    RET\ntoo_close:\n    TURN 90',
  ]) assert.ok(play('graduate', withMove(body)).ok, body);
});

test('explore: the FRONT decision must really run', () => {
  const ex = M('explore');
  for (const seed of SEEDS) assert.ok(play('explore', ex.solution, seed).ok, `solution seed ${seed}`);
  // A FRONT check after the loop's JMP never runs, so this is still only a circle.
  const dead = 'E\nmain:\n    SPEED 3\n    TURN 3\n    WAIT\n    JMP  main\n    GET  R0, FRONT\n    CMP  R0, 80\n    JG   main';
  assert.match(play('explore', dead).text, /never decides anything with FRONT/);
});

// ------------------------------------------------------------------ laps
const laps = M('laps');

test('laps: the official solution passes on every seed', () => {
  for (const seed of SEEDS) assert.ok(play('laps', laps.solution, seed).ok, `seed ${seed}`);
});

test('laps: a robot stopped by a wall is not "stopped after N laps"', () => {
  for (const src of [
    'L\nmain:\n    SPEED 5\n    WAIT\n    JMP  main', // straight into the wall
    'L\nmain:\n    SPEED 4\n    TURN 1\n    WAIT\n    JMP  main', // a circle too wide for the arena
  ]) {
    const r = play('laps', src);
    assert.ok(!r.ok, src);
    assert.doesNotMatch(r.text, /You stopped after/, src);
    assert.match(r.text, /drove into a wall after \d\.\d laps and got stuck.*TURN 6/, r.text);
  }
});

test('laps: stopping with SPEED 0 is still judged by the laps driven', () => {
  assert.match(play('laps', laps.solution.replace('CMP  R5, 180', 'CMP  R5, 60')).text, /You stopped after 1\.0 laps\. The goal is 3/);
  assert.match(play('laps', laps.starter).text, /Still driving after/);
});

// ------------------------------------------------------------------ health bars
test('mission robots carry their own full health, so a fresh target is not drawn as damaged', () => {
  const C = BB.CONFIG;
  for (const def of BB.MISSIONS) {
    const w = BB.buildMission(def, BB.assemble(def.starter), 1);
    w.robots.forEach((r, i) => {
      assert.ok(r.maxHealth > 0, `${def.id} robot ${i} has maxHealth`);
      assert.strictEqual(r.health, r.maxHealth, `${def.id} robot ${i} starts at full health`);
      const d = i > 0 && def.dummies[i - 1];
      assert.strictEqual(r.maxHealth, (d && d.health) || C.MAX_HEALTH, `${def.id} robot ${i}`);
    });
  }
  const aim = BB.buildMission(M('aim'), BB.assemble(M('aim').starter), 1);
  assert.deepStrictEqual([aim.robots[1].health, aim.robots[1].maxHealth], [30, 30]);
  const sweep = BB.buildMission(M('sweep'), BB.assemble(M('sweep').starter), 1);
  assert.deepStrictEqual(sweep.robots.slice(1).map((r) => r.maxHealth), [10, 10, 10]);
});

// ------------------------------------------------------------------ all missions
test('every mission: official solution passes and starter fails, across seeds', () => {
  for (const def of BB.MISSIONS) for (const seed of SEEDS) {
    assert.ok(play(def.id, def.solution, seed).ok, `${def.id} solution seed ${seed}`);
    assert.ok(!play(def.id, def.starter, seed).ok, `${def.id} starter seed ${seed}`);
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
