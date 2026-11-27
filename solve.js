// A fast drop-in for makefun-diff 1.0.0: returns make.fun's own patch (makefun-diff/1)
// of { old, new }, exactly as the bounty specifies.
//
// How it works (written from the bounty specification, in this session):
//   1. Split each text into lines on '\n' only. A line's identity is its text plus
//      whether it ends with a newline; only a text's last line can lack one.
//      Lines are interned to small integer ids, so every later comparison is an
//      integer comparison.
//   2. Trim the longest common prefix, then the longest common suffix of what is
//      left. Everything trimmed is kept in every minimal script.
//   3. On the middle, run Myers's greedy search: for d = 0, 1, 2, ... edits and
//      each diagonal k, the furthest point a d-edit path reaches is the further
//      into the old text of (a deletion from diagonal k - 1, one old line past)
//      and (an insertion from diagonal k + 1), the deletion winning a tie; a move
//      past either text's end is no candidate; from there the path follows every
//      run of equal lines as far as it goes. The first path to reach both ends
//      is the script.
//      Unlike the reference, which carries every path as a linked list of
//      components (an allocation per step), this search keeps only one integer
//      per diagonal per level: the furthest old-line count reached. All levels
//      are kept as snapshots, and the script is recovered afterwards by walking
//      the snapshots backwards, re-applying the same choice rule at each step.
//      No allocation happens inside the search loop.
//   4. Render the patch: one header line, then hunks of at most 3 kept lines of
//      context around each change run, runs at most 6 kept lines apart sharing
//      a hunk, deletions before insertions inside a run, and a bare last line
//      written with a newline plus a '%' line of its own.
//
// Nothing is cached between calls: each run(input) is computed alone.

/** Lines of context a hunk shows before and after each change run. */
const CONTEXT = 3;

/** Operation kinds, as single characters in the patch. */
const KEEP = '=';
const DELETE = '-';
const INSERT = '+';

/**
 * Split a text into its lines. Returns { parts, endsNL }: parts are the lines
 * without their '\n', and endsNL says whether the text ends with a newline
 * (so whether its last line carries one). The empty text has no lines;
 * "\n" has one, an empty line.
 */
function splitLines(text) {
  const parts = text.split('\n');
  let endsNL = false;
  if (parts[parts.length - 1] === '') {
    parts.pop();
    endsNL = true;
  }
  return { parts, endsNL };
}

/**
 * Intern every distinct line of both texts to a small integer id, shared
 * between the two texts so the same line gets the same id in each. A text's
 * last line, when the text does not end with a newline, gets a distinct id
 * (its part plus a '\n', which no part can contain), because such a line is
 * equal only to another line that also lacks its newline.
 */
function internLines(oldParts, oldEndsNL, newParts, newEndsNL) {
  const ids = new Map();
  const intern = (s) => {
    let id = ids.get(s);
    if (id === undefined) {
      id = ids.size;
      ids.set(s, id);
    }
    return id;
  };
  const a = new Int32Array(oldParts.length);
  for (let i = 0; i < oldParts.length; i++) a[i] = intern(oldParts[i]);
  if (oldParts.length > 0 && !oldEndsNL) a[oldParts.length - 1] = intern(oldParts[oldParts.length - 1] + '\n');
  const b = new Int32Array(newParts.length);
  for (let j = 0; j < newParts.length; j++) b[j] = intern(newParts[j]);
  if (newParts.length > 0 && !newEndsNL) b[newParts.length - 1] = intern(newParts[newParts.length - 1] + '\n');
  return { a, b };
}

/**
 * The greedy search over the middle slices A (length n) and B (length m).
 * Returns { d, k, snaps }: d is the edit distance, k the diagonal the first
 * reaching path ends on, and snaps[d] the furthest old-line count reached on
 * each diagonal after d edits (snaps[d][idx] for diagonal k = 2*idx - d, -1
 * where no path exists), for d = 0 .. D-1. The final level is partial and
 * is not stored: backtracking only ever reads levels below D.
 */
