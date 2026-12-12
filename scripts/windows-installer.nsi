Unicode true
!include "MUI2.nsh"

Name "PineLauncher"
OutFile "${SETUP_EXE}"
InstallDir "$LOCALAPPDATA\Programs\PineLauncher"
RequestExecutionLevel user
SetCompressor /SOLID zlib
VIProductVersion "1.0.1.0"
VIAddVersionKey "ProductName" "PineLauncher"
VIAddVersionKey "FileDescription" "PineLauncher Setup"
VIAddVersionKey "FileVersion" "1.0.1"
VIAddVersionKey "LegalCopyright" "PineLauncher"

!define MUI_ICON "${APP_ICON}"
!define MUI_UNICON "${APP_ICON}"
!define MUI_FINISHPAGE_RUN "$INSTDIR\PineLauncher.exe"
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"

Section "PineLauncher"
  SetShellVarContext current
  SetOutPath "$INSTDIR"
  File /r /x "sources.json" "${APP_DIR}\*"
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  StrCmp $INSTDIR "$LOCALAPPDATA\Programs\PineLauncher" 0 complete
  CreateShortcut "$SMPROGRAMS\PineLauncher.lnk" "$INSTDIR\PineLauncher.exe"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\PineLauncher" "DisplayName" "PineLauncher"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\PineLauncher" "DisplayVersion" "1.0.1"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\PineLauncher" "DisplayIcon" "$INSTDIR\PineLauncher.exe"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\PineLauncher" "UninstallString" '"$INSTDIR\Uninstall.exe"'
complete:
SectionEnd

Section "Uninstall"
  SetShellVarContext current
  !include "${REMOVE_MANIFEST}"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
  StrCmp $INSTDIR "$LOCALAPPDATA\Programs\PineLauncher" 0 complete
  Delete "$SMPROGRAMS\PineLauncher.lnk"
  DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\PineLauncher"
complete:
SectionEnd
