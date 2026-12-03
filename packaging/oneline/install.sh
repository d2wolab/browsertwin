#!/bin/sh
# BrowserTwin one-line installer (macOS). Command: btwin (the old name wwt-browser still works).
#
#   curl -fsSL <BASE>/install.sh | sh
#   curl -fsSL <BASE>/install.sh | sh -s -- --no-menubar
#   curl -fsSL <BASE>/install.sh | sh -s -- --uninstall
#   curl -fsSL <BASE>/install.sh | sh -s -- --uninstall --purge   # also delete profiles (asks to type "delete")
#
# Downloads the release bundle for this Mac from BASE and checks, before anything from it runs:
#   1. BASE/SHA256SUMS.sig is a valid signature of BASE/SHA256SUMS by a BrowserTwin release key
#      (the public keys are written into this script when a release is packaged; /usr/bin/openssl);
#   2. the archive matches its SHA-256 in SHA256SUMS;
#   3. the bundle's programs carry a valid Apple code signature of the BrowserTwin Team ID (codesign).
# Then it runs the bundle's own installer (node/node install/install.mjs install). Re-running it updates.
#
# Offline / closed networks: copy a release's assets (SHA256SUMS, SHA256SUMS.sig, the archive) to a
# folder, share or USB drive and pass it as BASE (a path or file:// URL); the same checks run:
#   sh install.sh --base /Volumes/share/btwin
# An install of 0.1.0-beta.1 (wwt-lite folders) is moved to the new names; sign-ins are kept.
#
# Options / environment:
#   --no-menubar          or BTWIN_NO_MENUBAR=1   do not install the menu bar app (~/Applications/BrowserTwin.app)
#   --no-skills           or BTWIN_NO_SKILLS=1    do not install the agent skill (removes one an earlier install made)
#   --uninstall                                   remove BrowserTwin; profiles, sign-ins and settings are kept
#   --purge               (with --uninstall)      also delete them; asks to type "delete" (--yes: do not ask)
#   --base <url|folder>   or BTWIN_INSTALL_BASE   download location (folder that holds SHA256SUMS)
#   BTWIN_INSTALL_ROOT, BTWIN_INSTALL_HOME, BTWIN_DATA_ROOT   test overrides (install root, home, data root)
#   BTWIN_EXTRA_RELEASE_KEY=<pem file>, BTWIN_ALLOW_UNSIGNED=1|macos-team   tests only (a warning is printed)
#   (every BTWIN_ name is also read as WWT_…, the 0.1.0-beta.1 names)
#
# HTTPS only; plain http is accepted only for a loopback host (127.0.0.1, localhost, [::1]) so the
# scripts can be tested against a local server. A bad signature or checksum stops before anything is installed.
#
# What it changes (the installer's defaults, nothing else):
#   ~/Library/Application Support/BrowserTwin/<version>, .../current, .../install.json
#   ~/.local/bin/btwin and ~/.local/bin/wwt-browser (links)
#   ~/Applications/BrowserTwin.app (link; skipped with --no-menubar)
#   ~/.agents/skills/btwin, and ~/.claude/skills/btwin / ~/.codex/skills/btwin when
#   those folders already exist (entry skill; folders not made by BrowserTwin are left untouched)
# It does not touch your Chrome profile, the keychain, or your shell profile.
#
# The whole script is one function called on the last line, so a cut-off download runs nothing.

set -u

# Download location: the latest GitHub release of d2wolab/wwt-lite-releases (assets with fixed names).
# Override with WWT_INSTALL_BASE or --base (a folder that holds SHA256SUMS and the archives).
WWT_DEFAULT_BASE="https://github.com/d2wolab/wwt-lite-releases/releases/latest/download"

# Release signing public keys and the Apple Team ID, from packaging/keys/release-keys.json (written in
# when a release is packaged; an unpackaged copy of this script has none and refuses to install).
WWT_MAC_TEAM_ID="@@MAC_TEAM_ID@@"
wwt_release_keys() {
  # BEGIN RELEASE KEYS
  # END RELEASE KEYS
  :
}

