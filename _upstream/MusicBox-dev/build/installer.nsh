; MusicBox 自定义 NSIS 片段（electron-builder 通过 nsis.include 加载）
;
; 做三件事：
;   1. 校验「选择安装位置」页给出的目录是否可写，不可写就回退默认位置（不让安装半路失败）
;   2. 安装时把自签代码签名证书导入【当前用户】的「受信任的发布者」（TrustedPublisher）
;   3. 安装时把分析环境装好（离线，自带 Python + wheel），用图形进度窗显示进度
;
; 为什么不导入「受信任的根」（Root）：
;   2026-12-04 实测——无论 `certutil -addstore Root` 还是 PowerShell 的
;   `Import-Certificate -CertStoreLocation Cert:\CurrentUser\Root`，
;   Windows 都会弹「你即将从…安装证书…你想安装此证书吗？」系统确认框。
;   一键静默安装（/S）会被这个框卡住，因此安装器只做不弹框的 TrustedPublisher。
;
; 后果（已知且接受）：只信任发布者时 Get-AuthenticodeSignature 仍可能返回
;   "certificate chain terminates in a root which is not trusted"，
;   双击 setup.exe 时仍会显示「未知发布者」。想消除只能换正式 CA（OV/EV），
;   或在目标机手动信任根证书（随包 trust-cert.bat）。

!include LogicLib.nsh

!define MBCERT_THUMBPRINT "7862487C79F646A5004413D76F64F45A0735557B"
!define MBCERT_FILE "MusicBox-Local-Build.cer"

; 卸载/升级前把用户数据与分析运行时暂存到**与安装目录同卷**的位置。
;
; 为什么不能用 $LOCALAPPDATA：NSIS 的 Rename 底层是 MoveFile，跨卷会直接失败。
; 用户把程序装到 E:\HARMONIC 时，暂存在 C:\Users\...\AppData\Local 就是跨卷，
; 升级会报「无法暂存用户数据」并中止（这不是"程序占用"）。
; 做法：优先用安装目录的父目录（同卷、瞬时 Rename），父目录不可写再退回 LOCALAPPDATA。
!define MB_PRESERVE_NAME "HARMONIC-preserve"

!macro MBResolvePreserve OUTVAR
  StrCpy ${OUTVAR} "$INSTDIR\..\${MB_PRESERVE_NAME}"
  ClearErrors
  CreateDirectory "${OUTVAR}"
  ${If} ${Errors}
    StrCpy ${OUTVAR} "$LOCALAPPDATA\${MB_PRESERVE_NAME}"
    CreateDirectory "${OUTVAR}"
  ${EndIf}
!macroend


; ---------------------------------------------------------------
; 1) 安装位置校验
;    时机：目录页选完 → 本页 PRE（瞬间，不显示页面）→ 安装
;    为什么不用目录页的 Leave 回调：electron-builder 的模板里直接把
;    MUI_PAGE_DIRECTORY 插进去了，没有留回调钩子；而 customPageAfterChangeDir
;    正好插在目录页与安装页之间，PRE 里 Abort 即可「只校验不显示」。
; ---------------------------------------------------------------
!macro customPageAfterChangeDir
  ; 只在「安装器」那一趟编译里插页。electron-builder 会先用 BUILD_UNINSTALLER
  ; 编译一次卸载器，那一趟里安装页被跳过，如果我们还定义这些函数就会变成
  ; 「未引用函数」→ warning 6010 → 被 -WX 当成 error 直接失败（2026-12-04 踩过）。
  !ifndef BUILD_UNINSTALLER
    Page custom mbCheckDirInit mbCheckDirLeave
  !endif
!macroend

!ifndef BUILD_UNINSTALLER

; 这几个变量只被安装期的目录校验用到；放在守卫外面会让卸载器那一趟
; 报 warning 6001（变量声明了却没人用），而 -WX 会把 warning 当 error。
Var mbDefaultDir
Var mbDirOk
Var mbFileHandle

Function mbCheckDirLeave
  ; 永远走不到（PRE 里 Abort 了），保留空实现只为满足 Page custom 的签名
FunctionEnd

Function mbProbeDir
  ; in: $INSTDIR   out: $mbDirOk = "1" 可写 / "0" 不可写
  StrCpy $mbDirOk "0"
  ClearErrors
  CreateDirectory "$INSTDIR"
  FileOpen $mbFileHandle "$INSTDIR\.mb-write-test" w
  ${IfNot} ${Errors}
    FileClose $mbFileHandle
    Delete "$INSTDIR\.mb-write-test"
    StrCpy $mbDirOk "1"
  ${EndIf}
FunctionEnd

