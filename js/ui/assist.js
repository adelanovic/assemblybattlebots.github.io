/*
 * assist.js — Editing help with no DOM access, so tests can check it:
 *   completions(text, caret)  what autocomplete offers at the caret
 *   toggleComments(text, from, to)  Ctrl+/ on the lines touched by a selection
 *   wordContext(text, row, index)  what a hovered word means where it is written
 *   stripLineNumbers(text)  pasted code without the line numbers a PDF or web page printed beside it
 *   headerEnd(text), deadAfter(text, row)  where the Insert menu may put code, and whether it can run there
 *   flow(text)  which lines can run, which run again and again, and which registers are still needed at a line
 */
(function (BB) {
  'use strict';

  const { INSTRUCTIONS, INSTRUCTION_MAP, SENSORS } = BB.ISA;
  const REGISTERS = Array.from({ length: BB.CONFIG.NUM_REGS }, (_, i) => `R${i}`);

  /** First sentence of a description, for the short note beside a suggestion. */
  const firstSentence = (s) => (s ? s.split(/(?<=[.!?])\s/)[0] : '');

  /** Labels and constants defined anywhere in the program (as written), plus each constant's value. */
  function namesIn(text) {
    const labels = [], constants = [], values = Object.create(null);
    text.split('\n').forEach((line, i) => {
      if (i === 0) return; // line 1 is the robot's name
      let code = line.replace(/[;#].*$/, '');
      const def = /^\s*\.(def|const|equ)\s+([A-Za-z_]\w*)(?:\s+(\S+))?/i.exec(code);
      if (def) { constants.push(def[2]); values[def[2].toUpperCase()] = def[3]; return; }
      let m;
      while ((m = /^\s*([A-Za-z_]\w*)\s*:/.exec(code))) { labels.push(m[1]); code = code.slice(m[0].length); }
    });
    return { labels, constants, values };
  }

  const DEF_RE = /^(def|const|equ)$/i;

  /**
   * What the word starting at `index` on line `row` (0-based) means where it is written,
   * for hover help: { role, word, key?, value? } or null.
   * Roles: 'directive' (key: shape/drive/turret/def), 'preset' (key), 'constant' (value),
   * 'label', 'instruction', 'sensor', 'register'.
   */
  function wordContext(text, row, index) {
    if (row < 1) return null; // the name line
    const line = (text.split('\n')[row] || '').replace(/\r$/, '');
    const comment = line.search(/[;#]/);
    if (comment >= 0 && index >= comment) return null;
    const code = comment >= 0 ? line.slice(0, comment) : line;
    const m = /^[A-Za-z_]\w*/.exec(code.slice(index));
    if (!m || /\w/.test(code.charAt(index - 1))) return null;
    const word = m[0], W = word.toUpperCase();
    const { labels, constants, values } = namesIn(text);
    const has = (list) => list.some((n) => n.toUpperCase() === W);
    // Directive lines: `.turret twin`, `.def SPEED_UP 5`.
    const dir = /^\s*\.([A-Za-z_]\w*)/.exec(code);
    if (dir) {
      const key = DEF_RE.test(dir[1]) ? 'def' : dir[1].toLowerCase();
      const known = key === 'def' || Object.prototype.hasOwnProperty.call(BB.ISA.APPEARANCE, key);
      if (!known) return null;
      if (index < dir[0].length) return { role: 'directive', word, key };
      if (key === 'def') {
        const name = /^(\s*\S+\s+)([A-Za-z_]\w*)/.exec(code);
        if (name && index === name[1].length) return { role: 'constant', word, value: values[W] };
        return has(constants) ? { role: 'constant', word, value: values[W] } : null;
      }
      return { role: 'preset', word, key };
    }
    // Labels at the start: `loop:` (several are allowed).
    let pos = 0, lm;
    const rest = () => code.slice(pos);
    while ((lm = /^\s*([A-Za-z_]\w*)\s*:/.exec(rest()))) {
      const at = pos + lm[0].indexOf(lm[1]);
      if (index === at) return { role: 'label', word };
      pos += lm[0].length;
    }
    const op = /^\s*([A-Za-z_]\w*)/.exec(rest());
    if (!op) return null;
    const opAt = pos + op[0].length - op[1].length;
    if (index === opAt) return INSTRUCTION_MAP[W] ? { role: 'instruction', word } : null;
    if (index < opAt) return null;
    const spec = INSTRUCTION_MAP[op[1].toUpperCase()];
    const argIndex = (code.slice(opAt + op[1].length, index).match(/,/g) || []).length;
    const kind = spec && spec.args[argIndex];
    if (kind === 'sensor') return BB.ISA.SENSOR_MAP[W] ? { role: 'sensor', word } : null;
    if (kind === 'target') return has(labels) ? { role: 'label', word } : null;
    if (REGISTERS.includes(W)) return { role: 'register', word };
    if (has(constants)) return { role: 'constant', word, value: values[W] };
    if (has(labels)) return { role: 'label', word };
    return null;
  }

  /**
   * What to offer at `caret` in `text`: { start, prefix, items: [{ text, kind, detail }] },
   * or null when nothing fits (name line, comments, a word already complete...).
   * Instructions are offered from the 2nd letter, everything else from the 1st.
   */
  function completions(text, caret) {
    const before = text.slice(0, caret);
    const lineStart = before.lastIndexOf('\n') + 1;
    if (lineStart === 0) return null; // the name line
    const line = before.slice(lineStart);
    if (/[;#]/.test(line)) return null; // inside a comment
    if (/\w/.test(text.charAt(caret))) return null; // only at the end of a word
    const word = /[A-Za-z_]\w*$/.exec(line);
    const prefix = word ? word[0] : '';
    if (!prefix) return null;
    const start = caret - prefix.length;
    // What comes before the word on this line: labels, then maybe the instruction and operands.
    let head = line.slice(0, line.length - prefix.length);
    if (/\[[^\]]*$/.test(head)) head = head.replace(/\[[^\]]*$/, ''); // inside [ ]: an operand
    head = head.replace(/^\s*([A-Za-z_]\w*\s*:\s*)*/, '');
    const P = prefix.toUpperCase();
    // `exact`: the word is already a whole name ("JG" next to JGE, "loop" next to loop2).
    let exact = false;
    const starts = (s) => {
      const u = s.toUpperCase();
      if (u === P) exact = true;
      return u.startsWith(P) && u !== P;
    };
    let items = [];
    if (!head.trim()) {
      // Start of a statement: an instruction (or a directive like .def, handled by the assembler).
      if (prefix.length < 2 || /\.\s*$/.test(head)) return null;
      items = INSTRUCTIONS.filter((ins) => starts(ins.op)).map((ins) => ({
        text: ins.op, kind: 'instruction', insert: ins.args.length ? `${ins.op} ` : ins.op,
        detail: firstSentence((BB.explain && BB.explain.instruction(ins.op)) || ins.summary),
      }));
    } else {
      const op = /^\s*([A-Za-z]\w*)\s/.exec(head); // \w: ATAN2 has a digit
      const spec = op && INSTRUCTION_MAP[op[1].toUpperCase()];
      if (!spec) return null;
      const argIndex = (head.slice(op[0].length).match(/,/g) || []).length;
      const kind = spec.args[argIndex];
      const { labels, constants } = namesIn(text);
      if (kind === 'sensor') {
        items = SENSORS.filter((s) => starts(s.name)).map((s) => ({
          text: s.name, kind: 'sensor', insert: s.name,
          detail: firstSentence((BB.explain && BB.explain.sensor(s.name)) || s.desc),
        }));
      } else if (kind === 'target') {
        items = labels.filter(starts).map((l) => ({ text: l, kind: 'label', insert: l, detail: 'a label in your program' }));
      } else if (kind === 'dst' || kind === 'src') {
        items = REGISTERS.filter(starts).map((r) => ({ text: r, kind: 'register', insert: r, detail: 'a box that holds one number' }))
          .concat(kind === 'src' ? constants.filter(starts).map((c) => ({ text: c, kind: 'constant', insert: c, detail: 'a constant (.def)' })) : []);
      }
    }
    return items.length ? { start, prefix, exact, items: items.slice(0, 8) } : null;
  }

  /**
   * Ctrl+/: comment out the lines touched by the selection [from, to), or
   * uncomment them if they all already start with ";". Blank lines and the
   * name line are left alone. Returns { text, from, to } covering the edited lines.
   */
  function toggleComments(text, from, to) {
    const lineStart = text.lastIndexOf('\n', from - 1) + 1;
    // A selection ending just after a newline doesn't include the next line.
    const endPos = to > from && text.charAt(to - 1) === '\n' ? to - 1 : to;
    let lineEnd = text.indexOf('\n', endPos);
    if (lineEnd < 0) lineEnd = text.length;
    const firstLineNo = text.slice(0, lineStart).split('\n').length - 1; // 0-based
    const lines = text.slice(lineStart, lineEnd).split('\n');
    const editable = (l, i) => firstLineNo + i > 0 && l.trim() !== '';
    const targets = lines.filter(editable);
    if (!targets.length) return { text, from, to };
    const uncomment = targets.every((l) => /^\s*;/.test(l));
    const out = lines.map((l, i) => {
      if (!editable(l, i)) return l;
      return uncomment ? l.replace(/^(\s*);\s?/, '$1') : l.replace(/^(\s*)/, '$1; ');
    }).join('\n');
    return { text: text.slice(0, lineStart) + out + text.slice(lineEnd), from: lineStart, to: lineStart + out.length };
  }

  /**
   * Tab / Shift+Tab on a selection: indent (or outdent) the lines it touches by
   * 4 spaces. Blank lines and the name line are left alone, as in toggleComments.
   * Returns { text, from, to } covering the edited lines.
   */
  function indentLines(text, from, to, outdent) {
    const lineStart = text.lastIndexOf('\n', from - 1) + 1;
    const endPos = to > from && text.charAt(to - 1) === '\n' ? to - 1 : to;
    let lineEnd = text.indexOf('\n', endPos);
    if (lineEnd < 0) lineEnd = text.length;
    const firstLineNo = text.slice(0, lineStart).split('\n').length - 1;
    const out = text.slice(lineStart, lineEnd).split('\n').map((l, i) => {
      if (firstLineNo + i === 0 || l.trim() === '') return l;
      return outdent ? l.replace(/^(\t| {1,4})/, '') : `    ${l}`;
    }).join('\n');
    return { text: text.slice(0, lineStart) + out + text.slice(lineEnd), from: lineStart, to: lineStart + out.length };
  }

  /**
   * Code copied from the student guide (a PDF) brings its printed line numbers along, either in front
   * of the code ("1 Saver") or on lines of their own ("1", "Spinner", "2", "main:"). Returns the text
   * without them. No line of a program starts with a number, but a name may ("3 Amigos"), so this only
   * acts on 3 or more numbers that count up one by one (starting again at 1 for a second listing).
   */
  function stripLineNumbers(text) {
    const lines = text.replace(/\r\n?/g, '\n').split('\n');
    const parts = lines.map((l) => /^\s*(\d+)(?:[ \t\u00A0](.*))?$/.exec(l));
    const nums = parts.filter(Boolean).map((m) => Number(m[1]));
    if (nums.length < 3 || !parts[lines.findIndex((l) => l.trim())]) return text;
    if (nums.some((n, i) => i > 0 && n !== nums[i - 1] + 1 && n !== 1)) return text;
    const out = [];
    lines.forEach((l, i) => {
      const m = parts[i];
      if (!m) out.push(l);
      else if (m[2] && m[2].trim()) out.push(m[2]);
      // A number on its own: its code is on the next line, or it numbers a blank line.
      else if (i + 1 < lines.length && parts[i + 1]) out.push('');
    });
    return out.join('\n');
  }

  /** Code part of a line: no comment, trimmed. */
  const codeOf = (line) => (line || '').replace(/[;#].*$/, '').trim();
  const LABELS_RE = /^([A-Za-z_]\w*\s*:\s*)+/;

  /** Index (0-based) of the last line of the name and appearance header. Inserted code goes below it. */
  function headerEnd(text) {
    const lines = text.split('\n');
    let end = 0;
    for (let i = 1; i < lines.length; i++) {
      const code = codeOf(lines[i]);
      const setting = /^\.([A-Za-z]+)\b/.exec(code);
      if (setting && Object.prototype.hasOwnProperty.call(BB.ISA.APPEARANCE, setting[1].toLowerCase())) end = i; // any appearance setting
      else if (code) break;
    }
    return end;
  }

  /**
   * Code starting at line `row` (0-based) can never run if the code line above it
   * always jumps away and nothing can jump to it. Returns that line's instruction
   * ("JMP main", "RET" or "HALT"), or null when the code can run.
   */
  function deadAfter(text, row) {
    const lines = text.split('\n');
    const first = lines.slice(row).map(codeOf).find(Boolean);
    if (!first || LABELS_RE.test(first)) return null; // a label: a jump can reach it
    for (let i = row - 1; i >= 1; i--) {
      const code = codeOf(lines[i]);
      if (!code) continue;
      const ins = code.replace(LABELS_RE, '');
      if (!ins) return null; // a label just above
      return /^(JMP|RET|HALT)\b/i.test(ins) ? ins.replace(/\s+/g, ' ') : null;
    }
    return null;
  }

  /** Instructions that overwrite their first operand without reading it. The others with a `dst` read it too. */
  const WRITE_ONLY = new Set(['MOV', 'POP', 'GET', 'RAND', 'ATAN2', 'SIN', 'COS', 'SQRT']);
  const REG_RE = /\bR[0-7]\b/gi;

  /**
   * How a program (or an unfinished draft of one) runs, line by line. Rows are 0-based.
   *   instrs            [{ row, op, target, labelled }], labelled: a label sits on or just above it
   *   indexAt(row)      the first instruction at or below `row` (the first one of all past the end: the CPU wraps)
   *   reachable         Set of instruction indexes that can run
   *   repeats(i)        true when instruction i can run more than once
   *   live(what, i)     true when instruction i, or code after it, still needs the value `what` holds now:
   *                     'R0'..'R7', or 'CMP' for the last comparison
   */
  function flow(text) {
    const instrs = [], labels = Object.create(null);
    let labelled = false;
    text.split('\n').forEach((line, row) => {
      let code = codeOf(line);
      if (row === 0 || !code || code[0] === '.') return;
      const m = LABELS_RE.exec(code);
      if (m) {
        for (const l of m[0].split(':')) if (l.trim()) labels[l.trim().toUpperCase()] = instrs.length;
        code = code.slice(m[0].length);
        labelled = true;
        if (!code) return;
      }
      const [, op, rest] = /^(\S+)\s*(.*)$/.exec(code);
      instrs.push({ row, op: op.toUpperCase(), args: rest.split(',').map((a) => a.trim().toUpperCase()), labelled });
      labelled = false;
    });
    const n = instrs.length, wrap = (i) => (i >= n ? 0 : i);
    const afterCalls = [];
    instrs.forEach((ins, i) => {
      const spec = INSTRUCTION_MAP[ins.op], kinds = spec ? spec.args : [];
      if (kinds[0] === 'target') {
        const a = ins.args[0];
        const to = /^\d+$/.test(a) ? Number(a) : labels[a];
        if (to !== undefined && to <= n) ins.target = wrap(to);
      }
      if (ins.op === 'CALL') afterCalls.push(wrap(i + 1));
      ins.reads = new Set(); ins.writes = new Set();
      ins.args.forEach((a, k) => {
        const plain = /^R[0-7]$/.test(a);
        if (kinds[k] === 'dst' && plain) ins.writes.add(a);
        if (!(kinds[k] === 'dst' && plain && WRITE_ONLY.has(ins.op))) for (const r of a.match(REG_RE) || []) ins.reads.add(r);
      });
      if (ins.op === 'CMP') ins.writes.add('CMP');
      else if (kinds[0] === 'target' && ins.op !== 'JMP' && ins.op !== 'CALL') ins.reads.add('CMP');
    });
    const next = instrs.map((ins, i) => {
      if (ins.op === 'HALT') return [];
      if (ins.op === 'RET') return afterCalls;
      if (ins.op === 'JMP' && ins.target !== undefined) return [ins.target];
      return ins.target === undefined ? [wrap(i + 1)] : [wrap(i + 1), ins.target];
    });
    /** Everything reached from `from`; `visit` may return true to go no further along that path. */
    const walk = (from, visit = () => false) => {
      const seen = new Set(), todo = [...from];
      while (todo.length) {
        const i = todo.pop();
        if (seen.has(i)) continue;
        seen.add(i);
        if (!visit(i)) todo.push(...next[i]);
      }
      return seen;
    };
    return {
      instrs,
      indexAt: (row) => { const i = instrs.findIndex((ins) => ins.row >= row); return i < 0 ? 0 : i; },
      reachable: walk(n ? [0] : []),
      repeats: (i) => n > 0 && walk(next[i]).has(i),
      live: (what, i) => {
        let needed = false;
        if (n) walk([i], (k) => { if (instrs[k].reads.has(what)) needed = true; return needed || instrs[k].writes.has(what); });
        return needed;
      },
    };
  }

  BB.assist = { completions, toggleComments, indentLines, namesIn, wordContext, stripLineNumbers, headerEnd, deadAfter, flow };
})(globalThis.BB = globalThis.BB || {});
