; NEBULA Console — Inno Setup installer script (Windows)
;
; Build (on Windows with Inno Setup 6 installed, e.g. `choco install innosetup`):
;   iscc /DAppVersion=0.0.1 /DAppArch=amd64 /DSourceExe=dist\bin\nebula-console-windows-amd64.exe packaging\windows\nebula.iss
;
; Or from PowerShell after `scripts/build-desktop.sh` cross-compiled binaries into dist/bin:
;   & "C:\Program Files (x86)\Inno Setup 6\ISCC.exe" `
;       /DAppVersion=0.0.1 /DAppArch=amd64 `
;       /DSourceExe=dist\bin\nebula-console-windows-amd64.exe `
;       packaging\windows\nebula.iss
;
; Output: dist\desktop\NEBULA-Console-Setup-<version>-<arch>.exe
; Note: Amd64 is used for x64; for arm64 pass /DAppArch=arm64 (Inno Setup 6.3+ supports arm64).

#ifndef AppVersion
  #define AppVersion "0.0.1"
#endif
#ifndef AppArch
  #define AppArch "amd64"
#endif
#ifndef SourceExe
  #define SourceExe "..\..\dist\bin\nebula-console-windows-" + AppArch + ".exe"
#endif
#define AppName "NEBULA Console"
#define AppPublisher "NEBULA Console"
#define AppExeName "nebula-console.exe"
#define AppId "{{7C3B5E1A-2F4D-4A8E-9B6C-5D1E8F0A3B72}"

[Setup]
AppId={#AppId}
AppName={#AppName}
AppVersion={#AppVersion}
AppVerName={#AppName} {#AppVersion}
AppPublisher={#AppPublisher}
DefaultDirName={autopf}\NEBULA Console
DefaultGroupName={#AppName}
DisableProgramGroupPage=yes
OutputDir=..\..\dist\desktop
OutputBaseFilename=NEBULA-Console-Setup-{#AppVersion}-{#AppArch}
SetupIconFile=..\icons\nebula.ico
UninstallDisplayIcon={app}\{#AppExeName}
Compression=lzma2/ultra64
SolidCompression=yes
WizardStyle=modern
PrivilegesRequired=lowest
PrivilegesRequiredOverridesAllowed=dialog
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
#if AppArch == "arm64"
ArchitecturesAllowed=arm64
ArchitecturesInstallIn64BitMode=arm64
#endif
MinVersion=10.0

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"
Name: "chinesesimplified"; MessagesFile: "compiler:Languages\ChineseSimplified.isl"

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"; Flags: unchecked

[Files]
Source: "{#SourceExe}"; DestDir: "{app}"; DestName: "{#AppExeName}"; Flags: ignoreversion
Source: "..\icons\nebula.ico"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\README-WINDOWS.txt"; DestDir: "{app}"; Flags: ignoreversion

[Icons]
Name: "{group}\{#AppName}"; Filename: "{app}\{#AppExeName}"; IconFilename: "{app}\nebula.ico"
Name: "{group}\Uninstall {#AppName}"; Filename: "{uninstallexe}"
Name: "{autodesktop}\{#AppName}"; Filename: "{app}\{#AppExeName}"; IconFilename: "{app}\nebula.ico"; Tasks: desktopicon

[Run]
Filename: "{app}\{#AppExeName}"; Description: "{cm:LaunchProgram,{#AppName}}"; Flags: nowait postinstall skipifsilent

[UninstallDelete]
Type: filesandordirs; Name: "{userappdata}\nebula-console"
