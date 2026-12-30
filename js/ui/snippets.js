/*
 * snippets.js — Ready-made code patterns for the editor's Insert menu, each
 * with beginner comments, and planInsert, which works out where one goes. No DOM
 * access: the editor makes the edit, and tests check every pattern at every cursor position.
 *
 * Labels inside a snippet are renamed (skip -> skip2) when the program
 * already uses the name (for a label or a constant), so inserting the same pattern twice still assembles.
 * A "; code here" comment marks where the student's own code goes: the cursor
 * waits on a fresh line under it (or after a pattern without one).
 */
(function (BB) {
  'use strict';

  const SNIPPETS = [
    {
      id: 'loop',
      title: 'Main loop',
      code: `main:
    ; your code here: it runs once every tick
    WAIT
    JMP  main`,
    },
    {
      id: 'if',
      title: 'IF (one choice)',
      code: `    GET  R0, HEALTH      ; read a sensor into a box
    CMP  R0, 30          ; compare it with a number
    JGE  skip            ; NOT below 30? skip the next part
    ; code here runs only when HEALTH is below 30
skip:`,
    },
    {
      id: 'ifelse',
      title: 'IF / ELSE (two choices)',
      code: `    GET  R0, FRONT       ; distance to whatever is ahead
    CMP  R0, 80
    JG   else_part       ; more than 80? jump to the ELSE part
    TURN 90              ; IF: 80 or less, so turn
    JMP  end_if          ; skip the ELSE part
else_part:
    SPEED 4              ; ELSE: more than 80, so drive
end_if:`,
    },
    {
      id: 'repeat',
      title: 'Repeat 5 times',
      code: `    MOV  R5, 0           ; R5 counts how many times
repeat:
    ; code here repeats 5 times
    INC  R5              ; count up by 1
    CMP  R5, 5
    JL   repeat          ; not 5 yet? go round again`,
    },
    {
      id: 'function',
      title: 'Function (CALL and RET)',
      code: '    CALL my_function     ; run the function, then come back here',
      // Goes at the end of the program: in the middle of a loop, the robot would run into it.
      tail: `; ---- my_function: a chunk of code you can CALL from anywhere ----
my_function:
    ; code here
    RET                  ; go back to the line after the CALL`,
    },
    {
      id: 'scan',
      title: 'Scan and fire',
      code: `    SCAN 20              ; look where the turret points
    GET  R1, SCAN_DIST   ; how far away? -1 = nobody found
    CMP  R1, -1
    JE   look_around     ; nobody: turn the turret instead
    GET  R2, SCAN_ANGLE  ; which way is the enemy?
    AIM  R2              ; point the turret at it
    FIRE
    JMP  scan_done
look_around:
    GET  R2, TURRET
    ADD  R2, 15
    AIM  R2              ; turn the turret a little more
scan_done:`,
    },
    {
      id: 'wall',
      title: 'Wall check',
      code: `    GET  R0, FRONT       ; distance to whatever is ahead
    CMP  R0, 80
    JG   path_clear      ; more than 80 away? carry on
    TURN 90              ; too close: turn away
path_clear:`,
    },
    {
      id: 'dodge',
      title: 'Dodge projectiles',
      code: `    RADAR                ; any projectiles flying at you?
    GET  R0, THREAT_DIST ; -1 = no danger
    CMP  R0, -1
    JE   no_danger
    TURN 90              ; danger: keep turning...
    SPEED 5              ; ...and drive fast
no_danger:`,
    },
  ];

  /** Labels and .def constants defined in `text` (upper case): the assembler keeps them in one set of names. */
  function namesIn(text) {
    const found = new Set();
    for (const line of text.split('\n')) {
      let code = line.replace(/[;#].*$/, '');
      let m;
      while ((m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*:/.exec(code))) {
        found.add(m[1].toUpperCase());
        code = code.slice(m[0].length);
      }
      const def = /^\s*\.(?:def|const|equ)\s+([A-Za-z_]\w*)/i.exec(code);
      if (def) found.add(def[1].toUpperCase());
    }
    return found;
  }

  /** `fn` applied to the code part of each line: a comment like "skip the next part" stays as written. */
  const mapCode = (text, fn) => text.split('\n').map((line) => {
    const c = line.search(/[;#]/);
    return c < 0 ? fn(line) : fn(line.slice(0, c)) + line.slice(c);
  }).join('\n');

  /** Snippet `id` as { code, tail }, with any label whose name `program` already uses renamed. */
  function partsFor(id, program) {
    const s = SNIPPETS.find((x) => x.id === id);
    if (!s) return null;
    const taken = namesIn(program);
    let { code, tail = '' } = s;
    for (const label of namesIn(`${code}\n${tail}`)) {
      if (!taken.has(label)) continue;
      let n = 2;
      while (taken.has(`${label}${n}`)) n++;
      const re = new RegExp(`\\b${label}\\b`, 'gi');
      const rename = (text) => mapCode(text, (body) => body.replace(re, (word) => `${word}${n}`));
      code = rename(code); tail = rename(tail);
      taken.add(`${label}${n}`);
    }
    return { code, tail };
  }

  /** Snippet `id`'s code in one piece, with clashing labels renamed. */
  function snippetFor(id, program = '') {
    const p = partsFor(id, program);
    return p && (p.tail ? `${p.code}\n\n${p.tail}` : p.code);
  }

  /** A snippet's "; code here" comment line, where the student's own code goes. */
  const isSnippetPlaceholder = (line) => /^[ \t]*; (your )?code here/.test(line);

  const ENDS_RE = /^(JMP|RET|HALT)$/;
  const LABEL_ONLY_RE = /^\s*[A-Za-z_]\w*\s*:/;

  /**
   * Where snippet `id` goes when the cursor is at `caret` in `text`, or null for an unknown id:
   *   text       the whole program afterwards
   *   cursor     where the student types next: an indented blank line under the pattern's
   *              "; code here" comment, or right after the pattern
   *   between    for a pattern in two places, the program with only the first one in
   *   note       { kind, line?, label? } when there is something to tell the student:
   *     'dead'     it can never run where it is (after `line`)
   *     'loop'     a main loop that cuts off other code, or is cut off itself (`second`: there already was one)
   *     'split'    it sits between a CMP and the jump that uses it
   *     'once'     it runs once, outside the program's loop
   *     'above'    it was put above `line`, because below it nothing runs
   *     'below'    it was put below `line`, to keep a CMP and its jump together
   *     'function' the CALL is at the cursor, the function at the end of the program
   *
   * It replaces the cursor's line if that is blank or a "; code here" comment, goes above
   * the line when the cursor is before its code, and below it otherwise, never above the
   * name and appearance header. From there it moves only if it would break: see 'above' and
   * 'below'. A register the code around it still needs is swapped for a free one.
   */
  function planInsert(text, caret, id) {
    const parts = partsFor(id, text);
    if (!parts) return null;
    let { code, tail } = parts;
    const A = BB.assist, lines = text.split('\n'), was = A.flow(text);
    const before = text.slice(0, caret).split('\n');
    const caretRow = before.length - 1, header = A.headerEnd(text), row = Math.max(caretRow, header);
    const line = lines[row] || '';
    const replace = row > header && (!line.trim() || isSnippetPlaceholder(line));
    const above = row > header && row === caretRow && !line.slice(0, before[caretRow].length).trim();
    const start = replace || above ? row : row + 1;
    let at = start, note = null; // the snippet goes in front of line `at`

    if (id !== 'loop') { // a main loop starts with a label, and brings its own ending
      // Right after a JMP, RET or HALT nothing runs: go above it instead.
      for (;;) {
        // (`WAIT` stands for the snippet, whose first line is never a label here.)
        const line = A.deadAfter([...lines.slice(0, at), '    WAIT'].join('\n'), at);
        if (!line) break;
        const ends = was.instrs.filter((ins) => ins.row < at).pop();
        if (LABEL_ONLY_RE.test(lines[ends.row])) { at = start; note = { kind: 'dead', line }; break; }
        at = ends.row;
        note = { kind: 'above', line };
      }
      // Between a CMP and the jump that uses it, the snippet's own CMP would change the answer: go below the jump.
      const live = (what) => was.instrs.length > 0 && was.live(what, was.indexAt(at));
      if (/^\s*CMP\b/m.test(code) && live('CMP') && was.instrs.some((ins) => ins.row < at)) {
        const from = at;
        let line = '';
        while (live('CMP')) {
          const ins = was.instrs.find((x) => x.row >= at);
          if (!ins || ENDS_RE.test(ins.op) || lines.slice(at, ins.row + 1).some((l) => LABEL_ONLY_RE.test(l))) { line = ''; break; }
          at = ins.row + 1;
          line = lines[ins.row].replace(/[;#].*$/, '').trim().replace(/\s+/g, ' ');
        }
        if (line) note = { kind: 'below', line };
        else { at = from; if (!note || note.kind !== 'dead') note = { kind: 'split' }; }
      }
      // Swap registers whose values are still needed.
      const inText = (t) => new Set((t.replace(/[;#].*$/gm, '').match(/\bR[0-7]\b/gi) || []).map((r) => r.toUpperCase()));
      const mine = inText(code), theirs = inText(lines.slice(1).join('\n'));
      const all = ['R7', 'R6', 'R5', 'R4', 'R3', 'R2', 'R1', 'R0']; // students reach for R0 first, so take the last ones
      for (const r of [...mine]) {
        if (!live(r)) continue;
        const free = all.find((x) => !mine.has(x) && !theirs.has(x)) || all.find((x) => !mine.has(x) && !live(x));
        if (!free) continue; // every register is busy
        code = code.replace(new RegExp(`\\b${r}\\b`, 'g'), free); // in comments too: "R5 counts how many times"
        mine.add(free);
      }
    }

    // The blank line for the student's own code, marked by its index in the part it belongs to.
    const open = (part) => {
      const ls = part.split('\n'), i = ls.findIndex(isSnippetPlaceholder);
      const k = i < 0 ? ls.length : i + 1;
      ls.splice(k, 0, i < 0 ? '    ' : /^\s*/.exec(ls[i])[0]);
      return { ls, k };
    };
    const main = tail ? { ls: code.split('\n'), k: 0 } : open(code);
    // Moved elsewhere, the blank line at the cursor stays.
    const out = [...lines.slice(0, at), ...main.ls, ...lines.slice(replace && at === start ? at + 1 : at)];
    let cursorRow = at + main.k, between = null;
    if (tail) {
      between = out.join('\n');
      while (!out[out.length - 1].trim()) out.pop();
      const last = A.flow(out.join('\n')).instrs.pop();
      // A program that just runs off its end starts again. Say so, or it would run into the function.
      const runsOff = !ENDS_RE.test(last.op) || out.slice(last.row + 1).some((l) => LABEL_ONLY_RE.test(l));
      if (runsOff) out.push('    JMP  0               ; back to the first instruction');
      const end = open(tail);
      cursorRow = out.length + 1 + end.k;
      out.push('', ...end.ls);
      if (!note) note = { kind: 'function' };
    }
    const result = out.join('\n'), now = A.flow(result);
    const i = now.indexAt(at);
    if (id === 'loop') {
      const second = was.instrs.some((ins, k) => ins.op === 'JMP' && ins.target <= k && was.reachable.has(k));
      const count = main.ls.filter((l) => /^\s*(WAIT|JMP)\b/.test(l)).length;
      if (!now.reachable.has(i) || now.reachable.size < was.reachable.size + count) {
        note = { kind: 'loop', second, label: main.ls[0].replace(':', '') };
      }
    } else if ((!note || note.kind === 'function') && now.reachable.has(i) && !now.repeats(i)
      && now.instrs.some((ins, k) => k > i && now.reachable.has(k) && ins.op === 'JMP' && ins.target <= k && ins.target > i)) {
      note = { kind: 'once' };
    }
    return { text: result, cursor: out.slice(0, cursorRow + 1).join('\n').length, between, note };
  }

  BB.SNIPPETS = SNIPPETS;
  BB.snippetFor = snippetFor;
  BB.isSnippetPlaceholder = isSnippetPlaceholder;
  BB.planInsert = planInsert;
})(globalThis.BB = globalThis.BB || {});
