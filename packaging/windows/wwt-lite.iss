; BrowserTwin per-user installer (Inno Setup 6). NOT compiled in the 2-week development PC (no Inno Setup
; there, and installing it needs approval): build with scripts/release/build-installer-win.mjs.
;
; Defines (ISCC /D...):  AppVersion  SourceDir (unpacked bundle folder)  OutputDir
;                        SignToolName (optional: name of a [SignTool] configured with /S on the command line)
;
; The files are copied to {app}\<version>; the bundled Node then runs install\install.mjs in place
; (current link, agent skills, optional PATH entry). Removal: install.mjs uninstall --leave-program-files
; (stops the daemon, PATH, skills, `current`, run files; profiles only when retention=deleteOnUninstall),
; then Inno deletes {app}.

#ifndef AppVersion
  #define AppVersion "0.0.0"
#endif
#ifndef SourceDir
  #error SourceDir is required (the unpacked bundle folder)
#endif
#ifndef OutputDir
  #define OutputDir "."
#endif

[Setup]
AppId={{6A1D3C52-4E0B-4B63-9B0D-7F2E5A0C9D11}
AppName=BrowserTwin
AppVersion={#AppVersion}
AppPublisher=d2wolab
DefaultDirName={localappdata}\Programs\BrowserTwin
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
OutputDir={#OutputDir}
OutputBaseFilename=btwin-setup
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
; the product's own license; THIRD_PARTY_NOTICES.md is installed next to it
LicenseFile={#SourceDir}\LICENSE
#ifdef SignToolName
SignTool={#SignToolName}
SignedUninstaller=yes
#endif

[Languages]
Name: "en"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "addpath"; Description: "Add the btwin command to my PATH (open a new terminal afterwards)"; Flags: checkedonce

[Files]
Source: "{#SourceDir}\*"; DestDir: "{app}\{#AppVersion}"; Flags: recursesubdirs createallsubdirs ignoreversion

; menu bar (tray) app: only in bundles built with --with-menubar. Not built or run on Windows yet.
#if FileExists(AddBackslash(SourceDir) + "menubar\wwt-lite-menubar.exe")
[Icons]
Name: "{userprograms}\BrowserTwin"; Filename: "{app}\current\menubar\wwt-lite-menubar.exe"; WorkingDir: "{app}\current"
#endif

[Run]
; registration: current link, agent skills (Claude Code / Codex / generic), PATH when chosen
Filename: "{app}\{#AppVersion}\node\node.exe"; Parameters: """{app}\{#AppVersion}\install\install.mjs"" install --bundle-dir ""{app}\{#AppVersion}"" --install-root ""{app}"" --setup no --restart-menubar{code:PathFlag}"; Flags: runhidden; StatusMsg: "Registering wwt-lite..."
; last page: choose whether to run first-run setup now (opens the dedicated Chrome window to sign in)
Filename: "{cmd}"; Parameters: "/c """"{app}\current\btwin.exe"" setup & pause"""; Description: "Run the sign-in helper now (sign in to your sites in the dedicated Chrome window)"; Flags: postinstall nowait skipifsilent unchecked

[UninstallRun]
Filename: "{app}\current\node\node.exe"; Parameters: """{app}\current\install\install.mjs"" uninstall --install-root ""{app}"" --leave-program-files 1"; Flags: runhidden; RunOnceId: "WwtLiteUnregister"

[UninstallDelete]
Type: filesandordirs; Name: "{app}"

[Code]
function PathFlag(Param: String): String;
begin
  if WizardIsTaskSelected('addpath') then Result := ' --add-path' else Result := '';
end;
