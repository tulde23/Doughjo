; Doughjo's NSIS installer hooks (bundle.windows.nsis.installerHooks in tauri.conf.json).
; Puts the install folder on the user PATH, so Keylo can find `doughjo` by name: a secret
; limited with `keylo set NAME --allow-command doughjo` is only handed to a program found on
; PATH. Taken off again on uninstall. Same approach as Keylo's installer: the folder reaches
; PowerShell in an environment variable (a quote in the path can't break the command), and
; SetEnvironmentVariable broadcasts the change. $$ is a literal $ in NSIS.

!macro NSIS_HOOK_POSTINSTALL
  System::Call 'Kernel32::SetEnvironmentVariable(t "DOUGHJO_INSTDIR", t "$INSTDIR")'
  nsExec::ExecToLog `powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "$$d = $$env:DOUGHJO_INSTDIR.TrimEnd('\'); $$p = [Environment]::GetEnvironmentVariable('Path', 'User'); $$e = @(($$p -split ';') | Where-Object { $$_ -and $$_.TrimEnd('\') -ne $$d }); [Environment]::SetEnvironmentVariable('Path', (($$e + $$d) -join ';'), 'User')"`
  Pop $0
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  System::Call 'Kernel32::SetEnvironmentVariable(t "DOUGHJO_INSTDIR", t "$INSTDIR")'
  nsExec::ExecToLog `powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "$$d = $$env:DOUGHJO_INSTDIR.TrimEnd('\'); $$p = [Environment]::GetEnvironmentVariable('Path', 'User'); $$e = @(($$p -split ';') | Where-Object { $$_ -and $$_.TrimEnd('\') -ne $$d }); [Environment]::SetEnvironmentVariable('Path', ($$e -join ';'), 'User')"`
  Pop $0
!macroend