wwt_main() {
  # BTWIN_<name> wins over the old WWT_<name>
  for v in INSTALL_BASE NO_MENUBAR NO_SKILLS INSTALL_ROOT INSTALL_HOME DATA_ROOT EXTRA_RELEASE_KEY ALLOW_UNSIGNED; do
    eval "b=\${BTWIN_$v:-}"
    [ -n "$b" ] && eval "WWT_$v=\$b"
  done
  base="${WWT_INSTALL_BASE:-$WWT_DEFAULT_BASE}"
  menubar="" # empty: the installer keeps the previous choice (default yes)
  case "${WWT_NO_MENUBAR:-}" in 1|true|yes) menubar="no" ;; esac
  skills=""
  case "${WWT_NO_SKILLS:-}" in 1|true|yes) skills="none" ;; esac
  action="install"
  purge=""
  yes=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --no-menubar) menubar="no" ;;
      --no-skills) skills="none" ;;
      --uninstall) action="uninstall" ;;
      --purge) purge="1" ;;
      --yes) yes="1" ;;
      --base) shift; base="${1:-}" ;;
      --base=*) base="${1#--base=}" ;;
      -h|--help) sed -n '2,28p' "$0" 2>/dev/null || echo "usage: install.sh [--no-menubar] [--base URL]"; return 0 ;;
      *) wwt_die "unknown option: $1" ;;
    esac
    shift
  done
  base="${base%/}"

  if [ "$action" = "uninstall" ]; then wwt_uninstall; return $?; fi
  [ -n "$purge" ] && wwt_die "--purge only goes with --uninstall"

  # BASE: https URL, http to a loopback host (tests), or a local folder / file:// URL (offline)
  local_dir=""
  case "$base" in
    file://*) local_dir="${base#file://}" ;;
    *://*) ;;
    *) local_dir="$base" ;;
  esac
  if [ -n "$local_dir" ]; then
    [ -d "$local_dir" ] || wwt_die "BASE folder not found: $local_dir"
    proto=""
  else
    # host = what is between "//" and the next "/"; any user info ("x@host") is refused, so
    # http://localhost:x@evil.example cannot pass as loopback
    rest="${base#*://}"
    auth="${rest%%/*}"
    case "$auth" in *@*|"") wwt_die "BASE must not contain user info or an empty host (got: $base)" ;; esac
    case "$base" in
      https://*) proto="=https" ;;
      http://*)
        case "$auth" in
          127.0.0.1|127.0.0.1:[0-9]*|localhost|localhost:[0-9]*|\[::1\]|\[::1\]:[0-9]*) proto="=http,https" ;;
          *) wwt_die "BASE must be an https:// URL (got: $base)" ;;
        esac ;;
      *) wwt_die "BASE must be an https:// URL (got: $base)" ;;
    esac
  fi

  os=$(uname -s)
  case "$os" in
    Darwin) plat="mac" ;;
    Linux) wwt_die "Linux is not supported yet (macOS and Windows only)." ;;
    *) wwt_die "unsupported system: $os" ;;
  esac
  case "$(uname -m)" in
    arm64|aarch64) arch="arm64" ;;
    x86_64|amd64) arch="x64" ;;
    *) wwt_die "unsupported CPU: $(uname -m)" ;;
  esac
  # Rosetta: an x86_64 shell on Apple silicon still gets the native build
  if [ "$arch" = "x64" ] && [ "$(sysctl -n sysctl.proc_translated 2>/dev/null || echo 0)" = "1" ]; then arch="arm64"; fi

  [ -n "$local_dir" ] || command -v curl >/dev/null 2>&1 || wwt_die "curl is required"
  ossl=/usr/bin/openssl
  [ -x "$ossl" ] || ossl=$(command -v openssl 2>/dev/null) || wwt_die "openssl is required (to check the release signature)"
  command -v tar >/dev/null 2>&1 || wwt_die "tar is required"
  if command -v shasum >/dev/null 2>&1; then sha="shasum -a 256"
  elif command -v sha256sum >/dev/null 2>&1; then sha="sha256sum"
  else wwt_die "shasum or sha256sum is required"; fi

  tmp=$(mktemp -d "${TMPDIR:-/tmp}/wwt-install.XXXXXX") || wwt_die "cannot create a temp folder"
  trap 'rm -rf "$tmp"' EXIT INT TERM HUP

  wwt_say "downloading $base/SHA256SUMS"
  wwt_fetch "$base/SHA256SUMS" "$tmp/SHA256SUMS" || wwt_die "cannot download $base/SHA256SUMS"
  wwt_check_signature


  # one line "<64 hex>  btwin-<plat>-<arch>.tar.gz" (else the 0.1.0-beta.1 name wwt-lite-…)
  line=$(grep -E "^[0-9a-f]{64}  btwin-$plat-$arch\.tar\.gz\$" "$tmp/SHA256SUMS" || true)
  [ -n "$line" ] || line=$(grep -E "^[0-9a-f]{64}  wwt-lite-$plat-$arch\.tar\.gz\$" "$tmp/SHA256SUMS" || true)
  [ -n "$line" ] || wwt_die "SHA256SUMS has no build for $plat-$arch"
  [ "$(printf '%s\n' "$line" | wc -l | tr -d ' ')" = "1" ] || wwt_die "SHA256SUMS lists more than one build for $plat-$arch"
  want=$(printf '%s' "$line" | cut -c1-64)
  file=$(printf '%s' "$line" | cut -c67-)
  case "$file" in *[!0-9A-Za-z.+-]*|.*) wwt_die "bad file name in SHA256SUMS: $file" ;; esac

  wwt_say "downloading $file"
  wwt_fetch "$base/$file" "$tmp/$file" || wwt_die "cannot download $base/$file"
  got=$($sha "$tmp/$file" | cut -c1-64)
  if [ "$got" != "$want" ]; then
    rm -f "$tmp/$file"
    wwt_die "checksum mismatch for $file
  expected $want
  got      $got
