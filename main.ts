// Nonogram solver for make.fun's nonogram-solver-01-run-20261202 bounty.
//
// One program answers a whole set of 10 nonogram instances in a single run:
//   node main.ts   (Node 22+, no dependencies, no network)
// Input:  $MAKEFUN_INPUT_DIR/<id>/puzzle.txt  (default /input)
// Output: $MAKEFUN_OUTPUT_DIR/<id>/solution.txt (default /output)
//
// Approach (written from scratch):
//   1. Exact line solving: for every row/column, a forward/backward DP over
//      the clue's block placements finds the cells every consistent
//      placement agrees on. Propagated to a fixed point over rows+columns.
//   2. Probing: when line solving stalls, every unknown cell is tried both
//      ways on a copy; a value that contradicts is ruled out, and cells both
//      trials agree on are kept.
//   3. Depth-first search over the most constrained line, branching on its
//      first unknown cell, with line solving (+ probing near the root) at
//      every node.
// All budgets are counted in line solves, never in wall-clock time, so two
// executions write the same bytes (deterministic).

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const UNKNOWN = 0;
const FILLED = 1;
const EMPTY = 2;

type Clue = number[];
interface Puzzle {
  width: number;
  height: number;
  rows: Clue[];
  cols: Clue[];
}
type Status = 'solved' | 'stuck' | 'contradiction';

/** The block lengths of one line of cells (FILLED runs). */
function lineClue(cells: ArrayLike<number>): number[] {
  const out: number[] = [];
  let run = 0;
  for (let i = 0; i < cells.length; i++) {
    if (cells[i] === FILLED) run++;
    else if (run > 0) {
      out.push(run);
      run = 0;
    }
  }
  if (run > 0) out.push(run);
  return out;
}

