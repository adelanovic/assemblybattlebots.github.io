#!/usr/bin/env node
// UI review regressions: node tests/ui-review-tests.js
// Dependency-free. app.js and editor.js run in Node against small fake DOM objects,
// so these check the controller logic, not real browser behaviour (focus, ARIA output, layout).
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const scriptVm = require('vm');
const BB = require('../tools/load-core')();
require('../js/ui/explain.js');
require('../js/ui/snippets.js');
require('../js/ui/assist.js');

let passed = 0, failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`  ok   ${name}`); }
  catch (e) { failed++; console.log(`  FAIL ${name}\n       ${e.message}`); }
}

// ------------------------------------------------------------ fake DOM

/** Just enough of an element for the code under test: attributes, classes, value, text. */
function fakeEl(props = {}) {
  const attrs = {}, classes = new Set();
  return Object.assign({
    value: '', textContent: '', innerHTML: '', hidden: false, disabled: false, tabIndex: 0,
    style: { setProperty() {}, removeProperty() {} },
    classList: {
      add: (c) => classes.add(c), remove: (c) => classes.delete(c), contains: (c) => classes.has(c),
      toggle: (c, on) => { const v = on === undefined ? !classes.has(c) : !!on; if (v) classes.add(c); else classes.delete(c); return v; },
    },
    attrs,
    setAttribute(k, v) { attrs[k] = String(v); },
    getAttribute(k) { return k in attrs ? attrs[k] : null; },
    hasAttribute(k) { return k in attrs; },
    removeAttribute(k) { delete attrs[k]; },
    focus() { doc.activeElement = this; },
    blur() {},
  }, props);
}

const els = {};
const doc = {
  activeElement: null,
  body: fakeEl(),
  querySelector: (sel) => (els[sel] = els[sel] || fakeEl()),
  querySelectorAll: () => [],
  createElement: () => fakeEl(),
};
const store = new Map();
const localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
};
/** Reads synchronously, so loadFiles finishes before the test continues. */
class FakeFileReader {
  readAsText(f) { this.result = f.text; this.onload(); }
}

const uiBB = { ...BB };
const context = {
  BB: uiBB,
  document: doc,
  localStorage,
  FileReader: FakeFileReader,
  window: { addEventListener(event, callback) { if (event === 'DOMContentLoaded') callback(); } },
  requestAnimationFrame() {},
  performance: { now: () => 0 },
  setTimeout: () => 0,
  clearTimeout() {},
  confirm: () => true,
  getComputedStyle: () => ({ lineHeight: '18px', paddingTop: '0', paddingLeft: '0' }),
};
scriptVm.createContext(context);
const load = (file, from, to) => {
  const src = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
  if (from) assert.ok(src.includes(from), `tests: ${file} no longer contains "${from}", update the loader`);
  scriptVm.runInContext(from ? src.replace(from, to) : src, context, { filename: file });
};
load('js/ui/editor.js');
load('js/ui/app.js', 'BB.app = new App();', 'BB.App = App;');
const { App, CodeEditor } = uiBB;

const asm = (src) => BB.assemble(src);
const reset = () => { for (const k of Object.keys(els)) delete els[k]; store.clear(); doc.activeElement = null; };

/** A CodeEditor without its constructor (which builds real DOM). */
function fakeEditor(value = 'Bot\nMOV R0, 1\nWAIT') {
  const ed = Object.create(CodeEditor.prototype);
  ed.input = fakeEl({ value, selectionStart: 0, selectionEnd: 0, scrollTop: 0, setSelectionRange(a, b) { this.selectionStart = a; this.selectionEnd = b; } });
  ed.complete = fakeEl({ id: 'ce-complete-1', hidden: true });
  ed.tip = fakeEl({ hidden: true });
  ed.gutterListeners = [];
  ed.listeners = [];
  ed.completion = null;
  ed.render = () => {};
  return ed;
}
const openList = (ed, extra = {}) => {
  ed.completion = { start: 4, prefix: 'MO', items: [{ text: 'MOV', insert: 'MOV', detail: 'copy' }, { text: 'MOD', insert: 'MOD', detail: 'rest' }], index: 0, ...extra };
  ed.complete.hidden = false;
  ed.renderCompletions();
};
const key = (k, mods = {}) => {
  const ev = { key: k, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, prevented: false, stopped: false, ...mods };
  ev.preventDefault = () => { ev.prevented = true; };
  ev.stopPropagation = () => { ev.stopped = true; };
  return ev;
};