Function mbCheckDirInit
  Call mbProbeDir
  ${If} $mbDirOk == "1"
    Abort          ; 可写：跳过本页，直接进安装页
  ${EndIf}

  ; 不可写（典型：有人选了 C:\Program Files，而我们是每用户安装、没有管理员权限）
  MessageBox MB_ICONEXCLAMATION|MB_OK \
    "所选安装位置不可写：$\r$\n$INSTDIR$\r$\n$\r$\n已自动改用默认位置：$\r$\n$mbDefaultDir$\r$\n$\r$\n（分析环境要往安装目录里写 Python 运行时，必须可写）"
  StrCpy $INSTDIR "$mbDefaultDir"
  Call mbProbeDir
  ${If} $mbDirOk != "1"
    MessageBox MB_ICONSTOP|MB_OK "连默认位置也无法写入，安装已取消。$\r$\n请检查磁盘权限后重试。"
    Quit
  ${EndIf}
  Abort
FunctionEnd

!endif ; BUILD_UNINSTALLER

!macro customInit
  ; 目录页之前把安装器算出来的默认目录记下来，作为不可写时的回退目标。
  ; 这里再包一层 !ifndef：$mbDefaultDir 只在安装器那趟声明，避免宏被意外插到
  ; 卸载器上下文时炸成"unknown variable"。
  !ifndef BUILD_UNINSTALLER
    StrCpy $mbDefaultDir "$INSTDIR"

    ; ---- 兼容 ≤0.2.13 的旧安装 ----
    ; electron-builder 的 install section 会在复制新文件之前调用「旧卸载器」
    ; （uninstallOldVersion → 读注册表 UninstallString）。0.2.13 及更早的卸载器
    ; 会把 MusicBoxData 暂存到 $INSTDIR\..\HARMONIC-preserve；如果该目录里有上次
    ; 升级留下的残留，Rename 会失败，旧卸载器就弹「无法暂存用户数据」并中止整个
    ; 升级（2026-12-07 实测：E:\HARMONIC-preserve\MusicBoxData 已存在）。
    ;
    ; 新版已经是覆盖式更新（customRemoveFiles 只删代码、数据原地保留），根本不需要
    ; 旧卸载器。这里先删掉旧版的卸载注册表项，让模板读不到 UninstallString 而跳过它；
    ; 旧程序文件由新安装包同名覆盖，MusicBoxData / runtime 原样保留。
    ;
    ; 注意：只在旧键存在时删，删完新安装会重新写入自己的卸载信息；如果用户中途取消，
    ; 旧版本的卸载记录会丢失，但程序文件仍在（可重新运行本安装包覆盖安装）。
    DeleteRegKey HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\${UNINSTALL_APP_KEY}"
    DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\${UNINSTALL_APP_KEY}"
    !ifdef UNINSTALL_REGISTRY_KEY_2
      DeleteRegKey HKLM "${UNINSTALL_REGISTRY_KEY_2}"
      DeleteRegKey HKCU "${UNINSTALL_REGISTRY_KEY_2}"
    !endif
  !endif
!macroend