function sameClue(a: number[], b: number[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * One line solved exactly: every placement of the clue's blocks consistent
 * with the known cells is weighed; `out` gets the cells all placements agree
 * on (FILLED / EMPTY / UNKNOWN). Returns false when no placement fits.
 *
 * Forward DP: fwd[j*(L+1)+i] = blocks 0..j-1 fit inside cells [0, i).
 * Backward DP: bwd[j*(L+2)+i] = blocks j..k-1 fit inside cells [i, L).
 */
interface LineScratch {
  emptyBefore: Int32Array;
  filledBefore: Int32Array;
  fwd: Uint8Array;
  bwd: Uint8Array;
  canEmpty: Uint8Array;
  canFill: Uint8Array;
}

function makeScratch(maxL: number, maxK: number): LineScratch {
  return {
    emptyBefore: new Int32Array(maxL + 1),
    filledBefore: new Int32Array(maxL + 1),
    fwd: new Uint8Array((maxK + 1) * (maxL + 1)),
    bwd: new Uint8Array((maxK + 1) * (maxL + 2)),
    canEmpty: new Uint8Array(maxL),
    canFill: new Uint8Array(maxL),
  };
}

function solveLine(line: Int8Array, clue: number[], out: Int8Array, scratch?: LineScratch): boolean {
  const L = line.length;
  const k = clue.length;
  const emptyBefore = scratch ? scratch.emptyBefore : new Int32Array(L + 1);
  const filledBefore = scratch ? scratch.filledBefore : new Int32Array(L + 1);
  emptyBefore[0] = 0;
  filledBefore[0] = 0;
  for (let i = 0; i < L; i++) {
    emptyBefore[i + 1] = emptyBefore[i] + (line[i] === EMPTY ? 1 : 0);
    filledBefore[i + 1] = filledBefore[i] + (line[i] === FILLED ? 1 : 0);
  }
  const noEmpty = (a: number, b: number): boolean => emptyBefore[b] - emptyBefore[a] === 0;
  const noFilled = (a: number, b: number): boolean => filledBefore[b] - filledBefore[a] === 0;

  const W = L + 1;
  const fwd = scratch ? scratch.fwd : new Uint8Array((k + 1) * W);
  fwd.fill(0, 0, (k + 1) * W); // boundary cells fwd[j][0] are read but never written
  for (let i = 0; i <= L; i++) fwd[i] = noFilled(0, i) ? 1 : 0;
  for (let j = 1; j <= k; j++) {
    const len = clue[j - 1];
    for (let i = 1; i <= L; i++) {
      let ok = fwd[j * W + i - 1] === 1 && line[i - 1] !== FILLED;
      const s = i - len;
      if (!ok && s >= 0 && noEmpty(s, i)) {
        if (j === 1) ok = fwd[s] === 1;
        else ok = s >= 1 && line[s - 1] !== FILLED && fwd[(j - 1) * W + s - 1] === 1;
      }
      fwd[j * W + i] = ok ? 1 : 0;
    }
  }
  if (fwd[k * W + L] !== 1) return false;

  const W2 = L + 2;
  const bwd = scratch ? scratch.bwd : new Uint8Array((k + 1) * W2);
  bwd.fill(0, 0, (k + 1) * W2); // boundary cells bwd[j][L] are read but never written
  for (let i = 0; i <= L; i++) bwd[k * W2 + i] = noFilled(i, L) ? 1 : 0;
  for (let j = k - 1; j >= 0; j--) {
    const len = clue[j];
    for (let i = L - 1; i >= 0; i--) {
      let ok = line[i] !== FILLED && bwd[j * W2 + i + 1] === 1;
      const e = i + len;
      if (!ok && e <= L && noEmpty(i, e)) {
        if (j === k - 1) ok = bwd[k * W2 + e] === 1;
        else ok = e < L && line[e] !== FILLED && bwd[(j + 1) * W2 + e + 1] === 1;
      }
      bwd[j * W2 + i] = ok ? 1 : 0;
    }
  }

  // A cell may be empty when some split of the blocks leaves it out.
  const canEmpty = scratch ? scratch.canEmpty : new Uint8Array(L);
  canEmpty.fill(0, 0, L);
  for (let c = 0; c < L; c++) {
    if (line[c] === FILLED) continue;
    for (let j = 0; j <= k; j++) {
      if (fwd[j * W + c] === 1 && bwd[j * W2 + c + 1] === 1) {
        canEmpty[c] = 1;
        break;
      }
    }
  }
  // A cell may be filled when some valid placement of some block covers it.
  const canFill = scratch ? scratch.canFill : new Uint8Array(L);
  canFill.fill(0, 0, L);
  for (let j = 0; j < k; j++) {
    const len = clue[j];
    for (let s = 0; s + len <= L; s++) {
      if (!noEmpty(s, s + len)) continue;
      const left = j === 0
        ? fwd[s] === 1
        : s >= 1 && line[s - 1] !== FILLED && fwd[j * W + s - 1] === 1;
      if (!left) continue;
      const e = s + len;
      const right = j === k - 1
        ? bwd[k * W2 + e] === 1
        : e < L && line[e] !== FILLED && bwd[(j + 1) * W2 + e + 1] === 1;
      if (!right) continue;
      for (let c = s; c < e; c++) canFill[c] = 1;
    }
  }

  for (let c = 0; c < L; c++) {
    const f = canFill[c] === 1;
    const e = canEmpty[c] === 1;
    if (!f && !e) return false;
    out[c] = f && e ? UNKNOWN : f ? FILLED : EMPTY;
  }
  return true;
}

/** Work budget counted in line solves (deterministic, never wall-clock). */
interface Budget {
  used: number;
  limit: number;
}
function over(b: Budget): boolean {
  return b.used > b.limit;
}

/**
 * Line solving to a fixed point on `grid` (changed in place). Only the
 * dirty lines are re-solved; a line that just became fully known is
 * verified against its clue on the spot.
 */
function lineSolve(
  puzzle: Puzzle,
  grid: Int8Array,
  budget: Budget,
  dirtyRows?: Uint8Array,
  dirtyCols?: Uint8Array,
): Status {
  const W = puzzle.width;
  const H = puzzle.height;
  const rowDirty = dirtyRows ?? new Uint8Array(H).fill(1);
  const colDirty = dirtyCols ?? new Uint8Array(W).fill(1);
  const rowBuf = new Int8Array(W);
  const rowOut = new Int8Array(W);
  const colBuf = new Int8Array(H);
  const colOut = new Int8Array(H);
  let maxK = 0;
  for (const c of puzzle.rows) maxK = Math.max(maxK, c.length);
  for (const c of puzzle.cols) maxK = Math.max(maxK, c.length);
  const scratch = makeScratch(Math.max(W, H), maxK);
  for (let more = true; more; ) {
    more = false;
    for (let y = 0; y < H; y++) {
      if (!rowDirty[y]) continue;
      rowDirty[y] = 0;
      let unknown = 0;
      for (let x = 0; x < W; x++) {
        rowBuf[x] = grid[y * W + x];
        if (rowBuf[x] === UNKNOWN) unknown++;
      }
      if (unknown === 0) {
        if (!sameClue(lineClue(rowBuf), puzzle.rows[y])) return 'contradiction';
        continue;
      }
      if (++budget.used > budget.limit) return 'stuck';
      if (!solveLine(rowBuf, puzzle.rows[y], rowOut, scratch)) return 'contradiction';
      for (let x = 0; x < W; x++) {
        if (rowOut[x] !== rowBuf[x]) {
          grid[y * W + x] = rowOut[x];
          colDirty[x] = 1;
          more = true;
        }
      }
    }
    for (let x = 0; x < W; x++) {
      if (!colDirty[x]) continue;
      colDirty[x] = 0;
      let unknown = 0;
      for (let y = 0; y < H; y++) {
        colBuf[y] = grid[y * W + x];
        if (colBuf[y] === UNKNOWN) unknown++;
      }
      if (unknown === 0) {
        if (!sameClue(lineClue(colBuf), puzzle.cols[x])) return 'contradiction';
        continue;
      }
      if (++budget.used > budget.limit) return 'stuck';
      if (!solveLine(colBuf, puzzle.cols[x], colOut, scratch)) return 'contradiction';
      for (let y = 0; y < H; y++) {
        if (colOut[y] !== colBuf[y]) {
          grid[y * W + x] = colOut[y];
          rowDirty[y] = 1;
          more = true;
        }
      }
    }
  }
  for (let i = 0; i < grid.length; i++) if (grid[i] === UNKNOWN) return 'stuck';
  return 'solved';
}

/** Whether a fully known grid satisfies every clue. */
function verifyGrid(puzzle: Puzzle, grid: Int8Array): boolean {
  const W = puzzle.width;
  const H = puzzle.height;
  for (let y = 0; y < H; y++) {
    if (!sameClue(lineClue(grid.subarray(y * W, (y + 1) * W)), puzzle.rows[y])) return false;
  }
  const col = new Int8Array(H);
  for (let x = 0; x < W; x++) {
    for (let y = 0; y < H; y++) col[y] = grid[y * W + x];
    if (!sameClue(lineClue(col), puzzle.cols[x])) return false;
  }
  return true;
}

function countUnknown(grid: Int8Array): number {
  let n = 0;
  for (let i = 0; i < grid.length; i++) if (grid[i] === UNKNOWN) n++;
  return n;
}

/**
 * Probing on `grid` (changed in place): line solving, then selected unknown
 * cells tried both ways on a copy. A value that contradicts is ruled out
 * (the other is set); cells both trials agree on are kept. Only cells on
 * nearly-determined lines are probed (a line with few unknowns is where a
 * single trial decides the most), and each pass tries at most a bounded
 * number of them, so probing cannot eat the whole search budget.
 */
function probe(puzzle: Puzzle, grid: Int8Array, budget: Budget): Status {
  const W = puzzle.width;
  const H = puzzle.height;
  let r = lineSolve(puzzle, grid, budget);
  if (r !== 'stuck' || over(budget)) return r;
  const n = grid.length;
  const seen = new Uint8Array(n);
  for (let pass = 0; pass < 10 && !over(budget); pass++) {
    // Candidates: unknown cells of lines with at most 10 unknowns,
    // most-constrained lines first.
    const cand: number[] = [];
    seen.fill(0);
    for (let maxU = 1; maxU <= 10; maxU++) {
      for (let y = 0; y < H; y++) {
        let u = 0;
        for (let x = 0; x < W; x++) if (grid[y * W + x] === UNKNOWN) u++;
        if (u === 0 || u > maxU) continue;
        for (let x = 0; x < W; x++) {
          const c = y * W + x;
          if (grid[c] === UNKNOWN && !seen[c]) {
            seen[c] = 1;
            cand.push(c);
          }
        }
      }
      for (let x = 0; x < W; x++) {
        let u = 0;
        for (let y = 0; y < H; y++) if (grid[y * W + x] === UNKNOWN) u++;
        if (u === 0 || u > maxU) continue;
        for (let y = 0; y < H; y++) {
          const c = y * W + x;
          if (grid[c] === UNKNOWN && !seen[c]) {
            seen[c] = 1;
            cand.push(c);
          }
        }
      }
    }
    if (cand.length === 0) break;
    let moved = false;
    let trials = 0;
    for (const cell of cand) {
      if (over(budget)) return 'stuck';
      if (grid[cell] !== UNKNOWN) continue;
      if (++trials > 400) break;
      const y = (cell / W) | 0;
      const x = cell % W;
      let solvedGrid: Int8Array | null = null;
      let contradiction: 0 | 1 | 2 | 3 = 0; // bit 1: FILLED contradicts, bit 2: EMPTY contradicts
      const t: Int8Array[] = [];
      for (const v of [FILLED, EMPTY] as const) {
        const g = grid.slice();
        g[cell] = v;
        const dr = new Uint8Array(H);
        const dc = new Uint8Array(W);
        dr[y] = 1;
        dc[x] = 1;
        const st = lineSolve(puzzle, g, budget, dr, dc);
        if (st === 'contradiction') {
          contradiction |= v === FILLED ? 1 : 2;
        } else if (st === 'solved') {
          solvedGrid = g;
          break;
        } else {
          t.push(g);
        }
        if (over(budget)) return 'stuck';
      }
      if (solvedGrid) {
        grid.set(solvedGrid);
        return 'solved';
      }
      if (contradiction === 3) return 'contradiction';
      if (contradiction === 1) {
        grid[cell] = EMPTY;
        moved = true;
      } else if (contradiction === 2) {
        grid[cell] = FILLED;
        moved = true;
      } else if (t.length === 2) {
        // Keep the cells both trials agree on.
        let changed = false;
        for (let i = 0; i < n; i++) {
          if (grid[i] === UNKNOWN && t[0][i] !== UNKNOWN && t[0][i] === t[1][i]) {
            grid[i] = t[0][i];
            changed = true;
          }
        }
        if (changed) moved = true;
      }
      if (moved) {
        r = lineSolve(puzzle, grid, budget);
        if (r !== 'stuck') return r;
        if (over(budget)) return 'stuck';
      }
    }
    if (!moved) break;
  }
  return 'stuck';
}

/** The unknown cell to branch on: first unknown cell of the line (row or column) with the fewest unknown cells. */
function branchCell(puzzle: Puzzle, grid: Int8Array): number {
  const W = puzzle.width;
  const H = puzzle.height;
  let best = -1;
  let bestCount = Infinity;
  for (let y = 0; y < H; y++) {
    let n = 0;
    let first = -1;
    for (let x = 0; x < W; x++) {
      if (grid[y * W + x] === UNKNOWN) {
        n++;
        if (first < 0) first = y * W + x;
      }
    }
    if (n > 0 && n < bestCount) {
      bestCount = n;
      best = first;
    }
  }
  for (let x = 0; x < W; x++) {
    let n = 0;
    let first = -1;
    for (let y = 0; y < H; y++) {
      if (grid[y * W + x] === UNKNOWN) {
        n++;
        if (first < 0) first = y * W + x;
      }
    }
    if (n > 0 && n < bestCount) {
      bestCount = n;
      best = first;
    }
  }
  return best;
}

/** Number of placements of `clue` on `line` consistent with its known cells, capped at cap+1 (a count above cap is reported as cap+1). */
function countPlacements(line: Int8Array, clue: number[], cap: number): number {
  const L = line.length;
  const k = clue.length;
  const emptyBefore = new Int32Array(L + 1);
  const filledBefore = new Int32Array(L + 1);
  for (let i = 0; i < L; i++) {
    emptyBefore[i + 1] = emptyBefore[i] + (line[i] === EMPTY ? 1 : 0);
    filledBefore[i + 1] = filledBefore[i] + (line[i] === FILLED ? 1 : 0);
  }
  const noEmpty = (a: number, b: number): boolean => emptyBefore[b] - emptyBefore[a] === 0;
  const noFilled = (a: number, b: number): boolean => filledBefore[b] - filledBefore[a] === 0;
  const W = L + 1;
  const ways = new Float64Array((k + 1) * W);
  for (let i = 0; i <= L; i++) ways[i] = noFilled(0, i) ? 1 : 0;
  for (let j = 1; j <= k; j++) {
    const len = clue[j - 1];
    for (let i = 1; i <= L; i++) {
      let v = 0;
      if (line[i - 1] !== FILLED) v += ways[j * W + i - 1];
      const s = i - len;
      if (s >= 0 && noEmpty(s, i)) {
        if (j === 1) v += ways[s];
        else if (s >= 1 && line[s - 1] !== FILLED) v += ways[(j - 1) * W + s - 1];
      }
      ways[j * W + i] = Math.min(v, cap + 1);
    }
  }
  return ways[k * W + L];
}

/**
 * Every placement of `clue` on `line` consistent with its known cells, as
 * full line arrays (FILLED where a block sits, EMPTY elsewhere). Returns
 * null when there are more than `cap` placements.
 */
function enumPlacements(line: Int8Array, clue: number[], cap: number): Int8Array[] | null {
  const L = line.length;
  const k = clue.length;
  const res: Int8Array[] = [];
  const ranges: Array<[number, number]> = [];
  const rec = (j: number, pos: number): void => {
    if (res.length > cap) return;
    if (j === k) {
      for (let i = pos; i < L; i++) if (line[i] === FILLED) return;
      const p = new Int8Array(L).fill(EMPTY);
      for (const [s, e] of ranges) for (let i = s; i < e; i++) p[i] = FILLED;
      res.push(p);
      return;
    }
    const len = clue[j];
    let minRest = 0;
    for (let t = j + 1; t < k; t++) minRest += clue[t] + 1;
    for (let s = pos; s + len + minRest <= L; s++) {
      let bad = false;
      for (let i = pos; i < s; i++) {
        if (line[i] === FILLED) {
          bad = true;
          break;
        }
      }
      if (bad) break;
      for (let i = s; i < s + len; i++) {
        if (line[i] === EMPTY) {
          bad = true;
          break;
        }
      }
      if (bad) continue;
      if (j < k - 1 && line[s + len] === FILLED) continue;
      ranges.push([s, s + len]);
      rec(j + 1, s + len + 1);
      ranges.pop();
      if (res.length > cap) return;
    }
  };
  rec(0, 0);
  return res.length > cap ? null : res;
}

interface BestLine {
  isRow: boolean;
  index: number;
  count: number;
}

/** The stuck line (row or column) with the fewest consistent placements (at least 2, at most cap). Null when every line has more than cap placements, or a line has none (contradiction). */
function bestLine(puzzle: Puzzle, grid: Int8Array, cap: number): BestLine | null {
  const W = puzzle.width;
  const H = puzzle.height;
  let best: BestLine | null = null;
  const line = new Int8Array(Math.max(W, H));
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) line[x] = grid[y * W + x];
    const c = countPlacements(line.subarray(0, W), puzzle.rows[y], cap);
    if (c === 0) return null;
    if (c >= 2 && (!best || c < best.count)) best = { isRow: true, index: y, count: c };
  }
  for (let x = 0; x < W; x++) {
    for (let y = 0; y < H; y++) line[y] = grid[y * W + x];
    const c = countPlacements(line.subarray(0, H), puzzle.cols[x], cap);
    if (c === 0) return null;
    if (c >= 2 && (!best || c < best.count)) best = { isRow: false, index: x, count: c };
  }
  return best;
}

