#define MyAppName "PokoPop"
#define MyAppExeName "PokoPop.exe"
#define StageDir "..\..\..\dist-release\windows\PokoPop-win-x64-portable"
#define RunKey "Software\Microsoft\Windows\CurrentVersion\Run"

[Setup]
AppId={{E6E9E5A6-2F39-4C2B-9A9E-6C6B5D4B8A01}
AppName={#MyAppName}
AppVersion={#MyAppVersion}
AppPublisher={#MyAppName}
DefaultDirName={localappdata}\Programs\PokoPop
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
OutputDir=..\..\..\dist-release\windows
OutputBaseFilename=PokoPop-Setup-x64
ArchitecturesInstallIn64BitMode=x64
ArchitecturesAllowed=x64
MinVersion=10.0
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
CloseApplications=yes
RestartApplications=no
UsePreviousTasks=no
UninstallDisplayIcon={app}\{#MyAppExeName}
SetupIconFile={#StageDir}\pokopop.ico

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "Create a desktop shortcut"; GroupDescription: "{cm:AdditionalIcons}"; Flags: unchecked
Name: "startup"; Description: "Launch PokoPop when Windows starts"; Flags: unchecked; Check: not StartupEnabled

[Files]
Source: "{#StageDir}\*"; DestDir: "{app}"; Flags: recursesubdirs ignoreversion

[Icons]
Name: "{userprograms}\PokoPop"; Filename: "{app}\{#MyAppExeName}"
Name: "{autodesktop}\PokoPop"; Filename: "{app}\{#MyAppExeName}"; Tasks: desktopicon

[Registry]
Root: HKCU; Subkey: "{#RunKey}"; ValueType: string; ValueName: "PokoPop"; ValueData: """{app}\{#MyAppExeName}"""; Tasks: startup

[Run]
Filename: "{app}\{#MyAppExeName}"; Description: "Launch PokoPop"; Flags: nowait postinstall skipifsilent

[Code]
function StartupEnabled: Boolean;
begin
  Result := RegValueExists(HKCU, '{#RunKey}', 'PokoPop');
end;

// A normal AppMutex check would prompt before we could notify the tray.
// Never kill unrelated node.exe processes. Wait for the tray to release its mutex.
function OpenExitEvent(Access, InheritHandle: LongWord; Name: String): THandle;
  external 'OpenEventW@kernel32.dll stdcall';
function SignalExitEvent(EventHandle: THandle): LongWord;
  external 'SetEvent@kernel32.dll stdcall';
function CloseExitEvent(EventHandle: THandle): LongWord;
  external 'CloseHandle@kernel32.dll stdcall';

function StopTray: Boolean;
var
  EventHandle: THandle;
  Attempts: Integer;
  Sent: Boolean;
begin
  Result := True;
  Sent := False;
  for Attempts := 1 to 100 do begin
    if not CheckForMutexes('Local\PokoPopWindowsApp') then Exit;
    if not Sent then begin
      EventHandle := OpenExitEvent(2, 0, 'Local\PokoPopWindowsApp_Exit');
      if EventHandle <> 0 then begin
        Sent := SignalExitEvent(EventHandle) <> 0;
        CloseExitEvent(EventHandle);
      end;
    end;
    Sleep(100);
  end;
  Result := not CheckForMutexes('Local\PokoPopWindowsApp');
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
begin
  Result := '';
  if not StopTray then
    Result := 'Please exit PokoPop from the system tray and try again.';
end;

function InitializeUninstall: Boolean;
begin
  Result := StopTray;
  if not Result then
    SuppressibleMsgBox('Please exit PokoPop from the system tray and try again.', mbError, MB_OK, IDOK);
end;

// The tray can enable startup after installation. Remove only our own path.
procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  Command: String;
begin
  if CurUninstallStep = usUninstall then
    if RegQueryStringValue(HKCU, '{#RunKey}', 'PokoPop', Command) then
      if CompareText(Command, ExpandConstant('"{app}\{#MyAppExeName}"')) = 0 then
        RegDeleteValue(HKCU, '{#RunKey}', 'PokoPop');
end;