/** An App without its constructor (no canvas, no animation loop). */
function fakeApp() {
  const app = Object.create(App.prototype);
  app.entries = [];
  app.nextId = 1;
  app.mode = 'ffa';
  app.selectedId = null;
  app.mission = null;
  app.missionEntry = null;
  app.missionState = { done: [], code: {}, fails: {} };
  app.renderer = { focus: true };
  app.calls = [];
  for (const m of ['resetMatch', 'renderRoster', 'renderMissions', 'renderMissionBar', 'checkDraft', 'updateDebug', 'updateRosterLive', 'updateLog']) {
    app[m] = () => app.calls.push(m);
  }
  app.flash = (msg) => { app.message = msg; };
  app.editor = { setBreakpoints(lines) { this.breakpoints = [...lines]; }, hasFocus: () => false, goToLine(n) { this.went = n; } };
  return app;
}

// ------------------------------------------------------------ editor

test('showing different code closes the old suggestion list and tooltip', () => {
  reset();
  const ed = fakeEditor();
  openList(ed);
  ed.tip.hidden = false;
  assert.ok(ed.input.hasAttribute('aria-activedescendant'));
  ed.value = 'Other\nWAIT'; // e.g. a breakpoint switching to another robot
  assert.strictEqual(ed.completion, null, 'no stale suggestions for the old code');
  assert.strictEqual(ed.complete.hidden, true);
  assert.strictEqual(ed.tip.hidden, true);
  assert.ok(!ed.input.hasAttribute('aria-activedescendant'), 'screen readers are not pointed at a hidden option');
  // Enter afterwards must type a newline, not insert a suggestion for code that is gone.
  let accepted = false;
  ed.acceptCompletion = () => { accepted = true; };
  ed.onKey(key('Enter'));
  assert.strictEqual(accepted, false);
});

test('Ctrl/Cmd+Enter applies without picking the open suggestion', () => {
  for (const mods of [{ ctrlKey: true }, { metaKey: true }]) {
    const ed = fakeEditor();
    openList(ed);
    let accepted = false;
    ed.acceptCompletion = () => { accepted = true; };
    const ev = key('Enter', mods);
    ed.onKey(ev);
    assert.strictEqual(accepted, false, JSON.stringify(mods));
    assert.strictEqual(ev.prevented, false, 'left for the page, which applies the code');
    assert.strictEqual(ed.completion, null, 'the list closes');
  }
  // Plain Enter and Tab still pick the highlighted suggestion.
  for (const k of ['Enter', 'Tab']) {
    const ed = fakeEditor();
    openList(ed);
    let picked = -1;
    ed.acceptCompletion = (i) => { picked = i; };
    ed.onKey(key(k));
    assert.strictEqual(picked, 0, k);
  }
});

test('F9 toggles a breakpoint on the caret line, like clicking its number', () => {
  const ed = fakeEditor('Bot\nMOV R0, 1\nloop:\n    INC R0\n    JMP loop');
  const lines = [];
  ed.onGutterClick((n) => lines.push(n));
  ed.input.selectionStart = ed.input.selectionEnd = ed.input.value.indexOf('INC') + 1;
  const ev = key('F9');
  ed.onKey(ev);
  assert.deepStrictEqual(lines, [4]);
  assert.strictEqual(ev.prevented, true);
  openList(ed); // works with suggestions open too, and closes them
  ed.input.selectionStart = 0;
  ed.onKey(key('F9'));
  assert.deepStrictEqual(lines, [4, 1]);
  assert.strictEqual(ed.completion, null);
  ed.onKey(key('F9', { ctrlKey: true }));
  assert.deepStrictEqual(lines, [4, 1], 'Ctrl+F9 is not ours');
});

