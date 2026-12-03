# BrowserTwin one-line installer (Windows, per user, no admin). Command: btwin (the old name
# wwt-browser still works). An install of 0.1.0-beta.1 (wwt-lite folders) is moved; sign-ins are kept.
#
#   irm <BASE>/install.ps1 | iex
#   $env:BTWIN_NO_MENUBAR = "1"; irm <BASE>/install.ps1 | iex      # without the tray app
#   & ([scriptblock]::Create((irm <BASE>/install.ps1))) -NoMenubar  # same, as a parameter
#   & ([scriptblock]::Create((irm <BASE>/install.ps1))) -Uninstall  # remove BrowserTwin (profiles kept)
#   & ([scriptblock]::Create((irm <BASE>/install.ps1))) -Uninstall -Purge  # also delete profiles (asks to type "delete")
#
# Downloads the release bundle (zip) from BASE and checks, before anything from it runs, that
# BASE/SHA256SUMS.sig is a valid signature of BASE/SHA256SUMS by a BrowserTwin release key (the public
# keys are written into this script when a release is packaged; .NET RSA, no extra tools) and that
# the zip matches its SHA-256 there. Then it runs the bundle's own installer
# (node\node.exe install\install.mjs install --add-path). Re-running it updates.
#
# Offline / closed networks: copy a release's assets (SHA256SUMS, SHA256SUMS.sig, the zip) to a
# folder or share and pass it as -Base (a path, \\server\share\btwin, or file:///...); same checks.
#
# Options / environment:
#   -NoMenubar         or BTWIN_NO_MENUBAR=1   do not install the tray app (Start menu shortcut)
#   -NoSkills          or BTWIN_NO_SKILLS=1    do not install the agent skill
#   -Uninstall                                 remove BrowserTwin; profiles, sign-ins and settings are kept
#   -Purge             (with -Uninstall)       also delete them; asks to type "delete" (-Yes: do not ask)
#   -Base <url|folder> or BTWIN_INSTALL_BASE   download location (folder that holds SHA256SUMS)
#   BTWIN_INSTALL_ROOT, BTWIN_INSTALL_HOME, BTWIN_DATA_ROOT   test overrides
#   BTWIN_EXTRA_RELEASE_KEY=<pem file> (PowerShell 7), BTWIN_ALLOW_UNSIGNED=1   tests only (a warning is printed)
#   (every BTWIN_ name is also read as WWT_…, the 0.1.0-beta.1 names)
#
# HTTPS only; plain http only for a loopback host (127.0.0.1, localhost, [::1]) for local tests.
#
# What it changes (the installer's defaults): %LOCALAPPDATA%\Programs\BrowserTwin\<version> and
# \current, the user PATH entry for ...\current, the entry skill in %USERPROFILE%\.agents\skills
# (and .claude / .codex skills when those folders exist). Not the Chrome profile, not the registry
# beyond the user PATH. Windows builds are not code signed yet.
#
# Everything runs inside one script block invoked on the last line, so a cut-off download runs nothing.

