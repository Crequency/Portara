; Portara Desktop — Windows installer (Inno Setup 6)
; Build with: ISCC /DAppVersion=0.6.13 ..\installer\Portara.iss
#ifndef AppVersion
  #define AppVersion "0.6.13"
#endif

#define AppName "Portara"
#define AppPublisher "Crequency Open Source Organization"
#define AppExe "Portara.exe"
#define AppId "FA793467-A72B-443D-93D6-D452560DCF14"

[Setup]
AppId={#AppId}
AppName={#AppName}
AppVersion={#AppVersion}
AppVerName={#AppName} {#AppVersion}
AppPublisher={#AppPublisher}
AppPublisherURL=https://github.com/Crequency/Portara
AppSupportURL=https://github.com/Crequency/Portara/issues
AppUpdatesURL=https://github.com/Crequency/Portara/releases
DefaultDirName={localappdata}\Programs\Portara
DefaultGroupName=Portara
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
OutputDir=..\dist\windows
OutputBaseFilename=Portara-Setup-{#AppVersion}-x64
SetupIconFile=..\src-tauri\icons\icon.ico
UninstallDisplayIcon={app}\{#AppExe}
UninstallDisplayName=Portara
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
CloseApplications=no
RestartApplications=no
MinVersion=10.0.19045
; 本阶段不做代码签名（SignTool 留空）。以后加签名只需要在这里配置 SignTool 并签 exe/安装包。

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "Create a desktop shortcut"; GroupDescription: "Additional icons:"; Flags: unchecked

[Files]
Source: "..\dist\install-stage\{#AppExe}"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\dist\install-stage\LICENSE.txt"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\dist\install-stage\gateway\*"; DestDir: "{app}\gateway"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "..\dist\install-stage\dependencies\MicrosoftEdgeWebview2Setup.exe"; DestDir: "{tmp}"; Flags: deleteafterinstall dontcopy skipifsourcedoesntexist

[Icons]
Name: "{group}\Portara"; Filename: "{app}\{#AppExe}"
Name: "{group}\Uninstall Portara"; Filename: "{uninstallexe}"
Name: "{autodesktop}\Portara"; Filename: "{app}\{#AppExe}"; Tasks: desktopicon

[Run]
Filename: "{app}\{#AppExe}"; Description: "Launch Portara"; Flags: nowait postinstall skipifsilent

[UninstallDelete]
; 用户数据（%LOCALAPPDATA%\Portara）默认不删除。

[Code]
function IsWebView2Installed(): Boolean;
var
  pv: String;
begin
  Result := False;
  if RegQueryStringValue(HKCU, 'Software\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}', 'pv', pv) and (pv <> '0.0.0.0') then Result := True;
  if not Result and RegQueryStringValue(HKLM, 'SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}', 'pv', pv) and (pv <> '0.0.0.0') then Result := True;
  if not Result and RegQueryStringValue(HKLM, 'SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}', 'pv', pv) and (pv <> '0.0.0.0') then Result := True;
end;

function IsAppRunning(): Boolean;
var
  code: Integer;
  tmp: String;
  lines: TArrayOfString;
begin
  Result := False;
  tmp := ExpandConstant('{tmp}\portara-running.txt');
  Exec('cmd.exe', '/c tasklist /FI "IMAGENAME eq Portara.exe" /FO CSV /NH > "' + tmp + '"', '', SW_HIDE, ewWaitUntilTerminated, code);
  if (code = 0) and LoadStringsFromFile(tmp, lines) and (GetArrayLength(lines) > 0) then
    Result := Pos('Portara.exe', lines[0]) > 0;
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  resultCode: Integer;
  tmpFile: String;
begin
  Result := '';

  // 升级/重装：先请正在运行的旧版本优雅退出，避免覆盖运行中的 exe 与 gateway。
  if IsAppRunning() then
  begin
    Exec(ExpandConstant('{app}\Portara.exe'), '--shutdown', '', SW_HIDE, ewNoWait, resultCode);
    Sleep(6000);
    if IsAppRunning() then
    begin
      Result := 'Portara is still running. Please quit it from the system tray and run this installer again.';
      Exit;
    end;
  end;

  // WebView2 Runtime 是 Tauri 在 Windows 上的运行依赖；缺失时用 Evergreen Bootstrapper 安装。
  if not IsWebView2Installed() then
  begin
    tmpFile := ExpandConstant('{tmp}\MicrosoftEdgeWebview2Setup.exe');
    ExtractTemporaryFile('MicrosoftEdgeWebview2Setup.exe');
    if FileExists(tmpFile) then
    begin
      if not Exec(tmpFile, '/silent /install', '', SW_HIDE, ewWaitUntilTerminated, resultCode) or (resultCode <> 0) then
        Result := 'Microsoft Edge WebView2 Runtime could not be installed automatically. Please install it and run this installer again.';
    end
    else
      Result := 'Microsoft Edge WebView2 Runtime is missing. Please install it and run this installer again.';
  end;
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  resultCode: Integer;
begin
  if CurUninstallStep = usUninstall then
  begin
    if IsAppRunning() then
    begin
      Exec(ExpandConstant('{app}\Portara.exe'), '--shutdown', '', SW_HIDE, ewNoWait, resultCode);
      Sleep(5000);
    end;
  end;
end;