test('suggestions expose the highlighted option through aria-activedescendant', () => {
  const ed = fakeEditor();
  openList(ed);
  assert.match(ed.complete.innerHTML, /id="ce-complete-1-0"[^>]*role="option" aria-selected="true"/);
  assert.match(ed.complete.innerHTML, /id="ce-complete-1-1"[^>]*aria-selected="false"/);
  assert.match(ed.complete.innerHTML, /class="cc-help" aria-hidden="true"/, 'the key help is not read as an option');
  assert.strictEqual(ed.input.getAttribute('aria-activedescendant'), 'ce-complete-1-0');
  ed.onKey(key('ArrowDown'));
  assert.strictEqual(ed.input.getAttribute('aria-activedescendant'), 'ce-complete-1-1');
  ed.onKey(key('Escape'));
  assert.ok(!ed.input.hasAttribute('aria-activedescendant'));
});

test('the editor markup declares list autocomplete and an F9 hint', () => {
  const src = fs.readFileSync(path.join(__dirname, '../js/ui/editor.js'), 'utf8');
  assert.match(src, /<textarea class="ce-input"[^>]*aria-autocomplete="list"/);
  assert.match(src, /setAttribute\('aria-controls', this\.complete\.id\)/);
  assert.match(src, /press F9/);
});

// ------------------------------------------------------------ breakpoints

const BP_SRC = 'Bee\nloop:\nINC R0\nJMP loop';
function breakpointApp() {
  const app = fakeApp();
  const a = app.addEntry('a.asm', 'Ay\nWAIT', { select: false });
  const b = app.addEntry('b.asm', BP_SRC, { select: false, breakpoints: [3] });
  app.selectedId = a.id;
  app.world = new BB.World({ entries: [a, b].map((e) => ({ id: e.id, name: e.compiled.name, program: e.compiled.program, appearance: e.compiled.appearance })), arena: 'open' });
  for (const e of app.entries) e.runningSource = e.source;
  app.selected.draft = app.selected.source;
  app.selects = [];
  app.select = (id) => app.selects.push(id);
  return { app, a, b };
}

test('a breakpoint in another robot pauses without swapping the code being typed', () => {
  reset();
  const { app, a, b } = breakpointApp();
  app.editor.hasFocus = () => true;
  app.running = true;
  app.syncDebugger();
  app.world.step();
  assert.strictEqual(app.checkBreakpoint(), true);
  assert.strictEqual(app.running, false, 'the match pauses');
  assert.deepStrictEqual(app.selects, [], 'the editor keeps the robot being edited');
  assert.strictEqual(app.selectedId, a.id);
  assert.match(app.message, /Bee reached a breakpoint at line 3\. Click its card/);

  // Not typing: the stopped robot's code is shown, as before.
  const other = breakpointApp();
  other.app.syncDebugger();
  other.app.world.step();
  assert.strictEqual(other.app.checkBreakpoint(), true);
  assert.deepStrictEqual(other.app.selects, [other.b.id]);
  assert.match(other.app.message, /about to run line 3/);
  void b;
});

test('full screen competitions never stop at breakpoints', () => {
  const { app } = breakpointApp();
  app.arenaFull = true;
  app.syncDebugger();
  assert.ok(app.world.robots.every((r) => r.vm.breakLines === null));
  for (let i = 0; i < 5; i++) { app.world.step(); assert.strictEqual(app.checkBreakpoint(), false); }
  app.arenaFull = false;
  app.syncDebugger();
  assert.ok(app.world.robots.some((r) => r.vm.breakLines && r.vm.breakLines.has(3)), 'they come back on leaving full screen');
});

