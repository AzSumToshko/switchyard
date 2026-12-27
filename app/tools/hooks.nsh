!include LogicLib.nsh
!include FileFunc.nsh
!include WordFunc.nsh

; The daemon runs on after the app closes, and Windows will not replace a running executable.
;
; On install or update only the background service is stopped (with the agents it started).
; The same executable also runs as the tools server inside open editor sessions; stopping those
; would take Switchyard's tools away from sessions that are in the middle of work. Windows does
; allow a running executable to be renamed, so the old file is moved aside and those sessions
; carry on with it until they end. Moved-aside files from earlier updates are removed once free.
!macro SWITCHYARD_STOP_DAEMON
  ; Windows' programs by their full path, as everywhere in these hooks: a bare name is looked for in
  ; the setup's own folder (often Downloads) and on PATH first.
  nsExec::Exec `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "Get-CimInstance Win32_Process -Filter \"Name='switchyardd.exe'\" | Where-Object { $$_.CommandLine -match '\sdaemon\s*$$' } | ForEach-Object { & '$SYSDIR\taskkill.exe' /F /T /PID $$_.ProcessId }"`
  Pop $0
  Sleep 800
  Delete "$INSTDIR\switchyardd.old-*.exe"
  IfFileExists "$INSTDIR\switchyardd.exe" 0 +3
    System::Call 'kernel32::GetTickCount()i.r0'
    Rename "$INSTDIR\switchyardd.exe" "$INSTDIR\switchyardd.old-$0.exe"
!macroend

!macro NSIS_HOOK_PREINSTALL
  !insertmacro SWITCHYARD_STOP_DAEMON
!macroend

; A manual upgrade (running a new setup over an installed copy) runs the installed version's
; uninstaller first when "uninstall before installing" is chosen, which is the setup's first
; choice. Up to 0.19.0 that uninstaller took Switchyard out of the agent programs' settings and
; removed the entry that starts it with Windows, as a real uninstall does. So before any page is
; shown, the installed copy is asked what it has set up, and the answers are kept in the setup's
; own temporary folder; once the new version is in place it sets up exactly that again (see
; src/reinstate.ts). The updater (/UPDATE) never runs the old uninstaller, so it needs none of this.
Var SwitchyardRunBefore
!define MUI_CUSTOMFUNCTION_GUIINIT SwitchyardBefore
Function SwitchyardBefore
  StrCpy $SwitchyardRunBefore ""
  ${GetOptions} $CMDLINE "/UPDATE" $0
  ${If} ${Errors}
  ${AndIf} ${FileExists} "$INSTDIR\switchyardd.exe"
    InitPluginsDir
    ReadRegStr $SwitchyardRunBefore HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "Switchyard"
    ; Through cmd.exe only to write the answer to a file; the paths are the setup's own.
    nsExec::Exec `"$SYSDIR\cmd.exe" /d /s /c ""$INSTDIR\switchyardd.exe" coord status --json > "$PLUGINSDIR\coord-before.json""`
    Pop $0
    nsExec::Exec `"$SYSDIR\cmd.exe" /d /s /c ""$INSTDIR\switchyardd.exe" tools status --json > "$PLUGINSDIR\tools-before.json""`
    Pop $0
  ${EndIf}
FunctionEnd

!macro NSIS_HOOK_POSTINSTALL
  ${If} ${FileExists} "$PLUGINSDIR\coord-before.json"
    nsExec::Exec '"$INSTDIR\switchyardd.exe" coord restore "$PLUGINSDIR\coord-before.json"'
    Pop $0
  ${EndIf}
  ${If} ${FileExists} "$PLUGINSDIR\tools-before.json"
    nsExec::Exec '"$INSTDIR\switchyardd.exe" tools restore "$PLUGINSDIR\tools-before.json"'
    Pop $0
  ${EndIf}
  ; Started with Windows before: again, and from where the app is now. The old uninstaller may
  ; have taken the entry away (up to 0.19.0), or left it naming the folder the app was in before,
  ; whose files it then removed: with the app installed into another folder, "Start with Windows"
  ; showed on and started nothing. The entry the app writes is "<folder>\Switchyard.exe" --silent.
  ReadRegStr $0 HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "Switchyard"
  ${If} $0 == ""
    ${If} $SwitchyardRunBefore != ""
      WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "Switchyard" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\" --silent"
    ${EndIf}
  ${ElseIf} $0 != "$\"$INSTDIR\${MAINBINARYNAME}.exe$\" --silent"
    ; Only an entry that names the app's own program is moved; one the user pointed elsewhere stays.
    ClearErrors
    ${WordFind} "$0" "\${MAINBINARYNAME}.exe" "E+1{" $R9
    ${IfNot} ${Errors}
      WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "Switchyard" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\" --silent"
    ${EndIf}
  ${EndIf}
!macroend

; Whether this uninstaller is a real uninstall or the first half of a reinstall. A new setup runs
; the installed uninstaller in place (it passes `_?=` with the installation folder; the template's
; pages\reinstall.nsh), so the uninstaller runs from that folder. Windows' own uninstall copies the
; uninstaller to the temporary folder and runs the copy, so it never runs from there. The updater
; passes /UPDATE, though it does not run the uninstaller today. Sets $1 to 1 for a reinstall.
!macro SWITCHYARD_REINSTALLING
  StrCpy $1 0
  ${If} $UpdateMode = 1
  ${OrIf} $EXEDIR == $INSTDIR
    StrCpy $1 1
  ${EndIf}
!macroend

; Uninstalling removes the program, so everything that runs from it has to stop. A reinstall stops
; only the background service, as an install does: the new version replaces the files right after.
;
; Before its files go, Switchyard takes itself out of the agent programs' own settings: its hooks
; (Claude Code, Codex, Cursor) and its tools server (those and Zed). Left in, they would name a
; program that no longer exists, and every session would report it failing. Each command edits
; only Switchyard's own entries and keeps a copy of the file as it was. A failure (a settings file
; that cannot be read, say) is ignored: it must not stop the uninstall. A reinstall leaves them
; alone: the new version is installed in the same place and keeps them.
!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro SWITCHYARD_REINSTALLING
  ${If} $1 = 1
    !insertmacro SWITCHYARD_STOP_DAEMON
  ${Else}
    nsExec::Exec '"$SYSDIR\taskkill.exe" /F /T /IM switchyardd.exe'
    Pop $0
    Sleep 800
    ${If} ${FileExists} "$INSTDIR\switchyardd.exe"
      nsExec::Exec '"$INSTDIR\switchyardd.exe" coord remove'
      Pop $0
      nsExec::Exec '"$INSTDIR\switchyardd.exe" tools remove'
      Pop $0
    ${EndIf}
    Delete "$INSTDIR\switchyardd.old-*.exe"
  ${EndIf}
!macroend

; The entry that starts the app with Windows would otherwise point at a file that is gone, and the
; name Windows shows the app's notifications under (written by the app, app/src/main.rs) would stay.
; A reinstall keeps both. The data folder (~\.switchyard) is left alone: it holds the user's tasks
; and settings.
!macro NSIS_HOOK_POSTUNINSTALL
  !insertmacro SWITCHYARD_REINSTALLING
  ${If} $1 <> 1
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "Switchyard"
    DeleteRegKey HKCU "Software\Classes\AppUserModelId\dev.switchyard.app"
  ${EndIf}
!macroend