; ---------------------------------------------------------------
; 2) + 3) 证书 + 分析环境
; ---------------------------------------------------------------
!macro customInstall
  ; 升级/重装：把上次卸载前暂存的用户数据与分析运行时搬回原位。
  ; 顺序很重要——必须在调用 setup-analysis-runtime.ps1 之前，它才会「复用已有 Python」而不是重新装一遍。
  !insertmacro MBResolvePreserve $R9
  ; 兼容旧版本：旧版暂存目录固定在 LOCALAPPDATA，若那边有数据而新位置没有，优先用旧的
  ${If} ${FileExists} "$LOCALAPPDATA\${MB_PRESERVE_NAME}\MusicBoxData\*.*"
  ${AndIfNot} ${FileExists} "$R9\MusicBoxData\*.*"
    StrCpy $R9 "$LOCALAPPDATA\${MB_PRESERVE_NAME}"
  ${EndIf}

  ${If} ${FileExists} "$R9\MusicBoxData\*.*"
  ${AndIfNot} ${FileExists} "$INSTDIR\MusicBoxData\*.*"
    DetailPrint "MusicBox: restoring user data (MusicBoxData)"
    Rename "$R9\MusicBoxData" "$INSTDIR\MusicBoxData"
  ${EndIf}

  ${If} ${FileExists} "$R9\runtime\*.*"
  ${AndIfNot} ${FileExists} "$INSTDIR\runtime\*.*"
    DetailPrint "MusicBox: restoring analysis runtime (runtime)"
    Rename "$R9\runtime" "$INSTDIR\runtime"
  ${EndIf}
  RMDir "$R9"

  ${If} ${FileExists} "$INSTDIR\resources\${MBCERT_FILE}"
    DetailPrint "MusicBox: trusting code signing certificate (current user, TrustedPublisher)"
    nsExec::ExecToLog 'certutil -user -addstore TrustedPublisher "$INSTDIR\resources\${MBCERT_FILE}"'
    Pop $0
    ${If} $0 != 0
      DetailPrint "MusicBox: certificate import returned $0"
    ${EndIf}
  ${Else}
    DetailPrint "MusicBox: certificate file not found, skipped"
  ${EndIf}

  ; 安装时就把分析环境装好（离线）：解压随包 embeddable Python → pip 引导 → 离线装依赖 → 自检。
  ; 用 nsExec（隐藏控制台）而不是 ExecWait：脚本自己会弹一个图形进度窗（-Gui），
  ; 既有进度条也不闪黑窗口；静默安装（/S）不加 -Gui，只写日志与 install-env-report.txt。
  ${If} ${FileExists} "$INSTDIR\resources\setup-analysis-runtime.ps1"
    DetailPrint "MusicBox: installing analysis environment (offline, may take several minutes)"
    ${If} ${Silent}
      nsExec::ExecToLog '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "$INSTDIR\resources\setup-analysis-runtime.ps1" -AppRoot "$INSTDIR" -Silent'
      Pop $0
    ${Else}
      nsExec::ExecToLog '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "$INSTDIR\resources\setup-analysis-runtime.ps1" -AppRoot "$INSTDIR" -Gui'
      Pop $0
    ${EndIf}
    ${If} $0 != 0
      DetailPrint "MusicBox: analysis environment setup returned $0 (see install-env-report.txt)"
    ${EndIf}
  ${Else}
    DetailPrint "MusicBox: setup-analysis-runtime.ps1 not found, analysis environment skipped"
  ${EndIf}
!macroend

; 覆盖式更新：不删整目录，只清代码与随包资源，用户数据与 Python 环境原地保留。
;
; 为什么不用默认的 `RMDir /r $INSTDIR`：
; 用户数据就在 $INSTDIR\MusicBoxData（曲库缓存/标签/模型），整目录删除意味着每次升级都要
; 先把它 rename 出去、装完再 rename 回来。那条链路长且脆弱（跨卷失败、被占用、失败后卡死），
; 今天已经踩过两次。改成"只删代码、原地覆盖"之后，升级不再搬数据，也不可能误删曲库。
;
; 保留：
;   $INSTDIR\MusicBoxData  用户数据（配置/曲库缓存/电台快照/分析产物/模型）
;   $INSTDIR\runtime       随包 Python 环境（约 1.2 GB / 3.8 万文件，setup 脚本会原地复用）
; 删除：
;   代码与 Chromium 运行时文件、resources（asar / 分析代码 / ffmpeg / 证书脚本）、locales
!macro customRemoveFiles
  DetailPrint "MusicBox: overlay update - removing code only (user data preserved)"

  RMDir /r "$INSTDIR\resources"
  RMDir /r "$INSTDIR\locales"

  Delete "$INSTDIR\HARMONIC.exe"
  Delete "$INSTDIR\Uninstall HARMONIC.exe"
  Delete "$INSTDIR\*.dll"
  Delete "$INSTDIR\*.pak"
  Delete "$INSTDIR\*.bin"
  Delete "$INSTDIR\*.dat"
  Delete "$INSTDIR\*.json"
  Delete "$INSTDIR\*.ico"

  ; 显式清单而不是通配 *.txt / *.html：$INSTDIR\portable.txt 是指向自定义数据根的标记文件，
  ; 删掉它会让升级后的应用跑到另一个数据目录（看起来就像"曲库丢了"）。必须保留。
  Delete "$INSTDIR\LICENSE.electron.txt"
  Delete "$INSTDIR\LICENSES.chromium.html"
  Delete "$INSTDIR\install-env-report.txt"

  ; 只删空目录；MusicBoxData / runtime 还在，所以 $INSTDIR 本身不会被删掉
  RMDir "$INSTDIR"
!macroend

!macro customUnInstall
  ; 覆盖式更新下不再暂存/搬移数据：customRemoveFiles 已经只清代码，
  ; MusicBoxData 会原地保留（卸载同理——宁可留数据，也不冒误删曲库的险）。
  DetailPrint "MusicBox: user data (MusicBoxData) is kept in $INSTDIR"

  DetailPrint "MusicBox: removing code signing certificate from current user store"
  nsExec::ExecToLog 'certutil -user -delstore TrustedPublisher ${MBCERT_THUMBPRINT}'
  Pop $0
  nsExec::ExecToLog 'certutil -user -delstore Root ${MBCERT_THUMBPRINT}'
  Pop $0
!macroend
