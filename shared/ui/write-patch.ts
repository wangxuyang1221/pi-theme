import { generateUnifiedPatch } from "@earendil-works/pi-coding-agent";

/** Context lines around each hunk; matches the `generateUnifiedPatch` default. */
const CONTEXT_LINES = 4;
/** Changed regions within these bounds go to the host differ for bit-for-bit output. */
const HOST_MAX_SPAN = 300;
const HOST_MAX_AREA = 40_000;
/** Gaps within this area bound are aligned exactly with a dynamic-programming LCS (~160 KB max). */
const SMALL_GAP_AREA = 80_000;
/** Gaps above both bounds may use a low-frequency histogram pivot. */
const HISTOGRAM_MIN_SPAN = 120;
const HISTOGRAM_MIN_AREA = 20_000;
const HISTOGRAM_MAX_OCCURRENCES = 4;
/** Recursion depth for anchor and pivot refinement before falling back to linear-space Myers. */
const MAX_DEPTH = 6;
/** Edit-distance cap and total work budget for the fast bounded Myers pass (~256 KB peak trace). */
const MYERS_MAX_EDITS = 256;
const MYERS_WORK_BUDGET = 1_000_000;

const EQUAL = 0;
const REMOVED = 1;
const ADDED = 2;
type PartKind = typeof EQUAL | typeof REMOVED | typeof ADDED;

/**
 * Build a unified patch with the same header, hunk, and newline format as `generateUnifiedPatch`.
 *
 * Small changed regions, after common prefix and suffix lines are trimmed, delegate to the host
 * for identical output. Large changed regions use patience anchors, a bounded Myers pass, and
 * histogram pivots so that whole-file rewrites stay near linear time instead of O(N*D).
 */
export function buildWriteUnifiedPatch(path: string, oldContent: string, newContent: string): string {
  if (oldContent === newContent) return generateUnifiedPatch(path, oldContent, newContent);
  const oldTokens = splitLineTokens(oldContent);
  const newTokens = splitLineTokens(newContent);
  const limit = Math.min(oldTokens.length, newTokens.length);
  let prefix = 0;
  while (prefix < limit && oldTokens[prefix] === newTokens[prefix]) prefix++;
  let suffix = 0;
  while (suffix < limit - prefix
    && oldTokens[oldTokens.length - 1 - suffix] === newTokens[newTokens.length - 1 - suffix]) suffix++;
  const middleOld = oldTokens.length - prefix - suffix;
  const middleNew = newTokens.length - prefix - suffix;
  if (middleOld + middleNew <= HOST_MAX_SPAN && middleOld * middleNew <= HOST_MAX_AREA) {
    return generateUnifiedPatch(path, oldContent, newContent);
  }

  const ids = new Map<string, number>();
  const oldEnd = oldTokens.length - suffix;
  const newEnd = newTokens.length - suffix;
  const internSlice = (tokens: readonly string[], start: number, end: number): Int32Array => {
    const length = end - start;
    const result = new Int32Array(length);
    for (let i = 0; i < length; i++) {
      const token = tokens[start + i]!;
      let id = ids.get(token);
      if (id === undefined) {
        id = ids.size;
        ids.set(token, id);
      }
      result[i] = id;
    }
    return result;
  };
  const oldMiddle = internSlice(oldTokens, prefix, oldEnd);
  const newMiddle = internSlice(newTokens, prefix, newEnd);
  const differ = new LineDiffer(oldMiddle, newMiddle, ids.size);
  differ.script.equal(prefix);
  differ.diffCore(0, oldMiddle.length, 0, newMiddle.length, 0);
  differ.script.equal(suffix);
  differ.script.flush();
  return formatPatch(path, oldTokens, newTokens, differ.script.kinds, differ.script.counts);
}

/** Split text into line tokens that keep their `\n`, matching jsdiff line tokenization. */
function splitLineTokens(text: string): string[] {
  const tokens: string[] = [];
  let start = 0;
  while (start < text.length) {
    const lineFeed = text.indexOf("\n", start);
    if (lineFeed === -1) {
      tokens.push(text.slice(start));
      break;
    }
    tokens.push(text.slice(start, lineFeed + 1));
    start = lineFeed + 1;
  }
  return tokens;
}

