# Security policy

## Reporting a vulnerability

Please report security problems privately, not in public issues:

- GitHub: **Security → Report a vulnerability** on this repository (private advisory), or
- email d2wolab@gmail.com with "BrowserTwin security" in the subject.

Include the version (`btwin --version`), your OS, and steps to reproduce. We aim to acknowledge
within 5 working days and to agree on a disclosure date with you.

## Supported versions

Only the latest release receives fixes during the beta (`0.1.x`).

## Scope and design notes

BrowserTwin drives a dedicated Chrome profile on the local computer. Things we consider in scope:

- Another local user, or a web page, reaching the daemon socket or the host API
  (the API is bound to the current OS user: token file and pipe/socket permissions).
- A web page influencing the engine beyond what the agent script asked for.
- Any path that exposes cookies, page storage, passwords or screen frames outside the engine.
  The engine has no API that returns cookies, storage or passwords, and does not write screen
  frames to disk or logs.
- The installers, the update path (`btwin upgrade`) and the signature check of release files.

Out of scope: what an agent you run decides to do with a browser you gave it, and the terms of
the websites it visits; see the usage guide (`btwin skill`).
