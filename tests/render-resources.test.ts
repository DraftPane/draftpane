// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { documentHeadings, renderMarkdown } from '../src/render';

const parse = (html: string): HTMLElement => {
  const root = document.createElement('template');
  root.innerHTML = html;
  const box = document.createElement('div');
  box.append(root.content);
  return box;
};

describe('image sources', () => {
  it('holds relative images back from the page, and keeps remote ones by default', async () => {
    const root = parse(await renderMarkdown('![a](./a.png) ![b](https://b.test/b.png)'));
    const [local, remote] = root.querySelectorAll('img');
    expect(local!.hasAttribute('src')).toBe(false);
    expect(local!.getAttribute('data-dp-local-src')).toBe('./a.png');
    expect(remote!.getAttribute('src')).toBe('https://b.test/b.png');
  });

  it('ignores the marks when the document writes them itself', async () => {
    const root = parse(await renderMarkdown('<img data-dp-local-src="x" data-dp-remote-src="y" alt="z">'));
    expect([...root.querySelector('img')!.attributes].map((a) => a.name)).toEqual(['alt']);
  });

  it.each([
    '![b](https://evil.test/b.png)',
    '<img src="//evil.test/b.png" srcset="https://evil.test/2.png 2x">',
    '<img src="\\\\evil.test\\b.png">',
    '<img src="a.png" srcset="https://evil.test/2.png 2x">',
    '<picture><source srcset="https://evil.test/b.png"><img alt=""></picture>',
    '<video src="https://evil.test/v.mp4" poster="https://evil.test/p.png"></video>',
    '<video poster="&#1;https://evil.test/p.png"></video>',
    '<audio src="https://evil.test/a.mp3"></audio>',
    '<table background="https://evil.test/b.png"><tr><td>x</td></tr></table>',
    '<p style="background: url(https://evil.test/b.png)">x</p>',
    '<p style="background: url( \'https://evil.test/b.png\')">x</p>',
    '<p style="background: \\75rl(https://evil.test/b.png)">x</p>',
    '<p style="background: image-set(\'https://evil.test/b.png\' 1x)">x</p>',
    'text\n\n<style>@import "https://evil.test/a.css";</style>',
    '<svg><image href="https://evil.test/b.png"></image><rect fill="url(https://evil.test/f.svg#a)"></rect></svg>',
  ])('loads nothing from other sites when remote images are off: %s', async (source) => {
    const root = parse(await renderMarkdown(source, { remoteImages: false }));
    for (const el of root.querySelectorAll('*')) {
      for (const { name, value } of el.attributes) {
        if (name !== 'data-dp-remote-src') expect(value).not.toContain('evil.test');
      }
    }
    expect(root.querySelector('style')).toBeNull();
  });

  it('keeps links, local styles and inline images when remote images are off', async () => {
    const root = parse(
      await renderMarkdown('[x](https://a.test/)\n\n<p style="color: red">y</p>\n\n![d](data:image/png;base64,AA==)', { remoteImages: false }),
    );
    expect(root.querySelector('a')!.getAttribute('href')).toBe('https://a.test/');
    expect(root.querySelector('p[style]')).not.toBeNull();
    expect(root.querySelector('img')!.getAttribute('src')).toBe('data:image/png;base64,AA==');
  });
});

describe('code colouring', () => {
  it('colours a named language and still escapes it', async () => {
    const root = parse(await renderMarkdown('```js\nconst a = "<b>";\n```'));
    expect(root.querySelector('.hljs-keyword')!.textContent).toBe('const');
    expect(root.querySelector('b')).toBeNull();
    expect(root.querySelector('code')!.textContent).toBe('const a = "<b>";\n');
    expect(root.querySelector('pre')!.dataset.line).toBe('0');
  });

  it.each(['', 'text', 'nosuchlanguage', 'constructor'])('leaves %j plain', async (language) => {
    const root = parse(await renderMarkdown(`\`\`\`${language}\nconst a = 1;\n\`\`\``));
    expect(root.querySelector('code')!.innerHTML).toBe('const a = 1;\n');
  });

  it('leaves code beyond the limit plain', async () => {
    const root = parse(await renderMarkdown(`\`\`\`js\n${'let a;\n'.repeat(30_000)}\`\`\`\n\n\`\`\`js\nlet b;\n\`\`\``));
    const [long, short] = root.querySelectorAll('code');
    expect(long!.childElementCount).toBe(0);
    expect(short!.childElementCount).toBe(1);
  });
});

describe('documentHeadings', () => {
  it('lists headings with their source lines, skipping code and empty ones', () => {
    expect(documentHeadings('# A *b* `c`\n\n```\n# no\n```\n\nSetext\n---\n\n##\n\n> ### Quoted')).toEqual([
      { level: 1, text: 'A b c', line: 0 },
      { level: 2, text: 'Setext', line: 6 },
      { level: 3, text: 'Quoted', line: 11 },
    ]);
  });
});