/**
 * Line probing: for a line with few consistent placements, try each
 * placement on a copy and propagate. A placement that contradicts is dead;
 * cells every surviving trial agrees on are forced. Stronger than probing
 * single cells, because a whole line's placement cascades through the
 * perpendicular lines. Trial count per call is capped.
 */
function lineProbe(puzzle: Puzzle, grid: Int8Array, budget: Budget): Status {
  const W = puzzle.width;
  const H = puzzle.height;
  let r = lineSolve(puzzle, grid, budget);
  if (r !== 'stuck' || over(budget)) return r;
  const n = grid.length;
  const MAX_TRIALS = 160;
  let trials = 0;
  for (let pass = 0; pass < 3 && !over(budget); pass++) {
    let moved = false;
    for (let isRow = 0; isRow < 2 && !over(budget) && trials < MAX_TRIALS; isRow++) {
      const count = isRow ? H : W;
      const len = isRow ? W : H;
      for (let idx = 0; idx < count && !over(budget) && trials < MAX_TRIALS; idx++) {
        const line = new Int8Array(len);
        if (isRow) {
          for (let x = 0; x < W; x++) line[x] = grid[idx * W + x];
        } else {
          for (let y = 0; y < H; y++) line[y] = grid[y * W + idx];
        }
        const clue = isRow ? puzzle.rows[idx] : puzzle.cols[idx];
        const c = countPlacements(line, clue, 24);
        if (c < 2 || c > 24) continue;
        const placements = enumPlacements(line, clue, 24);
        if (!placements) continue;
        const survivors: Int8Array[] = [];
        let solvedGrid: Int8Array | null = null;
        for (const p of placements) {
          if (over(budget) || trials >= MAX_TRIALS) break;
          trials++;
          const g = grid.slice();
          const dr = new Uint8Array(H);
          const dc = new Uint8Array(W);
          if (isRow) {
            for (let x = 0; x < W; x++) {
              if (g[idx * W + x] !== p[x]) dc[x] = 1;
              g[idx * W + x] = p[x];
            }
          } else {
            for (let y = 0; y < H; y++) {
              if (g[y * W + idx] !== p[y]) dr[y] = 1;
              g[y * W + idx] = p[y];
            }
          }
          const st = lineSolve(puzzle, g, budget, dr, dc);
          if (st === 'contradiction') continue;
          if (st === 'solved') {
            solvedGrid = g;
            break;
          }
          survivors.push(g);
        }
        if (solvedGrid) {
          grid.set(solvedGrid);
          return 'solved';
        }
        if (trials >= MAX_TRIALS) break;
        if (survivors.length === 0) return 'contradiction';
        // Keep the cells every surviving trial agrees on.
        let changed = false;
        for (let i = 0; i < n; i++) {
          if (grid[i] !== UNKNOWN) continue;
          const v = survivors[0][i];
          if (v === UNKNOWN) continue;
          let all = true;
          for (let s = 1; s < survivors.length; s++) {
            if (survivors[s][i] !== v) {
              all = false;
              break;
            }
          }
          if (all) {
            grid[i] = v;
            changed = true;
          }
        }
        if (changed) {
          moved = true;
          r = lineSolve(puzzle, grid, budget);
          if (r !== 'stuck') return r;
          if (over(budget)) return 'stuck';
        }
      }
    }
    if (!moved) break;
  }
  return 'stuck';
}