/** Run-length edit script; each change run lists removals before additions. */
class EditScript {
  readonly kinds: PartKind[] = [];
  readonly counts: number[] = [];
  private pendingRemoved = 0;
  private pendingAdded = 0;

  equal(count: number): void {
    if (count === 0) return;
    this.flush();
    this.push(EQUAL, count);
  }

  remove(count: number): void {
    this.pendingRemoved += count;
  }

  add(count: number): void {
    this.pendingAdded += count;
  }

  flush(): void {
    if (this.pendingRemoved > 0) this.push(REMOVED, this.pendingRemoved);
    if (this.pendingAdded > 0) this.push(ADDED, this.pendingAdded);
    this.pendingRemoved = 0;
    this.pendingAdded = 0;
  }

  private push(kind: PartKind, count: number): void {
    const last = this.kinds.length - 1;
    if (last >= 0 && this.kinds[last] === kind) this.counts[last]! += count;
    else {
      this.kinds.push(kind);
      this.counts.push(count);
    }
  }
}

class LineDiffer {
  readonly script = new EditScript();
  private myersWork = 0;
  private readonly seenMark: Int32Array;
  private seenStamp = 0;
  private readonly oldCountMark: Int32Array;
  private readonly oldCounts: Int32Array;
  private readonly oldPositions: Int32Array;
  private readonly newCountMark: Int32Array;
  private readonly newCounts: Int32Array;
  private patienceStamp = 0;

  constructor(private readonly a: Int32Array, private readonly b: Int32Array, uniqueIds: number) {
    this.seenMark = new Int32Array(uniqueIds);
    this.oldCountMark = new Int32Array(uniqueIds);
    this.oldCounts = new Int32Array(uniqueIds);
    this.oldPositions = new Int32Array(uniqueIds);
    this.newCountMark = new Int32Array(uniqueIds);
    this.newCounts = new Int32Array(uniqueIds);
  }

  /** Align old[oLo, oHi) with new[nLo, nHi), trimming shared edges first. */
  diffRange(oLo: number, oHi: number, nLo: number, nHi: number, depth: number): void {
    const { a, b } = this;
    while (oLo < oHi && nLo < nHi && a[oLo] === b[nLo]) {
      oLo++;
      nLo++;
      this.script.equal(1);
    }
    let suffix = 0;
    while (oHi - suffix > oLo && nHi - suffix > nLo && a[oHi - 1 - suffix] === b[nHi - 1 - suffix]) suffix++;
    this.diffCore(oLo, oHi - suffix, nLo, nHi - suffix, depth);
    this.script.equal(suffix);
  }

  /** Align a range whose first and last lines already differ (or one side is empty). */
  diffCore(oLo: number, oHi: number, nLo: number, nHi: number, depth: number): void {
    const oLen = oHi - oLo;
    const nLen = nHi - nLo;
    if (oLen === 0 || nLen === 0) {
      this.script.remove(oLen);
      this.script.add(nLen);
      return;
    }
    if (oLen * nLen <= SMALL_GAP_AREA) {
      this.lcs(oLo, oHi, nLo, nHi);
      return;
    }
    if (this.hasNoCommonLines(oLo, oHi, nLo, nHi)) {
      this.script.remove(oLen);
      this.script.add(nLen);
      return;
    }
    if (this.boundedMyers(oLo, oHi, nLo, nHi)) return;
    if (depth < MAX_DEPTH) {
      if (this.patience(oLo, oHi, nLo, nHi, depth)) return;
      if (oLen + nLen > HISTOGRAM_MIN_SPAN && oLen * nLen > HISTOGRAM_MIN_AREA
        && this.histogram(oLo, oHi, nLo, nHi, depth)) return;
    }
    // Common lines still exist beyond anchors/fast budget: align exactly in O(N+M) linear space.
    this.myersLinearSpace(oLo, oHi, nLo, nHi);
  }

