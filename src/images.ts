/**
 * Images with a relative path (`./images/pic.png`). `render.ts` takes their `src` away before it
 * reaches the page (it would be fetched from DraftPane's own site) and leaves it in
 * `LOCAL_SRC_ATTR`; `LocalImages` then reads the file through the opened folder, or puts a
 * placeholder that says why it can't.
 */

/** Set by `render.ts` on an `<img>` with a relative path; never taken from the document itself. */
export const LOCAL_SRC_ATTR = 'data-dp-local-src';
/** Set by `render.ts` on an `<img>` from another site while remote images are off. */
export const REMOTE_SRC_ATTR = 'data-dp-remote-src';

export type SourceKind = 'local' | 'remote' | 'inline';

/** Tidies a URL the way the browser's parser does before reading it. */
const tidy = (src: string): string => src.replace(/^[\0- ]+|[\0- ]+$/g, '').replace(/[\t\n\r]/g, '');

/** A made-up page address, for telling with the browser's own parser whether a URL leaves the page's site. */
const SOME_PAGE = new URL('https://page.invalid/');

/** Where an image address points: beside the document, on another site, or neither (`data:`, empty, invalid). */
export function sourceKind(src: string): SourceKind {
  let target: URL;
  try {
    target = new URL(src, SOME_PAGE);
  } catch {
    return 'inline';
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') return 'inline';
  const url = tidy(src);
  // `https:pic.png` stays on an https page's site but names another host on an http one.
  if (target.origin !== SOME_PAGE.origin || /^https?:/i.test(url)) return 'remote';
  return url === '' || url.startsWith('#') || url.startsWith('?') ? 'inline' : 'local';
}

/**
 * The path inside the folder that `src`, written in the document at `docPath`, points to.
 * A leading `/` means the top of the folder. Null when it leads out of the folder.
 */
export function resolveImagePath(docPath: string, src: string): string[] | null {
  let path = tidy(src).replace(/[?#].*$/s, '').replaceAll('\\', '/');
  try {
    path = decodeURIComponent(path);
  } catch {
    // A malformed escape is matched as written.
  }
  const parts = path.startsWith('/') ? [] : docPath.split('/').slice(0, -1);
  for (const segment of path.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment !== '..') parts.push(segment);
    else if (parts.pop() === undefined) return null;
  }
  return parts.length === 0 ? null : parts;
}

const IMAGE_TYPES: Record<string, string> = {
  apng: 'image/apng', avif: 'image/avif', bmp: 'image/bmp', gif: 'image/gif', ico: 'image/x-icon', jpeg: 'image/jpeg',
  jpg: 'image/jpeg', png: 'image/png', svg: 'image/svg+xml', webp: 'image/webp',
};

/** The file as a blob the browser will draw, or null when it is not an image. */
function asImage(file: File): Blob | null {
  if (file.type.startsWith('image/')) return file;
  const type = IMAGE_TYPES[file.name.slice(file.name.lastIndexOf('.') + 1).toLowerCase()];
  return type === undefined ? null : new Blob([file], { type });
}

/** The open document's place in an opened folder. */
export interface ImageBase {
  folder: FileSystemDirectoryHandle;
  /** `/`-separated path of the document in it. */
  docPath: string;
}

/** What the preview shows: images are kept only for as long as neither part changes. */
export interface ImageScope {
  doc: object;
  folder: object | null;
}

interface Loaded {
  url: string;
  lastModified: number;
}

type Outcome = { url: string } | { problem: string };

/** A quiet box in place of an image that isn't shown. */
export function fillPlaceholder(box: HTMLElement, img: Element, src: string, reason: string): void {
  const name = img.getAttribute('alt')?.trim() || tidy(src).replace(/[?#].*$/s, '').split(/[\\/]/).pop() || 'Image';
  box.className = 'image-placeholder';
  box.title = src;
  box.textContent = `${name} · ${reason}`;
}

export class LocalImages {
  private scope: ImageScope | null = null;
  /** Object URLs of the current scope by `src`, so re-rendering (a ticked task) reuses them at once. */
  private readonly loaded = new Map<string, Loaded>();

  /**
   * `locate` finds the document in its folder; `unavailable` says why there is no folder to look
   * in; `placed` is told about each placeholder.
   */
  constructor(
    private readonly locate: () => Promise<ImageBase | null>,
    private readonly unavailable: () => string,
    private readonly placed: (placeholder: HTMLElement) => void,
  ) {}

  /** Fills in every relative image under `root`. */
  async show(root: ParentNode, scope: ImageScope): Promise<void> {
    if (this.scope?.doc !== scope.doc || this.scope.folder !== scope.folder) {
      for (const { url } of this.loaded.values()) URL.revokeObjectURL(url);
      this.loaded.clear();
      this.scope = scope;
    }
    const current = this.scope;
    const images = new Map<string, HTMLImageElement[]>();
    for (const img of root.querySelectorAll<HTMLImageElement>(`img[${LOCAL_SRC_ATTR}]`)) {
      const src = img.getAttribute(LOCAL_SRC_ATTR)!;
      images.set(src, [...(images.get(src) ?? []), img]);
      const known = this.loaded.get(src);
      if (known) img.src = known.url;
    }
    if (images.size === 0) return;
    const base = await this.locate().catch(() => null);
    await Promise.all(
      [...images].map(async ([src, elements]) => {
        const outcome = base ? await this.load(base, src, current) : { problem: this.unavailable() };
        if (outcome === null || this.scope !== current) return;
        for (const img of elements) {
          if ('url' in outcome) {
            if (img.getAttribute('src') !== outcome.url) img.src = outcome.url;
            continue;
          }
          const box = document.createElement('span');
          fillPlaceholder(box, img, src, outcome.problem);
          this.placed(box);
          img.replaceWith(box);
        }
      }),
    );
  }

  /** Reads one image; null when the scope changed meanwhile. */
  private async load({ folder, docPath }: ImageBase, src: string, scope: ImageScope): Promise<Outcome | null> {
    const parts = resolveImagePath(docPath, src);
    if (!parts) return { problem: 'outside the open folder' };
    let file: File;
    try {
      let dir = folder;
      for (const part of parts.slice(0, -1)) dir = await dir.getDirectoryHandle(part);
      file = await (await dir.getFileHandle(parts.at(-1)!)).getFile();
    } catch (error) {
      const denied = error instanceof DOMException && error.name === 'NotAllowedError';
      return { problem: denied ? 'allow access to the folder to show it' : 'image not found in the open folder' };
    }
    if (this.scope !== scope) return null;
    const known = this.loaded.get(src);
    if (known && known.lastModified === file.lastModified) return { url: known.url };
    const image = asImage(file);
    if (!image) return { problem: 'not an image' };
    const url = URL.createObjectURL(image);
    this.loaded.set(src, { url, lastModified: file.lastModified });
    if (known) URL.revokeObjectURL(known.url);
    return { url };
  }
}