interface SearchFrame {
  grid: Int8Array;
  depth: number;
}

/**
 * Depth-first search for one solution. Iterative (explicit stack, so deep
 * trees cannot overflow the call stack). Probing runs at shallow nodes
 * where it prunes the most; deeper nodes use line solving only. The work
 * budget is shared and counted in line solves, so the run is
 * deterministic: the same input always yields the same output.
 */
function search(puzzle: Puzzle, budget: Budget): Int8Array | null {
  const start = new Int8Array(puzzle.width * puzzle.height);
  const stack: SearchFrame[] = [{ grid: start, depth: 0 }];
  let deepest: Int8Array = start;
  let deepestUnknown = Infinity;
  while (stack.length > 0) {
    if (over(budget)) break;
    const frame = stack.pop()!;
    const grid = frame.grid;
    let st: Status;
    if (frame.depth <= 1) {
      st = probe(puzzle, grid, budget);
      if (st === 'stuck' && !over(budget)) st = lineProbe(puzzle, grid, budget);
    } else if (frame.depth <= 2) {
      st = probe(puzzle, grid, budget);
    } else {
      st = lineSolve(puzzle, grid, budget);
    }
    if (over(budget)) {
      const u = countUnknown(grid);
      if (u < deepestUnknown) {
        deepestUnknown = u;
        deepest = grid;
      }
      break;
    }
    if (st === 'contradiction') continue;
    if (st === 'solved') return grid;
    const u = countUnknown(grid);
    if (u < deepestUnknown) {
      deepestUnknown = u;
      deepest = grid;
    }
    // Branch on a whole line when the most constrained line (fewest
    // unknowns) has very few placements: fixing it cascades far more than
    // fixing one cell, and a wide fan-out would explode the tree, so the
    // placement count is capped low. Otherwise branch on that line's
    // first unknown cell.
    {
      const W = puzzle.width;
      const H = puzzle.height;
      let bi = -1;
      let bRow = true;
      let bUnknown = Infinity;
      for (let y = 0; y < H; y++) {
        let n = 0;
        for (let x = 0; x < W; x++) if (grid[y * W + x] === UNKNOWN) n++;
        if (n > 0 && n < bUnknown) {
          bUnknown = n;
          bi = y;
          bRow = true;
        }
      }
      for (let x = 0; x < W; x++) {
        let n = 0;
        for (let y = 0; y < H; y++) if (grid[y * W + x] === UNKNOWN) n++;
        if (n > 0 && n < bUnknown) {
          bUnknown = n;
          bi = x;
          bRow = false;
        }
      }
      let branched = false;
      if (bi >= 0) {
        const len = bRow ? W : H;
        const line = new Int8Array(len);
        if (bRow) {
          for (let x = 0; x < W; x++) line[x] = grid[bi * W + x];
        } else {
          for (let y = 0; y < H; y++) line[y] = grid[y * W + bi];
        }
        const clue = bRow ? puzzle.rows[bi] : puzzle.cols[bi];
        const placements = enumPlacements(line, clue, 8);
        if (placements && placements.length >= 2) {
          for (let pi = placements.length - 1; pi >= 0; pi--) {
            const g = grid.slice();
            const pp = placements[pi];
            if (bRow) {
              for (let x = 0; x < W; x++) g[bi * W + x] = pp[x];
            } else {
              for (let y = 0; y < H; y++) g[y * W + bi] = pp[y];
            }
            stack.push({ grid: g, depth: frame.depth + 1 });
          }
          branched = true;
        }
      }
      if (branched) continue;
    }
    const cell = branchCell(puzzle, grid);
    if (cell < 0) continue;
    // Push EMPTY first so FILLED is explored first (planted density ~0.5).
    for (const v of [EMPTY, FILLED] as const) {
      const g = grid.slice();
      g[cell] = v;
      stack.push({ grid: g, depth: frame.depth + 1 });
    }
  }
  // Budget spent without a solution: hand back the most complete grid seen
  // (the caller fills its unknowns arbitrarily; it scores 0, but the file
  // stays well-formed). Returning null would leave the instance unanswered.
  return deepest;
}

