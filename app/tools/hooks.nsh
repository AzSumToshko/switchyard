; The daemon runs on after the app closes, and Windows will not replace a running executable.
;
; On install or update only the background service is stopped (with the agents it started).
; The same executable also runs as the tools server inside open editor sessions; stopping those
; would take Switchyard's tools away from sessions that are in the middle of work. Windows does
; allow a running executable to be renamed, so the old file is moved aside and those sessions
; carry on with it until they end. Moved-aside files from earlier updates are removed once free.
!macro NSIS_HOOK_PREINSTALL
  nsExec::Exec `powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "Get-CimInstance Win32_Process -Filter \"Name='switchyardd.exe'\" | Where-Object { $$_.CommandLine -match '\sdaemon\s*$$' } | ForEach-Object { taskkill /F /T /PID $$_.ProcessId }"`
  Sleep 800
  Delete "$INSTDIR\switchyardd.old-*.exe"
  IfFileExists "$INSTDIR\switchyardd.exe" 0 +3
    System::Call 'kernel32::GetTickCount()i.r0'
    Rename "$INSTDIR\switchyardd.exe" "$INSTDIR\switchyardd.old-$0.exe"
!macroend

; Uninstalling removes the program, so everything that runs from it has to stop.
!macro NSIS_HOOK_PREUNINSTALL
  nsExec::Exec 'taskkill /F /T /IM switchyardd.exe'
  Sleep 800
  Delete "$INSTDIR\switchyardd.old-*.exe"
!macroend

; The entry that starts the app with Windows would otherwise point at a file that is gone.
; The data folder (~\.switchyard) is left alone: it holds the user's tasks and settings.
!macro NSIS_HOOK_POSTUNINSTALL
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "Switchyard"
!macroend
