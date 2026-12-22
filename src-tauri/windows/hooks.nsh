!include "LogicLib.nsh"

!define FIXPLOR_INDEX_UPGRADE_CODE "{9CFFC007-2507-4EFC-8B01-D88DC2050FCD}"

!macro NSIS_HOOK_POSTINSTALL
  ; Install or upgrade the per-machine NTFS index service MSI.
  ; On app updates ($UpdateMode == 1), only upgrade if the service is already installed
  ; so users who declined UAC are not prompted again on every update.
  ; Failures (including UAC cancellation) are ignored so Fixplor continues to work
  ; with the standard directory index fallback.
  IfFileExists "$INSTDIR\windows-service\fixplor-ntfs-index.msi" 0 _fx_idx_post_done
    ${If} $UpdateMode == 1
      StrCpy $1 ""
      System::Call 'msi::MsiEnumRelatedProductsW(w "${FIXPLOR_INDEX_UPGRADE_CODE}", i 0, i 0, w .r1) i .r0'
      ${If} $0 == 0
        ExecWait '"$SYSDIR\msiexec.exe" /i "$INSTDIR\windows-service\fixplor-ntfs-index.msi" /passive /norestart' $0
      ${EndIf}
    ${Else}
      ExecWait '"$SYSDIR\msiexec.exe" /i "$INSTDIR\windows-service\fixplor-ntfs-index.msi" /passive /norestart' $0
    ${EndIf}
  _fx_idx_post_done:
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  ; Uninstall the NTFS index service MSI only on a real uninstall, not during an app update.
  ${If} $UpdateMode != 1
    StrCpy $2 0
    StrCpy $3 ""
    ${DoWhile} $2 < 8
      StrCpy $1 ""
      System::Call 'msi::MsiEnumRelatedProductsW(w "${FIXPLOR_INDEX_UPGRADE_CODE}", i 0, i 0, w .r1) i .r0'
      ${If} $0 != 0
        ${Break}
      ${EndIf}
      ${If} $1 == ""
        ${Break}
      ${EndIf}
      ${If} $1 == $3
        ${Break}
      ${EndIf}
      StrCpy $3 $1
      ExecWait '"$SYSDIR\msiexec.exe" /x "$1" /passive /norestart' $0
      IntOp $2 $2 + 1
    ${Loop}
  ${EndIf}
!macroend
