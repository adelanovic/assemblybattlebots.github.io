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
/** Reads synchronously (or fails, for files marked fail), so loadFiles finishes before the test continues. */
class FakeFileReader {
  readAsText(f) { this.result = f.text; if (f.fail) this.onerror(); else this.onload(); }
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
  clearInterval() {},
  confirm: () => true,
  getComputedStyle: () => ({ lineHeight: '18px', paddingTop: '0', paddingLeft: '0' }),
};
scriptVm.createContext(context);
const load = (file, from, to) => {
  const src = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
  if (from) assert.ok(src.includes(from), `tests: ${file} no longer contains "${from}", update the loader`);
  scriptVm.runInContext(from ? src.replace(from, to) : src, context, { filename: file });
};
load('js/ui/editor.js', 'BB.CodeEditor = CodeEditor;', 'BB.CodeEditor = CodeEditor; BB.highlightLine = highlightLine;');
load('js/ui/app.js', 'BB.app = new App();', 'BB.App = App; BB.cleanSeed = cleanSeed;');
const { App, CodeEditor, cleanSeed, highlightLine } = uiBB;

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

test('two robots at breakpoints in the same tick are both reported', () => {
  reset();
  const { app, a, b } = breakpointApp();
  app.editor.setBreakpoints = () => {};
  a.breakpoints.add(2); // Ay's WAIT: stops on the first tick, like Bee's INC
  app.syncDebugger();
  assert.ok(app.world.robots.every((r) => Array.isArray(r.vm.trace)), 'robots that can stop record their tick');
  app.world.step();
  assert.strictEqual(app.checkBreakpoint(), true);
  assert.deepStrictEqual(app.selects, [], 'the robot already on screen is the one shown');
  assert.match(app.message, /Ay is about to run line 2\. Also stopped: Bee at line 3\./);
  assert.ok(app.world.robots.every((r) => !r.vm.breakHit));
  void b;
});