// ------------------------------------------------------------ roster and missions

test('duplicating keeps breakpoints (as a separate set) and the save name rule', () => {
  reset();
  const app = fakeApp();
  const orig = app.addEntry('wall.asm', BP_SRC, { select: false, breakpoints: [3, 4], keepName: true });
  app.duplicateEntry(orig.id);
  const copy = app.entries[1];
  assert.notStrictEqual(copy, orig);
  assert.deepStrictEqual([...copy.breakpoints], [3, 4]);
  assert.notStrictEqual(copy.breakpoints, orig.breakpoints, 'editing one robot\'s breakpoints leaves the other alone');
  assert.strictEqual(copy.keepName, true);
});

test('roster and match-setting changes leave a mission attempt running', () => {
  const run = (inMission) => {
    reset();
    const app = fakeApp();
    const e = app.addEntry('a.asm', 'Ay\nWAIT', { select: false });
    app.addEntry('b.asm', 'Bee\nWAIT', { select: false });
    if (inMission) app.mission = BB.MISSIONS[0];
    app.duplicateEntry(e.id);
    app.setTeam(e.id, 'A');
    app.setMode('2v2');
    app.removeEntry(app.entries[2].id);
    app.rosterChanged(); // seed, dice and arena changes go through this too
    return app.calls;
  };
  const mission = run(true);
  assert.ok(!mission.includes('resetMatch'), `mission attempt reset by: ${mission.join(', ')}`);
  assert.ok(mission.includes('renderRoster'), 'the roster cards still update');
  assert.strictEqual(run(false).filter((c) => c === 'resetMatch').length, 5, 'outside a mission each change starts a new match');
});

test('seed, dice, arena and mode controls are disabled while a mission is played', () => {
  reset();
  const app = fakeApp();
  app.mission = BB.MISSIONS[0];
  app.updateMatchSettings();
  for (const sel of ['#seed', '#btn-dice', '#arena-type', '#mode-type']) {
    assert.strictEqual(doc.querySelector(sel).disabled, true, sel);
    assert.match(doc.querySelector(sel).getAttribute('title'), /Exit the mission/);
  }
  app.mission = null;
  app.updateMatchSettings();
  for (const sel of ['#seed', '#btn-dice', '#arena-type', '#mode-type']) assert.strictEqual(doc.querySelector(sel).disabled, false, sel);
  assert.strictEqual(doc.querySelector('#btn-dice').getAttribute('title'), 'Random seed', 'the dice keeps its own tooltip');
});

test('mission breakpoints are saved and restored, and older mission saves still load', () => {
  reset();
  const def = BB.MISSIONS[0];
  const app = fakeApp();
  app.mission = def;
  app.missionEntry = app.makeEntry('m.asm', def.starter, { id: BB.MISSION_ENTRY_ID });
  const line = app.missionEntry.compiled.program[0].line;
  app.missionEntry.breakpoints.add(line);
  app.persist();
  const saved = JSON.parse(store.get('battlebots.missions.v1'));
  assert.deepStrictEqual(saved.code[def.id].breakpoints, [line]);

  const later = fakeApp();
  later.missionState.code = saved.code;
  assert.deepStrictEqual([...later.missionCodeFor(def).breakpoints], [line]);
  later.select = () => {};
  later.startMission(def.id);
  assert.deepStrictEqual([...later.missionEntry.breakpoints], [line], 'startMission puts them back');

  // Older saves: just the editor text, or { source, draft } without breakpoints, or junk in the list.
  for (const old of [def.starter, { source: def.starter, draft: def.starter }, { source: def.starter, breakpoints: 'x' }]) {
    later.missionState.code = { [def.id]: old };
    const got = later.missionCodeFor(def);
    assert.deepStrictEqual([...got.breakpoints], [], JSON.stringify(old));
    assert.strictEqual(got.draft, def.starter);
  }
  later.missionState.code = { [def.id]: { source: def.starter, breakpoints: [line, 2.5, 'y'] } };
  assert.deepStrictEqual([...later.missionCodeFor(def).breakpoints], [line]);
});