Nothing was installed. The download was damaged or changed; try again later."
  fi
  wwt_say "checksum ok ($want)"

  mkdir "$tmp/x" && tar -xzf "$tmp/$file" -C "$tmp/x" || wwt_die "cannot extract $file"
  bundle=""
  for d in "$tmp"/x/btwin-* "$tmp"/x/wwt-lite-*; do [ -f "$d/wwt-bundle.json" ] && { [ -z "$bundle" ] || wwt_die "the archive holds more than one bundle"; bundle="$d"; }; done
  [ -n "$bundle" ] || wwt_die "the archive is not a BrowserTwin bundle"
  [ -x "$bundle/node/node" ] && [ -f "$bundle/install/install.mjs" ] || wwt_die "the archive is not a BrowserTwin bundle"
  wwt_check_codesign "$bundle"

  # a menu bar app that was running is started again on the new version (one that was not, is not)
  set -- install --bundle-dir "$bundle" --setup no --update-base "$base" --restart-menubar
  [ -n "$menubar" ] && set -- "$@" --menubar "$menubar"
  [ -n "$skills" ] && set -- "$@" --skill-targets "$skills"
  [ -n "${WWT_INSTALL_ROOT:-}" ] && set -- "$@" --install-root "$WWT_INSTALL_ROOT"
  [ -n "${WWT_INSTALL_HOME:-}" ] && set -- "$@" --home "$WWT_INSTALL_HOME"
  [ -n "${WWT_DATA_ROOT:-}" ] && set -- "$@" --data-root "$WWT_DATA_ROOT"
  # stdin is this script when piped from curl: never hand it to the installer
  "$bundle/node/node" "$bundle/install/install.mjs" "$@" </dev/null || wwt_die "the installer failed (see above)"

  wwt_say ""
  wwt_say "BrowserTwin is installed. Next:"
  wwt_say "  btwin setup      sign in once in the dedicated Chrome window (the old name wwt-browser also works)"
  case ":${PATH:-}:" in *":$HOME/.local/bin:"*) ;; *) wwt_say "  add ~/.local/bin to your PATH, e.g.: echo 'export PATH=\"\$HOME/.local/bin:\$PATH\"' >> ~/.zprofile" ;; esac
  [ "$menubar" != "no" ] && [ -e "${WWT_INSTALL_HOME:-$HOME}/Applications/BrowserTwin.app" ] && wwt_say "  open ~/Applications/BrowserTwin.app   menu bar app"
  wwt_say "Update: run the same command again, or: btwin upgrade"
  return 0
}

# Uninstall with the installed copy of node + installer, run from a temp folder (the install folder
# is removed, so nothing may run from inside it). Nothing is downloaded.
wwt_uninstall() {
  root="${WWT_INSTALL_ROOT:-$HOME/Library/Application Support/BrowserTwin}"
  # an install of 0.1.0-beta.1 that was never moved
  if [ -z "${WWT_INSTALL_ROOT:-}" ] && [ ! -e "$root/current" ] && [ -e "$HOME/Library/Application Support/wwt-lite/current" ]; then root="$HOME/Library/Application Support/wwt-lite"; fi
  [ -x "$root/current/node/node" ] && [ -f "$root/current/install/install.mjs" ] || wwt_die "BrowserTwin is not installed in $root"
  tmp=$(mktemp -d "${TMPDIR:-/tmp}/wwt-uninstall.XXXXXX") || wwt_die "cannot create a temp folder"
  trap 'rm -rf "$tmp"' EXIT INT TERM HUP
  # The uninstaller of 0.1.0-beta.1 deletes the whole folder, profiles and sign-ins included (on
  # macOS the profiles live in the install folder). Never run it: update first, then uninstall.
  if ! grep -q "isProgramEntry" "$root/current/install/install.mjs" 2>/dev/null; then
    wwt_die "this install is too old to uninstall safely (its uninstaller would also delete your profiles and sign-ins). Update it first with the same command without --uninstall, then run --uninstall again. Nothing was removed."
  fi
  cp "$root/current/node/node" "$root/current/install/install.mjs" "$root/current/install/tree.mjs" "$tmp/" || wwt_die "cannot copy the uninstaller"
  set -- uninstall --install-root "$root"
  [ -n "${WWT_INSTALL_HOME:-}" ] && set -- "$@" --home "$WWT_INSTALL_HOME"
  [ -n "${WWT_DATA_ROOT:-}" ] && set -- "$@" --data-root "$WWT_DATA_ROOT"
  [ -n "$purge" ] && set -- "$@" --purge
  [ -n "$yes" ] && set -- "$@" --yes
  # stdin is this script (curl | sh); the uninstaller asks on the terminal itself when needed
  "$tmp/node" "$tmp/install.mjs" "$@" </dev/null || wwt_die "uninstall failed (see above)"
  wwt_say "BrowserTwin was removed. Profiles, sign-ins and settings were kept unless you confirmed --purge (see above)."
  return 0
}

