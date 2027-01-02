# Security Policy

## Supported Versions

Only the latest version of DraftPane, as deployed at [draftpane.app](https://draftpane.app), receives security fixes.

DraftPane works offline, so your browser may keep running an older version until it updates. Please reload the page and confirm the issue still occurs before reporting it.

## Reporting a Vulnerability

**Please don't report security issues in public GitHub issues, discussions, or pull requests.**

Email [contact@draftpane.app](mailto:contact@draftpane.app) instead, and include as much of the following as you can:

- A description of the issue and its impact
- Steps to reproduce it, including a sample Markdown file if relevant
- Your browser, its version, and your operating system
- Any suggested fix

You can also [report it privately through GitHub](https://github.com/draftpane/draftpane/security/advisories/new).

We'll investigate, keep you updated, and let you know when a fix is released. Please give us a reasonable amount of time to fix the issue before disclosing it publicly. We're happy to credit you for the report if you'd like.

## Scope

DraftPane runs entirely in the browser, with no backend or accounts. Issues we're especially interested in include:

- Cross-site scripting (XSS) or HTML sanitization bypasses when opening or previewing a Markdown file
- Drafts or file contents being exposed to another site or sent over the network unexpectedly
- Files being read, changed, or overwritten without the user's permission
- Service worker or cache issues that could serve malicious or tampered content

The following are generally out of scope:

- Attacks that require an already compromised device, browser, or browser extension
- Access to drafts by someone who can already use your browser profile, since drafts are stored unencrypted in the browser
- Vulnerabilities in dependencies that don't have a demonstrated impact on DraftPane
- Automated scanner reports without a demonstrated impact
