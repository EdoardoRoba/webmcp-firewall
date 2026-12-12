import { render } from 'preact';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Icon, ICON_NAMES, type IconName } from '../../src/ui/shared/Icon';

let root: HTMLElement;
beforeEach(() => {
  root = document.createElement('div');
  document.body.append(root);
});
afterEach(() => {
  render(null, root);
  root.remove();
});

const svgOf = (el: preact.JSX.Element): SVGSVGElement => {
  render(el, root);
  return root.querySelector('svg')!;
};

/** The brief's geometry, element by element (24 grid). */
const GEOMETRY: Record<IconName, string[]> = {
  shield: ['path d=M12 2 L20 5 V11 C20 16.5 16.5 20.5 12 22 C7.5 20.5 4 16.5 4 11 V5 Z'],
  check: ['polyline points=5,12 10,17 19,7'],
  alert: ['path d=M12 3 L22 20 H2 Z', 'line x1=12 y1=9 x2=12 y2=14', 'circle cx=12 cy=17 r=1'],
  info: ['circle cx=12 cy=12 r=9', 'line x1=12 y1=11 x2=12 y2=17', 'circle cx=12 cy=7.5 r=1'],
  lock: ['rect x=5 y=11 width=14 height=10 rx=2', 'path d=M8 11 V8 a4 4 0 0 1 8 0 V11'],
  off: ['circle cx=12 cy=12 r=9', 'line x1=5.6 y1=5.6 x2=18.4 y2=18.4'],
};
const shape = (el: Element): string => {
  const keep = ['d', 'points', 'x1', 'y1', 'x2', 'y2', 'cx', 'cy', 'r', 'x', 'y', 'width', 'height', 'rx'];
  return [el.tagName, ...keep.filter((a) => el.hasAttribute(a)).map((a) => `${a}=${el.getAttribute(a)}`)].join(' ');
};

describe('Icon', () => {
  it('draws the six icons of the brief, each from its own geometry', () => {
    expect([...ICON_NAMES]).toEqual(['shield', 'check', 'alert', 'info', 'lock', 'off']);
    for (const name of ICON_NAMES) expect([...svgOf(<Icon name={name} />).children].map(shape), name).toEqual(GEOMETRY[name]);
  });

  it('hidden from screen readers by default, out of the tab order, in the text colour, sized by its attributes', () => {
    for (const name of ICON_NAMES) {
      const svg = svgOf(<Icon name={name} />);
      expect(Object.fromEntries(['viewBox', 'aria-hidden', 'focusable', 'class', 'width', 'height', 'fill', 'stroke', 'stroke-width', 'stroke-linecap', 'stroke-linejoin'].map((a) => [a, svg.getAttribute(a)])), name).toEqual({
        viewBox: '0 0 24 24',
        'aria-hidden': 'true',
        focusable: 'false',
        class: 'icon',
        width: '16',
        height: '16',
        fill: 'none',
        stroke: 'currentColor',
        'stroke-width': '2',
        'stroke-linecap': 'round',
        'stroke-linejoin': 'round',
      });
      expect(svg.hasAttribute('style'), name).toBe(false);
      expect(svg.hasAttribute('role'), name).toBe(false);
      // A dot is filled in the text colour too; nothing else is filled.
      for (const el of svg.querySelectorAll('[fill]')) expect(el.getAttribute('fill'), name).toBe('currentColor');
    }
  });

  it('takes its size from the size prop, as width and height attributes (no CSS width)', () => {
    for (const size of [16, 20, 24] as const) {
      const svg = svgOf(<Icon name="shield" size={size} />);
      expect([svg.getAttribute('width'), svg.getAttribute('height')]).toEqual([String(size), String(size)]);
    }
  });

  it('a labelled icon is an image with that name, not hidden', () => {
    const svg = svgOf(<Icon name="lock" label="Set by your organization" />);
    expect(svg.getAttribute('role')).toBe('img');
    expect(svg.getAttribute('aria-label')).toBe('Set by your organization');
    expect(svg.hasAttribute('aria-hidden')).toBe(false);
    expect(svg.getAttribute('focusable')).toBe('false');
  });

  it('an empty label is no label: the icon stays hidden, never an image with no name (fix M11)', () => {
    const svg = svgOf(<Icon name="lock" label="" />);
    expect(svg.getAttribute('aria-hidden')).toBe('true');
    expect(svg.hasAttribute('role')).toBe(false);
    expect(svg.hasAttribute('aria-label')).toBe(false);
  });
});
