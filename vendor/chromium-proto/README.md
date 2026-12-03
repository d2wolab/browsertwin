# vendor/chromium-proto

Chromium source files used by `packages/snapshot` to decode `Page.getAnnotatedPageContent`.

| Item | Value |
|---|---|
| Source | https://chromium.googlesource.com/chromium/src |
| Tag | `157.0.8103.79` (matches the installed Chrome 157.0.8103.79) |
| Commit | `6dc9bc3bdaea5c35ed6d41fceab2f7a3a2227c4f` |
| License | BSD-3-Clause, `LICENSE` in this folder (copied from the same tag) |
| Fetched | 2026-11-19, via gitiles `?format=TEXT` |

Files (unchanged copies, same relative paths as in Chromium):

- `components/optimization_guide/proto/features/common_quality_data.proto` — `AnnotatedPageContent` and enums.
- `third_party/blink/public/devtools_protocol/domains/Page.pdl` — CDP `Page.getAnnotatedPageContent` definition
  (one optional parameter `includeActionableInformation`, default true).

`packages/snapshot/scripts/gen-proto.mjs` reads the `.proto` and writes
`packages/snapshot/src/proto/schema.generated.ts` (field numbers and enum names). The decoder is
hand-written against those constants; `packages/snapshot/test/proto-schema.test.mjs` fails if the
vendored file and the generated constants disagree. To update for a new Chrome version, replace the
files from the matching tag, update this table, and run `npm run gen -w @wwt/snapshot`.
