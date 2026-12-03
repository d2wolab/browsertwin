# Contributing

Thank you for looking at BrowserTwin.

## Issues and ideas: welcome

Bug reports, questions and feature ideas are welcome as issues in
[d2wolab/wwt-lite-releases](https://github.com/d2wolab/wwt-lite-releases/issues), the same place the
app's "Report a problem" opens, so every report lands in one list. Please include:

- your OS and version, Chrome version, and `btwin --version`
- what you ran (script or command) and what you expected
- the daemon log if relevant (the `logs` folder in the data folder: `~/Library/Application Support/BrowserTwin`
  on macOS, `%LOCALAPPDATA%\BrowserTwin` on Windows), with personal data removed

Do not post security problems as issues; see [SECURITY.md](SECURITY.md).

## Code: we do not accept pull requests

BrowserTwin is dual-licensed (AGPL-3.0-only and a commercial license, see
[COMMERCIAL.md](COMMERCIAL.md)), and all of its code is written by d2wolab. **We do not merge pull
requests with code from outside contributors.** Pull requests will be closed without review.

If you found a fix or have an idea, open an issue and describe it. Showing a small patch in the
issue to explain the idea is fine; we write the change ourselves and credit you in the changelog
if you wish.

You are free to fork BrowserTwin under the AGPL. A fork must use a different name; see
[TRADEMARKS.md](TRADEMARKS.md).

## Building it yourself

See [README.md](README.md) for the build and the tests:

```sh
npm ci
npm run build:sdk
npm run build
npm test
cargo test --manifest-path apps/menubar/Cargo.toml
```