function searchMiddle(A, B, n, m) {
  const snaps = [];
  // Level 0: the snake from the start.
  let cur = new Int32Array(1);
  let x = 0;
  while (x < n && x < m && A[x] === B[x]) x++;
  cur[0] = x;
  if (x === n && x === m) return { d: 0, k: 0, snaps };
  snaps[0] = cur;
  for (let d = 1; ; d++) {
    const prev = cur;
    cur = new Int32Array(d + 1);
    // Diagonal k = -d: only an insertion, from the (d-1)-point on k + 1.
    {
      const fromIns = prev[0];
      let nx = -1;
      if (fromIns >= 0 && fromIns + d - 1 < m) {
        nx = fromIns;
        let ny = nx + d;
        while (nx < n && A[nx] === B[ny]) {
          nx++;
          ny++;
        }
      }
      cur[0] = nx;
      if (nx === n && nx + d === m) return { d, k: -d, snaps };
    }
    // The interior diagonals. The insertion predecessor of one diagonal is
    // the deletion predecessor of the next, so it is carried across instead
    // of being read twice. (An Int32Array read past its end is undefined,
    // which never equals a line id, so the snake needs only the old-side
    // bound checked.)
    let vRight = prev[0];
    for (let idx = 1; idx < d; idx++) {
      const k = 2 * idx - d;
      const fromDel = vRight;
      vRight = prev[idx];
      const fromIns = vRight;
      const canDel = fromDel >= 0 && fromDel < n;
      const canIns = fromIns >= 0 && fromIns - (k + 1) < m;
      if (!canDel && !canIns) {
        cur[idx] = -1;
        continue;
      }
      // The further into the old text wins; the deletion wins a tie.
      let nx;
      if (canDel && (!canIns || fromDel + 1 >= fromIns)) nx = fromDel + 1;
      else nx = fromIns;
      // Follow every run of equal lines as far as it goes.
      let ny = nx - k;
      while (nx < n && A[nx] === B[ny]) {
        nx++;
        ny++;
      }
      cur[idx] = nx;
      if (nx === n && ny === m) return { d, k, snaps };
    }
    // Diagonal k = d: only a deletion, from the (d-1)-point on k - 1.
    {
      const fromDel = prev[d - 1];
      let nx = -1;
      if (fromDel >= 0 && fromDel < n) {
        nx = fromDel + 1;
        let ny = nx - d;
        while (nx < n && A[nx] === B[ny]) {
          nx++;
          ny++;
        }
      }
      cur[d] = nx;
      if (nx === n && nx - d === m) return { d, k: d, snaps };
    }
    snaps[d] = cur;
  }
}

/**
 * Recover the edit script from the search's snapshots, as runs of
 * [kind, count] in order (kind 0 keep, 1 delete, 2 insert). Walks from the
 * end backwards: at each level the choice between the deletion and the
 * insertion predecessor is re-derived with the same rule the search used,
 * then the snake that followed that move is unwound into keeps.
 */
function recoverRuns(A, B, n, m, dEnd, kEnd, snaps) {
  // Runs collected backwards; reversed at the end.
  const rev = [];
  const pushBack = (kind) => {
    const last = rev[rev.length - 1];
    if (last !== undefined && last[0] === kind) last[1]++;
    else rev.push([kind, 1]);
  };
  let x = n;
  let y = m;
  for (let d = dEnd; d >= 1; d--) {
    const k = x - y;
    const prev = snaps[d - 1];
    const idx = (k + d) >> 1;
    let fromDel = -1;
    let canDel = false;
    if (idx > 0) {
      fromDel = prev[idx - 1];
      if (fromDel >= 0 && fromDel < n) canDel = true;
    }
    let fromIns = -1;
    let canIns = false;
    if (idx < d) {
      fromIns = prev[idx];
      if (fromIns >= 0 && fromIns - (k + 1) < m) canIns = true;
    }
    let afterMove;
    let isDel;
    if (canDel && (!canIns || fromDel + 1 >= fromIns)) {
      afterMove = fromDel + 1;
      isDel = true;
    } else {
      afterMove = fromIns;
      isDel = false;
    }
    // The snake after this move: keeps, from afterMove up to x.
    for (let t = afterMove; t < x; t++) pushBack(0);
    pushBack(isDel ? 1 : 2);
    // Step back onto the predecessor point.
    if (isDel) {
      x = fromDel;
      y = fromDel - (k - 1);
    } else {
      x = fromIns;
      y = fromIns - (k + 1);
    }
  }
  // The opening snake, from the start to (x, y).
  for (let t = 0; t < x; t++) pushBack(0);
  rev.reverse();
  return rev;
}

/** One line as the patch writes it: op, the line, a newline, and '%' on a line of its own when the line had none. */
function emitLine(out, op, parts, idx, total, endsNL) {
  out.push(op, parts[idx]);
  if (idx < total - 1 || endsNL) out.push('\n');
  else out.push('\n%\n');
}