/** Parse puzzle.txt: "<width> <height>", then row clues, then column clues; "0" is an empty clue. */
function parsePuzzle(text: string): Puzzle {
  const lines = text.split('\n').filter((l) => l.length > 0);
  const [width, height] = lines[0].split(' ').map(Number);
  const clue = (s: string): number[] => (s === '0' ? [] : s.split(' ').map(Number));
  const rows: Clue[] = [];
  const cols: Clue[] = [];
  for (let y = 0; y < height; y++) rows.push(clue(lines[1 + y]));
  for (let x = 0; x < width; x++) cols.push(clue(lines[1 + height + x]));
  return { width, height, rows, cols };
}

function renderGrid(puzzle: Puzzle, grid: Int8Array): string {
  const W = puzzle.width;
  const H = puzzle.height;
  const out: string[] = [];
  for (let y = 0; y < H; y++) {
    let line = '';
    for (let x = 0; x < W; x++) line += grid[y * W + x] === FILLED ? '#' : '.';
    out.push(line);
  }
  return out.join('\n') + '\n';
}

/**
 * Work budget per puzzle, by area: small puzzles need little search, the
 * 60-70 ones need the most. The whole set stays far inside the 60 s wall
 * on one CPU because the budget counts work, not time.
 */
function budgetFor(puzzle: Puzzle): number {
  const area = puzzle.width * puzzle.height;
  const mult = Number(process.env.MAKEFUN_BUDGET_MULT ?? '1') || 1;
  return Math.floor((5000 + area * 12) * mult);
}

