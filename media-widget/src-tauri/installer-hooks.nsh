; Casilla "Start with Windows" en la ultima pantalla del instalador.
; Usa la misma entrada del registro que tauri-plugin-autostart, asi coincide con
; Options > Start with Windows. (Archivo en ASCII a proposito: lo lee makensis.)

!define AUTOSTART_RUN_KEY "Software\Microsoft\Windows\CurrentVersion\Run"
!define AUTOSTART_APPROVED_KEY "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run"

; Las funciones van dentro de este macro porque PRODUCTNAME y MAINBINARYNAME se
; definen despues de incluir este archivo.
!macro NSIS_HOOK_PREFINISHPAGE
  Var AutostartState    ; 1 si debe iniciar con Windows
  Var AutostartCheckbox

  !define MUI_CUSTOMFUNCTION_GUIINIT AutostartReadState
  !define MUI_PAGE_CUSTOMFUNCTION_SHOW AutostartFinishShow
  !define MUI_PAGE_CUSTOMFUNCTION_LEAVE AutostartFinishLeave

  ; Se lee al abrir: reinstalar puede ejecutar antes el desinstalador anterior,
  ; que borra la entrada.
  Function AutostartReadState
    Push $0
    Push $1
    Push $2
    Push $3
    StrCpy $AutostartState 0
    ReadRegStr $0 HKCU "${AUTOSTART_RUN_KEY}" "${PRODUCTNAME}"
    ${If} $0 != ""
      StrCpy $AutostartState 1
      ; El Administrador de tareas la desactiva con un valor binario de 12 bytes
      ; cuyos ultimos 8 no son cero (0x80000001 = HKCU, 8 = RRF_RT_REG_BINARY).
      System::Call '*(i 0, i 0, i 0) p .r1'
      System::Call 'advapi32::RegGetValueW(p 0x80000001, w "${AUTOSTART_APPROVED_KEY}", w "${PRODUCTNAME}", i 8, p 0, p r1, *i 12) i .r0'
      ${If} $0 = 0
        System::Call '*$1(i, i .r2, i .r3)'
        ${If} $2 <> 0
        ${OrIf} $3 <> 0
          StrCpy $AutostartState 0
        ${EndIf}
      ${EndIf}
      System::Free $1
    ${EndIf}
    Pop $3
    Pop $2
    Pop $1
    Pop $0
  FunctionEnd

  ; Debajo de las casillas de abrir la app (90u) y crear el acceso directo (110u).
  Function AutostartFinishShow
    ${NSD_CreateCheckbox} 120u 130u 195u 10u "Start with Windows"
    Pop $AutostartCheckbox
    SetCtlColors $AutostartCheckbox "${MUI_TEXTCOLOR}" "${MUI_BGCOLOR}"
    ${If} $AutostartState = 1
      ${NSD_Check} $AutostartCheckbox
    ${EndIf}
  FunctionEnd

  Function AutostartFinishLeave
    ${NSD_GetState} $AutostartCheckbox $AutostartState
    ${If} $AutostartState = ${BST_CHECKED}
      WriteRegStr HKCU "${AUTOSTART_RUN_KEY}" "${PRODUCTNAME}" '"$INSTDIR\${MAINBINARYNAME}.exe"'
    ${Else}
      DeleteRegValue HKCU "${AUTOSTART_RUN_KEY}" "${PRODUCTNAME}"
    ${EndIf}
    ; Sin este valor, Windows considera activa la entrada de inicio.
    DeleteRegValue HKCU "${AUTOSTART_APPROVED_KEY}" "${PRODUCTNAME}"
  FunctionEnd
!macroend

; Restaura la entrada si ya estaba activa, por si se cierra el instalador antes de
; la ultima pantalla. En modo silencioso no se lee el estado y no se toca nada.
!macro NSIS_HOOK_POSTINSTALL
  ${If} $AutostartState = 1
    WriteRegStr HKCU "${AUTOSTART_RUN_KEY}" "${PRODUCTNAME}" '"$INSTDIR\${MAINBINARYNAME}.exe"'
  ${EndIf}
!macroend

; Tauri ya borra la entrada de Run al desinstalar; falta la del Administrador de tareas.
!macro NSIS_HOOK_POSTUNINSTALL
  ${If} $UpdateMode <> 1
    DeleteRegValue HKCU "${AUTOSTART_APPROVED_KEY}" "${PRODUCTNAME}"
  ${EndIf}
!macroend
