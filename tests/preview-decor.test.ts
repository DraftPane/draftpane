import { describe, expect, it, vi } from 'vitest';
import { decoratePreview } from '../src/preview-decor';
import { indexPreview } from '../src/preview-find';

function decorate(html: string, load = vi.fn()): HTMLElement {
  document.body.innerHTML = `<article>${html}</article>`;
  const root = document.querySelector('article')!;
  decoratePreview(root, load);
  return root;
}

describe('decoratePreview', () => {
  it('puts outer tables in a scrolling box, but not nested or floated ones', () => {
    const root = decorate('<table id="a"><tr><td><table id="b"></table></td></tr></table><table id="c" style="float: right"></table>');
    expect([...root.querySelectorAll('.table-scroll > table')].map((t) => t.id)).toEqual(['a']);
  });

  it('labels code blocks and leaves other preformatted text alone', () => {
    const root = decorate('<pre data-line="3"><code class="language-python">x = 1\n</code></pre><pre>plain</pre><pre><code class="math-source">y</code></pre>');
    expect(root.querySelectorAll('.code-block')).toHaveLength(1);
    expect(root.querySelector('.code-tools span')!.textContent).toBe('python');
    expect(root.querySelector('.code-block > pre')!.getAttribute('data-line')).toBe('3');
    // Find reads the document, not the controls added to it.
    expect(indexPreview(root).state.doc.toString()).not.toMatch(/python|Copy/);
  });

  it('loads a held image without following the link around it', () => {
    const load = vi.fn();
    const root = decorate('<a href="https://a.test/"><img alt="badge" data-dp-remote-src="https://a.test/b.png"></a>', load);
    const button = root.querySelector('button')!;
    expect(button.textContent).toContain('badge');
    const click = new MouseEvent('click', { bubbles: true, cancelable: true });
    button.dispatchEvent(click);
    expect(load).toHaveBeenCalledTimes(1);
    expect(click.defaultPrevented).toBe(true);
  });
});
