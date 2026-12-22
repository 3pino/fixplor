; Fixplor のインストーラーは、NTFS 索引サービスを入れも更新もしない（アプリの設定から入れる。管理者の確認も出さない）。
; Fixplor を削除するときのみ、サービスが入っていれば、一緒に削除するかを聞く。

!macro FIXPLOR_FIND_INDEX_SERVICE Out
  ; 製品コードを 1 つ取り出す（無ければ空）。コードは windows/index/fixplor-ntfs-index.wxs の UpgradeCode
  Push $0
  Push $1
  System::Call 'msi::MsiEnumRelatedProductsW(w "{9CFFC007-2507-4EFC-8B01-D88DC2050FCD}", i 0, i 0, w .r1) i .r0'
  ${If} $0 <> 0
    StrCpy $1 ""
  ${EndIf}
  Exch
  Pop $0
  Exch $1
  Pop ${Out}
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  ; 更新・自動の実行（/UPDATE・/P・/S）では残す。インストーラーが前の版を消すために呼んだときも残す
  ; （そのときは、アンインストーラーが一時フォルダへ移らずに、置いてある場所のまま動く）。
  ${If} $UpdateMode <> 1
  ${AndIf} $PassiveMode <> 1
  ${AndIf} $EXEDIR != $INSTDIR
  ${AndIfNot} ${Silent}
    !insertmacro FIXPLOR_FIND_INDEX_SERVICE $R9
    ${If} $R9 != ""
      MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON2 "この PC には「Fixplor NTFS インデックスサービス」もインストールされています。一緒に削除しますか？$\r$\n$\r$\nこのサービスは、この PC の他の利用者の Fixplor も使っていることがあります。他に Fixplor を使う人がいるときは「いいえ」を選んでください。$\r$\n$\r$\n「はい」を選ぶと、管理者の確認が出ます。" /SD IDNO IDNO +2
      ExecWait '"$SYSDIR\msiexec.exe" /x $R9 /passive /norestart'
    ${EndIf}
  ${EndIf}
!macroend
