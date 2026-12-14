/** A small stylesheet reader shared by the colour guard (contrast.test.ts) and the stylesheet tests (a11y.test.tsx). */

export const stripComments = (css: string): string => css.replace(/\/\*[\s\S]*?\*\//g, '');

/** A block of a stylesheet: its prelude (selector or at-rule), its own declarations, and the blocks inside it. */
export interface CssBlock {
  prelude: string;
  decls: string;
  children: CssBlock[];
}

/**
 * Reads a comment-free stylesheet into nested blocks by counting braces (so a `:root` inside
 * `@media (prefers-color-scheme: dark) { … }` is read as inside it, however it is indented).
 * `topLevel` is any text outside every block, such as an `@import …;` statement.
 */
export function parseCss(src: string): { blocks: CssBlock[]; topLevel: string; errors: string[] } {
  const top: CssBlock = { prelude: '', decls: '', children: [] };
  const stack: CssBlock[] = [top];
  const errors: string[] = [];
  let buf = '';
  let quote: string | null = null;
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    if (quote !== null) {
      buf += c;
      if (c === '\\') buf += src[++i] ?? '';
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      buf += c;
    } else if (c === '{') {
      // Declarations before a nested block belong to the parent; the text after the last `;` is the prelude.
      const cut = buf.lastIndexOf(';');
      const parent = stack.at(-1)!;
      parent.decls += buf.slice(0, cut + 1);
      const block: CssBlock = { prelude: buf.slice(cut + 1).trim(), decls: '', children: [] };
      parent.children.push(block);
      stack.push(block);
      buf = '';
    } else if (c === '}') {
      if (stack.length === 1) errors.push('unbalanced braces: a } with no {');
      else stack.pop()!.decls += buf;
      buf = '';
    } else buf += c;
  }
  if (stack.length > 1) errors.push('unbalanced braces: a { that is never closed');
  return { blocks: top.children, topLevel: top.decls + buf, errors };
}

/** Declarations `[property, value]` of a block body. */
export const declarations = (body: string): [string, string][] =>
  body
    .split(';')
    .map((d) => d.split(/:(.*)/s).map((x) => x.trim()))
    .filter((d) => d.length >= 2 && d[0] !== '' && d[1] !== '')
    .map((d) => [d[0]!.toLowerCase(), d[1]!]);


/** Every rule of a parsed stylesheet at any depth, with the at-rules it sits in (outermost first). */
export function rulesOf(blocks: CssBlock[], within: string[] = []): { selector: string; decls: [string, string][]; within: string[] }[] {
  return blocks.flatMap((b) => (b.prelude.startsWith('@') ? rulesOf(b.children, [...within, b.prelude]) : [{ selector: b.prelude, decls: declarations(b.decls), within }, ...rulesOf(b.children, within)]));
}
