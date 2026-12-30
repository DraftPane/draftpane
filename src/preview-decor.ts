import { REMOTE_SRC_ATTR, fillPlaceholder } from './images';
import { skipInFind } from './preview-find';
import { announce, notify } from './ui';

/** How long a copy button says "Copied". */
const COPIED_MS = 1500;

/**
 * Finishes rendered Markdown once it is in the page: wide tables scroll in a box of their own,
 * code blocks get a language label and a Copy button, and images held back from other sites get
 * a button that loads them. Works on the page rather than the HTML so raw HTML tables are
 * covered and nothing in the document can pass for one of these controls.
 */
export function decoratePreview(root: HTMLElement, loadRemoteImages: () => void): void {
  for (const table of root.querySelectorAll<HTMLTableElement>('table')) wrapTable(table);
  for (const pre of root.querySelectorAll<HTMLPreElement>('pre')) addCodeTools(pre);
  for (const img of root.querySelectorAll<HTMLImageElement>(`img[${REMOTE_SRC_ATTR}]`)) holdImage(img, loadRemoteImages);
}

function wrapTable(table: HTMLTableElement): void {
  // A table inside a table scrolls with the outer one; a floated one sits beside the text.
  if (table.parentElement?.closest('table') || !['', 'none'].includes(getComputedStyle(table).float)) return;
  const box = document.createElement('div');
  box.className = 'table-scroll';
  table.replaceWith(box);
  box.append(table);
}

/** Tables that overflow become a named tab stop, so they can be scrolled from the keyboard. */
export function markScrollableTables(root: HTMLElement): void {
  for (const box of root.querySelectorAll<HTMLElement>('.table-scroll')) {
    if (box.scrollWidth > box.clientWidth + 1) {
      box.tabIndex = 0;
      box.setAttribute('role', 'region');
      box.setAttribute('aria-label', 'Table, scrolls sideways');
    } else {
      for (const name of ['tabindex', 'role', 'aria-label']) box.removeAttribute(name);
    }
  }
}

function addCodeTools(pre: HTMLPreElement): void {
  const code = pre.firstElementChild;
  // Only real code blocks: not raw HTML mixtures, nor math shown as source.
  if (code?.tagName !== 'CODE' || pre.childElementCount !== 1 || code.classList.contains('math-source')) return;
  const box = document.createElement('div');
  box.className = 'code-block';
  const tools = document.createElement('div');
  tools.className = 'code-tools';
  const language = document.createElement('span');
  language.textContent = [...code.classList].find((name) => name.startsWith('language-'))?.slice('language-'.length) ?? '';
  const copy = document.createElement('button');
  copy.type = 'button';
  copy.className = 'code-copy';
  copy.textContent = 'Copy';
  copy.setAttribute('aria-label', 'Copy code');
  let timer: number | undefined;
  copy.addEventListener('click', () => {
    void copyText((code.textContent ?? '').replace(/\n$/, '')).then((copied) => {
      if (!copied) {
        notify('Could not copy — select the code and copy it instead');
        return;
      }
      copy.textContent = 'Copied';
      announce('Code copied');
      clearTimeout(timer);
      timer = window.setTimeout(() => (copy.textContent = 'Copy'), COPIED_MS);
    });
  });
  tools.append(language, copy);
  skipInFind(tools);
  pre.replaceWith(box);
  box.append(tools, pre);
}

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

function holdImage(img: HTMLImageElement, load: () => void): void {
  const button = document.createElement('button');
  button.type = 'button';
  fillPlaceholder(button, img, img.getAttribute(REMOTE_SRC_ATTR)!, 'image from another site, click to load');
  button.addEventListener('click', (event) => {
    // The image may sit inside a link (badges do); loading it must not follow that link.
    event.preventDefault();
    event.stopPropagation();
    load();
  });
  skipInFind(button);
  img.replaceWith(button);
}
