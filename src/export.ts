import { strToU8, zipSync, type Zippable } from 'fflate';

export interface ExportedDraft {
  name: string;
  text: string;
  updatedAt: number;
}

/** Zip timestamps only cover 1980 to 2099. */
const MIN_TIME = Date.UTC(1980, 0, 2);
const MAX_TIME = Date.UTC(2099, 11, 30);

/** A name any system can unpack: no path or reserved characters, control characters or trailing dots. */
function safeName(name: string): string {
  const safe = name
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-')
    .replace(/[. ]+$/, '')
    .trim();
  if (safe === '') return 'untitled.md';
  // fflate keys plain objects by name, where this one name does not work.
  return safe === '__proto__' ? '-__proto__' : safe;
}

/** `name`, or `stem-2.ext`, `stem-3.ext`…, ignoring case as Windows and macOS do when unpacking. */
function freeName(name: string, taken: Set<string>): string {
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const extension = dot > 0 ? name.slice(dot) : '';
  let candidate = name;
  for (let n = 2; taken.has(candidate.toLowerCase()); n++) candidate = `${stem}-${n}${extension}`;
  taken.add(candidate.toLowerCase());
  return candidate;
}

/** Every draft as a Markdown file in one zip. */
export function zipDrafts(drafts: readonly ExportedDraft[]): Uint8Array<ArrayBuffer> {
  const files: Zippable = Object.create(null) as Zippable;
  const taken = new Set<string>();
  for (const { name, text, updatedAt } of drafts) {
    const mtime = Math.min(MAX_TIME, Math.max(MIN_TIME, updatedAt || 0));
    files[freeName(safeName(name), taken)] = [strToU8(text), { mtime }];
  }
  return new Uint8Array(zipSync(files));
}