test('an emptied roster still restores seed, arena and mode before the examples come back', () => {
  reset();
  store.set('battlebots.roster.v1', JSON.stringify({ seed: '4242', arena: 'open', mode: '2v2', simple: false, entries: [] }));
  const app = fakeApp();
  app.select = () => {};
  app.restore();
  assert.strictEqual(doc.querySelector('#seed').value, '4242');
  assert.strictEqual(doc.querySelector('#arena-type').value, 'open');
  assert.strictEqual(app.mode, '2v2');
  assert.strictEqual(doc.querySelector('#mode-type').value, '2v2');
  assert.strictEqual(app.entries.length, BB.EXAMPLES.length, 'examples fill the empty roster');
  assert.deepStrictEqual(TEAMS(app), { A: 2, B: 2 }, 'and fill the restored teams');
});
function TEAMS(app) {
  const n = { A: 0, B: 0 };
  for (const e of app.entries) if (e.team) n[e.team]++;
  return n;
}

// ------------------------------------------------------------ file names

test('new robots save under their robot name; loaded files keep their file name', () => {
  reset();
  const app = fakeApp();
  const fresh = app.addEntry('newbot.asm', 'Wall Hugger 2!\nWAIT', { select: false });
  assert.strictEqual(app.saveName(fresh), 'wall_hugger_2.asm');
  fresh.draft = 'Zig-Zag\nWAIT';
  assert.strictEqual(app.saveName(fresh), 'zig-zag.asm', 'follows the name being typed');
  fresh.draft = '***\nWAIT';
  assert.strictEqual(app.saveName(fresh), 'robot.asm', 'never an empty file name');
  assert.strictEqual(App.fileNameFor('x'.repeat(200)), `${'x'.repeat(60)}.asm`);

  app.afterLoad = () => {};
  app.loadFiles([{ name: 'My Bot (final).asm', size: 20, type: 'text/plain', text: 'Renamed\nWAIT' }]);
  const loaded = app.entries[app.entries.length - 1];
  assert.strictEqual(loaded.keepName, true);
  assert.strictEqual(app.saveName(loaded), 'My Bot (final).asm', 'exactly as the user named it');

  app.persist();
  const saved = JSON.parse(store.get('battlebots.roster.v1')).entries;
  assert.deepStrictEqual(saved.map((e) => e.keepName), [false, true], 'remembered across visits');
});

test('saves from before keepName: loaded names are kept, the New robot default is not', () => {
  assert.strictEqual(App.savedKeepName({ filename: 'sentinel.asm' }), true);
  assert.strictEqual(App.savedKeepName({ filename: 'newbot.asm' }), false);
  assert.strictEqual(App.savedKeepName({ filename: 'robot.asm' }), false);
  assert.strictEqual(App.savedKeepName({ filename: { oops: 1 } }), false);
  assert.strictEqual(App.savedKeepName({ filename: 'mine.asm', keepName: false }), false, 'an explicit flag wins');
});

// ------------------------------------------------------------ page-level input

test('page drag and drop reacts to files only, so text can be dragged in the editor', () => {
  assert.strictEqual(App.dragHasFiles({ types: ['Files'] }), true);
  assert.strictEqual(App.dragHasFiles({ types: { 0: 'text/plain', 1: 'Files', length: 2 } }), true, 'DOMStringList-like');
  assert.strictEqual(App.dragHasFiles({ types: ['text/plain', 'text/html'] }), false);
  assert.strictEqual(App.dragHasFiles(null), false);
  const src = fs.readFileSync(path.join(__dirname, '../js/ui/app.js'), 'utf8');
  const dropHandler = /addEventListener\('drop', \(ev\) => \{([\s\S]*?)\n {6}\}\);/.exec(src)[1];
  assert.ok(dropHandler.indexOf('dragHasFiles') < dropHandler.indexOf('preventDefault'), 'checks for files before taking over the drop');
});

