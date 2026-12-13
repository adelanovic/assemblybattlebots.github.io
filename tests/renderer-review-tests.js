'use strict';
const assert = require('assert');
const BB = require('../tools/load-core')();
require('../js/ui/terrain.js');
require('../js/ui/renderer.js');

function context() {
  const calls = [], text = [], fills = [];
  const ctx = new Proxy({ calls, text, fills, font: '',
    measureText(s) { return { width: String(s).length * Number(/([\d.]+)px/.exec(this.font)?.[1] || 17) * 0.6 }; },
    fillText(s) { text.push(String(s)); },
    fill() { fills.push(this.fillStyle); },
  }, { get(target, key) { return key in target ? target[key] : (...args) => calls.push([key, ...args]); } });
  return ctx;
}
const renderer = Object.create(BB.Renderer.prototype);
const world = BB.buildMission(BB.MISSIONS.find(m => m.id === 'sweep'), BB.assemble('Player\nWAIT'), 1);
const target = world.robots[1];
const ctx = context();
renderer.drawLabel(ctx, target, 0);
assert.ok(ctx.fills.includes('#66d17a'), 'a fresh 10 HP target has a green full-health bar');
const stats = context();
renderer.drawWinnerStats(stats, target, 0, 0);
assert.ok(stats.text.includes('Health 10 / 10'), 'stats use the robot maximum');
let smoke = 0;
renderer.smoke = () => smoke++;
const random = Math.random;
try {
  Math.random = () => 0;
  renderer.emitAmbientSmoke(world);
  assert.equal(smoke, 0, 'fresh mission targets do not smoke');
  target.health = 2;
  renderer.emitAmbientSmoke(world);
  assert.equal(smoke, 1, 'a target below a quarter of its own maximum smokes');
} finally { Math.random = random; }

const message = 'You drove 1792 units but only visited 2 of the 12 areas: going round in circles, or back and forth? Drive straight, and when FRONT says something is close, turn to a new direction: TURN 90 explores more than TURN 180.';
const card = context();
renderer.drawMissionCard(card, { tick: 600, mission: { result: { ok: false, text: message } } }, 1000);
assert.ok(card.text.join(' ').includes(message), 'the result card retains the entire advice, including TURN 180');
console.log('Renderer review checks passed');
