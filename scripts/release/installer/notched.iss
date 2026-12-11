; Notched: per-user Windows installer. No administrator rights, no machine-wide changes.
;
; Installer tool: Inno Setup 6.7.3 (pinned). Compile with:
;   node scripts/release/installer/build-installer.mjs
; which checks the compiler version and passes the release folder and version in. Or directly:
;   iscc /DAppVersion=<version> /DAppSource=<release folder> notched.iss
;
; What it changes, and only this:
;   - files under {localappdata}\Programs\Notched
;   - the user's PATH (HKCU\Environment\Path) gains {app}\bin, removed again on uninstall
;   - a Start menu entry named Notched (the Desktop app); an older "Notched Desktop" entry is removed
; What it does NOT do: no `notched install`, so Claude Code's settings are untouched; no keys written; no network use;
; no machine-wide install; no services; no scheduled tasks.

#ifndef AppVersion
  #define AppVersion "0.1.0"
#endif
#ifndef AppSource
  #define AppSource "..\..\..\release"
#endif

[Setup]
AppId={{F638F126-4280-42AB-A5AF-BE98AE3A8654}
AppName=Notched
AppVersion={#AppVersion}
AppPublisher=Notched
AppComments=Notched is a local-first supervision and verification layer for your coding agent.
DefaultDirName={localappdata}\Programs\Notched
DefaultGroupName=Notched
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
SetupIconFile={#SourcePath}\..\..\..\apps\desktop\assets\icon.ico
ChangesEnvironment=yes
UninstallDisplayName=Notched {#AppVersion}
UninstallDisplayIcon={app}\apps\desktop\Notched Desktop-win32-x64\Notched Desktop.exe
OutputDir={#SourcePath}\..\..\..\dist\installer
OutputBaseFilename=Notched-Setup-{#AppVersion}
OutputManifestFile=Notched-Setup-{#AppVersion}-files.txt

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Files]
; The whole release folder: the notched command, the hook bundle, the built-in Profiles, and Desktop.
Source: "{#AppSource}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{userprograms}\Notched"; Filename: "{app}\apps\desktop\Notched Desktop-win32-x64\Notched Desktop.exe"; WorkingDir: "{app}\apps\desktop\Notched Desktop-win32-x64"; Comment: "Notched: runs, receipts, Profiles and settings"

[InstallDelete]
; Before 2026-12-10 the Start menu entry was "Notched Desktop", so Windows search showed two Notched entries.
Type: files; Name: "{userprograms}\Notched Desktop.lnk"

[Registry]
; Per-user PATH, so `notched` works in any folder. Inno broadcasts the environment change (ChangesEnvironment).
Root: HKCU; Subkey: "Environment"; ValueType: expandsz; ValueName: "Path"; ValueData: "{olddata};{app}\bin"; Check: NeedsAddPath(ExpandConstant('{app}\bin'))

[Run]
; Nothing. In particular `notched install` is not run here: connecting your agent stays a separate, previewed step in
; Desktop's Connections screen or the `notched install` command.

[Code]
function NeedsAddPath(Param: string): Boolean;
var
  Existing: string;
begin
  Result := True;
  if RegQueryStringValue(HKEY_CURRENT_USER, 'Environment', 'Path', Existing) then
    Result := Pos(';' + Uppercase(Param) + ';', ';' + Uppercase(Existing) + ';') = 0;
end;

// Finds the entry case-insensitively, but removes it from the user's own text: the rest of their PATH keeps its
// spelling. (Uppercase changes only ASCII letters, so both strings have the same length and positions line up.)
procedure RemovePathEntry(Param: string);
var
  Existing: string;
  Wrapped: string;
  Position: Integer;
begin
  if not RegQueryStringValue(HKEY_CURRENT_USER, 'Environment', 'Path', Existing) then
    exit;
  Wrapped := ';' + Existing + ';';
  Position := Pos(';' + Uppercase(Param) + ';', Uppercase(Wrapped));
  if Position = 0 then
    exit;
  Delete(Wrapped, Position, Length(Param) + 1);
  if Length(Wrapped) > 2 then
    Existing := Copy(Wrapped, 2, Length(Wrapped) - 2)
  else
    Existing := '';
  RegWriteExpandStringValue(HKEY_CURRENT_USER, 'Environment', 'Path', Existing);
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
begin
  if CurUninstallStep = usPostUninstall then
    RemovePathEntry(ExpandConstant('{app}\bin'));
end;

procedure CurStepChanged(CurStep: TSetupStep);
begin
  // Notched runs on Node.js: say so once, without installing a runtime the user did not ask for.
  if (CurStep = ssPostInstall) and (FileSearch('node.exe', GetEnv('PATH')) = '') then
    // SuppressibleMsgBox, not MsgBox: a silent install (/VERYSILENT /SUPPRESSMSGBOXES) must not wait on a dialog.
    // Plain MsgBox shows even then; a silent install on a machine without Node hung on it (Windows Sandbox, 2026-12-05).
    SuppressibleMsgBox('Notched needs Node.js 22 or newer. Install it, then open a new terminal and run "notched doctor" in a project folder.', mbInformation, MB_OK, IDOK);
end;