  /** Return true when old[oLo..oHi) and new[nLo..nHi) share zero line IDs. */
  private hasNoCommonLines(oLo: number, oHi: number, nLo: number, nHi: number): boolean {
    const { a, b, seenMark } = this;
    const stamp = ++this.seenStamp;
    for (let i = oLo; i < oHi; i++) seenMark[a[i]!] = stamp;
    for (let j = nLo; j < nHi; j++) {
      if (seenMark[b[j]!] === stamp) return false;
    }
    return true;
  }

  /** Exact LCS for small gaps, preferring removals before additions. */
  private lcs(oLo: number, oHi: number, nLo: number, nHi: number): void {
    const { a, b } = this;
    const rows = oHi - oLo;
    const columns = nHi - nLo;
    const width = columns + 1;
    // table[i * width + j] is the LCS length of old[oLo + i..] and new[nLo + j..].
    const table = new Uint16Array((rows + 1) * width);
    for (let i = rows - 1; i >= 0; i--) {
      const oldId = a[oLo + i];
      for (let j = columns - 1; j >= 0; j--) {
        table[i * width + j] = oldId === b[nLo + j]
          ? table[(i + 1) * width + j + 1]! + 1
          : Math.max(table[(i + 1) * width + j]!, table[i * width + j + 1]!);
      }
    }
    let i = 0;
    let j = 0;
    while (i < rows && j < columns) {
      if (a[oLo + i] === b[nLo + j]) {
        this.script.equal(1);
        i++;
        j++;
      } else if (table[(i + 1) * width + j]! >= table[i * width + j + 1]!) {
        this.script.remove(1);
        i++;
      } else {
        this.script.add(1);
        j++;
      }
    }
    this.script.remove(rows - i);
    this.script.add(columns - j);
  }

  /** Greedy Myers shortest-edit-script pass capped by MYERS_MAX_EDITS and shared work budget. */
  private boundedMyers(oLo: number, oHi: number, nLo: number, nHi: number): boolean {
    const { a, b } = this;
    const n = oHi - oLo;
    const m = nHi - nLo;
    const maxEdits = Math.min(MYERS_MAX_EDITS, n + m);
    if (Math.abs(n - m) > maxEdits || this.myersWork >= MYERS_WORK_BUDGET) return false;
    const offset = maxEdits + 1;
    // frontier[offset + k] is the furthest old index on diagonal k, or -1 when unreachable.
    const frontier = new Int32Array(2 * maxEdits + 3).fill(-1);
    const trace: Int32Array[] = [];
    for (let d = 0; d <= maxEdits; d++) {
      for (let k = -d; k <= d; k += 2) {
        let x: number;
        if (d === 0) x = 0;
        else {
          const move = chooseMyersMove(frontier, offset, k, d, n, m);
          if (move === undefined) {
            frontier[offset + k] = -1;
            continue;
          }
          x = move.x;
        }
        let y = x - k;
        const start = x;
        while (x < n && y < m && a[oLo + x] === b[nLo + y]) {
          x++;
          y++;
        }
        this.myersWork += x - start + 1;
        frontier[offset + k] = x;
        if (x >= n && y >= m) {
          trace.push(frontier.slice(offset - d, offset + d + 1));
          this.emitMyersPath(trace, n, m);
          return true;
        }
      }
      trace.push(frontier.slice(offset - d, offset + d + 1));
      if (this.myersWork >= MYERS_WORK_BUDGET) return false;
    }
    return false;
  }

