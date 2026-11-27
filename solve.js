// solve.js — a faster drop-in for makefun-diff 1.0.0 (MIT).
//
// Rule (identical to the house baseline, vendor/makefun-diff/index.js):
// lines are cut after every "\n" (a "\r" is part of the line; a last line
// with no "\n" is a line too); two lines are equal only when the same code
// units, newline or its absence included. The edit script is the common
// prefix, then the common suffix of what is left, then Myers's greedy
// search between them: for d = 0, 1, 2, ... and each diagonal k = x - y
// from -d to d in steps of 2, the furthest point on k is one old line past
// the furthest (d-1)-point on k - 1 (a deletion) or one new line past the
// furthest (d-1)-point on k + 1 (an insertion), whichever lies further into
// the old text, the deletion when both reach the same point; a move past
// either text's end is no candidate, no edge diagonal is pruned, and from
// the edit point the path follows every run of equal lines as far as it
// goes; the first path to reach both ends is the script. The patch is
// "makefun-diff/1 old=N new=M hunks=H deleted=D inserted=I", then per hunk
// "@ os ol ns nl" and one line per line it covers ("=" kept, "-" deleted,
// "+" inserted; deletions before insertions in a change run; up to 3 kept
// lines before and after each run; runs at most 6 kept lines apart share a
// hunk; a line with no trailing newline is written with one and followed by
// a "%" line; identical texts are the first line alone).
//
// Method (same answers, less work):
// 1. Lines are interned to small integer ids (one Map over both texts, so
//    equal lines share an id; a line's id also carries whether it ends in
//    "\n"), and the whole search runs on Int32Arrays of ids — the snake
//    walk becomes a tight integer loop instead of string compares.
// 2. The search keeps no object per step: one flat Int32Array V holds the
//    furthest x per diagonal, and each level's V is snapshotted in compact
//    form (only the diagonals that level wrote) so the exact path — the
//    same greedy choices, deletion on ties — is reconstructed afterwards
//    by re-deriving each choice from the snapshots.
// 3. Prefix/suffix trimming runs on ids before the search, as in the
//    baseline. No caching between cases, no clock, no randomness: two runs
//    on the same input return the same string.

/** The patch's first word. */
const FORMAT = 'makefun-diff/1';

/** The kept lines a hunk shows before and after each change run. */
const CONTEXT = 3;

const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