function main(): void {
  const inputDir = process.env.MAKEFUN_INPUT_DIR ?? '/input';
  const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  const ids = readdirSync(inputDir).sort();
  const debug = process.env.MAKEFUN_DEBUG === '1';
  for (const id of ids) {
    const puzzle = parsePuzzle(readFileSync(join(inputDir, id, 'puzzle.txt'), 'utf8'));
    if (debug) {
      const g0 = new Int8Array(puzzle.width * puzzle.height);
      const b0: Budget = { used: 0, limit: 100000000 };
      const st0 = lineSolve(puzzle, g0, b0);
      const bl0 = bestLine(puzzle, g0, 1000000);
      // eslint-disable-next-line no-console
      console.error(`${id} root: lineSolve=${st0} unknown=${countUnknown(g0)} minPlacements=${bl0 ? bl0.count : '>1e6'}`);
    }
    const budget: Budget = { used: 0, limit: budgetFor(puzzle) };
    const t0 = Date.now();
    const solved = search(puzzle, budget);
    const grid = solved ?? new Int8Array(puzzle.width * puzzle.height);
    if (debug) {
      const ms = Date.now() - t0;
      const ok = verifyGrid(puzzle, grid);
      // eslint-disable-next-line no-console
      console.error(`${id} ${puzzle.width}x${puzzle.height} ${ok ? 'SOLVED' : 'FAILED'} work=${budget.used}/${budget.limit} unknown=${countUnknown(grid)} ${ms}ms`);
    }
    mkdirSync(join(outputDir, id), { recursive: true });
    writeFileSync(join(outputDir, id, 'solution.txt'), renderGrid(puzzle, grid));
  }
}

main();