  /**
   * Exact linear-space Myers divide-and-conquer (Myers 1986 §4b) using O(N + M) scratch arrays.
   * Invoked only when shared lines survive anchors and edit distance exceeds MYERS_MAX_EDITS.
   */
  private myersLinearSpace(oLo: number, oHi: number, nLo: number, nHi: number): void {
    const { a, b } = this;
    const n = oHi - oLo;
    const m = nHi - nLo;
    const delta = n - m;
    const odd = (delta & 1) !== 0;
    const maxD = Math.ceil((n + m) / 2);
    const offset = maxD + 1;
    const size = 2 * maxD + 3;
    const vf = new Int32Array(size).fill(-1);
    const vb = new Int32Array(size).fill(-1);

    for (let d = 0; d <= maxD; d++) {
      // Forward pass on diagonals k = x - y
      for (let k = -d; k <= d; k += 2) {
        let down = false;
        let prevX = 0;
        let prevY = 0;
        let x0 = 0;
        if (d > 0) {
          const move = chooseMyersMove(vf, offset, k, d, n, m);
          if (move === undefined) {
            vf[offset + k] = -1;
            continue;
          }
          down = move.down;
          x0 = move.x;
          prevX = down ? x0 : x0 - 1;
          prevY = down ? x0 - k - 1 : x0 - k;
        }
        let x = x0;
        let y = x - k;
        while (x < n && y < m && a[oLo + x] === b[nLo + y]) {
          x++;
          y++;
        }
        vf[offset + k] = x;
        if (odd) {
          const rk = delta - k;
          if (rk >= -(d - 1) && rk <= d - 1) {
            const revU = vb[offset + rk]!;
            if (revU >= 0 && x + revU >= n) {
              this.diffRange(oLo, oLo + prevX, nLo, nLo + prevY, MAX_DEPTH);
              if (d > 0) {
                if (down) this.script.add(1);
                else this.script.remove(1);
              }
              this.script.equal(x - x0);
              this.diffRange(oLo + x, oHi, nLo + y, nHi, MAX_DEPTH);
              return;
            }
          }
        }
      }
      // Backward pass in reverse coordinates u = n - x, v = m - y, rk = u - v
      for (let rk = -d; rk <= d; rk += 2) {
        let down = false;
        let prevU = 0;
        let prevV = 0;
        let u0 = 0;
        if (d > 0) {
          const move = chooseMyersMove(vb, offset, rk, d, n, m);
          if (move === undefined) {
            vb[offset + rk] = -1;
            continue;
          }
          down = move.down;
          u0 = move.x;
          prevU = down ? u0 : u0 - 1;
          prevV = down ? u0 - rk - 1 : u0 - rk;
        }
        let u = u0;
        let v = u - rk;
        while (u < n && v < m && a[oHi - 1 - u] === b[nHi - 1 - v]) {
          u++;
          v++;
        }
        vb[offset + rk] = u;
        if (!odd) {
          const k = delta - rk;
          if (k >= -d && k <= d) {
            const fwdX = vf[offset + k]!;
            if (fwdX >= 0 && fwdX + u >= n) {
              this.diffRange(oLo, oLo + (n - u), nLo, nLo + (m - v), MAX_DEPTH);
              this.script.equal(u - u0);
              if (d > 0) {
                if (down) this.script.add(1);
                else this.script.remove(1);
              }
              this.diffRange(oLo + (n - prevU), oHi, nLo + (m - prevV), nHi, MAX_DEPTH);
              return;
            }
          }
        }
      }
    }
    this.script.remove(n);
    this.script.add(m);
  }

  private emitMyersPath(trace: readonly Int32Array[], n: number, m: number): void {
    const steps: PartKind[] = [];
    let x = n;
    let y = m;
    for (let d = trace.length - 1; d > 0; d--) {
      const previous = trace[d - 1]!;
      const prevOffset = d - 1;
      const k = x - y;
      const { down } = chooseMyersMove(previous, prevOffset, k, d, n, m)!;
      const previousK = down ? k + 1 : k - 1;
      const previousX = previous[prevOffset + previousK]!;
      const previousY = previousX - previousK;
      const middleX = down ? previousX : previousX + 1;
      while (x > middleX) {
        steps.push(EQUAL);
        x--;
        y--;
      }
      steps.push(down ? ADDED : REMOVED);
      x = previousX;
      y = previousY;
    }
    while (x > 0) {
      steps.push(EQUAL);
      x--;
    }
    for (let index = steps.length - 1; index >= 0; index--) {
      const step = steps[index];
      if (step === EQUAL) this.script.equal(1);
      else if (step === REMOVED) this.script.remove(1);
      else this.script.add(1);
    }
  }