& {
  param([switch]$NoMenubar, [switch]$NoSkills, [switch]$Uninstall, [switch]$Purge, [switch]$Yes, [string]$Base)

  $ErrorActionPreference = 'Stop'
  $ProgressPreference = 'SilentlyContinue'

  # Download location: the latest GitHub release of d2wolab/wwt-lite-releases (assets with fixed names).
  # A Windows-only release (a pre-release, never "latest") is packaged with its own tag folder here.
  $DefaultBase = 'https://github.com/d2wolab/wwt-lite-releases/releases/latest/download'
  # Where `btwin upgrade` looks later when no -Base was given: always the latest release, so a
  # Windows-only install still finds the next full release.
  $DefaultUpdateBase = 'https://github.com/d2wolab/wwt-lite-releases/releases/latest/download'

  # Release signing public keys (RSA modulus / exponent, base64), from packaging/keys/release-keys.json,
  # written in when a release is packaged. An unpackaged copy of this script has none and refuses to install.
  $ReleaseKeys = @(
    # BEGIN RELEASE KEYS
    # END RELEASE KEYS
  )

  function Fail([string]$msg) {
    Write-Host "BrowserTwin install: $msg" -ForegroundColor Red
    throw "BrowserTwin install failed: $msg"
  }

  # BTWIN_<name> wins over the old WWT_<name>
  function Opt([string]$name) {
    $b = [Environment]::GetEnvironmentVariable("BTWIN_$name")
    if ($b) { return $b }
    return [Environment]::GetEnvironmentVariable("WWT_$name")
  }

  $InstallRoot = Opt 'INSTALL_ROOT'
  $InstallHome = Opt 'INSTALL_HOME'
  $DataRoot = Opt 'DATA_ROOT'
  if (-not $Base) { $Base = if (Opt 'INSTALL_BASE') { Opt 'INSTALL_BASE' } else { $DefaultBase } }
  $Base = $Base.TrimEnd('/')
  $UpdateBase = if ($Base -eq $DefaultBase.TrimEnd('/')) { $DefaultUpdateBase } else { $Base }
  if ((Opt 'NO_MENUBAR') -match '^(1|true|yes)$') { $NoMenubar = $true }
  if ((Opt 'NO_SKILLS') -match '^(1|true|yes)$') { $NoSkills = $true }

  if ($Purge -and -not $Uninstall) { Fail '-Purge only goes with -Uninstall' }
  if ($Uninstall) {
    # installed node + installer copied to a temp folder (the install folder is removed); nothing is downloaded
    $root = if ($InstallRoot) { $InstallRoot } else { Join-Path $env:LOCALAPPDATA 'Programs\BrowserTwin' }
    # an install of 0.1.0-beta.1 that was never moved
    $old = Join-Path $env:LOCALAPPDATA 'Programs\wwt-lite'
    if (-not $InstallRoot -and -not (Test-Path -LiteralPath (Join-Path $root 'current')) -and (Test-Path -LiteralPath (Join-Path $old 'current'))) { $root = $old }
    $cur = Join-Path $root 'current'
    if (-not (Test-Path -LiteralPath (Join-Path $cur 'node\node.exe'))) { Fail "BrowserTwin is not installed in $root" }
    $u = Join-Path ([IO.Path]::GetTempPath()) ("wwt-uninstall-" + [Guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $u | Out-Null
    try {
      Copy-Item -LiteralPath (Join-Path $cur 'node\node.exe'), (Join-Path $cur 'install\install.mjs'), (Join-Path $cur 'install\tree.mjs') -Destination $u
      $argv = @((Join-Path $u 'install.mjs'), 'uninstall', '--install-root', $root, '--add-path')
      if ($InstallHome) { $argv += @('--home', $InstallHome) }
      if ($DataRoot) { $argv += @('--data-root', $DataRoot) }
      if ($Purge) { $argv += '--purge' }
      if ($Yes) { $argv += '--yes' }
      # the uninstaller asks on this console before it deletes profiles
      & (Join-Path $u 'node.exe') @argv
      if ($LASTEXITCODE -ne 0) { Fail "uninstall failed (exit $LASTEXITCODE)" }
      Write-Host 'BrowserTwin was removed. Profiles, sign-ins and settings were kept unless you confirmed -Purge (see above).'
    } finally {
      Remove-Item -LiteralPath $u -Recurse -Force -ErrorAction SilentlyContinue
    }
    return
  }

  # BASE: https URL, http to a loopback host (tests), or a local folder / share / file:// URL (offline)
  $LocalDir = $null
  if ($Base -match '^file://') { $LocalDir = ([Uri]$Base).LocalPath }
  elseif ($Base -notmatch '^[A-Za-z][A-Za-z0-9+.-]*://') { $LocalDir = $Base }
  $loopback = $false
  if ($LocalDir) {
    if (-not (Test-Path -LiteralPath $LocalDir -PathType Container)) { Fail "BASE folder not found: $LocalDir" }
  } else {
    try { $uri = [Uri]$Base } catch { Fail "BASE is not a URL: $Base" }
    if ($uri.UserInfo) { Fail "BASE must not contain user info (got: $Base)" }
    $loopback = $uri.Host -in @('127.0.0.1', 'localhost', '[::1]', '::1')
    if (-not ($uri.Scheme -eq 'https' -or ($uri.Scheme -eq 'http' -and $loopback))) { Fail "BASE must be an https:// URL (got: $Base)" }
  }

  if ($env:PROCESSOR_ARCHITECTURE -ne 'AMD64' -and $env:PROCESSOR_ARCHITEW6432 -ne 'AMD64') {
    Fail "only x64 Windows is supported (this is $env:PROCESSOR_ARCHITECTURE)"
  }
  try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch { }

  function Fetch([string]$url, [string]$out) {
    if ($LocalDir) {
      $src = Join-Path $LocalDir ($url.Substring($url.LastIndexOf('/') + 1))
      if (-not (Test-Path -LiteralPath $src -PathType Leaf)) { throw "not found: $src" }
      Copy-Item -LiteralPath $src -Destination $out
      return
    }
    $r = Invoke-WebRequest -Uri $url -OutFile $out -UseBasicParsing -MaximumRedirection 5 -PassThru
    $final = $r.BaseResponse.ResponseUri
    if (-not $final) { $final = $r.BaseResponse.RequestMessage.RequestUri }
    if ($final -and $final.Scheme -ne 'https' -and -not ($final.Scheme -eq 'http' -and $loopback)) { Fail "redirected to a non-https URL: $final" }
  }

  # SHA256SUMS.sig: RSA PKCS#1 v1.5 over SHA-256 of SHA256SUMS, by one of the release keys
  function Test-ReleaseSignature([string]$sumsFile, [string]$sigFile) {
    $allow = (Opt 'ALLOW_UNSIGNED') -match '^(1|true|yes)$'
    if ($ReleaseKeys.Count -eq 0 -and -not (Opt 'EXTRA_RELEASE_KEY') -and -not $allow) { Fail 'this install.ps1 has no release signing key yet, so it cannot check the download. Nothing was installed. Use the install.ps1 of a signed release.' }
    try { Fetch "$Base/SHA256SUMS.sig" $sigFile } catch {
      if ($allow) { Write-Host 'WARNING: SHA256SUMS is not signed; accepted because BTWIN_ALLOW_UNSIGNED is set' -ForegroundColor Yellow; return }
      Fail 'SHA256SUMS is not signed (no SHA256SUMS.sig). Nothing was installed.'
    }
    $data = [IO.File]::ReadAllBytes($sumsFile)
    $sig = [IO.File]::ReadAllBytes($sigFile)
    foreach ($k in $ReleaseKeys) {
      $rsa = [Security.Cryptography.RSA]::Create()
      $p = New-Object Security.Cryptography.RSAParameters
      $p.Modulus = [Convert]::FromBase64String($k.n)
      $p.Exponent = [Convert]::FromBase64String($k.e)
      $rsa.ImportParameters($p)
      if ($rsa.VerifyData($data, $sig, [Security.Cryptography.HashAlgorithmName]::SHA256, [Security.Cryptography.RSASignaturePadding]::Pkcs1)) { Write-Host "signature ok ($($k.id))"; return }
    }
    $extra = Opt 'EXTRA_RELEASE_KEY'
    if ($extra) {
      $rsa = [Security.Cryptography.RSA]::Create()
      if (-not ($rsa | Get-Member -Name ImportFromPem)) { Fail 'BTWIN_EXTRA_RELEASE_KEY needs PowerShell 7' }
      $rsa.ImportFromPem((Get-Content -LiteralPath $extra -Raw))
      if ($rsa.VerifyData($data, $sig, [Security.Cryptography.HashAlgorithmName]::SHA256, [Security.Cryptography.RSASignaturePadding]::Pkcs1)) { Write-Host 'WARNING: signature checked with BTWIN_EXTRA_RELEASE_KEY, not a release key' -ForegroundColor Yellow; return }
    }
    if ($allow) { Write-Host 'WARNING: the SHA256SUMS signature does not verify; accepted because BTWIN_ALLOW_UNSIGNED is set' -ForegroundColor Yellow; return }
    Fail 'SHA256SUMS.sig does not verify with a BrowserTwin release key; the download may have been changed. Nothing was installed.'
  }

  $tmp = Join-Path ([IO.Path]::GetTempPath()) ("wwt-install-" + [Guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Path $tmp | Out-Null
  try {
    Write-Host "downloading $Base/SHA256SUMS"
    Fetch "$Base/SHA256SUMS" (Join-Path $tmp 'SHA256SUMS')
    Test-ReleaseSignature (Join-Path $tmp 'SHA256SUMS') (Join-Path $tmp 'SHA256SUMS.sig')
    # btwin-win-x64.zip, else the 0.1.0-beta.1 name wwt-lite-win-x64.zip
    $sums = @(Get-Content -LiteralPath (Join-Path $tmp 'SHA256SUMS'))
    $lines = @($sums | Where-Object { $_ -match '^[0-9a-f]{64}  btwin-win-x64\.zip$' })
    if ($lines.Count -eq 0) { $lines = @($sums | Where-Object { $_ -match '^[0-9a-f]{64}  wwt-lite-win-x64\.zip$' }) }
    if ($lines.Count -eq 0) { Fail 'SHA256SUMS has no build for win-x64' }
    if ($lines.Count -gt 1) { Fail 'SHA256SUMS lists more than one build for win-x64' }
    $want = $lines[0].Substring(0, 64)
    $file = $lines[0].Substring(66)

    Write-Host "downloading $file"
    $zip = Join-Path $tmp $file
    Fetch "$Base/$file" $zip
    $got = (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($got -ne $want) {
      Remove-Item -LiteralPath $zip -Force
      Fail "checksum mismatch for $file`n  expected $want`n  got      $got`nNothing was installed. The download was damaged or changed; try again later."
    }
    Write-Host "checksum ok ($want)"

    $x = Join-Path $tmp 'x'
    Expand-Archive -LiteralPath $zip -DestinationPath $x
    $found = @(Get-ChildItem -LiteralPath $x -Directory | Where-Object { ($_.Name -like 'btwin-*' -or $_.Name -like 'wwt-lite-*') -and (Test-Path -LiteralPath (Join-Path $_.FullName 'wwt-bundle.json')) })
    if ($found.Count -ne 1) { Fail 'the archive is not a BrowserTwin bundle' }
    $bundle = $found[0].FullName
    $node = Join-Path $bundle 'node\node.exe'
    $installer = Join-Path $bundle 'install\install.mjs'
    if (-not (Test-Path -LiteralPath $node) -or -not (Test-Path -LiteralPath $installer)) { Fail 'the archive is not a BrowserTwin bundle' }

    # without -NoMenubar / -NoSkills the installer keeps the previous choice (default: install both)
    $argv = @($installer, 'install', '--bundle-dir', $bundle, '--add-path', '--setup', 'no', '--update-base', $UpdateBase)
    # the tray app starts at the end (Windows has no icon until it runs); -NoMenubar: not installed, not started
    if ($NoMenubar) { $argv += @('--menubar', 'no') } else { $argv += '--start-menubar' }
    if ($NoSkills) { $argv += @('--skill-targets', 'none') }
    if ($InstallRoot) { $argv += @('--install-root', $InstallRoot) }
    if ($InstallHome) { $argv += @('--home', $InstallHome) }
    if ($DataRoot) { $argv += @('--data-root', $DataRoot) }
    & $node @argv
    if ($LASTEXITCODE -ne 0) { Fail "the installer failed (exit $LASTEXITCODE)" }

    Write-Host ''
    Write-Host 'BrowserTwin is installed. Open a NEW terminal, then:'
    Write-Host '  btwin setup      sign in once in the dedicated Chrome window (the old name wwt-browser also works)'
    Write-Host 'Update: run the same command again, or: btwin upgrade'
  } finally {
    Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
  }
} @args
