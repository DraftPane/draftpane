import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LOCAL_SRC_ATTR, LocalImages, resolveImagePath, sourceKind } from '../src/images';

describe('sourceKind', () => {
  it.each([
    ['pic.png', 'local'],
    ['./images/pic.png', 'local'],
    ['/images/pic.png', 'local'],
    ['..\\pic.png', 'local'],
    ['https://a.test/x.png', 'remote'],
    ['HTTP://a.test/x.png', 'remote'],
    ['//a.test/x.png', 'remote'],
    ['\\\\a.test\\x.png', 'remote'],
    ['/\t/a.test/x.png', 'remote'],
    ['\u0001https://a.test/x.png', 'remote'],
    ['\u0000 \u001f//a.test/x.png\u0002', 'remote'],
    ['ht\ntps://a.test/x.png', 'remote'],
    ['///a.test/x.png', 'remote'],
    ['https:x.png', 'remote'],
    ['\u0001pic.png', 'local'],
    ['data:image/png;base64,AA', 'inline'],
    ['\u0001data:image/png;base64,AA', 'inline'],
    ['https://', 'inline'],
    ['', 'inline'],
    ['#x', 'inline'],
  ])('%j is %s', (src, kind) => expect(sourceKind(src)).toBe(kind));
});

describe('resolveImagePath', () => {
  it.each([
    ['a.md', 'pic.png', ['pic.png']],
    ['docs/a.md', './img/my%20pic.png?v=2#x', ['docs', 'img', 'my pic.png']],
    ['docs/deep/a.md', '../../pic.png', ['pic.png']],
    ['docs/a.md', '/img/pic.png', ['img', 'pic.png']],
    ['docs/a.md', 'img\\pic.png', ['docs', 'img', 'pic.png']],
    ['docs/a.md', '100%.png', ['docs', '100%.png']],
    ['docs/a.md', '../../pic.png', null],
    ['a.md', './', null],
  ])('from %s, %s', (doc, src, expected) => expect(resolveImagePath(doc, src)).toEqual(expected));
});

type Tree = { [name: string]: Tree | File };
function folderOf(tree: Tree): FileSystemDirectoryHandle {
  const missing = () => Promise.reject(new DOMException('missing', 'NotFoundError'));
  return {
    kind: 'directory',
    getDirectoryHandle: (name: string) => {
      const entry = tree[name];
      return entry && !(entry instanceof File) ? Promise.resolve(folderOf(entry)) : missing();
    },
    getFileHandle: (name: string) => {
      const entry = tree[name];
      return entry instanceof File ? Promise.resolve({ kind: 'file', getFile: () => Promise.resolve(entry) }) : missing();
    },
  } as unknown as FileSystemDirectoryHandle;
}

describe('LocalImages', () => {
  let made: string[];
  let revoked: string[];
  beforeEach(() => {
    made = [];
    revoked = [];
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => made[made.push(`blob:${made.length}`) - 1]!);
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url) => void revoked.push(url));
  });
  afterEach(() => vi.restoreAllMocks());

  const page = (...sources: string[]): HTMLElement => {
    const root = document.createElement('div');
    for (const src of sources) {
      const img = document.createElement('img');
      img.setAttribute(LOCAL_SRC_ATTR, src);
      root.append(img);
    }
    return root;
  };
  const png = (lastModified = 1) => new File(['x'], 'pic.png', { type: 'image/png', lastModified });

  it('shows images from the folder and explains the ones it cannot', async () => {
    const folder = folderOf({ 'pic.png': png(), 'notes.txt': new File(['x'], 'notes.txt', { type: 'text/plain' }) });
    const placed = vi.fn();
    const images = new LocalImages(() => Promise.resolve({ folder, docPath: 'a.md' }), () => '', placed);
    const root = page('pic.png', 'pic.png', 'gone.png', '../pic.png', 'notes.txt');
    await images.show(root, { doc: {}, folder });
    expect([...root.querySelectorAll('img')].map((img) => img.getAttribute('src'))).toEqual(['blob:0', 'blob:0']);
    expect([...root.querySelectorAll('.image-placeholder')].map((el) => el.textContent)).toEqual([
      'gone.png · image not found in the open folder',
      'pic.png · outside the open folder',
      'notes.txt · not an image',
    ]);
    expect(placed).toHaveBeenCalledTimes(3);
  });

  it('reuses an image until its file, the document or the folder changes', async () => {
    const tree: Tree = { 'pic.png': png() };
    const folder = folderOf(tree);
    const images = new LocalImages(() => Promise.resolve({ folder, docPath: 'a.md' }), () => '', vi.fn());
    const scope = { doc: {}, folder };
    await images.show(page('pic.png'), scope);
    await images.show(page('pic.png'), { ...scope });
    expect(made).toHaveLength(1);
    tree['pic.png'] = png(2);
    await images.show(page('pic.png'), scope);
    expect(revoked).toEqual(['blob:0']);
    await images.show(page(), { doc: {}, folder });
    expect(revoked).toEqual(['blob:0', 'blob:1']);
  });

  it('drops a result that arrives after the document changed', async () => {
    const folder = folderOf({ 'pic.png': png() });
    const located = Promise.withResolvers<{ folder: FileSystemDirectoryHandle; docPath: string }>();
    const images = new LocalImages(() => located.promise, () => '', vi.fn());
    const old = page('pic.png');
    const pending = images.show(old, { doc: {}, folder });
    await images.show(page(), { doc: {}, folder });
    located.resolve({ folder, docPath: 'a.md' });
    await pending;
    expect(made).toHaveLength(0);
    expect(old.querySelector('img')!.hasAttribute('src')).toBe(false);
  });

  it('says why when there is no folder', async () => {
    const root = page('pic.png');
    await new LocalImages(() => Promise.resolve(null), () => 'no folder', vi.fn()).show(root, { doc: {}, folder: null });
    expect(root.textContent).toBe('pic.png · no folder');
  });
});
