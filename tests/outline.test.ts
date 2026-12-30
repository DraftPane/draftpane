import { describe, expect, it, vi } from 'vitest';
import { Outline, currentHeading } from '../src/outline';

const headings = [
  { level: 2, text: 'One', line: 2 },
  { level: 3, text: 'Two', line: 10 },
  { level: 2, text: 'Three', line: 20 },
];

describe('Outline', () => {
  it('finds the section a line is in', () => {
    expect([0, 2, 9.9, 10, 500].map((line) => currentHeading(headings, line))).toEqual([-1, 0, 0, 1, 2]);
  });

  it('lists headings, marks the current one and reports choices with fresh lines', () => {
    document.body.innerHTML = '<ul></ul><p></p>';
    const list = document.querySelector('ul')!;
    const empty = document.querySelector('p')!;
    const choose = vi.fn();
    const outline = new Outline(list, empty, choose);
    outline.render([]);
    expect(empty.hidden).toBe(false);
    outline.render(headings);
    expect(empty.hidden).toBe(true);
    const buttons = [...list.querySelectorAll('button')];
    expect(buttons.map((b) => b.style.getPropertyValue('--depth'))).toEqual(['0', '1', '0']);
    outline.follow(12);
    expect(list.querySelector('[aria-current]')!.textContent).toBe('Two');
    // Text typed above moves every line down; the same buttons stay.
    outline.render(headings.map((h) => ({ ...h, line: h.line + 5 })));
    expect(list.querySelector('button')).toBe(buttons[0]);
    buttons[2]!.click();
    expect(choose).toHaveBeenCalledWith({ level: 2, text: 'Three', line: 25 });
    expect(list.querySelectorAll('[aria-current]')).toHaveLength(1);
  });
});
