/**
 * Line diff for the approval page and the log trace (pinned vs current description). Pure and
 * bounded: each side is cut to DIFF_MAX_CHARS characters, then to DIFF_MAX_LINES lines, so the LCS
 * table is at most (DIFF_MAX_LINES + 1)² cells and each comparison reads at most DIFF_MAX_CHARS
 * characters. A cut side ends the diff with CUT_MARK.
 */
import { headUnits } from '../../shared/args-text';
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

export function lineDiff(before: string, after: string): DiffLine[] {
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
  if (a.cut || b.cut) out.push({ op: ' ', text: CUT_MARK });
  return out;
}
