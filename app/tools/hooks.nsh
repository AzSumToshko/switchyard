; The daemon runs on after the app closes, and Windows will not replace or remove a running
; executable. Stop it (and the agents it started) before files are written or deleted.
!macro NSIS_HOOK_PREINSTALL
  nsExec::Exec 'taskkill /F /T /IM switchyardd.exe'
  Sleep 800
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  nsExec::Exec 'taskkill /F /T /IM switchyardd.exe'
  Sleep 800
!macroend

; The entry that starts the app with Windows would otherwise point at a file that is gone.
; The data folder (~\.switchyard) is left alone: it holds the user's tasks and settings.
!macro NSIS_HOOK_POSTUNINSTALL
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "Switchyard"
!macroend
