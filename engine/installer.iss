; מתקין למנוע הדיבור של "חיים למוציאיהם": קובץ אחד, בלי חילוץ ובלי הרשאות מנהל.
; מתקין לתיקיית המשתמש, רושם הפעלה אוטומטית עם המחשב (ברקע), ומפעיל את המנוע בסוף.
#ifndef MyVersion
  #define MyVersion "1.0.0"
#endif

[Setup]
AppId={{6E0C1B57-3C1D-4F8E-9B4A-2C7E5D1A9F30}
AppName=מנוע הדיבור - חיים למוציאיהם
AppVersion={#MyVersion}
AppPublisher=שלום
AppPublisherURL=https://github.com/shalom-shalom/chaim-lemotzeihem
DefaultDirName={localappdata}\ChaimLemotzeihem\engine
DisableDirPage=yes
DisableProgramGroupPage=yes
DisableReadyPage=yes
PrivilegesRequired=lowest
OutputDir=..\dist
OutputBaseFilename=chaim-engine-setup
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
CloseApplications=force
RestartApplications=no
UninstallDisplayName=מנוע הדיבור - חיים למוציאיהם
UninstallDisplayIcon={app}\chaim-engine.exe

[Languages]
Name: "he"; MessagesFile: "compiler:Languages\Hebrew.isl"

[Files]
Source: "..\dist\chaim-engine\*"; DestDir: "{app}"; Flags: recursesubdirs createallsubdirs ignoreversion

[Icons]
Name: "{userprograms}\מנוע הדיבור - חיים למוציאיהם"; Filename: "{app}\chaim-engine.exe"

[Registry]
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Run"; ValueType: string; ValueName: "ChaimLemotzeihemEngine"; ValueData: """{app}\chaim-engine.exe"" --background"; Flags: uninsdeletevalue

[Run]
Filename: "{app}\chaim-engine.exe"; Description: "הפעלת מנוע הדיבור עכשיו"; Flags: nowait postinstall skipifsilent

[UninstallRun]
Filename: "{sys}\taskkill.exe"; Parameters: "/F /IM chaim-engine.exe"; Flags: runhidden; RunOnceId: "StopEngine"

[UninstallDelete]
Type: filesandordirs; Name: "{app}"
