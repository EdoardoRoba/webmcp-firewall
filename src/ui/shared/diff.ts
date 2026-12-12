/**
 * Line diff for the approval page and the log trace (pinned vs current description). Pure and
 * bounded: each side is cut to DIFF_MAX_CHARS characters, then to DIFF_MAX_LINES lines, so the LCS
 * table is at most (DIFF_MAX_LINES + 1)² cells and each comparison reads at most DIFF_MAX_CHARS
 * characters. `lineDiff` ends a cut diff with CUT_MARK; `descriptionDiff` says instead whether a side
 * was cut and whether the full texts differ where the compared lines show no change (a change
 * padded past the cut must never read as "no change").
 */
import { headUnits, visible } from '../../shared/args-text';
import { CUT_MARK } from './text';

export interface DiffLine {
  op: ' ' | '-' | '+';
  text: string;
}

/** Lines compared per side; past it the side is cut (LCS is O(n·m)). */
export const DIFF_MAX_LINES = 200;
/** Characters compared per side (16 KiB of UTF-16 units); past it the side is cut. */
export const DIFF_MAX_CHARS = 16_384;

function lines(s: string): { lines: string[]; cut: boolean } {
  const long = s.length > DIFF_MAX_CHARS;
  const all = (long ? headUnits(s, DIFF_MAX_CHARS) : s).split('\n');
  return all.length > DIFF_MAX_LINES ? { lines: all.slice(0, DIFF_MAX_LINES), cut: true } : { lines: all, cut: long };
}

/** The diff of the two sides as cut, and whether either side was cut. */
export function diffLines(before: string, after: string): { lines: DiffLine[]; cut: boolean } {
  const a = lines(before);
  const b = lines(after);
  const n = a.lines.length;
  const m = b.lines.length;
  // lcs[i][j]: longest common subsequence of a[i..] and b[j..]
  const lcs: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i]![j] = a.lines[i] === b.lines[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
    }
  }
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a.lines[i] === b.lines[j]) {
      out.push({ op: ' ', text: a.lines[i]! });
      i++;
      j++;
    } else if (i < n && (j >= m || lcs[i + 1]![j]! >= lcs[i]![j + 1]!)) {
      // on a tie the removal goes first, so "- old" precedes "+ new"
      out.push({ op: '-', text: a.lines[i]! });
      i++;
    } else {
      out.push({ op: '+', text: b.lines[j]! });
      j++;
    }
  }
  return { lines: out, cut: a.cut || b.cut };
}

export function lineDiff(before: string, after: string): DiffLine[] {
  const d = diffLines(before, after);
  if (d.cut) d.lines.push({ op: ' ', text: CUT_MARK });
  return d.lines;
}

export const DIFF_TEXT = Object.freeze({
  legend: '\u2212 only in the first-seen version, + only in the current one.',
  cut: `Only the first part of each description was compared (${DIFF_MAX_LINES} lines / 16 KiB).`,
  past: 'The change is after the part shown here.',
  hidden: 'The descriptions differ, but not in a way these lines can show.',
});

export interface DescriptionDiff {
  lines: DiffLine[];
  /** A side was cut before comparing (DIFF_MAX_CHARS, DIFF_MAX_LINES, or already cut when stored). */
  cut: boolean;
  /** The full texts differ, but the compared lines show no change. */
  hidden: boolean;
}

/**
 * Pinned vs current description, page text made visible. `differ`: whether the full stored values
 * differ (default: `before !== after`); `alreadyCut`: a side was cut before it got here (a logged
 * TruncatedField). Bounded as `diffLines`: each side is cut to DIFF_MAX_CHARS before `visible`.
 */
export function descriptionDiff(before: string, after: string, opts: { differ?: boolean; alreadyCut?: boolean } = {}): DescriptionDiff {
  const d = diffLines(visible(headUnits(before, DIFF_MAX_CHARS)), visible(headUnits(after, DIFF_MAX_CHARS)));
  const cut = d.cut || opts.alreadyCut === true || before.length > DIFF_MAX_CHARS || after.length > DIFF_MAX_CHARS;
  const differ = opts.differ ?? before !== after;
  return { lines: d.lines, cut, hidden: differ && d.lines.every((l) => l.op === ' ') };
}

/** The notes a description diff needs (empty: none). */
export function diffNotes(d: DescriptionDiff): string[] {
  const notes: string[] = [];
  if (d.cut) notes.push(DIFF_TEXT.cut);
  if (d.hidden) notes.push(d.cut ? DIFF_TEXT.past : DIFF_TEXT.hidden);
  return notes;
}