  /** Anchor on lines unique to both sides, keeping the longest in-order subsequence. */
  private patience(oLo: number, oHi: number, nLo: number, nHi: number, depth: number): boolean {
    const { a, b, oldCountMark, oldCounts, oldPositions, newCountMark, newCounts } = this;
    const stamp = ++this.patienceStamp;
    for (let index = oLo; index < oHi; index++) {
      const id = a[index]!;
      if (oldCountMark[id] !== stamp) {
        oldCountMark[id] = stamp;
        oldCounts[id] = 1;
      } else {
        oldCounts[id]!++;
      }
      oldPositions[id] = index;
    }
    for (let index = nLo; index < nHi; index++) {
      const id = b[index]!;
      if (newCountMark[id] !== stamp) {
        newCountMark[id] = stamp;
        newCounts[id] = 1;
      } else {
        newCounts[id]!++;
      }
    }
    const candidateOld: number[] = [];
    const candidateNew: number[] = [];
    for (let index = nLo; index < nHi; index++) {
      const id = b[index]!;
      if (newCounts[id] === 1 && oldCountMark[id] === stamp && oldCounts[id] === 1) {
        candidateOld.push(oldPositions[id]!);
        candidateNew.push(index);
      }
    }
    if (candidateOld.length === 0) return false;

    // Longest increasing subsequence of old positions, in new-side order.
    const tails: number[] = [];
    const predecessor = new Int32Array(candidateOld.length);
    for (let index = 0; index < candidateOld.length; index++) {
      const value = candidateOld[index]!;
      let low = 0;
      let high = tails.length;
      while (low < high) {
        const mid = (low + high) >> 1;
        if (candidateOld[tails[mid]!]! < value) low = mid + 1;
        else high = mid;
      }
      predecessor[index] = low > 0 ? tails[low - 1]! : -1;
      tails[low] = index;
    }
    const anchors: number[] = [];
    for (let index = tails[tails.length - 1]!; index >= 0; index = predecessor[index]!) anchors.push(index);
    anchors.reverse();

    let oldCursor = oLo;
    let newCursor = nLo;
    for (const anchor of anchors) {
      const oldIndex = candidateOld[anchor]!;
      const newIndex = candidateNew[anchor]!;
      this.diffRange(oldCursor, oldIndex, newCursor, newIndex, depth + 1);
      this.script.equal(1);
      oldCursor = oldIndex + 1;
      newCursor = newIndex + 1;
    }
    this.diffRange(oldCursor, oHi, newCursor, nHi, depth + 1);
    return true;
  }

  /** Split on the lowest-frequency shared line, extended to its longest matching run. */
  private histogram(oLo: number, oHi: number, nLo: number, nHi: number, depth: number): boolean {
    const { a, b } = this;
    const oldPositions = collectPositions(a, oLo, oHi);
    const newPositions = collectPositions(b, nLo, nHi);
    let best: number[] | undefined;
    let bestNew: number[] | undefined;
    let bestScore = Number.POSITIVE_INFINITY;
    for (let index = nLo; index < nHi; index++) {
      const id = b[index]!;
      const olds = oldPositions.get(id);
      const news = newPositions.get(id)!;
      if (olds === undefined || olds.length > HISTOGRAM_MAX_OCCURRENCES || news.length > HISTOGRAM_MAX_OCCURRENCES) continue;
      const score = olds.length + news.length;
      if (score < bestScore) {
        bestScore = score;
        best = olds;
        bestNew = news;
      }
    }
    if (best === undefined || bestNew === undefined) return false;

    let pivotOld = 0;
    let pivotNew = 0;
    let pivotLength = 0;
    for (const oldIndex of best) {
      for (const newIndex of bestNew) {
        let start = 0;
        while (oldIndex - start > oLo && newIndex - start > nLo && a[oldIndex - start - 1] === b[newIndex - start - 1]) start++;
        let end = 1;
        while (oldIndex + end < oHi && newIndex + end < nHi && a[oldIndex + end] === b[newIndex + end]) end++;
        if (start + end > pivotLength) {
          pivotOld = oldIndex - start;
          pivotNew = newIndex - start;
          pivotLength = start + end;
        }
      }
    }
    this.diffRange(oLo, pivotOld, nLo, pivotNew, depth + 1);
    this.script.equal(pivotLength);
    this.diffRange(pivotOld + pivotLength, oHi, pivotNew + pivotLength, nHi, depth + 1);
    return true;
  }
}

/**
 * Pick the Myers step into diagonal `k` at edit `d` from the previous frontier: an addition
 * (down from k + 1) or a removal (right from k - 1). Steps past either end are rejected.
 */