/** makefun-diff 1.0.0's answer for one case's input: its patch, a string. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const oldText = input.old;
  const newText = input.new;

  // --- lines, interned to ids -------------------------------------------
  // A text is cut after every '\n'; the last part ('' when the text ends in
  // '\n') is dropped. Line i has a trailing newline iff i < parts.length - 1.
  // A line's id is (part id) * 2 + (no-newline ? 1 : 0), so "a\n" and "a"
  // are different lines while equal lines share one id across both texts.
  const aParts = oldText.split('\n');
  const bParts = newText.split('\n');
  const n = aParts.length - (aParts[aParts.length - 1] === '' ? 1 : 0);
  const m = bParts.length - (bParts[bParts.length - 1] === '' ? 1 : 0);
  const aNl = aParts.length - 1;
  const bNl = bParts.length - 1;
  const ids = new Map();
  const A = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    const p = aParts[i];
    let id = ids.get(p);
    if (id === undefined) {
      id = ids.size;
      ids.set(p, id);
    }
    A[i] = id * 2 + (i < aNl ? 0 : 1);
  }
  const B = new Int32Array(m);
  for (let j = 0; j < m; j++) {
    const p = bParts[j];
    let id = ids.get(p);
    if (id === undefined) {
      id = ids.size;
      ids.set(p, id);
    }
    B[j] = id * 2 + (j < bNl ? 0 : 1);
  }

  // --- common prefix, then common suffix of what is left -----------------
  let prefix = 0;
  while (prefix < n && prefix < m && A[prefix] === B[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && A[n - 1 - suffix] === B[m - 1 - suffix]) suffix++;
  const n2 = n - prefix - suffix;
  const m2 = m - prefix - suffix;
  const A2 = A.subarray(prefix, n - suffix);
  const B2 = B.subarray(prefix, m - suffix);

  // --- Myers's greedy search on the middle ------------------------------
  // V holds, per diagonal k, the furthest x (old lines consumed) reached;
  // -1 means no path. snaps[d] holds level d's diagonals only, k = -d, -d+2,
  // ..., d at index (k + d) / 2, so the path is reconstructed exactly.
  const mid = []; // [kind, count] runs of the middle, in order
  if (n2 > 0 || m2 > 0) {
    const maxEdit = n2 + m2;
    const off = maxEdit + 1;
    const V = new Int32Array(2 * maxEdit + 3).fill(-1);
    const snaps = [];
    let dStar = 0;
    let kStar = 0;
    // d = 0: the snake from (0, 0).
    let x = 0;
    let y = 0;
    while (x < n2 && y < m2 && A2[x] === B2[y]) {
      x++;
      y++;
    }
    V[off] = x;
    snaps.push(new Int32Array([x]));
    if (x < n2 || y < m2) {
      outer: for (let d = 1; d <= maxEdit; d++) {
        // vi walks V's slots for k - 1, k, k + 1 as k steps by 2.
        let vi = off - d - 1;
        for (let k = -d; k <= d; k += 2, vi += 2) {
          // Candidates from level d - 1: r on k - 1 (a deletion), a on k + 1
          // (an insertion). A move past either text's end is no candidate.
          const r = V[vi];
          const a = V[vi + 2];
          const canRemove = r !== -1 && r < n2;
          const canAdd = a !== -1 && a - k <= m2;
          if (!canRemove && !canAdd) {
            V[vi + 1] = -1;
            continue;
          }
          // The candidate further into the old text; the deletion on a tie.
          // (byDeletion = r, byInsertion = a - 1: both are the x after the
          // edit, less one — the baseline's own comparison, in x terms.)
          let xx;
          if (canRemove && (!canAdd || r >= a - 1)) xx = r + 1;
          else xx = a;
          let yy = xx - k;
          while (xx < n2 && yy < m2 && A2[xx] === B2[yy]) {
            xx++;
            yy++;
          }
          V[vi + 1] = xx;
          if (xx >= n2 && yy >= m2) {
            dStar = d;
            kStar = k;
            break outer;
          }
        }
        const snap = new Int32Array(d + 1);
        for (let i = 0; i <= d; i++) snap[i] = V[off - d + 2 * i];
        snaps.push(snap);
      }
      if (dStar === 0 && kStar === 0) {
        // Reached only when the loop above never broke: unreachable for a
        // real pair (Myers always reaches both ends by d = n2 + m2).
        throw new Error('makefun-diff: the search ended without reaching both ends');
      }
    }

    // --- reconstruct the path from the snapshots -------------------------
    // Walk back from (dStar, kStar) at (n2, m2): at each level re-derive
    // the choice from level d - 1's snapshot with the same rule, take the
    // snake back to the edit point, and emit the edit. The d = 0 snake
    // closes the walk.
    const rev = [];
    let d = dStar;
    let k = kStar;
    let X = n2;
    while (d > 0) {
      const prev = snaps[d - 1];
      const dm1 = d - 1;
      // prev holds diagonals -(d-1)..(d-1) step 2 at index (k' + d - 1) / 2.
      const r = k - 1 >= -dm1 ? prev[(k - 1 + dm1) >> 1] : -1;
      const a = k + 1 <= dm1 ? prev[(k + 1 + dm1) >> 1] : -1;
      const canRemove = r !== -1 && r < n2;
      const canAdd = a !== -1 && a - k <= m2;
      if (canRemove && (!canAdd || r >= a - 1)) {
        const snake = X - (r + 1);
        if (snake > 0) rev.push([KEEP, snake]);
        rev.push([DELETE, 1]);
        X = r;
        k = k - 1;
      } else {
        const snake = X - a;
        if (snake > 0) rev.push([KEEP, snake]);
        rev.push([INSERT, 1]);
        X = a;
        k = k + 1;
      }
      d--;
    }
    if (X > 0) rev.push([KEEP, X]);
    rev.reverse();
    for (const [kind, count] of rev) {
      const last = mid[mid.length - 1];
      if (last !== undefined && last[0] === kind) last[1] += count;
      else mid.push([kind, count]);
    }
  }

  // --- the patch ----------------------------------------------------------
  const runs = [];
  if (prefix > 0) runs.push([KEEP, prefix]);
  runs.push(...mid);
  if (suffix > 0) runs.push([KEEP, suffix]);

  // The change runs: each a stretch of deletions and insertions between two
  // kept lines, at old line o and new line q.
  const changes = [];
  let o = 0;
  let q = 0;
  let deleted = 0;
  let inserted = 0;
  for (const [kind, count] of runs) {
    if (kind === KEEP) {
      o += count;
      q += count;
      continue;
    }
    let ch = changes[changes.length - 1];
    if (ch === undefined || ch.o + ch.dels !== o || ch.p + ch.ins !== q) {
      ch = { o, p: q, dels: 0, ins: 0 };
      changes.push(ch);
    }
    if (kind === DELETE) {
      ch.dels += count;
      o += count;
      deleted += count;
    } else {
      ch.ins += count;
      q += count;
      inserted += count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const ch of changes) {
    const hk = hunks[hunks.length - 1];
    const pr = hk !== undefined ? hk[hk.length - 1] : undefined;
    if (pr !== undefined && ch.o - (pr.o + pr.dels) <= 2 * CONTEXT) hk.push(ch);
    else hunks.push([ch]);
  }
  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const hk of hunks) {
    const f = hk[0];
    const l = hk[hk.length - 1];
    const oStart = Math.max(0, f.o - CONTEXT);
    const nStart = f.p - (f.o - oStart);
    const aft = Math.min(CONTEXT, n - (l.o + l.dels));
    const oEnd = l.o + l.dels + aft;
    const nEnd = l.p + l.ins + aft;
    out.push(`@ ${oStart + 1} ${oEnd - oStart} ${nStart + 1} ${nEnd - nStart}\n`);
    let at = oStart;
    for (const ch of hk) {
      for (; at < ch.o; at++) {
        const part = aParts[at];
        out.push(at < aNl ? `=${part}\n` : `=${part}\n%\n`);
      }
      for (let i = 0; i < ch.dels; i++) {
        const part = aParts[ch.o + i];
        out.push(ch.o + i < aNl ? `-${part}\n` : `-${part}\n%\n`);
      }
      for (let i = 0; i < ch.ins; i++) {
        const part = bParts[ch.p + i];
        out.push(ch.p + i < bNl ? `+${part}\n` : `+${part}\n%\n`);
      }
      at = ch.o + ch.dels;
    }
    for (; at < oEnd; at++) {
      const part = aParts[at];
      out.push(at < aNl ? `=${part}\n` : `=${part}\n%\n`);
    }
  }
  return out.join('');
}