test('applying a blank line above a paused breakpoint resumes past it once', () => {
  reset();
  const { app, b } = breakpointApp();
  app.selectedId = b.id;
  app.syncDebugger();
  app.world.step();
  assert.strictEqual(app.checkBreakpoint(), true);
  const robot = app.robotFor(b.id);
  b.draft = 'Bee\nloop:\n\nINC R0\nJMP loop';
  app.moveBreakpoints(b, b.source, b.draft);
  app.applyDraft();
  assert.match(app.message, /kept going/);
  assert.strictEqual(app.robotFor(b.id), robot);
  assert.deepStrictEqual([robot.vm.resumeLine, [...b.breakpoints]], [4, [4]]);
  app.syncDebugger();
  app.world.step();
  assert.strictEqual(robot.vm.regs[0], 1, 'INC ran instead of stopping on it again');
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
test('the seed is a whole number from 1 up, in a save and in the box', () => {
  assert.deepStrictEqual(['7', '2.7', '0', '-5', '', 'abc', '99999999999'].map(cleanSeed), [7, 2, 1, 1, 1, 1, 0x7FFFFFFF]);
  reset();
  store.set('battlebots.roster.v1', JSON.stringify({ seed: '-5', entries: [] }));
  const app = fakeApp();
  app.select = () => {};
  app.restore();
  assert.strictEqual(doc.querySelector('#seed').value, '1', 'a damaged saved seed shows the seed in use');
});

test('upper-case 0X hex numbers are coloured as one number, like 0x', () => {
  for (const hex of ['0x1F', '0X1F', '-0X1f']) {
    assert.ok(highlightLine(`MOV R0, ${hex}`, 1).includes(`<span class="t-num">${hex}</span>`), hex);
  }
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

// ------------------------------------------------------------ review fixes: focus, file loading, Esc, health

test('Esc that closes the suggestion list still lets the next Tab leave the editor', () => {
  const ed = fakeEditor();
  openList(ed);
  const esc = key('Escape');
  ed.onKey(esc);
  assert.strictEqual(ed.completion, null, 'the list closes');
  assert.strictEqual(esc.prevented, true);
  const tab = key('Tab');
  ed.onKey(tab);
  assert.strictEqual(tab.prevented, false, 'Tab is left to the browser, which moves focus on');
  assert.strictEqual(ed.input.value, 'Bot\nMOV R0, 1\nWAIT', 'no spaces typed');

  // Shift+Tab after Esc: the Shift keydown on its own must not cancel the Esc.
  ed.onKey(key('Escape'));
  ed.onKey(key('Shift', { shiftKey: true }));
  const back = key('Tab', { shiftKey: true });
  ed.onKey(back);
  assert.strictEqual(back.prevented, false, 'Shift+Tab leaves backwards');

  // Any other key in between: Tab indents again, as before.
  ed.onKey(key('Escape'));
  ed.onKey(key('ArrowLeft'));
  let typed = null;
  ed.insertText = (t) => { typed = t; };
  const indent = key('Tab');
  ed.onKey(indent);
  assert.strictEqual(indent.prevented, true);
  assert.strictEqual(typed, '    ', 'Tab types an indent');
});

/** fakeApp with the real loading messages; select only records which robot was shown. */
function loadingApp() {
  reset();
  const app = fakeApp();
  app.selects = [];
  app.select = (id) => { app.selects.push(id); app.selectedId = id; };
  app.flash = (msg, ms) => { app.message = msg; app.flashMs = ms; };
  return app;
}
const file = (name, extra = {}) => ({ name, size: 20, type: 'text/plain', text: 'Bot\nWAIT', ...extra });
const HUGE = 200 * 1024;

test('loading a mix of files names every file that was left out, in the final message', () => {
  const app = loadingApp();
  app.loadFiles([file('big.asm', { size: HUGE }), file('good.asm'), file('photo.png', { type: 'image/png' }), file('locked.asm', { fail: true })]);
  assert.deepStrictEqual(app.entries.map((e) => e.filename), ['good.asm']);
  assert.deepStrictEqual(app.selects, [app.entries[0].id], 'the loaded robot is shown');
  assert.match(app.message, /^Loaded 1 file\./);
  assert.match(app.message, /big\.asm is too big to be a robot program \(over 100 KB\)\./, 'not replaced by "Loaded 1 file"');
  assert.match(app.message, /photo\.png is not a text file/);
  assert.match(app.message, /Could not read locked\.asm\./);
  assert.ok(app.flashMs > 3500, 'long enough to read the list');

  const fine = loadingApp();
  fine.loadFiles([file('a.asm'), file('b.asm')]);
  assert.strictEqual(fine.message, 'Loaded 2 files.');
});

test('loading only files that are all skipped or all unreadable says nothing was loaded', () => {
  const skipped = loadingApp();
  skipped.loadFiles([file('big.asm', { size: HUGE }), file('huge.txt', { size: HUGE }), file('song.mp3', { type: 'audio/mpeg' })]);
  assert.strictEqual(skipped.entries.length, 0);
  assert.deepStrictEqual(skipped.selects, [], 'the editor keeps what it showed');
  assert.strictEqual(skipped.message, 'No files were loaded. big.asm, huge.txt are too big to be a robot program (over 100 KB). song.mp3 is not a text file. Robot programs are .asm or .txt files.');

  const failed = loadingApp();
  failed.loadFiles([file('a.asm', { fail: true }), file('b.asm', { fail: true })]);
  assert.strictEqual(failed.entries.length, 0);
  assert.strictEqual(failed.message, 'No files were loaded. Could not read a.asm, b.asm.');

  const none = loadingApp();
  none.loadFiles([]);
  assert.strictEqual(none.message, undefined, 'an empty drop says nothing');
});

test('roster health bars use each robot\'s own full health, like the arena', () => {
  const C = BB.CONFIG;
  assert.strictEqual(App.healthPercent(null), 0);
  assert.strictEqual(App.healthPercent({ health: C.MAX_HEALTH / 2 }), 50, 'no maxHealth: the normal full health');
  assert.strictEqual(App.healthPercent({ health: 150, maxHealth: 300 }), 50, 'a tougher mission robot');
  assert.strictEqual(App.healthPercent({ health: 300, maxHealth: 300 }), 100, 'not 300% wide');
  assert.strictEqual(App.healthPercent({ health: -5, maxHealth: 300 }), 0);

  // Through the card update itself.
  reset();
  const app = fakeApp();
  const e = app.addEntry('a.asm', 'Ay\nWAIT', { select: false });
  const parts = { '.hp-fill': fakeEl(), '.card-status': fakeEl(), '.swatch': fakeEl() };
  const card = fakeEl({ dataset: { id: String(e.id) }, querySelector: (sel) => parts[sel] });
  app.robotFor = () => ({ alive: true, health: 150, maxHealth: 300, color: '#f00', vm: {}, stats: { shots: 0, hits: 0 } });
  const all = doc.querySelectorAll;
  doc.querySelectorAll = (sel) => (sel === '#roster .card' ? [card] : []);
  try { App.prototype.updateRosterLive.call(app); } finally { doc.querySelectorAll = all; }
  assert.strictEqual(parts['.hp-fill'].style.width, '50%');
});

/** fakeApp in mission 1, with the real mission bar. */
function missionApp() {
  reset();
  const app = fakeApp();
  app.renderMissionBar = App.prototype.renderMissionBar;
  // Like the real select: picking a roster robot leaves the mission.
  app.select = (id) => { if (app.mission && id !== BB.MISSION_ENTRY_ID) app.exitMission(); app.selectedId = id; };
  app.editor.focus = () => { doc.activeElement = 'editor'; };
  return app;
}

test('starting a mission by keyboard puts focus on its heading; a mouse start leaves focus alone', () => {
  const app = missionApp();
  const startButton = fakeEl();
  doc.activeElement = startButton;
  app.startMission(BB.MISSIONS[0].id, { focus: true });
  assert.strictEqual(doc.activeElement, doc.querySelector('#mb-head'), 'not the page body');
  assert.match(doc.querySelector('#mission-bar').innerHTML, /<h2 class="mb-head" id="mb-head" tabindex="-1">/);

  const mouse = missionApp();
  doc.activeElement = startButton;
  mouse.startMission(BB.MISSIONS[0].id);
  assert.strictEqual(doc.activeElement, startButton, 'mouse: focus not moved, so Space still means Start');
});

test('mission bar buttons by keyboard: next, start over and exit land focus somewhere sensible', () => {
  const app = missionApp();
  app.startMission(BB.MISSIONS[0].id);
  doc.activeElement = null;
  app.missionBarAction('next', { keyboard: true });
  assert.strictEqual(app.mission, BB.MISSIONS[1]);
  assert.strictEqual(doc.activeElement, doc.querySelector('#mb-head'));

  doc.activeElement = null;
  app.missionBarAction('restart', { keyboard: true });
  assert.strictEqual(doc.activeElement, doc.querySelector('#mb-head'));
  doc.activeElement = null;
  app.missionBarAction('restart', { keyboard: false });
  assert.strictEqual(doc.activeElement, null, 'a mouse click does not move focus');

  app.addEntry('a.asm', 'Ay\nWAIT', { select: false });
  app.missionBarAction('exit', { keyboard: true });
  assert.strictEqual(app.mission, null);
  assert.strictEqual(doc.activeElement, 'editor', 'back to the robot\'s code');

  const empty = missionApp();
  empty.startMission(BB.MISSIONS[0].id);
  empty.missionBarAction('exit', { keyboard: true });
  assert.strictEqual(doc.activeElement, doc.querySelector('#btn-new'), 'no robots: "+ New robot"');
});

test('showing the answer by keyboard focuses the answer, not the page', () => {
  const app = missionApp();
  const def = BB.MISSIONS[0];
  app.missionState.fails[def.id] = 4;
  app.startMission(def.id);
  assert.match(doc.querySelector('#mission-bar').innerHTML, /data-mb="answer"/);
  doc.activeElement = fakeEl({ dataset: { mb: 'answer' } });
  app.missionBarAction('answer', { keyboard: true });
  assert.match(doc.querySelector('#mission-bar').innerHTML, /<pre class="mb-answer" id="mb-answer" tabindex="-1">/);
  assert.strictEqual(doc.activeElement, doc.querySelector('#mb-answer'));
});

test('redrawing the mission bar keeps focus on its buttons, and leaves focus elsewhere alone', () => {
  const app = missionApp();
  app.startMission(BB.MISSIONS[0].id);
  const bar = doc.querySelector('#mission-bar');
  const twin = fakeEl();
  const old = fakeEl({ dataset: { mb: 'restart' } });
  bar.contains = (el) => el === old;
  bar.querySelector = (sel) => (sel === '[data-mb="restart"]' ? twin : null);
  doc.activeElement = old;
  app.renderMissionBar(); // e.g. an attempt just finished
  assert.strictEqual(doc.activeElement, twin, 'the redrawn Start over button');

  doc.activeElement = old;
  bar.querySelector = () => null; // its button is gone (the hint box closed, say)
  app.renderMissionBar();
  assert.strictEqual(doc.activeElement, doc.querySelector('#mb-head'));

  const typing = fakeEl();
  doc.activeElement = typing;
  app.renderMissionBar();
  assert.strictEqual(doc.activeElement, typing, 'focus in the editor is not stolen');
});

test('resetting mission progress by keyboard keeps focus on the Reset button or the mission', () => {
  const app = missionApp();
  app.resetMissionProgress({ focus: true });
  assert.strictEqual(doc.activeElement, doc.querySelector('#missions [data-reset-progress]'));
  app.startMission(BB.MISSIONS[0].id);
  doc.activeElement = null;
  app.resetMissionProgress({ focus: true });
  assert.strictEqual(doc.activeElement, doc.querySelector('#mb-head'));
});

test('autocomplete offers operands for ATAN2 (its name has a digit)', () => {
  const src = 'Bot\n.def RISE 5\nATAN2 R0, RI';
  const found = BB.assist.completions(src, src.length);
  assert.ok(found && found.items.some((i) => i.text === 'RISE'));
});

test('Simple view opens the CPU inspector when needed, unless it was closed by hand', () => {
  reset();
  const app = Object.create(App.prototype), panel = doc.querySelector('.inspector');
  app.openInspector();
  assert.strictEqual(panel.open, true);
  panel.open = false; app.inspectorShut = true;
  app.openInspector();
  assert.strictEqual(panel.open, false, 'closed by hand stays closed');
  app.inspectorShut = false; app.tour = {};
  app.openInspector();
  assert.strictEqual(panel.open, false, 'nor during a tournament');
});

test('inserted snippets rename labels that clash with a constant', () => {
  for (const dir of ['.def', '.const', '.equ']) {
    const program = 'Bot\n' + dir + ' Repeat 5\n';
    assert.deepStrictEqual(asm(program + BB.snippetFor('repeat', program)).errors, [], dir);
  }
});

test('hovering a memory operand shows that operand, not the first on the line', () => {
  reset();
  const app = fakeApp(), line = 'x: MOV [0], [R1+2]';
  const e = app.makeEntry('a.asm', 'Bot\n' + line + '\nHALT');
  app.entries.push(e);
  app.selectedId = e.id;
  e.runningSource = app.editor.value = e.source;
  app.world = new BB.World({ entries: [{ id: e.id, name: 'Bot', program: e.compiled.program }] });
  app.world.robots[0].vm.mem.set([11, 22, 33]);
  const hover = (word) => app.helpFor(word, { line: 2, index: line.indexOf(word), memory: true });
  assert.match(hover('[0]'), /\[0\] holds 11/);
  assert.match(hover('[R1+2]'), /\[2\] holds 33/);
});

test('mission code survives switching missions, and Start over works, when the browser cannot save', () => {
  const app = missionApp(), [one, two] = BB.MISSIONS, save = localStorage.setItem;
  const edited = one.starter.replace('SPEED 0', 'SPEED 5');
  localStorage.setItem = () => { throw new Error('QuotaExceededError'); };
  try {
    app.startMission(one.id);
    app.missionEntry.source = app.missionEntry.draft = edited;
    app.startMission(two.id);
    app.startMission(one.id);
    assert.strictEqual(app.missionEntry.draft, edited, 'edits kept');
    app.restartMissionCode();
    assert.strictEqual(app.missionEntry.draft, one.starter, 'Start over restores the starter');
  } finally { localStorage.setItem = save; }
});

/** An app with three robots, playing a tournament. finish(order) ends the round with those ids, best first. */
function tourApp(rounds = 2) {
  reset();
  const app = fakeApp();
  els['#arena-type'] = fakeEl({ value: 'open' });
  els['#seed'] = fakeEl({ value: '1' });
  delete app.resetMatch;
  Object.assign(app.renderer, { clearEffects() {} });
  app.updatePanels = () => {};
  app.select = function (id) { this.selectedId = id; };
  for (const n of ['A', 'B', 'C']) app.entries.push(app.makeEntry(n + '.asm', n + '\nWAIT'));
  app.startTournament([1, 2, 3], rounds);
  app.finish = (order) => {
    app.tourIntro = null; // the fight has begun
    for (const r of app.world.robots) { r.alive = false; r.diedTick = 100 - order.indexOf(r.entryId); }
    app.world.over = true;
    app.checkRoundResult();
    app.checkRoundResult(); // a second look never scores twice
  };
  return app;
}
const totals = (app) => app.tourStandings().map((s) => s.name + s.points).join(' ');

test('tournament: rounds are scored once, get new seeds, and end with a winner', () => {
  const app = tourApp(2);
  assert.strictEqual(app.world.robots.length, 3);
  app.finish([2, 1, 3]);
  assert.strictEqual(totals(app), 'B3 A2 C1');
  const world = app.world;
  app.resetByHand();
  assert.strictEqual(app.world, world, 'a scored round is not replayed');
  els['#seed'].value = 'old';
  app.toggleRun();
  assert.strictEqual(app.tour.round, 2);
  assert.notStrictEqual(app.world, world);
  assert.match(String(els['#seed'].value), /^\d+$/, 'new seed');
  assert.ok(!app.running, 'the robots hold still first');
  app.finish([2, 3, 1]);
  assert.strictEqual(totals(app), 'B6 A3 C3');
  assert.ok(app.tourFinished);
  app.toggleRun();
  assert.strictEqual(app.tour.round, 2, 'nothing after the last round');
});

test('tournament: only the robots tied for first play the tiebreak', () => {
  const app = tourApp(2);
  app.finish([1, 2, 3]); app.toggleRun(); app.finish([2, 1, 3]);
  assert.ok(!app.tourFinished);
  assert.match(app.tourRunLabel(), /tiebreak/);
  app.toggleRun();
  assert.deepStrictEqual(app.world.robots.map((r) => r.entryId), [1, 2]);
  app.finish([2, 1]);
  assert.strictEqual(totals(app), 'B8 A7 C2');
  assert.ok(app.tourFinished);
});

test('tournament: robots and code are locked until it ends', () => {
  const app = tourApp();
  const e = app.entries[0];
  app.selectedId = e.id;
  e.draft = 'A\nHALT';
  app.applyDraft(); app.removeEntry(e.id); app.duplicateEntry(e.id); app.loadFiles([{ name: 'x.asm', size: 9, type: '', text: 'X\nWAIT' }]); app.startMission(BB.MISSIONS[0].id);
  assert.strictEqual(e.source, 'A\nWAIT');
  assert.strictEqual(app.entries.length, 3);
  assert.strictEqual(app.mission, null);
  assert.match(app.message, /locked/);
  e.breakpoints.add(2);
  e.draft = e.source;
  app.syncDebugger();
  assert.strictEqual(app.world.robots[0].vm.breakLines, null, 'breakpoints never stop a round');
  app.endTournament();
  app.applyDraft();
  assert.ok(!app.tour && app.entries.every((x) => !x.places));
  app.duplicateEntry(e.id);
  assert.strictEqual(app.entries.length, 4, 'unlocked');
});

test('tournament: scores survive a reload, and a damaged save is dropped', () => {
  const app = tourApp(3);
  app.finish([3, 1, 2]);
  const saved = JSON.parse(store.get('battlebots.roster.v1'));
  const entries = saved.entries.map((e) => ({ places: App.cleanPlaces(e.places) }));
  assert.deepStrictEqual({ ...App.cleanTour(saved.tour, entries) }, { rounds: 3, round: 1, scored: true, auto: false });
  assert.deepStrictEqual(entries.map((e) => [...e.places]), [[2], [3], [1]]);
  for (const bad of [null, {}, { rounds: 'x', round: 1 }, { rounds: 3, round: 0 }]) assert.strictEqual(App.cleanTour(bad, entries), null);
  assert.strictEqual(App.cleanTour(saved.tour, entries.slice(0, 1)), null, 'needs two robots');
  assert.strictEqual(App.cleanPlaces('no'), null);
});

test('tournament setup: examples start unticked, and broken robots, copies and unapplied edits are pointed out', () => {
  reset();
  const app = fakeApp(), ex = BB.EXAMPLES[0].source;
  const add = (src, draft) => app.entries.push(app.makeEntry('r.asm', src, { draft }));
  add(ex); add(ex.replace('Sentinel', 'Totally Mine')); add('Mine\nWAIT'); add('Edited\nWAIT', 'Edited\nHALT'); add('Broken\nMOVE 5');
  const rows = app.tourSetupHtml().split('<li>').slice(1);
  const expected = [[/built-in example/, false], [/same code as Sentinel/, true], [/ready/, true], [/unapplied edits/, true], [/has errors/, false]];
  expected.forEach(([note, ticked], i) => {
    assert.match(rows[i], note);
    assert.strictEqual(/ checked/.test(rows[i]), ticked, 'row ' + i);
  });
  assert.match(rows[4], / disabled/);
});

test('tournament: Random is the default arena, and the scoreboard shows the round\'s seed', () => {
  const app = tourApp(3);
  assert.match(app.tourSetupHtml(), /<option value="random" selected>/);
  assert.strictEqual(app.tourSetupHtml().match(/<option value="\w+" selected>/g).length, 1);
  app.finish([1, 2, 3]);
  assert.ok(app.tourBoardHtml().includes('Open arena, seed ' + app.world.seed));
  assert.strictEqual(String(app.world.seed), els['#seed'].value);
});

/** Pass ms of frames, 100 ms at a time, as the main loop does. */
const wait = (app, ms) => { for (let t = 0; t < ms; t += 100) app.tickTournament(100); };
const closeDialogs = () => { els['#tournament'] = fakeEl({ hidden: true }); els['#shortcuts'] = fakeEl({ hidden: true }); };

test('tournament: Next round starts the fight by itself after a short hold, which Pause cancels', () => {
  const app = tourApp(3);
  closeDialogs();
  wait(app, 20000);
  assert.ok(!app.running, 'round 1 waits for Start');
  app.finish([1, 2, 3]);
  wait(app, 20000);
  assert.strictEqual(app.tour.round, 1, 'without auto, the scoreboard waits for a click');
  app.toggleRun();
  wait(app, 1500);
  assert.ok(!app.running, 'holding');
  wait(app, 1000);
  assert.ok(app.running, 'fighting');
  app.finish([1, 2, 3]);
  app.toggleRun();
  app.toggleRun(); // Pause during the hold
  wait(app, 20000);
  assert.ok(!app.running);
  assert.match(app.tourRunLabel(), /Start round 3/);
  app.toggleRun();
  assert.ok(app.running, 'Start still works');
});

test('tournament on automatic: counts down, can be paused, waits for dialogs, tiebreaks and the end', () => {
  const app = tourApp(3);
  closeDialogs();
  app.setTourAuto(true);
  app.finish([1, 2, 3]);
  assert.match(app.tourRunLabel(), /Next round \(10\)/);
  els['#tournament'].hidden = false;
  wait(app, 20000);
  assert.strictEqual(app.tour.round, 1, 'waits while a dialog is open');
  els['#tournament'].hidden = true;
  wait(app, 14000);
  assert.strictEqual(app.tour.round, 2);
  assert.ok(app.running);
  app.finish([2, 1, 3]);
  app.holdCountdown();
  wait(app, 20000);
  assert.strictEqual(app.tour.round, 2, 'paused');
  app.toggleRun();
  wait(app, 2100);
  app.finish([3, 1, 2]); // A 3+2+2, B 2+3+1, C 1+1+3
  assert.ok(app.tourFinished);
  wait(app, 20000);
  assert.strictEqual(app.tour.round, 3, 'stops at the end');

  const tied = tourApp(3);
  closeDialogs();
  tied.setTourAuto(true);
  tied.tour.round = 2; // two rounds played level, then a dead heat
  tied.nextRound();
  tied.finish([1, 2, 3]);
  tied.entries[0].places = [1]; tied.entries[1].places = [1];
  tied.startCountdown();
  wait(tied, 20000);
  assert.strictEqual(tied.tour.round, 3, 'a tiebreak waits for a click');
});

test('music: songs shuffle without early repeats, exist on disk, and a missing one is skipped', () => {
  for (let run = 0; run < 50; run++) {
    const app = fakeApp(), heard = Array.from({ length: 15 }, () => app.nextSong());
    for (let k = 0; k < 15; k += 5) assert.strictEqual(new Set(heard.slice(k, k + 5)).size, 5, 'each plays once per shuffle');
    heard.forEach((s, i) => assert.notStrictEqual(s, heard[i - 1], 'never twice in a row'));
  }
  const app = fakeApp();
  app.nextSong();
  for (const s of app.songs) assert.ok(fs.existsSync(path.join(__dirname, '..', s)), s);
  assert.strictEqual(app.songs.length, 6);
  const gone = app.songs[0];
  app.songs = app.songs.slice(1);
  for (let i = 0; i < 20; i++) assert.notStrictEqual(app.nextSong(), gone);
  app.songs = app.songs.slice(0, 1);
  assert.strictEqual(app.nextSong(), app.songs[0]);
  assert.strictEqual(app.nextSong(), app.songs[0], 'a single song just repeats');
});

test('music: a tournament saves Determined Pursuit for the last round only', () => {
  const FINAL = 'audio/determined-pursuit.mp3', app = fakeApp();
  app.tour = { rounds: 3, round: 1, scored: false };
  for (let i = 0; i < 40; i++) assert.notStrictEqual(app.nextSong(), FINAL, 'not before the final');
  app.tour.round = 3;
  assert.ok(app.wrongSong(), 'music switched back on in the final changes song');
  assert.strictEqual(app.nextSong(), FINAL);
  assert.strictEqual(app.nextSong(), FINAL, 'repeats if the round outlasts it');
  app.tour.round = 4;
  assert.ok(app.wrongSong(), 'a tiebreak moves on from it');
  for (let i = 0; i < 20; i++) assert.notStrictEqual(app.nextSong(), FINAL, 'not in a tiebreak');
  app.song = FINAL;
  app.tour = { rounds: 3, round: 1, scored: false };
  assert.ok(app.wrongSong(), 'a new tournament does not open with it');
  app.tour = null;
  assert.ok(!app.wrongSong());
  const ended = tourApp(2);
  ended.tour.round = 2;
  ended.nextSong();
  ended.endTournament();
  assert.ok(ended.wrongSong(), 'the match after a tournament moves on from it');
  assert.notStrictEqual(ended.nextSong(), FINAL);
  assert.ok(!ended.wrongSong());
  assert.ok(Array.from({ length: 5 }, () => app.nextSong()).includes(FINAL), 'normal matches play all five');
  app.tour = { rounds: 3, round: 3, scored: false };
  app.songs = app.songs.filter((s) => s !== FINAL);
  assert.notStrictEqual(app.nextSong(), FINAL, 'a missing file falls back to the others');
  assert.ok(!app.wrongSong());
});

test('pasting from the student guide drops its line numbers, in both ways a PDF copies them', () => {
  const strip = BB.assist.stripLineNumbers;
  const inFront = '1 Saver\r\n2 .def A 5\r\n3 main:\r\n4    MOV  R0, 3   ; my speed\r\n5 \r\n6    JMP  main\r\n';
  assert.strictEqual(strip(inFront), 'Saver\n.def A 5\nmain:\n   MOV  R0, 3   ; my speed\n\n   JMP  main\n');
  const alone = '1\nWanderer\n2\n.shape circle\n3\n4\nmain:\n5\n    WAIT\n6\n    JMP main';
  assert.strictEqual(strip(alone), 'Wanderer\n.shape circle\n\nmain:\n    WAIT\n    JMP main');
  assert.deepStrictEqual(asm(strip(alone)).errors, []);
  assert.strictEqual(strip('7    SPEED 5\n8    WAIT\n9    JMP main'), '   SPEED 5\n   WAIT\n   JMP main', 'part of a listing');
  assert.strictEqual(strip('1 A\n2 main:\n3 CALL d\n1 d:\n2 RET'), 'A\nmain:\nCALL d\nd:\nRET', 'a second listing');
  // Left exactly alone: real code, names with numbers, and prose.
  for (const s of ['3 Amigos\nmain:\n    WAIT', 'Bot\nMOV R0, 1\n', '', '5', '10\n20\n30', 'Bot\n1\n2\n3', '1 a\r\n2 b']) assert.strictEqual(strip(s), s);
  for (const ex of BB.EXAMPLES) assert.strictEqual(strip(ex.source), ex.source);
  assert.match(asm('Bot\n2 main:\nWAIT').errors[0].message, /looks like a line number/);
});

test('tournament: names and colors stay the same in a tiebreak, and a damaged save is ignored', () => {
  const app = tourApp(2);
  app.endTournament();
  for (const e of app.entries) { e.source = e.draft = 'Bot\nWAIT'; e.compiled = asm(e.source); }
  app.startTournament([1, 2, 3], 2);
  const look = () => app.tourStandings().map((s) => [s.entry.id, s.name, s.color].join()).sort().join(' ');
  const before = look();
  assert.match(before, /Bot,.*Bot \(2\).*Bot \(3\)/);
  app.finish([2, 3, 1]); app.toggleRun(); app.finish([3, 2, 1]); app.toggleRun(); // 2 and 3 tie
  assert.deepStrictEqual(app.world.robots.map((r) => r.name), ['Bot (2)', 'Bot (3)']);
  assert.strictEqual(look(), before);
  const { look: saved } = JSON.parse(store.get('battlebots.roster.v1')).entries[1];
  assert.deepStrictEqual({ ...App.cleanLook(saved) }, saved);
  for (const bad of [null, {}, { name: 'x', color: 'red;}<b>' }, { name: 5, color: '#ff5c5c' }]) assert.strictEqual(App.cleanLook(bad), null);
});

test('an example saved with older comments is still an example; a renamed or repainted one is not', () => {
  const app = fakeApp(), src = BB.EXAMPLES[0].source;
  const is = (s) => app.isExample(app.makeEntry('a.asm', s));
  assert.ok(is(src));
  assert.ok(is(src.replace(/projectile/g, 'missile')), 'reworded comments');
  assert.ok(!is(src.replace('Sentinel', 'Mine')));
  assert.ok(!is(src.replace('.color green', '.color pink')));
  assert.ok(!is(src.replace('SCAN 12', 'SCAN 14')));
  assert.ok(!is('Broken\nMOVE 5'));
});

test('the app says "projectile" throughout, like the student guide', () => {
  const root = path.join(__dirname, '..'), word = new RegExp('bul' + 'let', 'i');
  const walk = (d) => fs.readdirSync(path.join(root, d), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(d + '/' + e.name) : [d + '/' + e.name]));
  for (const f of ['index.html', 'README.md', ...walk('js'), ...walk('examples'), 'docs/LANGUAGE.md']) assert.ok(!word.test(fs.readFileSync(path.join(root, f), 'utf8')), f);
});

test('tournament: the final scoreboard offers a new tournament, which takes two presses', () => {
  const app = tourApp(2);
  app.finish([1, 2, 3]);
  app.playAgain(); app.playAgain();
  assert.strictEqual(app.tour.round, 1, 'not before the end');
  assert.ok(app.tour.scored);
  app.toggleRun(); app.finish([1, 2, 3]);
  assert.ok(app.tourFinished);
  app.arenaFull = true;
  assert.match(app.tourBoardHtml(), /data-tour="again">🏆 New tournament<[\s\S]*data-tour="leave"/);
  assert.ok(!app.tourBoardHtml().includes('data-tour="next"'));
  for (const press of ['toggleRun', 'stepOnce', 'resetByHand']) { app.message = ''; app[press](); assert.match(app.message, /Press New tournament/, press); }
  app.playAgain();
  assert.match(app.tourBoardHtml(), /Clear these scores and start over\?/);
  assert.strictEqual(totals(app), 'A6 B4 C2', 'one press changes nothing');
  let changed = 0;
  app.changeSong = () => { changed++; };
  app.nextSong(); // the final round's song
  app.playAgain();
  assert.strictEqual(changed, 1, 'round 1 gets another song');
  assert.deepStrictEqual([app.tour.round, app.tour.rounds, app.tour.scored, app.world.robots.length], [1, 2, false, 3]);
  assert.strictEqual(totals(app), 'A0 B0 C0');
  assert.ok(!app.askedAgain);
});

test('music: after every song failed to load, the next round or the button tries them all again', () => {
  const app = fakeApp();
  app.arenaFull = app.musicOn = true;
  let tries = 0;
  app.updateMusic = () => { tries++; };
  app.music = {};
  app.nextSong();
  for (let i = 0; i < 5; i++) app.songFailed();
  assert.strictEqual(app.music, null, 'gave up for now');
  assert.match(app.message, /couldn't load/);
  tries = 0;
  app.changeSong();
  assert.strictEqual(tries, 1, 'the next round tries again');
  assert.strictEqual(new Set(Array.from({ length: 5 }, () => app.nextSong())).size, 5, 'with every song');
});

test('tournament: the second half of a double-click on Next round does not pause it', () => {
  const app = tourApp(3);
  app.finish([1, 2, 3]);
  app.clickRun({ detail: 1 });
  app.clickRun({ detail: 2 });
  assert.ok(app.tourIntro != null, 'still about to start');
  app.clickRun({ detail: 1 });
  assert.ok(app.tourIntro == null, 'a separate click still pauses');
});

test('tournament: the winner gets its own scoreboard, with confetti only when it has just won', () => {
  const app = tourApp(2);
  app.finish([2, 1, 3]);
  assert.ok(!app.tourBoardHtml().includes('champion'), 'not after an ordinary round');
  assert.strictEqual(app.partyAt, null);
  app.toggleRun();
  app.entries[1].look.name = '<b>Bot</b>';
  app.finish([2, 1, 3]);
  const html = app.tourBoardHtml();
  assert.match(html, /Tournament champion[\s\S]*<h2>&lt;b&gt;Bot&lt;\/b&gt;<\/h2>[\s\S]*6 points · 2 rounds won/);
  assert.ok(html.includes('--c:' + app.entries[1].look.color));
  assert.ok(app.partyAt != null, 'confetti');
  app.playAgain(); app.playAgain();
  assert.strictEqual(app.partyAt, null, 'over once a new tournament starts');
});

test('music: the champion gets its own song, heard nowhere else', () => {
  const CHAMPION = 'audio/triumphant.mp3', app = tourApp(2);
  let changes = 0;
  app.changeSong = () => { changes++; };
  const never = (when) => { for (let i = 0; i < 15; i++) assert.notStrictEqual(app.nextSong(), CHAMPION, when); };
  never('round 1');
  app.finish([1, 2, 3]);
  assert.strictEqual(changes, 0, 'an ordinary round keeps its song');
  app.toggleRun(); never('last round');
  app.finish([2, 1, 3]); // level: a tiebreak
  never('tied');
  app.toggleRun(); never('tiebreak');
  changes = 0;
  app.finish([1, 2]);
  assert.strictEqual(changes, 1);
  assert.ok(app.wrongSong());
  assert.strictEqual(app.nextSong(), CHAMPION);
  assert.strictEqual(app.nextSong(), CHAMPION, 'repeats while the champion is on screen');
  assert.ok(!app.wrongSong());
  app.endTournament();
  assert.ok(app.wrongSong(), 'over with the tournament');
  never('normal match');
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
