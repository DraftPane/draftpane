import type { Heading } from './render';

/** The index of the heading whose section holds source line `line` (0-based), or -1 before the first. */
export function currentHeading(headings: readonly Heading[], line: number): number {
  let current = -1;
  for (let i = 0; i < headings.length && headings[i]!.line <= line; i++) current = i;
  return current;
}

/** The list of headings in the outline panel. The panel itself (docking, opening) lives in `main.ts`. */
export class Outline {
  private headings: readonly Heading[] = [];
  private buttons: HTMLButtonElement[] = [];
  private current = -1;

  constructor(
    private readonly list: HTMLElement,
    private readonly empty: HTMLElement,
    private readonly choose: (heading: Heading) => void,
  ) {
    list.addEventListener('click', (event) => {
      const button = event.target instanceof Element ? event.target.closest('button') : null;
      const index = button ? this.buttons.indexOf(button) : -1;
      const heading = this.headings[index];
      if (!heading) return;
      this.mark(index);
      this.choose(heading);
    });
  }

  /** Shows `headings`; an unchanged list is left alone so focus and scrolling survive typing. */
  render(headings: readonly Heading[]): void {
    const same =
      headings.length === this.headings.length &&
      headings.every((h, i) => h.text === this.headings[i]!.text && h.level === this.headings[i]!.level);
    this.headings = headings;
    this.empty.hidden = headings.length > 0;
    if (same) return;
    const focused = this.buttons.indexOf(document.activeElement as HTMLButtonElement);
    const top = Math.min(...headings.map((h) => h.level));
    this.current = -1;
    this.buttons = headings.map((heading) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'outline-item';
      button.textContent = heading.text;
      button.title = heading.text;
      button.style.setProperty('--depth', String(heading.level - top));
      return button;
    });
    this.list.replaceChildren(
      ...this.buttons.map((button) => {
        const item = document.createElement('li');
        item.append(button);
        return item;
      }),
    );
    if (focused >= 0) this.buttons[Math.min(focused, this.buttons.length - 1)]?.focus();
  }

  /** Marks the section that source line `line` is in. */
  follow(line: number): void {
    this.mark(currentHeading(this.headings, line));
  }

  private mark(index: number): void {
    if (index === this.current) return;
    this.buttons[this.current]?.removeAttribute('aria-current');
    this.current = index;
    const button = this.buttons[index];
    if (!button) return;
    button.setAttribute('aria-current', 'location');
    // Only the list scrolls: scrollIntoView() could move the page behind it as well.
    const row = button.getBoundingClientRect();
    const box = this.list.getBoundingClientRect();
    if (row.top < box.top) this.list.scrollTop += row.top - box.top;
    else if (row.bottom > box.bottom) this.list.scrollTop += row.bottom - box.bottom;
  }
}