/** make.fun's own patch of input.old into input.new (the makefun-diff/1 rule). */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('run(input) takes { old, new }, two strings');
  }
  const oldText = splitLines(input.old);
  const newText = splitLines(input.new);
  const aParts = oldText.parts;
  const bParts = newText.parts;
  const n = aParts.length;
  const m = bParts.length;
  const { a: aIds, b: bIds } = internLines(aParts, oldText.endsNL, bParts, newText.endsNL);

  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && aIds[prefix] === bIds[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && aIds[n - 1 - suffix] === bIds[m - 1 - suffix]) suffix++;

  // The middle's edit script, as runs.
  const midN = n - prefix - suffix;
  const midM = m - prefix - suffix;
  const midA = aIds.subarray(prefix, prefix + midN);
  const midB = bIds.subarray(prefix, prefix + midM);
  const found = searchMiddle(midA, midB, midN, midM);
  const midRuns = recoverRuns(midA, midB, midN, midM, found.d, found.k, found.snaps);

  // The full run list, with the trimmed prefix and suffix kept.
  const runs = [];
  const pushRun = (kind, count) => {
    if (count <= 0) return;
    const last = runs[runs.length - 1];
    if (last !== undefined && last[0] === kind) last[1] += count;
    else runs.push([kind, count]);
  };
  pushRun(0, prefix);
  for (const r of midRuns) pushRun(r[0], r[1]);
  pushRun(0, suffix);

  // Render the patch in a single walk over the runs. A hunk opens at a change
  // block — a maximal stretch of deletions and insertions — and stays open
  // while the blocks are at most 2 * CONTEXT kept lines apart; it closes
  // when the gap grows past that or the runs end. Each hunk's body is
  // collected first, so its header (which needs the hunk's last line) is
  // written when the hunk closes, and the whole patch's header line is
  // assembled last, once the totals are known. Inside a block the deletions
  // are written before the insertions.
  const hunkTexts = [];
  let deleted = 0;
  let inserted = 0;
  // Where the walk stands in each text, and the kept lines since the last
  // change block: how many, and where the gap started in the old text.
  let oPos = 0;
  let nPos = 0;
  let gapLen = 0;
  let gapOldStart = 0;
  // The open hunk, if any: its body lines, its first old and new line, and
  // where its last change block ended in each text.
  let hunk = null;
  const openHunk = (lead) => {
    hunk = { lines: [], oldStart: oPos - lead, newStart: nPos - lead, lastOldEnd: oPos, lastNewEnd: nPos };
    for (let i = oPos - lead; i < oPos; i++) emitLine(hunk.lines, KEEP, aParts, i, n, oldText.endsNL);
  };
  const closeHunk = (trail) => {
    for (let i = hunk.lastOldEnd; i < hunk.lastOldEnd + trail; i++) emitLine(hunk.lines, KEEP, aParts, i, n, oldText.endsNL);
    const oldEnd = hunk.lastOldEnd + trail;
    const newEnd = hunk.lastNewEnd + trail;
    hunkTexts.push(`@ ${hunk.oldStart + 1} ${oldEnd - hunk.oldStart} ${hunk.newStart + 1} ${newEnd - hunk.newStart}\n` + hunk.lines.join(''));
    hunk = null;
  };
  for (let i = 0; i < runs.length; ) {
    const kind = runs[i][0];
    if (kind === 0) {
      if (gapLen === 0) gapOldStart = oPos;
      gapLen += runs[i][1];
      oPos += runs[i][1];
      nPos += runs[i][1];
      i++;
      continue;
    }
    // The whole change block: every deletion and insertion before the next
    // kept line, counted up first so deletions can be written first.
    let dels = 0;
    let ins = 0;
    while (i < runs.length && runs[i][0] !== 0) {
      if (runs[i][0] === 1) dels += runs[i][1];
      else ins += runs[i][1];
      i++;
    }
    if (hunk !== null && gapLen > 2 * CONTEXT) {
      // The gap is wider than two contexts: this hunk closes with the first
      // CONTEXT of the gap trailing it, and a fresh hunk opens with the last
      // CONTEXT of the gap leading it.
      closeHunk(Math.min(CONTEXT, gapLen));
      openHunk(Math.min(CONTEXT, gapLen));
    } else if (hunk !== null) {
      // The gap fits: the whole of it is shared context inside this hunk.
      for (let j = gapOldStart; j < gapOldStart + gapLen; j++) emitLine(hunk.lines, KEEP, aParts, j, n, oldText.endsNL);
    } else {
      openHunk(Math.min(CONTEXT, gapLen));
    }
    gapLen = 0;
    for (let j = 0; j < dels; j++) emitLine(hunk.lines, DELETE, aParts, oPos + j, n, oldText.endsNL);
    for (let j = 0; j < ins; j++) emitLine(hunk.lines, INSERT, bParts, nPos + j, m, newText.endsNL);
    oPos += dels;
    nPos += ins;
    deleted += dels;
    inserted += ins;
    hunk.lastOldEnd = oPos;
    hunk.lastNewEnd = nPos;
  }
  if (hunk !== null) closeHunk(Math.min(CONTEXT, gapLen));
  return `makefun-diff/1 old=${n} new=${m} hunks=${hunkTexts.length} deleted=${deleted} inserted=${inserted}\n` + hunkTexts.join('');
}
