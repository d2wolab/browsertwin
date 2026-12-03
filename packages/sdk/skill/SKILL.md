---
name: btwin
description: Use this skill for browser work on this computer with BrowserTwin (btwin) - opening and operating websites, filling forms, clicking, taking screenshots, extracting page data, signing in, web app testing, QA and bug investigation. Start by running `btwin skill` and follow its output.
metadata:
  version: "2.2.1"
  date: "2026-10-16"
  bootstrap: "true"
---

# BrowserTwin (btwin)

Before any browser task, run:

```bash
btwin skill
```

and follow its output. It prints the usage guide that matches the installed
BrowserTwin version. Run it again after `btwin upgrade`, or when any output
says to.

The guide ends with a line starting `[btwin:skill] end of guide`. If that
line is missing, the output was truncated: save it to a file and read the file
in parts, for example `btwin skill > "$TMPDIR/btwin-skill.md"`, or
`btwin skill > "$env:TEMP\btwin-skill.md"` in PowerShell.

## References

- [Clearing cookies, cache, and storage](references/clearing-state.md) — read
  before clearing any cookie, cache, or storage; some clears reach the whole
  browser profile.
