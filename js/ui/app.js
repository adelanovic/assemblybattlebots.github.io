/*
 * app.js — Wires the UI to the simulation.
 *
 * State model:
 *   entries[]  the roster: one per robot file { id, filename, source, draft, compiled }
 *              `source` is the applied code, `draft` is what's in the editor.
 *   world      the current match, built from the valid entries on Reset.
 *
 * The main loop (requestAnimationFrame) advances the world by a number of
 * ticks that depends on the speed setting, then redraws. DOM panels are
 * refreshed at ~10 Hz to keep things cheap.
 */
(function (BB) {
  'use strict';

  const C = BB.CONFIG;
  const STORAGE_KEY = 'battlebots.roster.v1';
  const SPEEDS = [0.1, 0.25, 0.5, 0.75, 1, 2, 4, 8, 20, 60]; // multipliers of 60 ticks/second
  const DEFAULT_SPEED = SPEEDS.indexOf(1);
  const MAX_STEPS_PER_FRAME = 200;
  const MODES = {
    ffa: { label: 'Free-for-all', size: 0 },
    '2v2': { label: 'Teams 2v2', size: 2 },
    '3v3': { label: 'Teams 3v3', size: 3 },
  };
  const TEAMS = ['A', 'B'];

  const MISSION_KEY = 'battlebots.missions.v1';
  const WELCOME_KEY = 'battlebots.welcomed';
  const MAX_FILE_BYTES = 100 * 1024;
  const FONT_KEY = 'battlebots.fontsize';
  const FONT_SIZES = [11, 13, 15, 17, 20, 24]; // code text sizes, px
  // Full screen soundtrack, played in random order. All CC0 from OpenGameArt, credited in the README.
  const SONGS = ['futilitybelt', 'battle-theme-a', 'the-rush', 'chiptune-level-1', 'determined-pursuit'].map((name) => `audio/${name}.mp3`);
  const MUSIC_VOLUME = 0.3; // 0 to 1: under the voices in the room, and the computer's own volume can raise it
  const FINAL_SONG = 'audio/determined-pursuit.mp3'; // a tournament saves this one for its last round
  const CHAMPION_SONG = 'audio/triumphant.mp3';     // only for the tournament winner
  const ALL_SONGS = [...SONGS, CHAMPION_SONG];
  const MUSIC_KEY = 'battlebots.music';
  const LAYOUT_KEY = 'battlebots.layout.v1';
  const TOUR_ROUNDS = [3, 5, 10, 15, 20]; // choices for a tournament's length
  const TOUR_DEFAULT = 10;
  const TOUR_OVER = 'The tournament is over. Press New tournament on the scoreboard to play again.';
  const TOUR_INTRO = 2000;  // ms the robots hold still at the start of a round, so the crowd can find theirs
  const TOUR_WAIT = 11200;  // ms the scoreboard stays up when rounds play automatically (it takes 1.2 s to appear)
  const TOUR_ARENA = 'random'; // a new map every round, so no robot is built around one map
  const randomSeed = () => 1 + Math.floor(Math.random() * 99999);
  const ordinal = (n) => `${n}${n % 100 > 10 && n % 100 < 14 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] || 'th'}`;

  /** Registers (sorted) and sensors (in order of first use) a program refers to. */
  function usedByProgram(program) {
    const regs = new Set(), sensors = [];
    for (const ins of program) {
      for (const a of ins.args) if ((a.k === 'reg' || a.k === 'mem') && a.r >= 0) regs.add(a.r);
      if (ins.op === 'GET') {
        const name = BB.ISA.SENSORS[ins.args[1].v].name;
        if (!sensors.includes(name)) sensors.push(name);
      }
    }
    return { regs: [...regs].sort((x, y) => x - y), sensors };
  }

  /**
   * Memory slots worth showing in the CPU inspector: those the program names
   * ([0], [BASE+2]) and any holding a value. At most `max`; returns { slots, more }.
   */
  function memorySlots(vm, max = 12, namedOnly = false) {
    const named = new Set();
    for (const ins of vm.program) for (const a of ins.args) if (a.k === 'mem' && a.r < 0) named.add(a.off);
    // namedOnly (while running): a fixed set, so the row can't grow and shrink as values change.
    if (!namedOnly) for (let i = 0; i < vm.mem.length; i++) if (vm.mem[i] !== 0) named.add(i);
    const all = [...named].sort((x, y) => x - y);
    return { slots: all.slice(0, max), more: Math.max(0, all.length - max) };
  }

  /**
   * Where 1-based `lines` of `before` end up in `after`. Text is compared from
   * both ends: lines above the edited block keep their number, lines below it
   * shift by the change in length, and a line inside the edited block keeps its
   * number while the new block still reaches it (typing on a line keeps its mark).
   */
  function shiftLines(before, after, lines) {
    const a = before.split('\n'), b = after.split('\n');
    let top = 0;
    while (top < a.length && top < b.length && a[top] === b[top]) top++;
    let bottom = 0;
    while (bottom < a.length - top && bottom < b.length - top && a[a.length - 1 - bottom] === b[b.length - 1 - bottom]) bottom++;
    const out = [];
    for (const n of lines) {
      if (n - 1 < top) out.push(n);
      else if (n - 1 >= a.length - bottom) out.push(n + b.length - a.length);
      else if (n - 1 < b.length - bottom) out.push(n);
    }
    return out;
  }

  /** True if two assembled programs run the same instructions (line numbers aside). */
  function sameInstructions(a, b) {
    return a.length === b.length &&
      a.every((ins, i) => ins.op === b[i].op && JSON.stringify(ins.args) === JSON.stringify(b[i].args));
  }

  /** A match seed from the Seed box or a save: a whole number from 1 up; anything else is 1. */
  function cleanSeed(value) {
    const n = parseInt(value, 10);
    return n >= 1 ? Math.min(n, 0x7FFFFFFF) : 1;
  }

  /** Only integer line numbers survive from a save (older saves, or damaged ones). */
  const cleanLines = (lines) => (Array.isArray(lines) ? lines.filter(Number.isInteger) : []);

  /** A file name made from a robot's name: "Wall Hugger!" -> "wall_hugger.asm". */
  function fileNameFor(robotName) {
    const base = String(robotName || '').replace(/[^\w-]+/g, '_').replace(/^[_-]+|[_-]+$/g, '').toLowerCase().slice(0, 60);
    return `${base || 'robot'}.asm`;
  }

  /** True if a drag carries files (not text or a link being dragged into the editor). */
  function dragHasFiles(dt) {
    return !!dt && !!dt.types && Array.prototype.indexOf.call(dt.types, 'Files') >= 0;
  }

  /** Width of a roster card's health bar, 0..100. Like the arena's bars: missions give some robots more health. */
  function healthPercent(r) {
    if (!r) return 0;
    const pct = (r.health / (r.maxHealth || C.MAX_HEALTH)) * 100;
    return Math.max(0, Math.min(100, pct));
  }

  /** Tab list keys: the tab index that ←/→/Home/End moves to from `i` of `n`, or -1 for other keys. */
  function tabKeyTarget(key, i, n) {
    if (key === 'ArrowRight') return (i + 1) % n;
    if (key === 'ArrowLeft') return (i - 1 + n) % n;
    if (key === 'Home') return 0;
    if (key === 'End') return n - 1;
    return -1;
  }

  /** "?" opens the shortcuts list. Some keyboards report Shift+/ as "/" with Shift held. */
  const isHelpKey = (ev) => ev.key === '?' || (ev.key === '/' && ev.shiftKey && !ev.ctrlKey && !ev.metaKey);

  const $ = (sel) => document.querySelector(sel);

  /**
   * A selector for the control `el` that still matches after its panel is rebuilt
   * (mission bar and mission list buttons), or null when there is no stable twin.
   */
  function focusTwin(el) {
    const d = el.dataset || {};
    if (d.mb) return `[data-mb="${d.mb}"]`;
    if (d.mission) return `[data-mission="${d.mission}"]`;
    if (el.hasAttribute && el.hasAttribute('data-reset-progress')) return '[data-reset-progress]';
    if (el.id) return `#${el.id}`;
    if (el.tagName === 'SUMMARY') return 'summary';
    return null;
  }

  /**
   * Replace box's HTML. If focus was inside it, put focus on the same control afterwards
   * (or on `fallback`), so a rebuild never drops it to the page. Focus elsewhere is left alone.
   */
  function rebuildKeepingFocus(box, html, fallback) {
    const active = document.activeElement;
    const inside = !!active && active !== box && typeof box.contains === 'function' && box.contains(active);
    const twin = inside ? focusTwin(active) : null;
    box.innerHTML = html;
    if (!inside) return;
    let target = twin && typeof box.querySelector === 'function' ? box.querySelector(twin) : null;
    if (!target || target.disabled || target.hidden) target = fallback ? $(fallback) : null;
    if (target && !target.hidden) target.focus();
  }
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

  /**
   * A dropdown that does something when an option is chosen ("+ Add example…").
   * Chrome fires `change` for every arrow key on a closed dropdown, so keyboard
   * users would add a robot per keypress: arrows only browse, Enter does it.
   */
  function actionSelect(sel, run) {
    let browsing = false;
    sel.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') {
        if (sel.value) { ev.preventDefault(); browsing = false; run(); }
      } else if (ev.key === ' ' || ev.key === 'F4' || ev.altKey) {
        browsing = false; // opens the list: choosing from it counts
      } else if (ev.key !== 'Tab') {
        browsing = true;
      }
    });
    sel.addEventListener('pointerdown', () => { browsing = false; });
    sel.addEventListener('change', () => { if (!browsing) run(); });
    sel.addEventListener('blur', () => { if (browsing) { browsing = false; sel.value = ''; } });
  }

  /** What to say after inserting pattern `title`, as [text, how long to show it]. `note` is from planInsert. */
  function insertMessage(title, note) {
    const undo = 'Press Ctrl+Z to take it out';
    switch (note && note.kind) {
      case 'above': return [`Inserted "${title}" just above "${note.line}": below that line it would never run.`, 7000];
      case 'below': return [`Inserted "${title}" just below "${note.line}": that jump needs the CMP before it, so they stay together.`, 7000];
      case 'function': return [`Inserted a CALL at your cursor. The function itself is at the end of your program: write its code there.`, 7000];
      case 'once': return [`Heads up: "${title}" is outside your loop here, so it runs only once. ${undo}, click inside your loop, and insert it again.`, 8000];
      case 'dead': return [`Heads up: this landed right after "${note.line}", so it will never run. ${undo}, click where it should go (inside your loop), and insert it again.`, 8000];
      case 'split': return [`Heads up: this landed between a CMP and the jump that uses it, so that jump will go wrong. ${undo}, click above the CMP, and insert it again.`, 8000];
      case 'loop': return [note.second
        ? `Heads up: your program already has a main loop, and a robot can only stay in one. ${undo}, and put new code inside the loop you have.`
        : `Heads up: the robot stays in this loop, so the code below it never runs. Move that code inside the loop, above its WAIT.`, 9000];
      default: return [`Inserted "${title}". Read its comments, then change it to suit your robot.`, undefined];
    }
  }

  class App {
    static SPEEDS = SPEEDS; // for the tests
    static fileNameFor = fileNameFor;
    static dragHasFiles = dragHasFiles;
    static tabKeyTarget = tabKeyTarget;
    static healthPercent = healthPercent;

    /**
     * One robot from the saved roster, checked field by field, since a save can be
     * damaged or from an older version. null when there's no code to restore.
     */
    static cleanSavedEntry(e) {
      if (!e || typeof e.source !== 'string') return null;
      return {
        filename: typeof e.filename === 'string' && e.filename ? e.filename : 'robot.asm', // never "[object Object]"
        source: e.source,
        draft: typeof e.draft === 'string' ? e.draft : undefined,
        team: TEAMS.includes(e.team) ? e.team : null,
        breakpoints: cleanLines(e.breakpoints),
      };
    }

    /**
     * Whether 💾 Save keeps a saved robot's file name (see makeEntry). Older saves don't
     * say: a name other than the "+ New robot" default (or the repair default) came from a loaded file.
     */
    static savedKeepName(e) {
      if (e && typeof e.keepName === 'boolean') return e.keepName;
      return !!e && typeof e.filename === 'string' && !!e.filename && !/^(newbot|robot)\.asm$/i.test(e.filename);
    }

    constructor() {
      this.entries = [];
      this.nextId = 1;
      this.world = null;
      this.running = false;
      this.speedIndex = DEFAULT_SPEED;
      this.acc = 0;
      this.lastFrameTime = null;
      this.selectedId = null;
      this.mode = 'ffa';
      this.lastPanelUpdate = 0;
      this.lastDrawTime = 0;     // paused frames are drawn less often (see frameBody)
      this.smoothUntil = 0;      // ...except just after a match stops
      this.renderedLogKey = null;
      this.inspectorShut = false; // the CPU inspector was closed by hand
      this.showCounts = false;  // editor shows how often each line ran
      this.simple = true;       // Simple view: plain-language help, smaller inspector
      this.calmChoice = null;   // Calm effects ticked or unticked by hand; null follows Simple view (applyCalm)
      this.mission = null;      // the mission being played (from BB.MISSIONS), or null
      this.missionEntry = null; // its code, shaped like a roster entry but not in the roster
      this.missionState = { done: [], code: {}, fails: {} };
      // The tournament being played, or null: { rounds, round (from 1), scored, auto }. A round past `rounds`
      // is a tiebreak. Each player's results are in its roster entry: places[i] is where it came in round i + 1.
      this.tour = null;
      this.tourIntro = null;    // ms until the round on screen starts by itself, or null
      this.tourWait = null;     // ms until the next round is set up by itself (tour.auto), or null. Neither is saved.

      this.renderer = new BB.Renderer($('#arena'));
      this.fitArena();
      this.editor = new BB.CodeEditor($('#editor'));
      this.editor.setHelp((word, at) => this.helpFor(word, at));
      this.editor.onHelpLink((ref) => this.openReference(ref));

      this.bindControls();
      this.restore();
      this.buildReference(); // after restore: it depends on the saved Simple view setting
      this.renderMissions();
      this.resetMatch();
      let seen = false;
      try { seen = !!localStorage.getItem(WELCOME_KEY); } catch (_) { seen = true; } // no storage: don't nag every visit
      $('#welcome').hidden = seen;
      if (!seen) $('#welcome-mission').focus(); // Enter starts the first mission
      requestAnimationFrame((timestamp) => this.frame(timestamp));
    }

    // ------------------------------------------------------------ roster

    compile(source) { return BB.assemble(source); }

    /**
     * True for a built-in example nobody has changed. Comments don't count: a browser may have
     * saved an example whose comments have since been reworded.
     */
    isExample(e) {
      return BB.EXAMPLES.some((ex) => {
        if (ex.source === e.source) return true;
        const c = this.compile(ex.source);
        return c.name === e.compiled.name && sameInstructions(c.program, e.compiled.program)
          && JSON.stringify(c.appearance) === JSON.stringify(e.compiled.appearance);
      });
    }

    /** A roster-shaped entry, not yet added anywhere. */
    makeEntry(filename, source, { draft, breakpoints, keepName = false, id = this.nextId++ } = {}) {
      // The editor's textarea reports LF line endings, so CRLF files would never
      // match it (no exec marker, false "Apply changes").
      const lf = (s) => String(s).replace(/\r\n?/g, '\n');
      source = lf(source);
      draft = draft == null ? undefined : lf(draft);
      // keepName: the file name was chosen by the user (a loaded file), so 💾 Save keeps it.
      // Otherwise Save names the file after the robot, so "+ New robot" doesn't save as newbot.asm.
      const entry = { id, filename, source, draft: draft ?? source, compiled: this.compile(source), team: null, keepName: !!keepName };
      // Source lines to pause before; saved with the roster.
      entry.breakpoints = new Set(cleanLines(breakpoints));
      return entry;
    }

    addEntry(filename, source, { select = true, draft, team, breakpoints, keepName } = {}) {
      const entry = this.makeEntry(filename, source, { draft, breakpoints, keepName });
      this.entries.push(entry);
      entry.team = team !== undefined ? team : this.openSlot();
      if (select) this.select(entry.id);
      return entry;
    }

    entry(id) {
      if (this.missionEntry && id === this.missionEntry.id) return this.missionEntry;
      return this.entries.find((e) => e.id === id);
    }
    get selected() { return this.entry(this.selectedId); }

    robotFor(entryId) {
      return this.world ? this.world.robots.find((r) => r.entryId === entryId) : null;
    }

    select(id) {
      // Picking a roster robot leaves the mission and brings the roster back to the arena.
      const leaving = this.mission && id !== BB.MISSION_ENTRY_ID;
      if (leaving) this.exitMission();
      this.selectedId = id;
      const e = this.selected;
      this.editor.value = e ? e.draft : '';
      this.editor.setBreakpoints(e ? e.breakpoints : []);
      $('#editor-pane').classList.toggle('empty', !e);
      this.showTab('editor');
      this.checkDraft();
      this.renderRoster();
      this.updateDebug();
      if (leaving) this.resetMatch();
    }

    duplicateEntry(id) {
      const e = this.entry(id);
      if (!e || this.tourLocked()) return;
      const copy = this.addEntry(e.filename, e.source, { select: false, draft: e.draft, breakpoints: [...e.breakpoints], keepName: e.keepName });
      // keep the copy next to the original
      this.entries.splice(this.entries.indexOf(copy), 1);
      this.entries.splice(this.entries.indexOf(e) + 1, 0, copy);
      this.rosterChanged();
    }

    /**
     * After a change to the roster or the match settings: save, and start a new match with it.
     * During a mission the roster sits out and the mission has its own arena and seed, so the
     * attempt in progress carries on; the change applies once the mission is left.
     */
    rosterChanged() {
      this.persist();
      if (this.mission) this.renderRoster();
      else this.resetMatch();
    }

    /** Seed, arena and mode don't apply to missions and are fixed in a tournament: grey them out then. */
    updateMatchSettings() {
      const off = !!this.mission || !!this.tour;
      for (const sel of ['#seed', '#btn-dice', '#arena-type', '#mode-type']) {
        const el = $(sel);
        if (!el || el.disabled === off) continue;
        el.disabled = off;
        if (off) el.setAttribute('title', this.tour ? 'Locked during a tournament.' : 'Missions pick their own arena. Exit the mission to change this.');
        else if (sel === '#btn-dice') el.setAttribute('title', 'Random seed');
        else el.removeAttribute('title');
      }
    }

    // ------------------------------------------------------------ teams

    get teamSize() { return MODES[this.mode].size; }

    /** Team for a newly added robot: the first team with a free slot, else the bench. */
    openSlot() {
      if (!this.teamSize) return null;
      for (const t of TEAMS) {
        if (this.entries.filter((e) => e.team === t).length < this.teamSize) return t;
      }
      return null;
    }

    setTeam(id, team) {
      const e = this.entry(id);
      if (!e || e.team === team) return;
      e.team = team;
      this.rosterChanged();
    }

    /** Fill both teams from the roster in order, keeping valid picks when they already fit. */
    autoAssignTeams() {
      const n = this.teamSize;
      if (!n) return;
      const valid = this.entries.filter((e) => !e.compiled.errors.length);
      const fits = TEAMS.every((t) => valid.filter((e) => e.team === t).length === n);
      if (fits) return;
      for (const e of this.entries) e.team = null;
      valid.slice(0, 2 * n).forEach((e, i) => { e.team = i < n ? 'A' : 'B'; });
    }

    /** Human-readable reason the team match can't start, or null. */
    teamProblem() {
      const n = this.teamSize;
      if (!n || this.mission) return null;
      const count = (t) => this.entries.filter((e) => e.team === t && !e.compiled.errors.length).length;
      const [a, b] = TEAMS.map(count);
      if (a === n && b === n) return null;
      return `${MODES[this.mode].label} needs ${n} working robots on each team (A has ${a}, B has ${b}). ` +
        'Use the A / B / Bench buttons on the robot cards, or ⧉ to duplicate a robot.';
    }

    setMode(mode) {
      this.mode = MODES[mode] ? mode : 'ffa';
      $('#mode-type').value = this.mode;
      this.autoAssignTeams();
      this.rosterChanged();
    }

    removeEntry(id) {
      const e = this.entry(id);
      if (!e || this.tourLocked()) return;
      if (!confirm(`Remove "${e.compiled.name}" from the roster? Save it first if you want to keep the code.`)) return;
      this.entries = this.entries.filter((x) => x.id !== id);
      if (this.selectedId === id) this.select(this.entries.length ? this.entries[0].id : null);
      this.rosterChanged();
    }

    // ------------------------------------------------------------ match

    resetMatch() {
      this.running = false;
      this.acc = 0;
      this.lastFrameTime = null;
      this.missionReported = false;
      this.tourIntro = this.tourWait = null;
      this.partyAt = null; // when the winner's confetti starts
      if (this.mission) { this.resetMission(); return; }
      const seed = cleanSeed($('#seed').value);
      const valid = this.entries.filter((e) => !e.compiled.errors.length);
      const playing = this.tour ? this.tourPlayers() : this.teamSize ? valid.filter((e) => e.team) : valid;
      for (const e of this.entries) e.runningSource = playing.includes(e) ? e.source : null;
      this.world = new BB.World({
        entries: playing.map((e) => ({
          id: e.id, name: e.compiled.name, program: e.compiled.program,
          appearance: e.compiled.appearance,
          team: this.teamSize ? TEAMS.indexOf(e.team) : undefined,
          // Unedited example robots let students' .color choices go first.
          yieldsColor: this.isExample(e),
        })),
        seed,
        arena: $('#arena-type').value,
      });
      if (this.tour) this.keepLooks();
      this.renderer.clearEffects();
      const skipped = this.entries.length - valid.length;
      if (skipped) this.world.addLog(`${skipped} robot(s) skipped because of syntax errors.`, 'fault');
      const problem = this.teamProblem();
      if (problem) this.world.addLog(problem, 'fault');
      this.renderRoster();
      this.updatePanels(true);
    }

    /** Mission arena: only the mission's code and its dummies; roster robots sit out. */
    resetMission() {
      const e = this.missionEntry;
      const ok = !e.compiled.errors.length;
      for (const x of this.entries) x.runningSource = null;
      e.runningSource = ok ? e.source : null;
      // A fresh seed per attempt, so missions like "Mission control" can't be solved by memorising numbers.
      this.world = ok ? BB.buildMission(this.mission, e.compiled, 1 + Math.floor(Math.random() * 1e6)) : new BB.World({ entries: [] });
      if (!ok) {
        this.world.log = [];
        this.world.addLog('Fix the errors in your code (listed under the editor), then press ▶ Start.', 'fault');
      }
      this.renderer.clearEffects();
      this.renderRoster();
      this.updatePanels(true);
    }

    /** Why the arena has no robots, worded as what to do next. */
    emptyArenaReason() {
      if (this.mission || this.entries.some((e) => e.compiled.errors.length)) {
        return 'Fix the syntax errors in your code first (they are listed under the editor), then press ▶ Start.';
      }
      return 'Add at least one robot first.';
    }

    /** Once per mission run: record a pass, tell the player, update the mission panels. */
    checkMissionResult() {
      const m = this.world.mission;
      if (!m || !m.result || this.missionReported) return;
      this.missionReported = true;
      this.running = false;
      if (m.result.ok && !this.missionState.done.includes(m.def.id)) this.missionState.done.push(m.def.id);
      // Failed attempts unlock more help in the mission bar (a bigger hint, then a working answer).
      if (!m.result.ok) this.missionState.fails[m.def.id] = (this.missionState.fails[m.def.id] || 0) + 1;
      this.persist();
      this.flash(m.result.ok ? `Mission complete! ${m.result.text}` : m.result.text);
      this.renderMissionBar();
      this.renderMissions();
    }

    /**
     * Start and Step use the code that is in the editor, so a changed program
     * never runs its old version by surprise. Returns false (with a message)
     * when the editor's code has syntax errors, so nothing runs.
     */
    applyPendingEdits() {
      if (this.tour) return true; // the code each robot entered with plays every round
      const e = this.selected;
      if (!e || e.draft === e.source) return true;
      if (this.compile(e.draft).errors.length) {
        this.checkDraft();
        this.setArenaFull(false); // the errors and the editor are on the normal page
        this.flash('Your code has errors (listed under the editor). Fix them, or press Undo changes, then try again.');
        return false;
      }
      this.applyDraft();
      return true;
    }

    toggleRun() {
      if (this.tourIntro != null) { this.tourIntro = null; this.updatePanels(true); return; } // Pause during the hold: wait for Start
      if (this.tour && this.tour.scored) { this.nextRound(); return; }
      if (!this.running && !this.applyPendingEdits()) return;
      if (this.world.over) this.resetMatch();
      if (!this.world.robots.length) {
        this.flash(this.emptyArenaReason());
        return;
      }
      const problem = !this.running && this.teamProblem();
      if (problem) { this.flash(problem); return; }
      this.running = !this.running;
      if (!this.running) this.openInspector();
      this.lastFrameTime = null;
      this.updatePanels(true);
    }

    /** A click on Start / Next round. The second half of a double-click on Next round doesn't pause the new round. */
    clickRun(ev) {
      if (ev && ev.detail > 1 && this.tourIntro != null) return;
      this.toggleRun();
    }

    stepOnce() {
      if (this.tour && this.tour.scored) { this.flash(this.tourFinished ? TOUR_OVER : 'This round is over. Press Next round.'); return; }
      this.tourIntro = null;
      if (!this.applyPendingEdits()) return;
      if (this.world.over) {
        this.flash(this.mission ? 'This attempt is over. Press ▶ Try again, or R to reset and then Step.'
          : 'The match is over. Press ▶ Rematch, or R to reset and then Step.');
        return;
      }
      if (!this.world.robots.length) { this.flash(this.emptyArenaReason()); return; }
      const problem = this.teamProblem();
      if (problem) { this.flash(problem); return; }
      this.running = false;
      this.syncDebugger();
      this.world.step();
      this.checkBreakpoint();
      this.checkMissionResult();
      this.checkRoundResult();
      this.openInspector();
      this.updatePanels(true);
    }

    /**
     * Before ticks: hand each robot's CPU its entry's breakpoints (if it runs
     * that entry's applied code), and record a trace for the selected robot and
     * any robot that can stop at a breakpoint.
     */
    syncDebugger() {
      for (const r of this.world.robots) {
        const e = this.entry(r.entryId);
        // Breakpoints follow the draft as it is edited, so they only apply while it matches the running code.
        // Full screen is the competition view: nobody sees the code there, so the match never stops for them.
        // Nor in a tournament, where stopping (which costs the robot the rest of its tick) would change the result.
        r.vm.breakLines = !this.arenaFull && !this.tour && e && e.breakpoints.size > 0 && e.runningSource === e.source && e.draft === e.source ? e.breakpoints : null;
        // A robot that can stop at a breakpoint records too: stopping shows its code, and its last tick with it.
        if (r.entryId !== this.selectedId && !r.vm.breakLines) r.vm.trace = null;
        else if (!r.vm.trace) r.vm.trace = [];
      }
    }

    /** After a tick: if robots stopped at breakpoints, pause and show one's code, naming the others. */
    checkBreakpoint() {
      const hits = this.world.robots.filter((x) => x.vm.breakHit);
      if (!hits.length) return false;
      for (const x of this.world.robots) x.vm.breakHit = 0;
      this.running = false;
      // The robot already on screen comes first, so its code stays put.
      const r = hits.find((x) => x.entryId === this.selectedId) || hits[0];
      const others = hits.filter((x) => x !== r);
      const also = others.length ? ` Also stopped: ${others.map((x) => `${x.name} at line ${x.vm.resumeLine}`).join(', ')}.` : '';
      if (this.selectedId !== r.entryId) {
        // Someone typing in the editor keeps their code (and their caret): the match only pauses.
        if (this.editor.hasFocus && this.editor.hasFocus()) {
          this.flash(`Paused: ${r.name} reached a breakpoint at line ${r.vm.resumeLine}.${also} Click its card to see its code.`, 6000);
          return true;
        }
        this.select(r.entryId);
      }
      this.openInspector();
      this.flash(`Breakpoint: ${r.name} is about to run line ${r.vm.resumeLine}.${also}`, others.length ? 6000 : undefined);
      return true;
    }

    /** Keep `e`'s breakpoints on the same code when its text changes from `before` to `after`. */
    moveBreakpoints(e, before, after) {
      if (!e.breakpoints.size || before === after) return;
      const moved = shiftLines(before, after, [...e.breakpoints]);
      e.breakpoints.clear();
      for (const n of moved) e.breakpoints.add(n);
      if (e === this.selected) this.editor.setBreakpoints(e.breakpoints);
    }

    /**
     * Simple view starts with the CPU inspector closed, leaving room for the code. It opens when there
     * is something to read: a pause, a Step or a crash. Closed by hand, it stays closed.
     */
    openInspector() {
      if (!this.inspectorShut && !this.tour) $('.inspector').open = true;
    }

    /** Put a ready-made pattern in the editor at the cursor (see planInsert), and say where it went if that needs saying. */
    insertSnippet(s) {
      const e = this.selected, before = this.editor.value;
      const plan = BB.planInsert(before, this.editor.input.selectionStart, s.id);
      // A pattern in two places is one edit, so breakpoints between them are moved here, one place at a time.
      const marks = plan.between === null ? null
        : shiftLines(plan.between, plan.text, shiftLines(before, plan.between, [...e.breakpoints]));
      this.editor.edit(plan.text);
      if (marks) {
        e.breakpoints = new Set(marks);
        this.editor.setBreakpoints(e.breakpoints);
      }
      // The cursor waits on a fresh, indented line where the student's own code goes (typing or the next Insert).
      this.editor.select(plan.cursor);
      const [text, ms] = insertMessage(s.title, plan.note);
      this.flash(text, ms);
    }

    toggleBreakpoint(line) {
      const e = this.selected;
      if (!e) return;
      if (e.breakpoints.has(line)) e.breakpoints.delete(line);
      else {
        const res = this.compile(e.draft);
        if (res.errors.length) { this.flash('Fix the syntax errors before setting breakpoints.'); return; }
        if (!res.program.some((ins) => ins.line === line)) { this.flash('Breakpoints go on lines with an instruction.'); return; }
        e.breakpoints.add(line);
      }
      this.editor.setBreakpoints(e.breakpoints);
      this.persist();
    }

    frame(now = performance.now()) {
      // Ask for the next frame first, so one error can't freeze the arena for good.
      requestAnimationFrame((timestamp) => this.frame(timestamp));
      try {
        this.frameBody(now);
      } catch (err) {
        this.running = false;
        if (!this.frameErrorShown) {
          this.frameErrorShown = true;
          console.error(err);
          this.flash('Something went wrong in the game, so the match was paused. Press Reset to start again.', 8000);
        }
      }
    }

    frameBody(now) {
      const elapsed = this.lastFrameTime === null ? 0 : Math.max(0, Math.min(now - this.lastFrameTime, 100));
      this.lastFrameTime = now;
      if (this.running && this.world && !this.world.over) {
        this.acc += elapsed * 60 / 1000 * SPEEDS[this.speedIndex];
        let steps = Math.min(Math.floor(this.acc + 1e-9), MAX_STEPS_PER_FRAME);
        // Discard excess catch-up work after a stall, retaining only a fraction.
        this.acc = Math.max(0, this.acc - Math.floor(this.acc + 1e-9));
        if (steps > 0) this.syncDebugger();
        while (steps-- > 0 && !this.world.over) {
          this.world.step();
          if (this.checkBreakpoint()) { this.updatePanels(true); break; }
        }
        if (this.world.over) this.running = false;
        this.checkMissionResult();
        this.checkRoundResult();
      }
      this.tickTournament(elapsed);
      this.celebrate(now);
      // While paused, little moves (the selection ring), so 15 frames a second is plenty and saves
      // battery on school laptops. But for 2 s after it stops (the match ended, or Pause), keep full
      // speed so the last explosion and the victory card play smoothly, not in slow motion.
      if (this.running) this.smoothUntil = now + 2000;
      if (this.world && (now < this.smoothUntil || now - this.lastDrawTime >= 66)) {
        this.lastDrawTime = now;
        this.renderer.addEvents(this.world.drainEvents());
        // Full screen is for watching a match: no robot is singled out (selection ring, Highlight mine).
        this.renderer.draw(this.world, this.arenaFull ? null : this.selectedId, { paused: !this.running, banner: !this.tour });
      }
      if (performance.now() - this.lastPanelUpdate > 100) this.updatePanels(false);
    }

    /** Keep the canvas as large as its container allows, at 4:3. */
    fitArena() {
      const wrap = $('.arena-wrap');
      const fit = () => {
        const w = wrap.clientWidth, h = wrap.clientHeight;
        const cssW = Math.max(200, Math.floor(Math.min(w, h * C.ARENA_W / C.ARENA_H)));
        // Moving the window to a screen with a different pixel density fires resize too.
        if (cssW !== this.arenaCssWidth || devicePixelRatio !== this.arenaDpr) {
          this.arenaCssWidth = cssW;
          this.arenaDpr = devicePixelRatio;
          this.renderer.resize(cssW);
        }
      };
      if (window.ResizeObserver) new ResizeObserver(fit).observe(wrap);
      window.addEventListener('resize', fit);
      fit();
    }

    // ------------------------------------------------------------ editor

    checkDraft() {
      const e = this.selected;
      const box = $('#errors');
      if (!e) { box.innerHTML = ''; this.editor.setErrors([]); return; }
      const res = this.compile(e.draft);
      this.editor.setErrors(res.errors.map((x) => x.line));
      const items = [
        ...res.errors.map((x) => ({ ...x, cls: 'error' })),
        ...res.warnings.map((x) => ({ ...x, cls: 'warning' })),
      ];
      box.innerHTML = items.length
        ? items.map((x) => `<li class="${x.cls}" data-line="${x.line}" tabindex="0" title="Go to line ${x.line}"><b>Line ${x.line}</b> ${esc(x.message)}</li>`).join('')
        : `<li class="ok">✓ Assembles cleanly: ${res.program.length} instructions.</li>`;
      const dirty = e.draft !== e.source;
      $('#btn-revert').hidden = !dirty; // nothing to undo: one button fewer
      $('#btn-apply').classList.toggle('dirty', dirty);
      $('#btn-apply').textContent = dirty ? 'Apply changes ●' : 'Apply';
      $('#editor-name').textContent = res.name;
      $('#editor-file').textContent = this.saveName(e, res.name);
    }

    applyDraft() {
      const e = this.selected;
      if (!e || this.tourLocked()) return;
      const compiled = this.compile(e.draft);
      if (compiled.errors.length) {
        this.checkDraft();
        this.persist();
        this.flash('Not applied: fix the syntax errors first. The robot keeps its previously applied code.');
        return;
      }
      e.source = e.draft;
      e.compiled = compiled;
      // Drop breakpoints whose line no longer holds an instruction.
      const lines = new Set(compiled.program.map((ins) => ins.line));
      for (const n of e.breakpoints) if (!lines.has(n)) e.breakpoints.delete(n);
      this.editor.setBreakpoints(e.breakpoints);
      this.persist();
      this.checkDraft();
      const robot = this.robotFor(e.id);
      if (this.world.tick === 0 || this.world.over) {
        this.resetMatch();
        this.flash('Applied. The arena has been reset.');
      } else if (robot && sameInstructions(robot.vm.program, e.compiled.program)) {
        // Only comments, spacing or the appearance changed: keep the CPU (registers,
        // position in the program), with the new line numbers for markers and breakpoints.
        robot.vm.moveLines(e.compiled.program);
        this.world.renameRobot(robot, e.compiled.name);
        robot.appearance = { ...e.compiled.appearance };
        this.world.recolor(robot);
        e.runningSource = e.source;
        this.flash('Applied. Only comments or spacing changed, so your robot kept going.');
      } else if (this.mission) {
        // A mission is judged over the whole attempt (laps driven, shots missed, time close to the
        // Leader...), so new code starts the attempt again: a correct fix never fails for old mistakes.
        const wasRunning = this.running;
        this.resetMatch();
        this.running = wasRunning;
        this.flash('Applied. The mission starts again with your new code.');
      } else if (robot) {
        // Hot-swap: fresh CPU, same body.
        robot.vm = new BB.VM(e.compiled.program, this.world.makeIO(robot));
        this.world.renameRobot(robot, e.compiled.name);
        robot.appearance = { ...e.compiled.appearance };
        this.world.recolor(robot);
        robot.faultReported = false;
        e.runningSource = e.source;
        this.world.addLog(`${robot.name} reloaded its program.`);
        this.flash('Applied. The robot is running its new code.');
      } else {
        this.flash('Applied. Press Reset to add this robot to the arena.');
      }
      this.renderRoster();
    }

    /** The file 💾 Save downloads: a loaded file keeps its name, other robots are named after the robot. */
    saveName(e, robotName) {
      if (e.keepName && e.filename) return e.filename;
      return fileNameFor(robotName != null ? robotName : this.compile(e.draft).name);
    }

    saveFile() {
      const e = this.selected;
      if (!e) return;
      const name = this.saveName(e);
      const blob = new Blob([e.draft], { type: 'text/plain' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    }

    loadFiles(files) {
      const all = [...files];
      if (!all.length || this.tourLocked()) return;
      const isText = (f) => /\.(asm|txt)$/i.test(f.name) || !f.type || f.type.startsWith('text');
      const skipped = {
        unsupported: all.filter((f) => !isText(f)).map((f) => f.name),
        // A robot program is a few KB; a huge file would freeze the editor.
        tooBig: all.filter((f) => isText(f) && f.size > MAX_FILE_BYTES).map((f) => f.name),
        failed: [],
      };
      const list = all.filter((f) => isText(f) && f.size <= MAX_FILE_BYTES);
      let pending = list.length;
      let last = null, loaded = 0;
      // One message once every file is done, naming every file that was left out and why.
      const done = () => { if (--pending <= 0) this.afterLoad(last, loaded, skipped); };
      if (!list.length) { done(); return; }
      for (const f of list) {
        const reader = new FileReader();
        reader.onload = () => {
          last = this.addEntry(f.name, String(reader.result), { select: false, keepName: true });
          loaded++;
          done();
        };
        reader.onerror = () => { skipped.failed.push(f.name); done(); };
        reader.readAsText(f);
      }
    }

    /** The message after loading files: how many loaded, then each file left out and why. */
    static loadMessage(count, { unsupported = [], tooBig = [], failed = [] } = {}) {
      const names = (list) => list.join(', ');
      const isAre = (list) => (list.length > 1 ? 'are' : 'is');
      const notes = [];
      if (tooBig.length) notes.push(`${names(tooBig)} ${isAre(tooBig)} too big to be a robot program (over 100 KB).`);
      if (unsupported.length) notes.push(`${names(unsupported)} ${isAre(unsupported)} not a text file. Robot programs are .asm or .txt files.`);
      if (failed.length) notes.push(`Could not read ${names(failed)}.`);
      const head = count ? `Loaded ${count} file${count > 1 ? 's' : ''}.` : 'No files were loaded.';
      return { text: [head, ...notes].join(' '), problems: notes.length > 0 };
    }

    afterLoad(last, count, skipped = {}) {
      if (last) {
        this.persist();
        this.select(last.id);
        this.resetMatch();
      }
      const { text, problems } = App.loadMessage(count, skipped);
      this.flash(text, problems ? 8000 : 3500);
    }

    /** Keys on a focused row of the error list or the last-tick list (rows with data-line). */
    onLineListKey(ev) {
      const li = ev.target && ev.target.closest ? ev.target.closest('li[data-line]') : null;
      if (!li) return;
      if (ev.key === 'Enter' || ev.key === ' ') {
        // Handled here, so Space doesn't also reach the page's Start/Pause shortcut.
        ev.preventDefault();
        ev.stopPropagation();
        this.editor.goToLine(Number(li.dataset.line));
      } else if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
        ev.preventDefault();
        const rows = [...li.parentElement.querySelectorAll('li[data-line]')];
        const next = rows[rows.indexOf(li) + (ev.key === 'ArrowDown' ? 1 : -1)];
        if (next) next.focus();
      }
    }

    // ------------------------------------------------------------ panels

    updatePanels(force) {
      this.lastPanelUpdate = performance.now();
      const w = this.world;
      $('#tick').textContent = w ? w.tick : 0;
      const runBtn = $('#btn-run');
      runBtn.textContent = this.running ? '❚❚ Pause' : (w && w.over ? (this.mission ? '▶ Try again' : '▶ Rematch') : '▶ Start');
      if (this.tour && !this.running) runBtn.textContent = this.tourRunLabel();
      $('#fs-run').textContent = runBtn.textContent;
      $('#btn-fullscreen').hidden = !!this.mission;
      if (this.mission) this.setArenaFull(false);
      runBtn.classList.toggle('active', this.running);
      if (this.running) runBtn.classList.remove('nudge'); // first-visit glow (lookAround) has done its job
      let status = 'Paused';
      if (w && w.over) {
        if (this.tourFinished) status = `🏆 ${this.tourStandings()[0].name} wins the tournament`;
        else if (w.mission && w.mission.result) status = w.mission.result.ok ? '✓ Mission complete' : 'Not yet: try again';
        else if (w.teamMode) status = w.winnerTeam === null ? 'Draw' : `🏆 Team ${TEAMS[w.winnerTeam]} wins`;
        else status = w.winner ? `🏆 ${w.winner.name} wins` : 'Draw';
      }
      else if (this.running) status = 'Running';
      else if (w && w.tick === 0) status = w.robots.length ? 'Ready' : 'No robots';
      // Only on change: it's a live region, so screen readers announce each new text.
      if ($('#status').textContent !== status) $('#status').textContent = status;
      // In full screen the toolbar is inert, so its live region goes quiet: the arena has its own.
      // Only the match result is announced there, not every Running / Paused.
      const fsStatus = this.arenaFull && w && w.over ? status : '';
      if ($('#fs-status').textContent !== fsStatus) $('#fs-status').textContent = fsStatus;
      this.updateMatchSettings();
      this.updateTournament();
      this.updateRosterLive();
      this.updateDebug();
      this.updateLog(force);
    }

    renderRoster() {
      const box = $('#roster');
      // Rebuilding replaces the buttons, so remember which one had keyboard focus and focus its twin after.
      // Keyboard focus only (:focus-visible): after a mouse click, buttons are meant to lose focus so
      // Space keeps meaning Start/Pause.
      const active = document.activeElement;
      let fromKeyboard = false;
      try { fromKeyboard = !!active && active.matches(':focus-visible'); } catch (_) { /* old browser: don't refocus */ }
      const oldCard = fromKeyboard && box.contains(active) ? active.closest('.card') : null;
      const refocus = oldCard && {
        id: oldCard.dataset.id,
        index: [...box.querySelectorAll('.card')].indexOf(oldCard),
        sel: active.dataset.act ? `[data-act="${active.dataset.act}"]`
          : active.hasAttribute('data-team') ? `[data-team="${active.dataset.team}"]` : '.card-name',
      };
      const restoreFocus = () => {
        if (!refocus) return;
        const card = box.querySelector(`.card[data-id="${refocus.id}"]`);
        const cards = box.querySelectorAll('.card');
        // Its card was removed: the card now in its place, or "+ New robot" when the roster is empty.
        const target = card ? card.querySelector(refocus.sel)
          : cards.length ? cards[Math.min(refocus.index, cards.length - 1)].querySelector('.card-name') : $('#btn-new');
        if (target) target.focus();
      };
      if (!this.entries.length) {
        box.innerHTML = '<div class="roster-empty">No robots yet. Load .asm files, add an example, or create a new robot.</div>';
        restoreFocus();
        return;
      }
      const teams = this.teamSize > 0;
      const picker = (e) => !teams ? '' : `
          <div class="team-pick">${[...TEAMS, null].map((t) => `
            <button data-team="${t || ''}" class="${e.team === t ? 'on' : ''} ${t ? `team-${t.toLowerCase()}` : ''}" aria-pressed="${e.team === t}"
              title="${t ? `Play for team ${t}` : 'Sit this match out'}">${t || 'Bench'}</button>`).join('')}
          </div>`;
      box.innerHTML = this.entries.map((e) => `
        <div class="card ${e.id === this.selectedId ? 'selected' : ''} ${teams && e.team ? `team-${e.team.toLowerCase()}` : ''}" data-id="${e.id}">
          <div class="card-head">
            <span class="swatch"></span>
            <button class="card-name" title="Select this robot to see and edit its code"${e.id === this.selectedId ? ' aria-current="true"' : ''}>${esc(e.compiled.name)}</button>
            <button class="icon" data-act="dup" title="Duplicate robot" aria-label="Duplicate ${esc(e.compiled.name)}">⧉</button>
            <button class="icon danger" data-act="remove" title="Remove robot" aria-label="Remove ${esc(e.compiled.name)}">✕</button>
          </div>
          <div class="hp"><div class="hp-fill"></div></div>
          <div class="card-status"></div>${picker(e)}
        </div>`).join('');
      restoreFocus();
      this.updateRosterLive();
    }

    updateRosterLive() {
      for (const card of document.querySelectorAll('#roster .card')) {
        const e = this.entry(Number(card.dataset.id));
        if (!e) continue;
        const r = this.robotFor(e.id);
        const fill = card.querySelector('.hp-fill');
        const status = card.querySelector('.card-status');
        const swatch = card.querySelector('.swatch');
        let text, cls = '';
        if (e.compiled.errors.length) {
          text = `✗ ${e.compiled.errors.length} syntax error${e.compiled.errors.length > 1 ? 's' : ''}`; cls = 'bad';
        } else if (!r && this.mission) {
          text = 'Waiting: mission in progress'; cls = 'muted';
        } else if (!r && this.tour) {
          text = e.places ? 'Out of the tiebreak' : 'Not in this tournament'; cls = 'muted';
        } else if (!r && this.teamSize && !e.team) {
          text = 'On the bench'; cls = 'muted';
        } else if (!r) {
          text = 'Not in arena (Reset)'; cls = 'muted';
        } else if (!r.alive) {
          text = 'Destroyed'; cls = 'muted';
        } else if (r.vm.fault) {
          text = '⚠ CPU fault'; cls = 'bad';
        } else if (r.vm.halted) {
          text = 'Halted'; cls = 'muted';
        } else {
          text = `HP ${Math.ceil(r.health)} · shots ${r.stats.shots} · hits ${r.stats.hits}`;
        }
        swatch.style.background = r ? r.color : '#444';
        fill.style.width = `${healthPercent(r)}%`;
        fill.style.background = r ? r.color : '#444';
        status.textContent = text;
        status.className = `card-status ${cls}`;
        card.classList.toggle('dead', !!r && !r.alive);
      }
    }

    updateDebug() {
      // Rebuilt only on change, like the trace: otherwise the 10 Hz refresh replaces
      // a cell before its tooltip (the plain-language help) has time to appear.
      const show = (html) => {
        if (html === this.debugHtml) return;
        this.debugHtml = html;
        $('#debug').innerHTML = html;
      };
      const e = this.selected;
      const r = e && this.robotFor(e.id);
      if (!r) {
        show('<div class="muted">Select a robot that is in the arena to inspect its CPU.</div>');
        this.editor.setExecLine(0);
        this.editor.setCounts([]);
        this.updateTrace(null);
        return;
      }
      const vm = r.vm;
      if (vm.fault && this.faultShown !== vm) { this.faultShown = vm; this.openInspector(); } // once per crash
      const state = vm.fault ? `<span class="bad">${this.simple ? esc(BB.explain.fault(vm.fault)) : `FAULT — ${esc(vm.fault)}`}</span>`
        : !r.alive ? 'destroyed' : vm.halted ? 'halted'
        : vm.resumeLine && !this.running ? `<span class="bp-state">● stopped at breakpoint, line ${vm.resumeLine}</span>`
        : `next: line ${vm.currentLine}`;
      const cell = (k, v, tip) => `<span${tip ? ` title="${esc(tip)}"` : ''}><i>${k}</i>${v}</span>`;
      if (this.simple) {
        // Only the boxes and sensors this program uses, with plain-language tooltips.
        const used = usedByProgram(vm.program);
        const regs = used.regs.map((i) => cell(`R${i}`, vm.regs[i], BB.explain.REGISTER)).join('');
        const sens = used.sensors.map((s) => cell(s, this.world.sense(r, BB.ISA.SENSOR_MAP[s].id), BB.explain.sensor(s))).join('');
        show(`
          <div class="dbg-line"><b>${esc(r.name)}</b> · ${state}</div>
          ${regs ? `<div class="kv">${regs}</div>` : '<div class="muted">This program doesn\'t use any boxes (registers) yet.</div>'}
          ${sens ? `<div class="kv sensors">${sens}</div>` : ''}
          ${this.memoryRow(vm, BB.explain.MEMORY)}
          ${this.stackRow(vm, BB.explain.STACK)}`);
      } else {
        const sensors = ['X', 'Y', 'HEADING', 'SPEED', 'HEALTH', 'COOLDOWN', 'TURRET', 'FRONT', 'SCAN_DIST', 'SCAN_ANGLE', 'SCAN_RANGE', 'THREAT_DIST', 'THREAT_ANGLE'];
        const regs = [...vm.regs].map((v, i) => cell(`R${i}`, v)).join('');
        const sens = sensors.map((s) => cell(s, this.world.sense(r, BB.ISA.SENSOR_MAP[s].id))).join('');
        show(`
          <div class="dbg-line"><b>${esc(r.name)}</b> · ${state} · ${r.cyclesLastTick}/${C.CYCLES_PER_TICK} cycles last tick · stack ${vm.stack.length}/${C.STACK_SIZE} · cmp ${vm.cmp}</div>
          <div class="kv">${regs}</div>
          <div class="kv sensors">${sens}</div>
          ${this.memoryRow(vm, 'Memory words [0]..[255]: those the program names, and any that are not 0.')}
          ${this.stackRow(vm, `Stack, top first: ${C.STACK_SIZE} entries shared by PUSH/POP and CALL/RET.`)}`);
      }
      // Only mark lines if the editor shows the code the robot is running.
      // A fault marks the crashing line; otherwise, while paused, the next line.
      let line = 0, kind = 'exec', counts = [];
      if (e.runningSource === this.editor.value) {
        if (vm.fault) { line = vm.faultLine; kind = 'fault'; }
        else if (!this.running && !vm.halted && r.alive) line = vm.currentLine;
        if (this.showCounts) counts = vm.program.map((ins, i) => [ins.line, vm.counts[i]]);
      }
      this.editor.setExecLine(line, kind);
      this.editor.setCounts(counts);
      this.updateTrace(r);
    }

    /**
     * Inspector row for the stack, top entry first, each labelled with the PUSH or CALL that saved it:
     * a return address shows the line RET will go back to. '' when the program never uses the stack.
     * While the match runs it's one fixed-height line: a list growing and shrinking ten times a
     * second would make the whole inspector jump, and couldn't be read anyway.
     */
    stackRow(vm, tip, max = 8) {
      if (!vm.program.some((ins) => ['PUSH', 'POP', 'CALL', 'RET'].includes(ins.op))) return '';
      const n = vm.stack.length;
      if (this.running) {
        return `<div class="stack-row compact" title="${esc(tip)}"><i>Stack ${n}/${C.STACK_SIZE}</i><span class="muted">pause or Step to see what's on it</span></div>`;
      }
      const from = (line) => { const ins = vm.program.find((i) => i.line === line); return ins ? esc(ins.asm) : ''; };
      const rows = [];
      for (let k = n - 1; k >= Math.max(0, n - max); k--) {
        const v = vm.stack[k], src = from(vm.pushedAt[k]);
        rows.push(vm.isReturn[k]
          ? `<li class="st-ret"><b>↩ line ${vm.lineAt(v)}</b><span>${src}</span></li>`
          : `<li><b>${v}</b><span>${src}</span></li>`);
      }
      const more = n > max ? `<li class="muted">+${n - max} more below</li>` : '';
      const body = n ? `<ol class="stack-list">${rows.join('')}${more}</ol>` : '<span class="muted">empty</span>';
      return `<div class="stack-row" title="${esc(tip)}"><i>Stack ${n}/${C.STACK_SIZE}</i>${body}</div>`;
    }

    /** Inspector row for memory slots (memorySlots), or '' when the program uses none. */
    memoryRow(vm, tip) {
      // While running, only the slots the code names ([0], [BASE+2]): slots used through a register
      // come and go, which would make the inspector jump. Pause to see those too.
      const { slots, more } = memorySlots(vm, 12, this.running);
      if (!slots.length) return '';
      const cells = slots.map((a) => `<span title="${esc(tip)}"><i>[${a}]</i>${vm.mem[a]}</span>`).join('');
      return `<div class="kv memory">${cells}${more ? `<span class="muted">+${more} more</span>` : ''}</div>`;
    }

    /** The selected robot's last CPU turn, one row per instruction, shown while paused. */
    updateTrace(r) {
      const vm = r && r.vm;
      let html = '';
      if (!vm) { /* nothing to show */ }
      else if (this.running) html = '<div class="muted">Pause, Step or stop at a breakpoint to see the last tick\'s instructions.</div>';
      else if (!vm.trace) html = vm.halted ? '' : '<div class="muted">Press Step to record this robot\'s next tick.</div>';
      else {
        const notes = this.simple ? BB.explain.traceNotes(vm.trace) : vm.trace.map((t) => t.note);
        const rows = vm.trace.map((t, i) => {
          const bad = vm.lastStop === 'fault' && i === vm.trace.length - 1;
          return `<li data-line="${t.line}" tabindex="0"${bad ? ' class="bad"' : ''}><span class="ln">${t.line}</span>` +
            `<code>${esc(t.asm)}</code><span class="note">${esc(notes[i])}</span></li>`;
        });
        // The same list as plain text, for the Copy button: one line per instruction.
        const text = vm.trace.map((t, i) => `line ${t.line}: ${t.asm}${notes[i] ? `  ->  ${notes[i]}` : ''}`);
        if (vm.lastStop === 'break') {
          rows.push(`<li class="end bp" data-line="${vm.resumeLine}" tabindex="0"><span class="ln">●</span><span>stopped before line ${vm.resumeLine} (breakpoint)</span></li>`);
          text.push(`stopped before line ${vm.resumeLine} (breakpoint)`);
        } else if (vm.lastStop === 'budget') {
          const out = this.simple ? `Out of coins: carries on at line ${vm.currentLine} next tick` : `out of cycles: continues at line ${vm.currentLine} next tick`;
          rows.push(`<li class="end"><span class="ln">…</span><span>${out}</span></li>`);
          text.push(out);
        }
        const n = vm.trace.length;
        const head = this.simple ? 'What your robot did last tick' : `Last tick: ${n} instruction${n === 1 ? '' : 's'}`;
        this.traceText = [`${r.name}, tick ${this.world.tick}: ${head}`, ...text].join('\n');
        html = `<div class="trace-head"><span>${head}</span><button class="trace-copy" title="Copy this list as text, to paste into a message or document">📋 Copy</button></div>` +
          (rows.length ? `<ol class="trace-list${this.simple ? ' simple' : ''}">${rows.join('')}</ol>` : '');
      }
      // Rebuilt only on change, so rows stay clickable between 10 Hz panel refreshes.
      if (html === this.traceHtml) return;
      this.traceHtml = html;
      $('#trace').innerHTML = html;
    }

    updateLog(force) {
      const log = this.world ? this.world.log : [];
      const key = log.length ? `${log.length}:${log[log.length - 1].tick}:${log[log.length - 1].text}` : '';
      if (!force && key === this.renderedLogKey) return;
      this.renderedLogKey = key;
      // The panel around the list scrolls. Follow new lines only if the reader is already at
      // the bottom, so scrolling up to read earlier events isn't interrupted.
      const panel = $('#tab-log');
      const atBottom = panel.scrollHeight - panel.scrollTop - panel.clientHeight < 30;
      $('#log').innerHTML = log.map((l) => `<li class="${l.kind}"><span class="t">${l.tick}</span>${esc(l.text)}</li>`).join('');
      if (atBottom) panel.scrollTop = panel.scrollHeight;
    }

    /**
     * The Reference tab, as sections (ids ref-sec-*) whose rows can be linked
     * (ref-ins-OP, ref-sensor-NAME) and filtered by the search box. Simple view
     * has the plain-language version (explain.js), the most used sections first; the
     * full view has the exact rules.
     */
    buildReference() {
      const { INSTRUCTIONS, SENSORS, LANGUAGE_NOTES } = BB.ISA;
      const X = BB.explain, simple = this.simple;
      const md = (text) => esc(text).replace(/`([^`]+)`/g, '<code>$1</code>');
      const extra = (text) => (text ? `<div class="ref-more">${md(text)}</div>` : '');
      const described = (plain, exact, more) => (simple && plain ? esc(plain) + extra(more) : esc(exact));
      const sections = [];
      const add = (id, title, label, body) => sections.push({ id, title, label, body });
      add('basics', 'Language basics', 'Basics', '<ul class="notes">' +
        (simple ? X.BASICS : LANGUAGE_NOTES).map((n) => `<li>${md(n)}</li>`).join('') + '</ul>' +
        (simple ? '<p class="muted">Untick <b>Simple view</b> at the top to see every exact rule.</p>' : ''));
      add('operands', simple ? 'What dst and src mean' : 'Operands', simple ? 'dst, src' : 'Operands', simple ? '<table class="ref">' + Object.entries(X.OPERANDS).map(([k, v]) => `<tr><td><code>${k}</code></td><td>${md(v)}</td></tr>`).join('') + '</table>' : `<table class="ref"><tr><td><code>dst</code></td><td>register <code>R0</code>..<code>R7</code> or memory <code>[n]</code>, <code>[Rx]</code>, <code>[Rx+n]</code>, <code>[Rx-n]</code></td></tr>
        <tr><td><code>src</code></td><td>anything <code>dst</code> accepts, plus a number or constant</td></tr>
        <tr><td><code>target</code></td><td>a label (where to jump)</td></tr><tr><td><code>sensor</code></td><td>a sensor name (below)</td></tr></table>`);
      for (const group of [...new Set(INSTRUCTIONS.map((ins) => ins.group))]) {
        add(group.toLowerCase(), group, group, '<table class="ref">' + INSTRUCTIONS.filter((ins) => ins.group === group).map((ins) => {
          const form = [ins.op, ins.args.join(', ')].filter(Boolean).join(' ');
          return `<tr id="ref-ins-${ins.op}"><td><code>${esc(form)}</code>${ins.cost > 1 ? `<span class="cost">${ins.cost} ${this.simple ? 'coins' : 'cycles'}</span>` : ''}</td>
            <td>${described(X.instruction(ins.op), ins.summary, X.more(ins.op))}<div class="ex">${esc(ins.example)}</div></td></tr>`;
        }).join('') + '</table>');
      }
      add('sensors', 'Sensors: <code>GET dst, NAME</code>', 'Sensors', '<table class="ref">' +
        SENSORS.map((s) => `<tr id="ref-sensor-${s.name}"><td><code>${s.name}</code></td><td>${described(X.sensor(s.name), s.desc)}</td></tr>`).join('') + '</table>');
      add('appearance', simple ? 'Your robot\'s look' : 'Appearance header (cosmetic)', 'Appearance', '<table class="ref">' +
        Object.entries(BB.ISA.APPEARANCE).map(([key, spec]) => `<tr><td><code>.${key}${simple ? '' : ' preset'}</code></td><td>${spec.choices.join(', ')}${spec.numbers ? `, or a number 1 to ${spec.numbers}` : ''}. Default: ${spec.default}.</td></tr>`).join('') +
        '</table>' + (simple ? '<p>Put these right under your robot\'s name, one per line, like <code>.color red</code>. They only change how your robot looks, never how well it fights.</p>' : '<p>Put these optional directives below the name, before labels, constants or instructions. Each may appear once. They change appearance only: collision size, movement, projectile origin and damage stay the same. Twin turrets still fire one shot.</p>'));
      add('rules', simple ? 'Match rules' : 'Arena rules', 'Rules', '<table class="ref">' + (simple ? X.RULES.map(([k, v]) => [k, esc(v)]) : [
        ['Arena', `${C.ARENA_W} × ${C.ARENA_H}, robot radius ${C.ROBOT_RADIUS}. Layout: Classic, Open, or Random (mirrored obstacles and mud generated from the seed). Don't hard-code obstacle positions; use FRONT and SCAN.`],
        ['Mud', `Brown patches. While your center is in mud, speed is capped at ${C.MUD_MAX_SPEED} either way; GET MUD reads 1. Projectiles, SCAN and RADAR pass over it. Open has none.`],
        ['Budget', `${C.CYCLES_PER_TICK} cycles per robot per tick`],
        ['Movement', `speed ${C.MAX_REVERSE}..${C.MAX_SPEED}, acceleration ${C.ACCELERATION}/tick, body turns ${C.BODY_TURN_RATE}°/tick, turret ${C.TURRET_TURN_RATE}°/tick`],
        ['Firing', `projectile speed ${C.PROJECTILE_SPEED}, damage ${C.PROJECTILE_DAMAGE}, cooldown ${C.FIRE_COOLDOWN} ticks`],
        ['Collisions', 'Hitting a wall or obstacle stops you and costs half your speed in health, rounded down: nothing at speed 1, 1 at speed 2 or 3, 2 at speed 4 or 5. Every tick a robot keeps driving into an enemy faster than 1 unit per tick, both take 1 damage, so pushing hurts both sides. Teammates never damage each other.'],
        ['Sensors', `SCAN cone up to ${C.SCAN_MAX_WIDTH}°, blocked by obstacles. Narrow cones reach farther: range ${C.SCAN_RANGE_FACTOR} / √width (${BB.World.scanRange(C.SCAN_MAX_WIDTH)} at ${C.SCAN_MAX_WIDTH}°, ${BB.World.scanRange(16)} at 16°). RADAR range ${C.RADAR_RANGE}.`],
        ['Victory', `Last robot standing wins. After ${C.MAX_TICKS} ticks, the highest health wins, and equal health is a draw. A practice match with only one robot never ends.`],
        ['Teams', 'In 2v2 / 3v3, teammates are invisible to SCAN and RADAR, can\'t hurt each other, and don\'t count in ENEMIES (use ALLIES). Team B spawns as the mirror image of team A. Last team standing wins; at the time limit, highest total health.'],
        ['Tournament', 'Every round scores 3 points for 1st place, 2 for 2nd and 1 for 3rd. Survivors rank by health, then destroyed robots, the longest-lasting first. Equal robots share the place and its points. Most points wins, then most 1st places; a tie for first plays a tiebreak.'],
      ]).map(([k, v]) => `<tr><td>${k}</td><td>${v}</td></tr>`).join('') + '</table>');
      if (simple) {
        const first = ['basics', 'operands', 'robot', 'sensors', 'flow', 'rules', 'appearance'];
        const at = (x) => (first.includes(x.id) ? first.indexOf(x.id) : first.length);
        sections.sort((a, b) => at(a) - at(b)); // the rest keep their order
      }
      $('#reference').innerHTML = sections.map((x) => `<section class="ref-sec" id="ref-sec-${x.id}"><h3>${x.title}</h3>${x.body}</section>`).join('');
      $('#ref-jump').innerHTML = sections.map((x) => `<button data-sec="${x.id}">${esc(x.label)}</button>`).join('');
      this.filterReference($('#ref-search').value);
    }

    /** Show only Reference rows containing `query` (any case); hide sections left empty. */
    filterReference(query) {
      const q = String(query || '').trim().toLowerCase();
      let shown = 0;
      for (const sec of document.querySelectorAll('#reference .ref-sec')) {
        const rows = [...sec.querySelectorAll('tr, li')];
        let visible = 0;
        for (const row of rows) {
          row.hidden = !!q && !row.textContent.toLowerCase().includes(q);
          if (!row.hidden) visible++;
        }
        const titleHit = !!q && sec.querySelector('h3').textContent.toLowerCase().includes(q);
        if (titleHit) { for (const row of rows) row.hidden = false; visible = rows.length; }
        sec.hidden = !!q && !visible && !titleHit;
        if (!sec.hidden) shown++;
      }
      $('#ref-none').hidden = shown > 0;
    }

    /** Open the Reference at 'ins:SCAN', 'sensor:HEALTH' or 'sec:basics', and highlight it. */
    openReference(ref) {
      const [kind, name] = String(ref).split(':');
      const id = kind === 'ins' ? `ref-ins-${name}` : kind === 'sensor' ? `ref-sensor-${name}` : `ref-sec-${name}`;
      this.showTab('reference');
      if ($('#ref-search').value) { $('#ref-search').value = ''; this.filterReference(''); }
      const el = document.getElementById(id);
      if (!el) return;
      el.scrollIntoView({ block: 'center' });
      el.classList.remove('ref-flash');
      void el.offsetWidth; // restart the highlight animation
      el.classList.add('ref-flash');
    }

    showTab(name) {
      for (const b of document.querySelectorAll('.tabs button')) {
        b.classList.toggle('active', b.dataset.tab === name);
        b.setAttribute('aria-selected', String(b.dataset.tab === name));
        b.tabIndex = b.dataset.tab === name ? 0 : -1; // Tab enters the tab list once; arrows move inside it
      }
      for (const p of document.querySelectorAll('.tab-panel')) p.hidden = p.id !== `tab-${name}`;
    }

    /** Copy the last-tick list as plain text (Copy button in its heading). */
    copyTrace() {
      const text = this.traceText;
      if (!text) return;
      const done = () => this.flash('Copied the last tick as text. Paste it anywhere with Ctrl+V.');
      // A page opened from a plain http:// address can't use the clipboard API, so fall back
      // to copying from a hidden text box.
      const fallback = () => {
        const box = document.createElement('textarea');
        box.value = text;
        box.setAttribute('readonly', '');
        box.style.position = 'fixed';
        box.style.opacity = '0';
        document.body.appendChild(box);
        box.select();
        const ok = document.execCommand && document.execCommand('copy');
        box.remove();
        if (ok) done(); else this.flash('Copying is blocked in this browser. Select the list and press Ctrl+C instead.');
      };
      if (navigator.clipboard && window.isSecureContext) navigator.clipboard.writeText(text).then(done, fallback);
      else fallback();
    }

    /** A short message at the bottom of the page, for `ms` milliseconds. */
    flash(msg, ms = 3500) {
      const el = $('#flash');
      el.textContent = msg;
      el.classList.add('show');
      clearTimeout(this.flashTimer);
      this.flashTimer = setTimeout(() => el.classList.remove('show'), ms);
    }

    // ------------------------------------------------------------ layout

    /** Dismiss the first-visit welcome for good. */
    closeWelcome() {
      try { localStorage.setItem(WELCOME_KEY, '1'); } catch (_) { /* fine: it just shows again next time */ }
      $('#welcome').hidden = true;
    }

    /** "Look around first": say what to do next, and make Start stand out until it's pressed. */
    lookAround() {
      this.closeWelcome();
      $('#btn-run').classList.add('nudge');
      this.flash('Press ▶ Start to watch the robots fight. Click a robot\'s card to see its code.', 7000);
    }

    /**
     * Full screen arena. CSS makes the arena cover the page, and the browser's full screen hides
     * everything else; if that's refused (school policy, iPhone) the arena still fills the window.
     */
    setArenaFull(on) {
      if (on === !!this.arenaFull || (on && this.mission)) return; // for matches, not missions
      this.arenaFull = on;
      document.body.classList.toggle('arena-full', on);
      $('#btn-fullscreen').setAttribute('aria-pressed', String(on));
      // The page behind the arena is only covered up, so make it unreachable too: Tab goes straight to
      // the corner bar, and nobody types into the hidden editor without seeing it.
      for (const el of document.querySelectorAll('header.toolbar, .roster-bar, #roster, #splitter, section.right')) el.inert = on;
      if (on) {
        // Let go of the keyboard focus so Space means Start/Pause, and give it back on the way out.
        const a = document.activeElement;
        this.focusBeforeFull = a && a !== document.body && a.matches(':focus-visible') ? a : null;
        if (a && a !== document.body) a.blur();
        const root = document.documentElement;
        if (root.requestFullscreen) root.requestFullscreen().catch(() => { /* the window-filling version is fine */ });
        this.updateMusic();
      } else {
        if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
        this.updateMusic();
        if (this.focusBeforeFull && document.contains(this.focusBeforeFull)) this.focusBeforeFull.focus();
        else if (document.activeElement) document.activeElement.blur(); // the bar's buttons are hidden now
        this.focusBeforeFull = null;
      }
    }

    /** Music on/off (full screen only), remembered in this browser. */
    setMusicOn(on) {
      this.musicOn = on;
      this.songs = null; // songs that failed get another chance
      try { localStorage.setItem(MUSIC_KEY, on ? 'on' : 'off'); } catch (_) { /* fine: resets next visit */ }
      this.showMusicButton();
      this.updateMusic();
    }

    showMusicButton() {
      const b = $('#fs-music');
      b.textContent = this.musicOn ? '🔊 Music' : '🔇 Music';
      b.setAttribute('aria-pressed', String(!!this.musicOn));
      b.title = `${this.musicOn ? 'Turn the music off' : 'Turn the music on'} (M)`;
    }

    /**
     * The soundtrack plays only in full screen (the competition view), fading in and out.
     * A song is only downloaded when its turn comes. One that fails is skipped; the next round, or
     * switching music on, tries them all again (the Wi-Fi may be back).
     */
    updateMusic() {
      const want = !!this.arenaFull && this.musicOn;
      if (want && !this.music) {
        // One player for every song: iPads only let a player start by itself once a tap has started it.
        const player = this.music = new Audio(this.nextSong());
        player.volume = 0;
        this.musicLevel = 0;
        player.addEventListener('ended', () => { if (this.music !== player) return; player.src = this.nextSong() || this.song; this.updateMusic(); });
        player.addEventListener('error', () => {
          if (this.music === player) this.songFailed();
        });
      }
      const audio = this.music;
      if (!audio) return;
      clearInterval(this.musicFade);
      const target = want && !this.songChanging ? MUSIC_VOLUME : 0;
      // Music that was off comes back with a song that fits the round.
      if (want && audio.paused && this.wrongSong()) audio.src = this.nextSong() || this.song;
      if (want && audio.paused) audio.play().catch(() => { /* blocked until the next click; harmless */ });
      // About half a second either way. The level is tracked here rather than read back from
      // audio.volume: iPhones and iPads ignore volume changes (it always reads 1), and a fade
      // waiting for it would never finish or pause.
      this.musicFade = setInterval(() => {
        const step = MUSIC_VOLUME / 10;
        this.musicLevel = Math.abs(target - this.musicLevel) <= step ? target : this.musicLevel + Math.sign(target - this.musicLevel) * step;
        try { audio.volume = this.musicLevel; } catch (_) { /* read-only on some devices */ }
        if (this.musicLevel === target) {
          clearInterval(this.musicFade);
          if (this.songChanging) { // faded out: bring in the next song
            this.songChanging = false;
            audio.pause();
            audio.src = this.nextSong() || this.song;
            if (want && this.song === CHAMPION_SONG) this.musicLevel = MUSIC_VOLUME; // no fade in: its opening notes are the point
            this.updateMusic();
          } else if (!want) audio.pause();
        }
      }, 50);
    }

    /** The current song couldn't be loaded: try another, or give up until the next round or press of the button. */
    songFailed() {
      this.songs = (this.songs || ALL_SONGS).filter((src) => src !== this.song);
      const next = this.nextSong();
      if (next) { this.music.src = next; this.updateMusic(); return; }
      clearInterval(this.musicFade);
      this.songs = this.music = null;
      this.songChanging = false;
      if (this.arenaFull && this.musicOn) this.flash('The music couldn\'t load. Check the internet connection, then press Music twice to try again.', 6000);
    }

    /** The song this moment calls for, if it could be loaded: one for the champion, one for the last round (not a tiebreak). */
    dueSong() {
      if (!this.tour) return null;
      const songs = this.songs || ALL_SONGS;
      if (this.tourFinished && songs.includes(CHAMPION_SONG)) return CHAMPION_SONG;
      return this.tour.round === this.tour.rounds && songs.includes(FINAL_SONG) ? FINAL_SONG : null;
    }

    /** Songs kept out of the shuffle: CHAMPION_SONG always, FINAL_SONG during a tournament. */
    isReserved(src) { return src === CHAMPION_SONG || (!!this.tour && src === FINAL_SONG); }

    /** True when the song doesn't fit the moment, such as a finished tournament's song in the next match. */
    wrongSong() {
      const due = this.dueSong();
      return !!this.songOver || (due ? this.song !== due : this.isReserved(this.song));
    }

    /**
     * The next song: the one due now, over and over, or else a shuffle in which every song plays once before
     * any repeats, and never the same one twice in a row. null when none of them could be loaded.
     */
    nextSong() {
      if (!this.songs) this.songs = [...ALL_SONGS];
      this.songOver = false;
      const due = this.dueSong();
      if (due) return (this.song = due);
      const pool = this.songs.filter((src) => !this.isReserved(src));
      if (!pool.length) return null;
      this.songQueue = (this.songQueue || []).filter((src) => pool.includes(src));
      if (!this.songQueue.length) {
        const q = [...pool];
        for (let i = q.length - 1; i > 0; i--) {
          const j = Math.floor(Math.random() * (i + 1));
          [q[i], q[j]] = [q[j], q[i]];
        }
        if (q.length > 1 && q[0] === this.song) q.push(q.shift());
        this.songQueue = q;
      }
      this.song = this.songQueue.shift();
      return this.song;
    }

    /** Fade to the next song, if one is playing. */
    changeSong() {
      this.songs = null; // songs that failed get another chance
      if (!this.music) { this.updateMusic(); return; }
      if (this.music.paused) return;
      this.songChanging = true;
      this.updateMusic();
    }

    showShortcuts(open) {
      if (open) {
        // Remember where focus was, to put it back on close. After pressing "?" (or clicking the ? button)
        // that's the page itself, so Space still means Start/Pause afterwards.
        this.focusBeforeShortcuts = document.activeElement;
        $('#shortcuts').hidden = false;
        $('#shortcuts-close').focus();
        return;
      }
      $('#shortcuts').hidden = true;
      const back = this.focusBeforeShortcuts;
      this.focusBeforeShortcuts = null;
      if (back && back !== document.body && document.contains(back)) back.focus();
      else if (document.activeElement) document.activeElement.blur();
    }

    /**
     * The divider between the arena and the code panel: drag it, use the arrow
     * keys, or double-click to reset. The width is remembered per browser.
     */
    bindSplitter() {
      const main = $('main'), splitter = $('#splitter'), right = $('section.right');
      const MIN = 320, ARENA_MIN = 380, STEP = 24;
      // `chosen` is the width the user picked. A small window squeezes it to fit,
      // but doesn't overwrite it, so growing the window brings it back.
      let chosen = null;
      const fit = (w) => Math.round(Math.max(MIN, Math.min(innerWidth - ARENA_MIN, w)));
      // For screen readers: the code panel's width in pixels, and how far it can go.
      const describe = () => {
        const now = right.offsetWidth;
        if (!now) return; // stacked layout on a narrow screen: the splitter is hidden
        splitter.setAttribute('aria-valuemin', String(MIN));
        splitter.setAttribute('aria-valuemax', String(Math.max(MIN, innerWidth - ARENA_MIN)));
        splitter.setAttribute('aria-valuenow', String(now));
        splitter.setAttribute('aria-valuetext', `Code panel ${now} pixels wide`);
      };
      const apply = () => {
        if (chosen) main.style.setProperty('--right-w', `${fit(chosen)}px`);
        else main.style.removeProperty('--right-w');
        describe();
      };
      const setWidth = (w, save) => {
        chosen = w ? fit(w) : null;
        apply();
        if (save) {
          try { localStorage.setItem(LAYOUT_KEY, JSON.stringify({ right: chosen })); } catch (_) { /* fine */ }
        }
      };
      try {
        const saved = JSON.parse(localStorage.getItem(LAYOUT_KEY) || 'null');
        if (saved && Number.isFinite(saved.right)) { chosen = saved.right; apply(); }
      } catch (_) { /* default layout */ }
      splitter.addEventListener('pointerdown', (ev) => {
        ev.preventDefault();
        splitter.setPointerCapture(ev.pointerId);
        splitter.classList.add('dragging');
        document.body.classList.add('resizing');
      });
      splitter.addEventListener('pointermove', (ev) => {
        if (splitter.classList.contains('dragging')) setWidth(innerWidth - ev.clientX - 3, false);
      });
      const stop = () => {
        if (!splitter.classList.contains('dragging')) return;
        splitter.classList.remove('dragging');
        document.body.classList.remove('resizing');
        setWidth(chosen, true);
      };
      splitter.addEventListener('pointerup', stop);
      splitter.addEventListener('pointercancel', stop);
      splitter.addEventListener('keydown', (ev) => {
        const to = { ArrowLeft: right.offsetWidth + STEP, ArrowRight: right.offsetWidth - STEP, Home: MIN, End: innerWidth - ARENA_MIN }[ev.key];
        if (to === undefined) return;
        ev.preventDefault();
        setWidth(to, true);
      });
      splitter.addEventListener('dblclick', () => setWidth(null, true));
      // A smaller window must still fit the arena and the panel.
      window.addEventListener('resize', apply);
      describe();
    }

    // ------------------------------------------------------------ help

    /**
     * Tooltip HTML for a word hovered in the editor, or null. With `at` ({ line, index }),
     * the word is read where it is written, so `.turret twin` or a label named `front`
     * isn't mistaken for the TURRET or FRONT sensor.
     */
    helpFor(word, at) {
      const W = word.toUpperCase(), X = BB.explain, simple = this.simple;
      const e = this.selected, r = e && this.robotFor(e.id);
      const live = (v) => `<div class="tip-live">Right now: <b>${v}</b></div>`;
      const more = (ref) => `<button class="tip-more" data-ref="${ref}">More in Reference →</button>`;
      const head = (code, kind) => `<div class="tip-head"><code>${esc(code)}</code> <span class="tip-kind">${kind}</span></div>`;
      if (at && at.memory) {
        // Which slot it means right now, from the running program (only when the editor shows that program).
        let now = '';
        const ins = r && e.runningSource === this.editor.value && r.vm.program.find((i) => i.line === at.line);
        // The commas before the hovered [ ] say which operand it is: MOV [0], [1] has two.
        const operand = this.editor.value.split('\n')[at.line - 1].slice(0, at.index).split(',').length - 1;
        const a = ins && ins.args[operand];
        if (a && a.k === 'mem') {
          const addr = (a.r >= 0 ? r.vm.regs[a.r] : 0) + a.off;
          now = live(addr >= 0 && addr < C.MEMORY_SIZE ? `[${addr}] holds ${r.vm.mem[addr]}` : `[${addr}], outside memory: this would crash`);
        }
        return head(word, 'memory') +
          `<div>${esc(simple ? X.MEMORY : `Memory: ${C.MEMORY_SIZE} words, [0]..[${C.MEMORY_SIZE - 1}], all starting at 0. Separate from the stack.`)}</div>` +
          '<div class="tip-ex"><code>[5]</code> is slot 5. <code>[R1]</code> is the slot whose number is in R1, and <code>[R1+2]</code> is 2 slots after that.</div>' +
          now + more('sec:operands');
      }
      const ctx = at && BB.assist.wordContext(this.editor.value, at.line - 1, at.index);
      if (at && !ctx) return null;
      const role = ctx && ctx.role;
      if (role === 'directive' && ctx.key === 'def') {
        return head('.def NAME value', 'constant') +
          `<div>Gives a number a name, so <code>.def FAST 4</code> lets you write <code>SPEED FAST</code>. Uses no ${simple ? 'coins' : 'cycles'}.</div>` + more('sec:basics');
      }
      if (role === 'directive' || role === 'preset') {
        const spec = BB.ISA.APPEARANCE[ctx.key];
        const what = { shape: 'body shape', drive: 'wheels or tracks', turret: 'turret style', color: 'paint color (first come, first served if two robots pick the same)', decal: 'paint job', badge: 'badge (shown by its name too)', trail: 'trail when it drives', boom: 'explosion when it is destroyed', shot: 'projectile style (looks only: every style flies and hits the same)' }[ctx.key] || 'look';
        return head(`.${ctx.key} preset`, 'appearance') +
          `<div>Picks your robot's ${what}. Choices: ${spec.choices.map((c) => `<code>${c}</code>`).join(', ')}${spec.numbers ? `, or a number from 1 to ${spec.numbers}` : ''} (default ${spec.default}). Looks only: it doesn't change how the robot plays.</div>` +
          more('sec:appearance');
      }
      if (role === 'constant') {
        const value = ctx.value !== undefined ? ` for <b>${esc(ctx.value)}</b>` : '';
        return head(word, 'constant') + `<div>A name you made${value} with <code>.def</code>. It never changes while the robot runs.</div>`;
      }
      if (role === 'label') {
        return head(`${word}:`, 'label') + '<div>A bookmark in your program. Jumps like <code>JMP</code> and <code>CALL</code> go here.</div>';
      }
      const ins = role && role !== 'instruction' ? null : BB.ISA.INSTRUCTION_MAP[W];
      if (ins) {
        const form = [ins.op, ins.args.join(', ')].filter(Boolean).join(' ');
        const cost = ins.cost > 1 ? `<span class="tip-cost">${ins.cost} ${simple ? 'coins' : 'cycles'}</span>` : '';
        return `<div class="tip-head"><code>${esc(form)}</code>${cost}</div>` +
          `<div>${esc((simple && X.instruction(W)) || ins.summary)}</div>` +
          `<div class="tip-ex">Example: <code>${esc(ins.example)}</code></div>` + more(`ins:${W}`);
      }
      const sensor = role && role !== 'sensor' ? null : BB.ISA.SENSOR_MAP[W];
      if (sensor) {
        return head(W, 'sensor') +
          `<div>${esc((simple && X.sensor(W)) || sensor.desc)}</div>` +
          (simple ? `<div class="tip-ex">Read it with <code>GET R0, ${W}</code></div>` : '') +
          (r ? live(this.world.sense(r, sensor.id)) : '') + more(`sensor:${W}`);
      }
      const reg = role && role !== 'register' ? null : /^R([0-7])$/.exec(W);
      if (reg) {
        return head(W, 'register') +
          `<div>${esc(simple ? X.REGISTER : 'One of 8 general-purpose 32-bit registers, R0..R7. Starts at 0.')}</div>` +
          (r ? live(r.vm.regs[reg[1]]) : '') + more('sec:basics');
      }
      return null;
    }

    // ------------------------------------------------------------ tournament

    /** True (with a message) while a tournament is on: robots and code stay as they were entered. */
    tourLocked() {
      if (!this.tour) return false;
      this.flash('Robots and code are locked during a tournament, so every round is fair. To change them, open 🏆 Tournament and end it.', 6000);
      return true;
    }

    /** The robots in the tournament with their results, best first. */
    tourStandings() {
      return BB.tournament.standings(this.entries.filter((e) => e.places).map((e) => {
        const { name, color } = e.look || { name: e.compiled.name, color: '#444' };
        return { entry: e, name, color, places: e.places };
      }));
    }

    /** Entries that play the current round: everyone, or in a tiebreak only those tied for first. */
    tourPlayers() {
      const { round, rounds } = this.tour;
      if (round <= rounds) return this.entries.filter((e) => e.places);
      return this.entries.filter((e) => e.places && e.places[round - 1] !== null
        && (e.places.length >= round || this.tourLeaders().includes(e)));
    }

    /**
     * A robot keeps its name and color for the whole tournament. The arena hands out "(2)" for a repeated
     * name and automatic colors by position, so both would change when only the tied robots play a tiebreak.
     */
    keepLooks() {
      for (const r of this.world.robots) {
        const e = this.entry(r.entryId);
        if (e.look) { r.name = e.look.name; r.color = e.look.color; } else e.look = { name: r.name, color: r.color };
      }
    }

    tourLeaders() { return this.tourStandings().filter((row) => row.rank === 1).map((row) => row.entry); }

    /** Every round is played and one robot is ahead of the rest. */
    get tourFinished() {
      const t = this.tour;
      return !!t && t.scored && t.round >= t.rounds && this.tourLeaders().length === 1;
    }

    tourRoundName() {
      const { round, rounds } = this.tour;
      return round > rounds ? 'Tiebreak' : `Round ${round} of ${rounds}`;
    }

    tourRunLabel() {
      const t = this.tour;
      if (this.tourIntro != null) return '❚❚ Pause';
      if (this.tourFinished) return '🏆 Finished';
      if (t.scored) return t.round >= t.rounds ? '▶ Play tiebreak'
        : `▶ Next round${this.tourWait != null ? ` (${Math.min(10, Math.ceil(this.tourWait / 1000))})` : ''}`;
      return this.world && this.world.tick > 0 ? '▶ Resume' : t.round > t.rounds ? '▶ Start tiebreak' : `▶ Start round ${t.round}`;
    }

    /** Begin a tournament with the robots `ids`, which must all assemble. */
    startTournament(ids, rounds, auto = false) {
      const players = this.entries.filter((e) => ids.includes(e.id) && !e.compiled.errors.length);
      if (players.length < 2) { this.flash('A tournament needs at least 2 working robots.'); return false; }
      if (this.mission) this.exitMission();
      this.mode = 'ffa';
      $('#mode-type').value = 'ffa';
      for (const e of this.entries) { e.places = players.includes(e) ? [] : null; e.look = null; }
      this.tour = { rounds, round: 1, scored: false, auto };
      if (!this.selected || !this.entries.includes(this.selected)) this.select(players[0].id);
      this.beginRound();
      if (this.wrongSong()) this.changeSong(); // started from the final scoreboard: its song is over
      this.flash(this.arenaFull ? 'Round 1 is ready. Press ▶ Start.' : 'Round 1 is ready. Press F for full screen, then ▶ Start.', 6000);
      return true;
    }

    /** Fresh starting positions for the current round. The seed is saved, so a reload replays the same round. */
    beginRound() {
      $('#seed').value = String(randomSeed());
      this.persist();
      this.resetMatch();
    }

    /** Set up the next round. It starts by itself after a short hold, so each round is one click. */
    nextRound() {
      if (this.tourFinished) { this.flash(TOUR_OVER); return; }
      this.tour.round++;
      this.tour.scored = false;
      this.beginRound();
      this.tourIntro = TOUR_INTRO;
      this.changeSong(); // every round gets its own song
      this.updatePanels(true);
    }

    /** With "play all rounds automatically" on, count down to the next round. A tiebreak waits for a click. */
    startCountdown() {
      const t = this.tour;
      this.tourWait = t && t.auto && t.scored && t.round < t.rounds ? TOUR_WAIT : null;
    }

    /** Stop the countdown: the scoreboard stays until Next round is pressed. Later rounds still count down. */
    holdCountdown() {
      this.tourWait = null;
      this.updatePanels(true);
    }

    /** Each frame: run the hold before a round and the countdown after one. Both wait while a dialog is open. */
    tickTournament(elapsed) {
      if (!this.tour || !$('#tournament').hidden || !$('#shortcuts').hidden) return;
      if (this.tourIntro != null) {
        this.tourIntro -= elapsed;
        if (this.tourIntro > 0) return;
        this.tourIntro = null;
        this.running = true;
        this.updatePanels(true);
      } else if (this.tourWait != null) {
        this.tourWait -= elapsed;
        if (this.tourWait <= 0) this.nextRound();
      }
    }

    /** The checkbox in the 🏆 window, which also works part-way through a tournament. */
    setTourAuto(on) {
      if (!this.tour) return; // not started yet: Start reads the checkbox
      this.tour.auto = on;
      this.persist();
      this.startCountdown();
    }

    /** Once per round, when its match ends: save where every robot finished. */
    checkRoundResult() {
      if (!this.tour || this.tour.scored || !this.world.over) return;
      const placed = new Map(BB.tournament.placements(this.world).map((p) => [p.robot.entryId, p.place]));
      for (const e of this.entries) if (e.places) e.places.push(placed.get(e.id) || null);
      this.tour.scored = true;
      this.running = false;
      this.persist();
      this.startCountdown();
      if (!this.tourFinished) return;
      this.partyAt = performance.now() + 1300; // as the scoreboard fades in
      this.changeSong(); // the champion's own
    }

    /**
     * New tournament on the final scoreboard: the same robots, rounds and arena, from 0 points. It asks
     * by changing its own label, since a confirm box would make the browser leave full screen.
     */
    playAgain() {
      if (!this.tourFinished) return;
      if (!this.askedAgain) {
        this.askedAgain = true;
        clearTimeout(this.againTimer);
        this.againTimer = setTimeout(() => { this.askedAgain = false; }, 6000);
      } else {
        this.askedAgain = false;
        const { rounds, auto } = this.tour;
        this.startTournament(this.entries.filter((e) => e.places).map((e) => e.id), rounds, auto);
      }
      this.updatePanels(true);
    }

    endTournament() {
      const played = this.entries.some((e) => e.places && e.places.length);
      if (played && !confirm('End the tournament? Its scores will be cleared. Your robots stay.')) return;
      this.tour = null;
      for (const e of this.entries) e.places = e.look = null;
      this.songOver = this.song === FINAL_SONG; // it belongs to the tournament: the next match gets another
      this.rosterChanged();
      this.showTournament(false);
      this.flash('Tournament ended. Robots and code are unlocked.');
    }

    /** ↺ Reset and R: a round that is already scored can't be played again for more points. */
    resetByHand() {
      if (this.tour && this.tour.scored) this.flash(this.tourFinished ? TOUR_OVER : 'This round is already scored. Press Next round.');
      else this.resetMatch();
    }

    /** Standings as a table; `latest` adds each robot's result in the round just played. */
    tourTable(latest) {
      const { pointsFor } = BB.tournament;
      const row = (s) => {
        const place = s.places[s.places.length - 1];
        const now = !latest ? '' : `<td>${place ? `${ordinal(place)} · +${pointsFor(place)}` : '–'}</td>`;
        return `<tr class="${s.rank === 1 && s.points ? 'first' : ''}"><td>${s.rank}</td><td><span class="swatch" style="display:inline-block;background:${s.color}"></span> ${esc(s.name)}</td>${now}<td>${s.wins}</td><td class="total">${s.points}</td></tr>`;
      };
      return `<table class="tour-table"><thead><tr><th scope="col">#</th><th scope="col">Robot</th>${latest ? '<th scope="col">This round</th>' : ''}<th scope="col">1st places</th><th scope="col">Points</th></tr></thead><tbody>${this.tourStandings().map(row).join('')}</tbody></table>`;
    }

    /** The end of a tournament: the winning robot, live on the scoreboard, and confetti when it has just won. */
    celebrate(now) {
      if (!this.tourFinished) {
        if (this.confettiShown) { this.confettiShown = false; $('#tour-confetti').hidden = true; }
        return;
      }
      const confetti = $('#tour-confetti');
      const still = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
      const party = this.partyAt != null && !still;
      if (confetti.hidden === party) confetti.hidden = !party;
      this.confettiShown = party;
      if (!party && now - (this.lastChampionDraw || 0) < 66) return; // after the confetti, 15 frames a second will do
      this.lastChampionDraw = now;
      const [winner] = this.tourStandings(), robot = this.robotFor(winner.entry.id), canvas = $('#tour-champion');
      if (canvas && robot) this.renderer.drawChampion(canvas, robot, still ? 0 : now);
      if (party && !this.renderer.drawConfetti(confetti, now - this.partyAt, winner.color)) this.partyAt = null;
    }

    /** The final scoreboard: the winner first and biggest, then everyone's totals. */
    championHtml() {
      const [s] = this.tourStandings();
      return `<div class="champion" style="--c:${s.color}"><canvas id="tour-champion" aria-hidden="true"></canvas>
        <div><p class="champion-label">🏆 Tournament champion</p><h2>${esc(s.name)}</h2>
        <p class="champion-score">${s.points} points · ${s.wins} ${s.wins === 1 ? 'round' : 'rounds'} won</p></div></div>${this.tourTable(false)}`;
    }

    /** The scoreboard over the arena after a round. */
    tourBoardHtml() {
      const t = this.tour, leaders = this.tourLeaders(), last = t.round >= t.rounds;
      const nameOf = (e) => this.tourStandings().find((s) => s.entry === e).name;
      const title = last ? `Tied for first: ${leaders.map((e) => esc(nameOf(e))).join(' and ')}` : `${this.tourRoundName()}: results`;
      const note = last ? 'Only the tied robots play the tiebreak' : '3 points for 1st, 2 for 2nd, 1 for 3rd';
      const map = `${esc(BB.World.ARENAS[this.world.arena].label)} arena, seed ${this.world.seed}`;
      const top = this.tourFinished ? this.championHtml() : `<h2>${title}</h2><p>${note} · ${map}</p>${this.tourTable(true)}`;
      return `<div class="panel${this.tourFinished ? ' final' : ''}">${top}${
        this.tourFinished ? `<div class="welcome-actions"><button class="primary" data-tour="again">${this.askedAgain ? 'Clear these scores and start over?' : '🏆 New tournament'}</button>${
          this.arenaFull ? '<button data-tour="leave">Exit full screen</button>' : ''}</div>`
        : `<div class="welcome-actions"><button class="primary" data-tour="next"></button>${
          this.tourWait != null ? '<button data-tour="hold">❚❚ Pause</button>' : ''}</div>`}</div>`;
    }

    /** The scoreboard, the points beside a full-screen arena, and the toolbar button. Rebuilt only on change. */
    updateTournament() {
      const t = this.tour, set = (sel, html) => {
        const el = $(sel);
        el.hidden = !html;
        if (el.tourHtml === html) return;
        el.tourHtml = html;
        el.innerHTML = html;
      };
      set('#tour-board', t && t.scored ? this.tourBoardHtml() : '');
      // The label counts down inside the same button: replacing the button could swallow a click on it.
      const next = t && t.scored ? $('#tour-board [data-tour="next"]') : null;
      if (next && next.textContent !== this.tourRunLabel()) next.textContent = this.tourRunLabel();
      set('#tour-intro', t && this.tourIntro != null ? `<b>${this.tourRoundName()}</b>` : '');
      set('#tour-strip', t && !t.scored ? `<b>${this.tourRoundName()}</b><ol>${this.tourStandings().map((s) =>
        `<li><span class="swatch" style="background:${s.color}"></span><span>${esc(s.name)}</span><b>${s.points}</b></li>`).join('')}</ol>` : '');
      const label = t ? `🏆 ${this.tourRoundName()}` : '🏆 Tournament';
      if ($('#btn-tournament').textContent !== label) $('#btn-tournament').textContent = label;
      $('#fs-dice').hidden = !!t;
      $('#fs-run').hidden = $('#fs-reset').hidden = this.tourFinished; // nothing left for them to do: see the scoreboard's buttons
    }

    /** The tournament dialog: choose robots and rounds, or see the standings and end it. */
    showTournament(open) {
      const box = $('#tournament');
      if (!open) {
        box.hidden = true;
        $('#btn-tournament').blur();
        return;
      }
      if (this.running) this.toggleRun(); // the match waits while the dialog covers it
      $('#tour-card').innerHTML = this.tour ? this.tourStatusHtml() : this.tourSetupHtml();
      box.hidden = false;
      $('#tour-main').focus();
    }

    tourStatusHtml() {
      return `<h2 id="tour-title">🏆 Tournament: ${this.tourRoundName()}</h2>${this.tourTable(false)}
        <p class="muted">Robots and code are locked until the tournament ends. Scores are saved in this browser.</p>
        ${this.tourAutoBox(this.tour.auto)}
        <div class="welcome-actions"><button id="tour-main" class="primary" data-tour="close">Back to the match</button>
          <button data-tour="end">End tournament…</button></div>`;
    }

    tourAutoBox(on) {
      return `<label class="tour-auto"><input type="checkbox" id="tour-auto"${on ? ' checked' : ''}> <span>Play all rounds automatically<small>The scoreboard shows for 10 seconds, then the next round starts by itself.</small></span></label>`;
    }

    tourSetupHtml() {
      const isExample = (e) => this.isExample(e);
      const works = (e) => !e.compiled.errors.length;
      // A renamed or repainted example is allowed, but the organizer should know.
      const examples = BB.EXAMPLES.map((ex) => this.compile(ex.source));
      const copyOf = (e) => examples.find((ex) => sameInstructions(ex.program, e.compiled.program));
      // Teams' own robots are ticked; the built-in examples only when there aren't two of those.
      const own = this.entries.filter((e) => works(e) && !isExample(e)).length >= 2;
      const players = this.entries.map((e) => {
        const [note, cls] = !works(e) ? ['has errors, can\'t play', 'bad']
          : e.draft !== e.source ? ['unapplied edits won\'t be used', 'warn'] : isExample(e) ? ['built-in example', '']
          : copyOf(e) ? [`same code as ${esc(copyOf(e).name)}`, 'warn'] : ['ready', ''];
        const on = works(e) && !(own && isExample(e));
        return `<li><label><input type="checkbox" data-player="${e.id}"${on ? ' checked' : ''}${works(e) ? '' : ' disabled'}> <b>${esc(e.compiled.name)}</b><span class="note ${cls}">${note}</span></label></li>`;
      }).join('');
      return `<h2 id="tour-title">🏆 Tournament</h2>
        <p>Every ticked robot plays each round, all against all, from new random starting positions. 1st place scores 3 points, 2nd scores 2 and 3rd scores 1. Most points wins.</p>
        <ul class="tour-players">${players || '<li class="muted">No robots yet. Load your .asm files first.</li>'}</ul>
        <div class="tour-options">
          <label>Rounds <select id="tour-rounds">${TOUR_ROUNDS.map((n) => `<option${n === TOUR_DEFAULT ? ' selected' : ''}>${n}</option>`).join('')}</select></label>
          <label>Arena <select id="tour-arena">${Object.entries(BB.World.ARENAS).map(([key, a]) => `<option value="${key}"${key === TOUR_ARENA ? ' selected' : ''}>${esc(a.label)}</option>`).join('')}</select></label>
        </div>
        ${this.tourAutoBox(false)}
        <div class="welcome-actions"><button id="tour-main" class="primary" data-tour="start">Start tournament</button><button data-tour="close">Cancel</button></div>`;
    }

    tournamentAction(action) {
      if (action === 'close') this.showTournament(false);
      else if (action === 'end') this.endTournament();
      else if (action === 'next') this.toggleRun();
      else if (action === 'hold') this.holdCountdown();
      else if (action === 'again') this.playAgain();
      else if (action === 'leave') this.setArenaFull(false);
      else if (action === 'start') {
        const ids = [...document.querySelectorAll('#tour-card [data-player]')].filter((x) => x.checked).map((x) => Number(x.dataset.player));
        $('#arena-type').value = $('#tour-arena').value;
        if (this.startTournament(ids, Number($('#tour-rounds').value), $('#tour-auto').checked)) this.showTournament(false);
      }
    }

    /** A saved tournament, or null when the save is damaged or its robots are gone. */
    static cleanTour(t, entries) {
      const count = (n, max) => Number.isInteger(n) && n >= 1 && n <= max;
      if (!t || !count(t.rounds, 100) || !count(t.round, 1000) || entries.filter((e) => e.places).length < 2) return null;
      return { rounds: t.rounds, round: t.round, scored: !!t.scored, auto: !!t.auto };
    }

    /** A saved tournament name and color, or null (then the next match hands them out again). */
    static cleanLook(look) {
      return look && typeof look.name === 'string' && look.name && BB.World.COLORS.includes(look.color) ? { name: look.name, color: look.color } : null;
    }

    /** Saved finishing places (null = sat out that round), or null for a robot that isn't in the tournament. */
    static cleanPlaces(places) {
      return Array.isArray(places) ? places.map((n) => (Number.isInteger(n) && n > 0 ? n : null)) : null;
    }

    // ------------------------------------------------------------ missions

    /**
     * Play mission `id`. focus: true when started from the keyboard; the button that started it
     * is gone (redrawn, disabled or hidden), so focus moves to the mission's heading instead of
     * falling to the page. Mouse starts leave focus alone, so Space keeps meaning Start/Pause.
     */
    startMission(id, { focus = false } = {}) {
      const def = BB.MISSIONS.find((m) => m.id === id);
      if (!def || this.tourLocked()) return;
      this.persist(); // keep the current mission's latest edits before switching
      const n = BB.MISSIONS.indexOf(def) + 1;
      const { source, draft, breakpoints } = this.missionCodeFor(def);
      if (this.mission !== def) { this.hintOpen = false; this.showAnswer = null; }
      this.mission = def;
      this.missionEntry = this.makeEntry(`mission-${n}-${id}.asm`, source, { id: BB.MISSION_ENTRY_ID, draft, breakpoints, keepName: true });
      this.select(BB.MISSION_ENTRY_ID);
      this.resetMatch();
      this.renderMissionBar();
      this.renderMissions();
      if (focus) this.focusMissionHeading();
    }

    /** Keyboard focus to the mission bar's heading (it has tabindex="-1"). */
    focusMissionHeading() {
      const head = $('#mb-head');
      if (head && !$('#mission-bar').hidden) head.focus();
    }

    /**
     * The mission bar's buttons. keyboard: activated by Enter/Space, so focus is moved somewhere
     * sensible after the button it was on disappears.
     */
    missionBarAction(action, { keyboard = false } = {}) {
      if (!this.mission) return;
      if (action === 'next') {
        const next = BB.MISSIONS[BB.MISSIONS.indexOf(this.mission) + 1];
        if (next) this.startMission(next.id, { focus: keyboard });
      } else if (action === 'restart') {
        this.restartMissionCode({ focus: keyboard });
      } else if (action === 'answer') {
        this.showAnswer = this.mission.id;
        this.hintOpen = true;
        this.renderMissionBar();
        const answer = $('#mb-answer');
        if (keyboard && answer) answer.focus(); // the button became the answer: read it next
      } else {
        this.select(this.entries.length ? this.entries[0].id : null);
        // Back to the player's own robot: its code, or "+ New robot" when there is none.
        if (keyboard) { if (this.selected) this.editor.focus(); else $('#btn-new').focus(); }
      }
    }

    /**
     * A mission's saved code as { source, draft }. The arena always runs code
     * that assembles: the last applied version, else the starter. An unfinished
     * edit comes back as the draft, so it is never lost and never empties the arena.
     */
    missionCodeFor(def) {
      const saved = this.missionState.code[def.id];
      let source = def.starter, draft, breakpoints = [];
      if (typeof saved === 'string') {
        // Older saves kept only the editor text: run it if it assembles, else keep it as the draft.
        if (this.compile(saved).errors.length) draft = saved; else source = saved;
      } else if (saved && typeof saved === 'object') {
        if (typeof saved.source === 'string' && !this.compile(saved.source).errors.length) source = saved.source;
        if (typeof saved.draft === 'string') draft = saved.draft;
        // Breakpoints are lines of the draft; older saves have none.
        breakpoints = cleanLines(saved.breakpoints);
      }
      return { source, draft: draft ?? source, breakpoints };
    }

    exitMission() {
      this.persist(); // keep edits made just before leaving
      this.mission = null;
      this.missionEntry = null;
      this.renderMissionBar();
      this.renderMissions();
    }

    /** Throw away the player's code for this mission and start from the starter. */
    restartMissionCode({ focus = false } = {}) {
      if (!this.mission || !confirm('Start this mission over? Your changes to its code will be lost.')) return;
      this.missionEntry.source = this.missionEntry.draft = this.mission.starter; // startMission saves, then reloads, this
      this.missionEntry.breakpoints.clear(); // they were lines of the old code
      this.startMission(this.mission.id, { focus });
    }

    renderMissions() {
      const box = $('#missions');
      const done = new Set(this.missionState.done);
      const all = BB.MISSIONS.every((m) => done.has(m.id));
      const card = (m) => {
        const i = BB.MISSIONS.indexOf(m), active = this.mission === m;
        const label = active ? 'Playing' : done.has(m.id) ? 'Play again' : 'Start';
        return `<li class="${done.has(m.id) ? 'done' : ''} ${active ? 'active' : ''}">
          <span class="m-num">${done.has(m.id) ? '✓' : i + 1}</span>
          <div class="m-body"><b>${esc(m.title)}</b><div class="m-goal">${esc(m.goal)}</div><div class="m-teaches">Teaches: ${esc(m.teaches)}</div></div>
          <button data-mission="${m.id}" ${active ? 'disabled' : ''} class="${!active && !done.has(m.id) ? 'primary' : ''}">${label}</button>
        </li>`;
      };
      const units = BB.MISSION_UNITS.map((u, n) => {
        const ms = u.ids.map((id) => BB.MISSIONS.find((m) => m.id === id));
        const finished = ms.filter((m) => done.has(m.id)).length;
        return `<h3 class="unit-title">Unit ${n + 1}: ${esc(u.title)} <span class="unit-progress">${finished} / ${ms.length}</span></h3>
          <ol class="mission-list">${ms.map(card).join('')}</ol>`;
      }).join('');
      rebuildKeepingFocus(box, `
        <p class="missions-intro">Short challenges that each teach one idea. Fix the starter code, then press <b>▶ Start</b>: it always runs the code in the editor.
          Hover over any instruction in the editor to see what it does, or open the Reference tab to see them all.</p>
        ${units}
        ${all ? '<p class="missions-done">🏆 All missions complete! Now build your own robot from scratch and battle your friends.</p>' : ''}
        <p class="missions-reset"><button data-reset-progress title="For shared computers: clears the ✓ marks, hints and mission code saved in this browser">Reset mission progress…</button></p>`,
        '#tabbtn-missions');
    }

    /** Shared computers: clear the mission progress and mission code saved in this browser. The roster stays. */
    resetMissionProgress({ focus = false } = {}) {
      if (!confirm('Reset all mission progress? This clears the ✓ marks, unlocked hints and mission code saved in this browser. Your robots stay.')) return;
      this.missionState = { done: [], code: {}, fails: {} };
      this.hintOpen = false;
      this.showAnswer = null;
      if (this.mission) {
        this.missionEntry.source = this.missionEntry.draft = this.mission.starter;
        this.missionEntry.breakpoints.clear();
        // Saves the starter, then reloads it. This shows the Editor tab, so focus follows to the mission.
        this.startMission(this.mission.id, { focus });
      } else {
        this.persist();
        this.renderMissions(); // keeps focus on the redrawn Reset button
        if (focus) { const b = $('#missions [data-reset-progress]'); if (b) b.focus(); }
      }
      this.flash('Mission progress reset.');
    }

    renderMissionBar() {
      const bar = $('#mission-bar');
      const m = this.mission;
      bar.hidden = !m;
      if (!m) { rebuildKeepingFocus(bar, '', '#btn-run'); return; }
      const i = BB.MISSIONS.indexOf(m), next = BB.MISSIONS[i + 1];
      const passed = this.world && this.world.mission && this.world.mission.result && this.world.mission.result.ok;
      // Help grows with failed attempts: the hint, then a bigger hint (2 fails), then a working answer (4).
      const fails = this.missionState.fails[m.id] || 0;
      const more = fails >= 4 ? ' (more help is ready)' : fails >= 2 ? ' (a bigger hint is ready)' : '';
      const answer = fails < 4 ? ''
        : this.showAnswer === m.id ? `<p><b>A working answer:</b> try typing it in yourself, that's how it sticks!</p><pre class="mb-answer" id="mb-answer" tabindex="-1">${esc(m.solution)}</pre>`
        : '<p><button data-mb="answer">Show me a working answer</button></p>';
      // An attempt finishing redraws the bar: focus on one of its buttons stays on that button.
      rebuildKeepingFocus(bar, `
        <h2 class="mb-head" id="mb-head" tabindex="-1"><span class="mb-tag">Mission ${i + 1} of ${BB.MISSIONS.length}</span> <b>${esc(m.title)}</b>
          ${this.missionState.done.includes(m.id) ? '<span class="mb-done">✓ complete</span>' : ''}</h2>
        <div class="mb-goal">${esc(m.goal)}</div>
        <details class="mb-hint"${this.hintOpen ? ' open' : ''}><summary>Need a hint?${more}</summary>
          <p>${esc(m.hint)}</p>
          ${fails >= 2 ? `<p><b>Bigger hint:</b> ${esc(m.hint2)}</p>` : ''}
          ${answer}</details>
        <div class="mb-actions">
          ${passed && next ? `<button data-mb="next" class="primary">Next mission: ${esc(next.title)} →</button>` : ''}
          <button data-mb="restart" title="Throw away your changes and load the starter code again">Start over</button>
          <button data-mb="exit" title="Go back to your own robots">Exit mission</button>
        </div>`, '#mb-head');
    }

    // ------------------------------------------------------------ persistence

    persist() {
      this.unsavedEdits = false;
      // Mission code goes into memory first, so it survives switching missions even when saving fails.
      // Both versions: the last applied code (what the arena runs) and the editor text.
      if (this.missionEntry) {
        const me = this.missionEntry;
        this.missionState.code[this.mission.id] = { source: me.source, draft: me.draft, breakpoints: [...me.breakpoints] };
      }
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify({
          seed: $('#seed').value,
          arena: $('#arena-type').value,
          mode: this.mode,
          simple: this.simple,
          focus: this.renderer.focus,
          tour: this.tour,
          calm: this.calmChoice, // null: not chosen by hand, so it follows Simple view
          entries: this.entries.map((e) => ({ filename: e.filename, keepName: !!e.keepName, source: e.source, draft: e.draft, team: e.team, places: e.places || null, look: e.look || null, breakpoints: [...e.breakpoints] })),
        }));
        localStorage.setItem(MISSION_KEY, JSON.stringify(this.missionState));
      } catch (_) {
        // Private window, storage turned off or full: say so once, so nobody loses work by surprise.
        if (!this.saveWarned) {
          this.saveWarned = true;
          this.flash('Your work isn\'t being saved in this browser (private window, or storage is full). Use 💾 Save .asm to keep a copy.', 8000);
        }
      }
    }

    /**
     * Calm effects: the hand-picked setting if there is one, otherwise on in Simple view
     * or when the computer asks for less motion.
     */
    applyCalm() {
      const lessMotion = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;
      this.renderer.calm = this.calmChoice != null ? this.calmChoice : this.simple || lessMotion;
      $('#calm-effects').checked = this.renderer.calm;
    }

    restore() {
      let saved = null;
      try { saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null'); } catch (_) { saved = null; }
      try {
        const m = JSON.parse(localStorage.getItem(MISSION_KEY) || 'null');
        if (m && Array.isArray(m.done)) this.missionState.done = m.done.filter((id) => BB.MISSIONS.some((x) => x.id === id));
        if (m && m.code && typeof m.code === 'object') this.missionState.code = m.code;
        if (m && m.fails && typeof m.fails === 'object') {
          for (const [id, n] of Object.entries(m.fails)) if (Number.isInteger(n) && n > 0) this.missionState.fails[id] = n;
        }
      } catch (_) { /* keep the empty mission state */ }
      if (saved && typeof saved.simple === 'boolean') this.simple = saved.simple;
      this.renderer.focus = !(saved && saved.focus === false);
      $('#focus-shots').checked = this.renderer.focus;
      this.calmChoice = saved && typeof saved.calm === 'boolean' ? saved.calm : null;
      this.applyCalm();
      $('#simple-view').checked = this.simple;
      document.body.classList.toggle('simple', this.simple);
      $('.inspector').open = !this.simple;
      // Match settings come back even when the roster was emptied: only the robots fall back to the examples.
      if (saved && typeof saved === 'object') {
        if (saved.seed) $('#seed').value = String(cleanSeed(saved.seed));
        if (BB.World.ARENAS[saved.arena]) $('#arena-type').value = saved.arena;
        if (MODES[saved.mode]) this.mode = saved.mode;
      }
      $('#mode-type').value = this.mode;
      if (saved && Array.isArray(saved.entries)) {
        for (const raw of saved.entries) {
          const entry = App.cleanSavedEntry(raw);
          if (!entry) continue; // damaged: nothing to restore
          const added = this.addEntry(entry.filename, entry.source, { select: false, draft: entry.draft, team: entry.team, breakpoints: entry.breakpoints, keepName: App.savedKeepName(raw) });
          if (!added.compiled.errors.length) {
            added.places = App.cleanPlaces(raw.places);
            added.look = App.cleanLook(raw.look);
          }
        }
      }
      this.tour = App.cleanTour(saved && saved.tour, this.entries);
      if (!this.tour) for (const e of this.entries) e.places = e.look = null;
      // First visit, an emptied roster, or a save too damaged to use: start with the examples.
      if (!this.entries.length) {
        for (const ex of BB.EXAMPLES) this.addEntry(ex.file, ex.source, { select: false });
      }
      this.select(this.entries.length ? this.entries[0].id : null);
    }

    // ------------------------------------------------------------ wiring

    bindControls() {
      $('#btn-run').onclick = $('#fs-run').onclick = (ev) => this.clickRun(ev);
      $('#btn-step').onclick = () => this.stepOnce();
      $('#btn-reset').onclick = () => this.resetByHand();
      $('#btn-dice').onclick = $('#fs-dice').onclick = () => { $('#seed').value = randomSeed(); this.rosterChanged(); };
      // The box shows the seed the match really uses: 0, -5 or a blank box becomes 1.
      $('#seed').onchange = () => { $('#seed').value = String(cleanSeed($('#seed').value)); this.rosterChanged(); };
      const arenaSel = $('#arena-type');
      arenaSel.innerHTML = Object.entries(BB.World.ARENAS)
        .map(([key, a]) => `<option value="${key}" title="${esc(a.desc)}">${esc(a.label)}</option>`).join('');
      arenaSel.onchange = () => this.rosterChanged();
      const modeSel = $('#mode-type');
      modeSel.innerHTML = Object.entries(MODES).map(([key, m]) => `<option value="${key}">${esc(m.label)}</option>`).join('');
      modeSel.onchange = () => this.setMode(modeSel.value);

      const speed = $('#speed');
      speed.max = SPEEDS.length - 1;
      speed.value = this.speedIndex;
      const showSpeed = () => {
        const s = SPEEDS[this.speedIndex];
        $('#speed-label').textContent = `${s}× · ${Math.round(s * 60)}/s`;
        speed.title = `${s}× speed, ${Math.round(s * 60)} ticks per second`;
      };
      speed.oninput = () => { this.speedIndex = Number(speed.value); showSpeed(); };
      showSpeed();

      $('#show-scans').onchange = (ev) => { this.renderer.showScans = ev.target.checked; };
      $('#focus-shots').onchange = (ev) => { this.renderer.focus = ev.target.checked; this.persist(); };
      // Once ticked or unticked by hand, Calm effects stays that way; until then it follows Simple view.
      $('#calm-effects').onchange = (ev) => { this.calmChoice = ev.target.checked; this.applyCalm(); this.persist(); };
      $('#show-counts').onchange = (ev) => { this.showCounts = ev.target.checked; this.updateDebug(); };
      $('#simple-view').onchange = (ev) => {
        this.simple = ev.target.checked;
        document.body.classList.toggle('simple', this.simple);
        this.inspectorShut = false;
        $('.inspector').open = !this.simple;
        this.applyCalm();
        this.persist(); this.updateDebug(); this.buildReference();
      };
      $('.inspector summary').addEventListener('click', () => { this.inspectorShut = $('.inspector').open; }); // open now: this click closes it
      // Simple view tucks the match settings away; this shows or hides them.
      $('#btn-settings').onclick = () => {
        const open = document.body.classList.toggle('show-settings');
        $('#btn-settings').classList.toggle('active', open);
      };

      // Reference: search as you type, and jump to a section.
      $('#ref-search').addEventListener('input', (ev) => this.filterReference(ev.target.value));
      $('#ref-jump').addEventListener('click', (ev) => {
        const b = ev.target.closest('[data-sec]');
        if (!b) return;
        if ($('#ref-search').value) { $('#ref-search').value = ''; this.filterReference(''); }
        // Scroll the section's heading to just below the sticky search bar (its height varies as buttons wrap).
        const panel = $('#tab-reference'), sec = document.getElementById(`ref-sec-${b.dataset.sec}`);
        panel.scrollTop += sec.getBoundingClientRect().top - $('.ref-tools').getBoundingClientRect().bottom - 6;
      });

      // Insert menu: ready-made code patterns, at the cursor.
      const insert = $('#insert-select');
      insert.innerHTML = '<option value="">➕ Insert code…</option>' +
        BB.SNIPPETS.map((s) => `<option value="${s.id}">${esc(s.title)}</option>`).join('');
      actionSelect(insert, () => {
        const s = BB.SNIPPETS.find((x) => x.id === insert.value);
        insert.value = '';
        if (!s || !this.selected) return;
        this.insertSnippet(s);
      });

      // Shortcuts list: the ? button or key; Close, Esc or a click outside the card closes it.
      $('#btn-fullscreen').onclick = () => this.setArenaFull(!this.arenaFull);
      $('#fs-exit').onclick = () => this.setArenaFull(false);
      $('#fs-reset').onclick = () => this.resetByHand();
      $('#fs-music').onclick = () => this.setMusicOn(!this.musicOn);
      // Off until someone turns it on: a lab full of laptops shouldn't all start playing at once.
      try { this.musicOn = localStorage.getItem(MUSIC_KEY) === 'on'; } catch (_) { this.musicOn = false; }
      this.showMusicButton();
      // The browser's own way out (Esc) only tells us through this event.
      document.addEventListener('fullscreenchange', () => {
        if (document.fullscreenElement) this.nativeFull = true;
        else if (this.nativeFull) { this.nativeFull = false; this.setArenaFull(false); }
      });
      $('#btn-tournament').onclick = () => this.showTournament(true);
      for (const sel of ['#tournament', '#tour-board']) {
        $(sel).addEventListener('click', (ev) => {
          const b = ev.target.closest('[data-tour]');
          // New tournament asks for a second press: a double-click is still one.
          if (b && !(ev.detail > 1 && b.dataset.tour === 'again')) this.tournamentAction(b.dataset.tour);
        });
      }
      $('#tournament').addEventListener('change', (ev) => { if (ev.target.id === 'tour-auto') this.setTourAuto(ev.target.checked); });
      $('#btn-help').onclick = () => this.showShortcuts(true);
      $('#shortcuts-close').onclick = () => this.showShortcuts(false);
      $('#shortcuts').addEventListener('click', (ev) => { if (ev.target.id === 'shortcuts') this.showShortcuts(false); });

      this.bindSplitter();

      // First visit: a short welcome that points beginners at the missions.
      // ev.detail is 0 for Enter/Space on a button: those move focus on, mouse clicks don't.
      $('#welcome-mission').onclick = (ev) => { this.closeWelcome(); this.startMission(BB.MISSIONS[0].id, { focus: ev.detail === 0 }); };
      $('#welcome-explore').onclick = () => this.lookAround();
      $('#missions').addEventListener('click', (ev) => {
        const b = ev.target.closest('[data-mission]');
        if (b) this.startMission(b.dataset.mission, { focus: ev.detail === 0 });
        else if (ev.target.closest('[data-reset-progress]')) this.resetMissionProgress({ focus: ev.detail === 0 });
      });
      // Remember whether the hint box is open, so redrawing the bar after an attempt keeps it that way.
      $('#mission-bar').addEventListener('toggle', (ev) => {
        if (ev.target.classList.contains('mb-hint')) this.hintOpen = ev.target.open;
      }, true);
      $('#mission-bar').addEventListener('click', (ev) => {
        const b = ev.target.closest('[data-mb]');
        if (b) this.missionBarAction(b.dataset.mb, { keyboard: ev.detail === 0 });
      });
      this.editor.onNumbersRemoved(() => this.flash('Pasted without the line numbers: they aren\'t part of the code.'));
      this.editor.onGutterClick((line) => this.toggleBreakpoint(line));

      $('#btn-new').onclick = () => { if (this.tourLocked()) return; this.addEntry('newbot.asm', BB.NEW_ROBOT_TEMPLATE); this.persist(); this.resetMatch(); this.editor.focus(); };
      $('#btn-load').onclick = () => $('#file-input').click();
      $('#file-input').onchange = (ev) => { this.loadFiles(ev.target.files); ev.target.value = ''; };

      const exSel = $('#example-select');
      exSel.innerHTML = '<option value="">+ Add example…</option>' +
        BB.EXAMPLES.map((ex, i) => `<option value="${i}">${esc(BB.assemble(ex.source).name)}: ${esc(ex.blurb)}</option>`).join('');
      actionSelect(exSel, () => {
        const ex = BB.EXAMPLES[Number(exSel.value)];
        exSel.value = '';
        if (!ex || this.tourLocked()) return;
        this.addEntry(ex.file, ex.source);
        this.persist();
        this.resetMatch();
      });

      $('#roster').addEventListener('click', (ev) => {
        const card = ev.target.closest('.card');
        if (!card) return;
        const id = Number(card.dataset.id);
        if (ev.target.closest('[data-act="remove"]')) { ev.stopPropagation(); this.removeEntry(id); return; }
        if (ev.target.closest('[data-act="dup"]')) { ev.stopPropagation(); this.duplicateEntry(id); return; }
        const pick = ev.target.closest('[data-team]');
        if (pick) { ev.stopPropagation(); this.setTeam(id, pick.dataset.team || null); return; }
        this.select(id);
      });

      let timer = null;
      this.editor.onChange((value) => {
        const e = this.selected;
        if (!e) return;
        this.moveBreakpoints(e, e.draft, value);
        e.draft = value;
        this.unsavedEdits = true; // saved by the timer below, or on pagehide if the tab closes first
        clearTimeout(timer);
        timer = setTimeout(() => { this.checkDraft(); this.persist(); }, 250);
      });
      $('#btn-apply').onclick = () => this.applyDraft();
      $('#btn-save').onclick = () => this.saveFile();
      // Code text size: A− / A+, remembered in this browser.
      let fontAt = FONT_SIZES.indexOf(13);
      try { const saved = FONT_SIZES.indexOf(Number(localStorage.getItem(FONT_KEY))); if (saved >= 0) fontAt = saved; } catch (_) { /* default size */ }
      const applyFont = (step) => {
        fontAt = Math.max(0, Math.min(FONT_SIZES.length - 1, fontAt + step));
        this.editor.setFontSize(FONT_SIZES[fontAt]);
        $('#btn-font-down').disabled = fontAt === 0;
        $('#btn-font-up').disabled = fontAt === FONT_SIZES.length - 1;
        try { localStorage.setItem(FONT_KEY, String(FONT_SIZES[fontAt])); } catch (_) { /* fine: resets next visit */ }
      };
      $('#btn-font-down').onclick = () => applyFont(-1);
      $('#btn-font-up').onclick = () => applyFont(1);
      applyFont(0);
      $('#btn-revert').onclick = () => {
        const e = this.selected;
        if (!e || e.draft === e.source) return;
        // Typed in as an edit, so onChange updates the draft and Ctrl+Z undoes a misclick.
        this.editor.replaceAll(e.source);
        this.checkDraft();
        this.persist();
        this.flash('Back to your last applied code. Changed your mind? Press Ctrl+Z.');
      };
      $('#trace').addEventListener('click', (ev) => {
        if (ev.target.closest('.trace-copy')) { this.copyTrace(); return; }
        const li = ev.target.closest('li[data-line]');
        if (li) this.editor.goToLine(Number(li.dataset.line));
      });
      $('#errors').addEventListener('click', (ev) => {
        const li = ev.target.closest('li[data-line]');
        if (li) this.editor.goToLine(Number(li.dataset.line));
      });
      // The same by keyboard: the rows are focusable (tabindex), Enter or Space jumps to the line
      // and the up and down arrows move between rows.
      for (const list of [$('#errors'), $('#trace')]) list.addEventListener('keydown', (ev) => this.onLineListKey(ev));

      const tabs = [...document.querySelectorAll('.tabs button')];
      for (const b of tabs) {
        b.onclick = () => this.showTab(b.dataset.tab);
        b.addEventListener('keydown', (ev) => {
          const to = tabKeyTarget(ev.key, tabs.indexOf(b), tabs.length);
          if (to < 0) return;
          ev.preventDefault();
          this.showTab(tabs[to].dataset.tab);
          tabs[to].focus();
        });
      }

      document.addEventListener('keydown', (ev) => {
        // A focused button handles Space/Enter natively, so the shortcuts would fire twice.
        const inField = /^(TEXTAREA|INPUT|SELECT|BUTTON|SUMMARY)$/.test(document.activeElement && document.activeElement.tagName);
        // A key held down repeats: only its first press counts, or Space would start and pause over and over.
        // "." may repeat (it steps tick by tick), and Tab keeps moving.
        if (ev.repeat && !inField && ev.key !== '.' && ev.key !== 'Tab') { if (ev.key === ' ') ev.preventDefault(); return; }
        // In an open dialog, Tab goes round its own buttons instead of wandering to the page behind it.
        const trapTab = (dialog) => {
          const items = [...dialog.querySelectorAll('button, [href], input, select, textarea')].filter((el) => !el.disabled);
          if (ev.key !== 'Tab' || !items.length) return;
          const first = items[0], last = items[items.length - 1];
          const inside = dialog.contains(document.activeElement);
          if (ev.shiftKey && (document.activeElement === first || !inside)) { ev.preventDefault(); last.focus(); }
          else if (!ev.shiftKey && (document.activeElement === last || !inside)) { ev.preventDefault(); first.focus(); }
        };
        // While the welcome card is open, Esc closes it ("look around first") and nothing else reacts.
        if (!$('#welcome').hidden) {
          if (ev.key === 'Escape') { ev.preventDefault(); this.lookAround(); }
          trapTab($('#welcome'));
          return;
        }
        // While the shortcuts list is open, Esc or ? closes it and nothing else reacts.
        if (!$('#shortcuts').hidden) {
          if (ev.key === 'Escape' || isHelpKey(ev)) { ev.preventDefault(); this.showShortcuts(false); }
          trapTab($('#shortcuts'));
          return;
        }
        if (!$('#tournament').hidden) {
          if (ev.key === 'Escape') { ev.preventDefault(); this.showTournament(false); }
          trapTab($('#tournament'));
          return;
        }
        if (!inField && isHelpKey(ev)) { ev.preventDefault(); this.showShortcuts(true); }
        else if ((ev.ctrlKey || ev.metaKey) && ev.key === 'Enter') { ev.preventDefault(); this.applyDraft(); }
        else if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 's') { ev.preventDefault(); this.saveFile(); }
        else if (ev.key === 'Escape' && this.arenaFull) { this.setArenaFull(false); }
        // Single keys only without Ctrl/Alt/⌘: Ctrl+R is the browser's reload, not Reset.
        else if (inField || ev.ctrlKey || ev.metaKey || ev.altKey) { /* not a shortcut */ }
        else if (ev.key === ' ') { ev.preventDefault(); if (this.tourWait != null) this.holdCountdown(); else this.toggleRun(); }
        else if (ev.key === '.') { this.stepOnce(); }
        else if (ev.key.toLowerCase() === 'f') { this.setArenaFull(!this.arenaFull); }
        else if (ev.key.toLowerCase() === 'm' && this.arenaFull) { this.setMusicOn(!this.musicOn); }
        else if (ev.key.toLowerCase() === 'r') {
          // A stray "r" shouldn't wipe a long match; the Reset button never asks. Not in full screen:
          // a confirm box makes the browser leave full screen, ending the competition view.
          const long = this.world && !this.world.over && this.world.tick > 600 && !this.arenaFull;
          if (!long || confirm('Reset the match? It will start again from the beginning.')) this.resetByHand();
        }
      });

      // Mouse clicks shouldn't leave buttons focused, so Space keeps meaning start/pause.
      document.addEventListener('click', (ev) => {
        const b = ev.target.closest('button');
        if (b && ev.detail > 0) b.blur();
      });

      // Another tab saving the same roster: the two would keep overwriting each other's work.
      window.addEventListener('storage', (ev) => {
        if ((ev.key !== STORAGE_KEY && ev.key !== MISSION_KEY) || this.otherTabWarned) return;
        this.otherTabWarned = true;
        this.flash('Battle Bots is open in another tab too. Both tabs save over each other, so close one of them to keep your work safe.', 10000);
      });
      // Save the very latest edits (the editor saves 250 ms after typing stops) when the page closes.
      // Only if this tab has typing not saved yet: an idle second tab must not overwrite newer work on close.
      window.addEventListener('pagehide', () => { if (this.unsavedEdits) this.persist(); });

      // Drag & drop .asm files anywhere on the page.
      // Only drags carrying files: dragging selected text inside the editor keeps working as normal.
      document.addEventListener('dragover', (ev) => {
        if (!dragHasFiles(ev.dataTransfer)) return;
        ev.preventDefault();
        document.body.classList.add('dropping');
      });
      document.addEventListener('dragleave', (ev) => { if (!ev.relatedTarget) document.body.classList.remove('dropping'); });
      document.addEventListener('drop', (ev) => {
        document.body.classList.remove('dropping');
        if (!dragHasFiles(ev.dataTransfer)) return;
        ev.preventDefault();
        if (ev.dataTransfer.files.length) this.loadFiles(ev.dataTransfer.files);
      });
    }
  }

  window.addEventListener('DOMContentLoaded', () => { BB.app = new App(); });
})(globalThis.BB = globalThis.BB || {});