wwt_fetch() {
  if [ -n "$local_dir" ]; then
    src="$local_dir/${1##*/}"
    [ -f "$src" ] && cp "$src" "$2"
    return
  fi
  curl --fail --silent --show-error --location --proto "$proto" --proto-redir "$proto" --retry 2 --connect-timeout 20 -o "$2" "$1"
}

# SHA256SUMS.sig must verify SHA256SUMS under one of the release keys (or BTWIN_EXTRA_RELEASE_KEY).
wwt_check_signature() {
  mkdir "$tmp/keys" || wwt_die "cannot create a temp folder"
  wwt_release_keys "$tmp/keys"
  [ -n "${WWT_EXTRA_RELEASE_KEY:-}" ] && { cp "$WWT_EXTRA_RELEASE_KEY" "$tmp/keys/extra.pem" || wwt_die "cannot read BTWIN_EXTRA_RELEASE_KEY"; }
  if ! ls "$tmp"/keys/*.pem >/dev/null 2>&1; then
    case "${WWT_ALLOW_UNSIGNED:-}" in 1|true|yes) ;; *) wwt_die "this install.sh has no release signing key yet, so it cannot check the download. Nothing was installed. Use the install.sh of a signed release." ;; esac
  fi
  if ! wwt_fetch "$base/SHA256SUMS.sig" "$tmp/SHA256SUMS.sig"; then
    case "${WWT_ALLOW_UNSIGNED:-}" in 1|true|yes) wwt_say "WARNING: SHA256SUMS is not signed; accepted because BTWIN_ALLOW_UNSIGNED is set"; return 0 ;; esac
    wwt_die "SHA256SUMS is not signed (no SHA256SUMS.sig). Nothing was installed."
  fi
  for k in "$tmp"/keys/*.pem; do
    [ -f "$k" ] || continue
    if "$ossl" dgst -sha256 -verify "$k" -signature "$tmp/SHA256SUMS.sig" "$tmp/SHA256SUMS" >/dev/null 2>&1; then
      case "$k" in */extra.pem) wwt_say "WARNING: signature checked with BTWIN_EXTRA_RELEASE_KEY, not a release key" ;; *) id="${k##*/key-}"; wwt_say "signature ok (key ${id%.pem})" ;; esac
      return 0
    fi
  done
  case "${WWT_ALLOW_UNSIGNED:-}" in 1|true|yes) wwt_say "WARNING: the SHA256SUMS signature does not verify; accepted because BTWIN_ALLOW_UNSIGNED is set"; return 0 ;; esac
  wwt_die "SHA256SUMS.sig does not verify with a BrowserTwin release key; the download may have been changed. Nothing was installed."
}

# The bundle's programs must be signed by the BrowserTwin Team ID before its node runs.
wwt_check_codesign() {
  case "${WWT_ALLOW_UNSIGNED:-}" in 1|true|yes|macos-team) wwt_say "WARNING: code signature not checked (BTWIN_ALLOW_UNSIGNED)"; return 0 ;; esac
  case "$WWT_MAC_TEAM_ID" in [A-Z0-9][A-Z0-9][A-Z0-9][A-Z0-9][A-Z0-9][A-Z0-9][A-Z0-9][A-Z0-9][A-Z0-9][A-Z0-9]) ;; *) wwt_die "this copy of install.sh has no Team ID (use the install.sh of a release). Nothing was installed." ;; esac
  for f in "$1/node/node" "$1/btwin" "$1/wwt-browserd"; do
    [ -e "$f" ] || continue
    /usr/bin/codesign --verify --strict "$f" >/dev/null 2>&1 || wwt_die "${f#$1/} has no valid code signature. Nothing was installed."
    team=$(/usr/bin/codesign -dv "$f" 2>&1 | sed -n 's/^TeamIdentifier=//p')
    [ "$team" = "$WWT_MAC_TEAM_ID" ] || wwt_die "${f#$1/} is signed by team ${team:-none}, not $WWT_MAC_TEAM_ID. Nothing was installed."
  done
  wwt_say "code signature ok (team $WWT_MAC_TEAM_ID)"
}

wwt_say() { printf '%s\n' "$*"; }

wwt_die() {
  printf 'BrowserTwin install: %s\n' "$*" >&2
  exit 1
}

wwt_main "$@"