test('tab arrow keys wrap, and Home/End jump to the ends', () => {
  assert.strictEqual(App.tabKeyTarget('ArrowRight', 3, 4), 0);
  assert.strictEqual(App.tabKeyTarget('ArrowLeft', 0, 4), 3);
  assert.strictEqual(App.tabKeyTarget('ArrowRight', 1, 4), 2);
  assert.strictEqual(App.tabKeyTarget('Home', 2, 4), 0);
  assert.strictEqual(App.tabKeyTarget('End', 0, 4), 3);
  assert.strictEqual(App.tabKeyTarget('Enter', 0, 4), -1);
});

test('error and last-tick rows: Enter/Space go to the line, arrows move between rows', () => {
  const app = fakeApp();
  const rows = [];
  const list = { querySelectorAll: () => rows };
  for (const n of [2, 5, 9]) {
    const li = fakeEl({ dataset: { line: String(n) }, parentElement: list });
    li.closest = () => li;
    rows.push(li);
  }
  const space = key(' ', { target: rows[1] });
  app.onLineListKey(space);
  assert.strictEqual(app.editor.went, 5);
  assert.ok(space.prevented && space.stopped, 'Space does not also start the match');
  app.onLineListKey(key('Enter', { target: rows[2] }));
  assert.strictEqual(app.editor.went, 9);
  app.onLineListKey(key('ArrowDown', { target: rows[0] }));
  assert.strictEqual(doc.activeElement, rows[1]);
  app.onLineListKey(key('ArrowUp', { target: rows[0] }));
  assert.strictEqual(doc.activeElement, rows[1], 'stays put at the top');
  const outside = key(' ', { target: { closest: () => null } });
  app.onLineListKey(outside);
  assert.strictEqual(outside.prevented, false, 'keys elsewhere in the list are left alone');
});

test('the match result is announced from the arena in full screen', () => {
  reset();
  const app = fakeApp();
  app.world = new BB.World({ entries: [{ id: 1, name: 'Solo', program: asm('Solo\nWAIT').program }], arena: 'open' });
  app.world.over = true;
  app.world.winner = app.world.robots[0];
  app.arenaFull = true;
  app.updatePanels(true);
  assert.strictEqual(doc.querySelector('#fs-status').textContent, '🏆 Solo wins');
  app.world.over = false;
  app.running = true;
  app.updatePanels(true);
  assert.strictEqual(doc.querySelector('#fs-status').textContent, '', 'not every Running / Paused');
  app.world.over = true;
  app.arenaFull = false;
  app.updatePanels(true);
  assert.strictEqual(doc.querySelector('#fs-status').textContent, '', 'outside full screen the toolbar status speaks');
  const html = fs.readFileSync(path.join(__dirname, '../index.html'), 'utf8');
  const arena = /<div class="arena-wrap">([\s\S]*?)<div class="roster-bar">/.exec(html)[1];
  assert.match(arena, /id="fs-status"[^>]*role="status"[^>]*aria-live="polite"/, 'inside the arena, which stays reachable in full screen');
});

test('the splitter reports its range to assistive technology', () => {
  const src = fs.readFileSync(path.join(__dirname, '../js/ui/app.js'), 'utf8');
  for (const attr of ['aria-valuemin', 'aria-valuemax', 'aria-valuenow', 'aria-valuetext']) assert.ok(src.includes(`'${attr}'`), attr);
  assert.match(src, /Home: MIN, End: innerWidth - ARENA_MIN/);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
