# DraftPane

A minimalist, client-side Markdown viewer and editor. No backend, no accounts, no telemetry — drafts live in your browser, disk files open straight from the File System Access API, and everything renders locally.

Live at [draftpane.houlton.dev](https://draftpane.houlton.dev).

## Features

- **Browser drafts** — a scratchpad that autosaves to `localStorage` (debounced 400 ms, plus <kbd>Ctrl/Cmd+S</kbd>), compressed so more writing fits in the browser's storage quota. Multiple drafts with a switcher in the File menu. An untitled draft takes its name from its first `# Heading` until you rename it, empty untitled drafts are cleaned up when you leave them, and deleting is instant with an **Undo** toast that brings back every draft deleted since it appeared. Drafts live only in this browser: DraftPane asks the browser to protect them from being cleared, and **Export All Drafts** in Settings downloads them as a zip.
- **Disk files** — open `.md` files with the File System Access API, edit, and save straight back to disk (debounced 1000 ms). Content never touches `localStorage`. Reopens the last file on return (switchable in Settings, with a dismissible permission prompt); watches for external changes.
- **Folders** — open (or drop) a whole folder to browse and switch between its Markdown files from the File menu, and create new files in it. The listing is a collapsible tree like a file explorer: subfolders before files, folders collapsed except around the open file. The folder is remembered across sessions (Chromium browsers).
- **Write mode** — CodeMirror 6 with a hybrid live preview: Markdown syntax in your writing face, rendered-formatted emphasis for the rest. Wrapped list and quote lines hang under their text, and you can scroll past the end. **Focus Mode** (off by default, in Settings) dims everything but the paragraph you're writing.
- **Smart lists** (on by default, switchable in Settings) — <kbd>Enter</kbd> at the end of a list item starts the next one (numbers count up, tasks start unticked), <kbd>Enter</kbd> on an empty item ends the list, <kbd>Shift+Enter</kbd> is a plain line break, and <kbd>Tab</kbd> / <kbd>Shift+Tab</kbd> nest list items (elsewhere Tab still moves focus). Pasting a URL over selected text makes a link.
- **Formatting toolbar** — in Write mode a toolbar runs the same actions as the shortcuts below (bold, italic, underline, strikethrough, code, link, a Heading menu for paragraph and H1–H6, lists, quote). Buttons show when a format is already applied at the cursor and dim where it can't apply; hover one to see its shortcut. On wide screens it sits in the top bar; on touch screens it sits above the keyboard.
- **Formatting shortcuts** — in the editor, hold <kbd>Ctrl</kbd> (<kbd>Cmd</kbd> on macOS) and press: <kbd>B</kbd> bold, <kbd>I</kbd> italic, <kbd>U</kbd> underline (`<u>`, as Markdown has no underline), <kbd>K</kbd> link, <kbd>`</kbd> inline code, <kbd>Shift+X</kbd> strikethrough, <kbd>Alt+1</kbd> to <kbd>Alt+6</kbd> headings, <kbd>Shift+7</kbd> numbered list, <kbd>Shift+8</kbd> bulleted list, <kbd>Shift+9</kbd> task list, <kbd>Shift+.</kbd> quote. Each toggles, so pressing it again removes the formatting. Where a case isn't clearly supported (code blocks, tables, HTML, setext headings, selections spanning several blocks, a heading on a list item) the shortcut does nothing rather than risk breaking your Markdown, and screen readers hear why.
- **Find and replace** — <kbd>Ctrl/Cmd+F</kbd> or the magnifier in the top bar opens a small find panel floating in the top-right corner (full width on phones), in every mode (when it overlaps the text, the text makes room so it never hides a match) that highlights every match and counts them ("3 of 12"). <kbd>Enter</kbd> / <kbd>Shift+Enter</kbd>, <kbd>F3</kbd> / <kbd>Shift+F3</kbd> or <kbd>Ctrl/Cmd+G</kbd> / <kbd>Shift+Ctrl/Cmd+G</kbd> step through matches, toggles (<kbd>Alt+C</kbd>, <kbd>Alt+W</kbd>, <kbd>Alt+R</kbd>) switch on match case, whole word and regular expressions, and <kbd>Esc</kbd> closes it. <kbd>Ctrl+H</kbd> (<kbd>Cmd+Option+F</kbd> on macOS) or the arrow on the left opens the replace row: <kbd>Enter</kbd> replaces the current match, **All** (<kbd>Ctrl/Cmd+Alt+Enter</kbd>) replaces every match in one step you can undo. In regex mode the replacement can use `$1`, `$<name>`, `$&` and `\n`. An invalid regex is flagged and searches nothing, and patterns that only match empty text (like `^`) match nothing. In the formatted Read view it searches the rendered page as it reads (find only, no replace): matches never run from one block into the next, and math and collapsed content are skipped. The query and options carry over when you switch modes, and matches stay visible in Windows High Contrast.
- **Read mode** — the **Write / Read** switch in the top bar (<kbd>Ctrl/Cmd+E</kbd>) goes between editing and a full formatted preview with responsive typography. **Raw**, the plain Markdown source, is a setting; <kbd>Ctrl/Cmd+Shift+E</kbd> flips it for the session, and a **Raw** button in the status bar leads back. Wide tables scroll sideways in place, and code blocks have syntax colours (loaded only when a document needs them), a language label and a **Copy** button. Switching keeps the same text at the top of the screen. Task-list checkboxes can be ticked right in the preview (the source updates and autosaves), and `#heading` links jump within the document. A single newline renders as a line break, just as it looks in the editor. In every mode <kbd>Ctrl/Cmd+A</kbd> selects just the document text, never the surrounding app chrome.
- **LaTeX & variable definitions** — inline (`$...$`) and display (`$$...$$`) LaTeX math rendered locally via KaTeX (including document-scoped `\newcommand`/`\def` macros), plus concise definition lists (`Term` / `: definition`).
- **File menu** — the document button at the left of the top bar (<kbd>Ctrl/Cmd+Shift+O</kbd>): New Draft (<kbd>Alt+Shift+N</kbd>), Open File (<kbd>Ctrl/Cmd+O</kbd>) and Open Folder first, then the drafts and folder lists, then the open document's own actions: Rename, Move to Disk / Save As (<kbd>Ctrl/Cmd+Shift+S</kbd>), Save a Copy and Close File. Click the document's name in the top bar to rename it (the extension is kept if you leave it out). A filter appears once there are more than eight drafts and files; <kbd>↑</kbd>/<kbd>↓</kbd> move through the lists, <kbd>→</kbd>/<kbd>←</kbd> open and close folders, <kbd>Delete</kbd> deletes a draft and <kbd>F2</kbd> renames it. A failed save or a file that needs permission to reopen gets a Retry / Reopen row here. If a file changes on disk while you have edits, you can reload, keep your version, or **Keep Both** (your text is saved as a new draft). Dropping several Markdown files imports them all as drafts.
- **Outline** — the list button in the status bar opens the document's headings beside the text (over it on small screens), marks the section you're in, and jumps to any heading, in both modes.
- **Images** — a relative path (`./images/pic.png`) in a file shows when the file's folder is open in DraftPane; otherwise a placeholder says why it can't. Images from other websites load with the document, which lets those sites see your IP address; turn off **Load Remote Images** in Settings and nothing is fetched from other sites until you click a placeholder.
- **Save status** — the dot and label beside the file menu show Saved, Edited (autosave pending), Saving and errors (with a Retry toast); <kbd>Ctrl/Cmd+S</kbd> briefly confirms "Saved ✓", hovering shows when it last saved, and the tab title starts with "•" while there are unsaved changes.
- **Stats** — word count ("1,234 words · 7 min read", or the selection's count while text is selected) in the footer.
- **Themes & Settings** — system, light, and dark themes (with a pre-paint inline script so dark mode never flashes; the browser's title bar follows a manually chosen theme), picked with the theme button beside the bottom-right Settings menu: it shows the current theme and cycles System → Light → Dark. The Settings menu holds text size and width, the view, the mode documents open in (`Auto` opens empty docs in Write and non-empty docs in Read; a mode you pick carries across documents for the session), smart lists, focus mode, reopen-last-file behaviour, remote images, draft storage (export and clear), a full keyboard shortcut list, and app installation.
- **Printing** — <kbd>Ctrl/Cmd+P</kbd> prints the rendered document from any mode, without the app's controls, in light colours, with link URLs shown.
- **Touch & mobile** — 44 px touch targets, 16 px text fields (no iOS zoom), a layout that shrinks above the on-screen keyboard and stays clear of notches.
- **System fonts** — native system sans, serif, and monospace stacks with zero external or bundled font downloads.
- **PWA & file handling** — installable via web app manifest (with a maskable icon) and service worker, with OS file handling (`file_handlers` / `launchQueue`) to open `.md`, `.markdown`, and `.txt` files directly from the file manager. After a new version is deployed, open windows offer a **Reload** toast instead of switching silently.
- **Sanitized HTML** — markdown-it output runs through DOMPurify; external links get `rel="noopener noreferrer"`.

## Development

```bash
npm install
npm run dev        # Vite dev server
npm test           # Vitest (storage, stats, render)
npm run typecheck  # tsc --noEmit
npm run build      # typecheck + production build to dist/
npm run preview    # serve dist/ locally
```

Requires Node 22+ (see `.node-version`).

## Deploying (Cloudflare Workers)

The repo contains a `wrangler.jsonc` (static-assets Worker config, output `dist/`), so a
push to `main` deploys automatically through Workers Builds:

- **Build command:** `npm run build`
- **Build output directory:** `dist`
- **Node version:** 22 (detected via `.node-version`)

The Worker serves both `draftpane.app` and `draftpane.houlton.dev`, listed under `routes` in
`wrangler.jsonc`. Every deploy replaces the Worker's domains with that list, so change them there
and not in the Cloudflare dashboard. Browser storage is separate for each address: drafts saved on
one do not appear on the other.

DraftPane is moving to `draftpane.app`. A banner at the old address opens the new one and hands the
drafts and settings over inside the browser (`src/move.ts`). The old copies stay as a backup, and
moving again only adds what changed. Disk-file and folder links can't cross addresses, so files
have to be opened again once. Don't redirect the old address: drafts nobody moved yet can only be
reached there.

Manual deploy from a machine with Cloudflare credentials:

```bash
npm run deploy   # build + wrangler deploy
```

## Storage keys

All `localStorage` keys are namespaced `draftpane:*`:

| Key | Contents |
| --- | --- |
| `draftpane:drafts` | Index: `{"activeId", "drafts":[{"id","name","updatedAt","userNamed","source"?}]}`; `source` marks a draft moved from the old address |
| `draftpane:body:<id>` | One draft's body: raw-deflated and packed 15 bits per UTF-16 character (plain text when that is shorter); plain-text `draftpane:draft:<id>` keys from older versions are migrated on load |
| `draftpane:settings` | `{"theme","defaultMode","defaultView","reopenLastFile","smartLists","textSize","textWidth","remoteImages","focusMode","outline"}` |
| `draftpane:persist_asked` | When the browser was last asked to protect the drafts (ms timestamp) |
| `draftpane:app_install` | `"installed"` or `"denied_by_user"` |
| `draftpane:reopen_dismissed` | `"1"` when the launch reopen prompt was dismissed |
| `draftpane:move` | Old address only: `{"movedAt","snoozedUntil"}`, when the drafts were last moved and until when the banner stays hidden (ms timestamps) |
| `draftpane:offline_ready` | `"1"` once the "Ready to work offline" toast has been shown |
| IDB `draftpane` store | Remembered disk-file and folder handles for session restore |

"Clear Browser Data…" removes every `draftpane:*` key and the IDB entries.
