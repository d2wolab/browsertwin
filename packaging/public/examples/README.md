# Examples

Short scripts for `btwin nodejs`. Each one uses a local page (`data:` URL) or example.com,
opens its own task space and leaves the result page open at the end (`finish({ keep: [...] })`), so the person decides when to close it. To close a space later: `await (await claimTaskSpace(<id>)).finish({ keep: [] })`.

| File | Shows |
|---|---|
| `01-fill-form.mjs` | fill a field, pick an option, click, wait for the result |
| `02-screenshot.mjs` | load a page and save a screenshot |
| `03-hand-off.mjs` | give control to the person, then take it back in the next round |
| `04-multiple-tabs.mjs` | several pages in one task space |

macOS / Linux shells: `btwin nodejs < 01-fill-form.mjs`.
PowerShell: `btwin nodejs -e "await import('file:///C:/path/to/01-fill-form.mjs')"`.
The full usage guide: `btwin skill` (also in `docs/usage.md`).