function chooseMyersMove(
  previous: Int32Array,
  offset: number,
  k: number,
  d: number,
  n: number,
  m: number,
): { down: boolean; x: number } | undefined {
  let downX = -1;
  if (k < d) {
    const fromX = previous[offset + k + 1]!;
    if (fromX >= 0 && fromX - (k + 1) < m) downX = fromX;
  }
  let rightX = -1;
  if (k > -d) {
    const fromX = previous[offset + k - 1]!;
    if (fromX >= 0 && fromX < n) rightX = fromX + 1;
  }
  if (downX < 0 && rightX < 0) return undefined;
  return downX >= rightX ? { down: true, x: downX } : { down: false, x: rightX };
}

/** Positions per line id, keeping at most one more than the histogram occurrence limit. */
function collectPositions(ids: Int32Array, start: number, end: number): Map<number, number[]> {
  const positions = new Map<number, number[]>();
  for (let index = start; index < end; index++) {
    const id = ids[index]!;
    const list = positions.get(id);
    if (list === undefined) positions.set(id, [index]);
    else if (list.length <= HISTOGRAM_MAX_OCCURRENCES) list.push(index);
  }
  return positions;
}

/** Format an edit script exactly like jsdiff `structuredPatch` + `formatPatch` with file headers only. */
function formatPatch(
  path: string,
  oldTokens: readonly string[],
  newTokens: readonly string[],
  kinds: readonly PartKind[],
  counts: readonly number[],
): string {
  const output = [`--- ${path}`, `+++ ${path}`];
  // A trailing empty equal part closes the final hunk, as in jsdiff.
  const partKinds = [...kinds, EQUAL];
  const partCounts = [...counts, 0];
  let oldRangeStart = 0;
  let newRangeStart = 0;
  let range: string[] = [];
  let oldLine = 1;
  let newLine = 1;
  const closeHunk = (contextSize: number): void => {
    const oldLines = oldLine - oldRangeStart + contextSize;
    const newLines = newLine - newRangeStart + contextSize;
    const oldStart = oldLines === 0 ? oldRangeStart - 1 : oldRangeStart;
    const newStart = newLines === 0 ? newRangeStart - 1 : newRangeStart;
    output.push(`@@ -${oldStart},${oldLines} +${newStart},${newLines} @@`);
    for (const line of range) {
      if (line.endsWith("\n")) output.push(line.slice(0, -1));
      else output.push(line, "\\ No newline at end of file");
    }
    oldRangeStart = 0;
    newRangeStart = 0;
    range = [];
  };
  for (let part = 0; part < partKinds.length; part++) {
    const kind = partKinds[part]!;
    const count = partCounts[part]!;
    if (kind !== EQUAL) {
      if (oldRangeStart === 0) {
        oldRangeStart = oldLine;
        newRangeStart = newLine;
        if (part > 0) {
          const context = Math.min(CONTEXT_LINES, partCounts[part - 1]!);
          for (let index = oldLine - 1 - context; index < oldLine - 1; index++) range.push(` ${oldTokens[index]!}`);
          oldRangeStart -= context;
          newRangeStart -= context;
        }
      }
      if (kind === REMOVED) {
        for (let index = oldLine - 1; index < oldLine - 1 + count; index++) range.push(`-${oldTokens[index]!}`);
        oldLine += count;
      } else {
        for (let index = newLine - 1; index < newLine - 1 + count; index++) range.push(`+${newTokens[index]!}`);
        newLine += count;
      }
      continue;
    }
    if (oldRangeStart !== 0) {
      if (count <= CONTEXT_LINES * 2 && part < partKinds.length - 2) {
        for (let index = oldLine - 1; index < oldLine - 1 + count; index++) range.push(` ${oldTokens[index]!}`);
      } else {
        const contextSize = Math.min(count, CONTEXT_LINES);
        for (let index = oldLine - 1; index < oldLine - 1 + contextSize; index++) range.push(` ${oldTokens[index]!}`);
        closeHunk(contextSize);
      }
    }
    oldLine += count;
    newLine += count;
  }
  return `${output.join("\n")}\n`;
}
