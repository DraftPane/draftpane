// @vitest-environment jsdom
import { expect, it } from 'vitest';
import { renderMarkdown, renderMarkdownNow } from '../src/render';

// Its own file, so neither KaTeX nor the highlighter has been loaded yet.
it('renders for printing without waiting for math or code colours', async () => {
  const source = '# Hi\n\n```js\nconst a = "<b>";\n```\n\n$x^2$';
  const now = renderMarkdownNow(source);
  expect(now).toContain('Hi</h1>');
  expect(now).toContain('const a = "&lt;b&gt;";');
  expect(now).toContain('math-source');
  const later = await renderMarkdown(source);
  expect(later).toContain('hljs-');
  expect(later).toContain('katex');
  expect(renderMarkdownNow(source)).toContain('hljs-');
});

it('holds back images from other sites too', () => {
  expect(renderMarkdownNow('![a](https://evil.test/a.png)', { remoteImages: false })).not.toMatch(/ src=/);
});
