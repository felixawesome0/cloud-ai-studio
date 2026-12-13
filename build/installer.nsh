; Cloud AI Studio installer additions (electron-builder includes build\installer.nsh automatically).
;
; Adds a page after "choose install location": the folder for chats and every file the app works with.
; The choice is saved in HKCU\Software\Colab Connect -> DataDir (the registry key keeps its original name so
; existing installs keep their folder); DataDirNew = 1 tells the app to adopt it on first start. It can be
; changed later in the app (Settings > General > Data folder).
; (Recreated on 2026-12-05 after the project folder was deleted; same registry contract as before.)

!include nsDialogs.nsh
!include LogicLib.nsh

!ifndef BUILD_UNINSTALLER
Var ccDataDir
Var ccDataInput

!macro customPageAfterChangeDir
  Page custom ccDataDirPageCreate ccDataDirPageLeave
!macroend

Function ccDataDirPageCreate
  ; keep an earlier choice; otherwise Documents\Colab Connect (where the app has always kept its data)
  ReadRegStr $ccDataDir HKCU "Software\Colab Connect" "DataDir"
  ${If} $ccDataDir == ""
    StrCpy $ccDataDir "$DOCUMENTS\Colab Connect"
  ${EndIf}

  nsDialogs::Create 1018
  Pop $0
  ${If} $0 == error
    Abort
  ${EndIf}

  ${NSD_CreateLabel} 0 0 100% 40u "Cloud AI Studio saves your chat history and every file it works with (chat workspaces and uploads, notes, projects and apps, designs, pictures, videos, documents) in this folder. You can pick a folder on any drive, and change it later in the app (Settings > General > Data folder)."
  Pop $0
  ${NSD_CreateText} 0 46u 78% 12u "$ccDataDir"
  Pop $ccDataInput
  ${NSD_CreateBrowseButton} 80% 45u 20% 14u "Browse..."
  Pop $0
  ${NSD_OnClick} $0 ccDataDirBrowse

  nsDialogs::Show
FunctionEnd

Function ccDataDirBrowse
  ${NSD_GetText} $ccDataInput $0
  nsDialogs::SelectFolderDialog "Folder for your Cloud AI Studio chats and files" "$0"
  Pop $0
  ${If} $0 != error
    ${NSD_SetText} $ccDataInput "$0"
  ${EndIf}
FunctionEnd

Function ccDataDirPageLeave
  ${NSD_GetText} $ccDataInput $ccDataDir
  ${If} $ccDataDir == ""
    StrCpy $ccDataDir "$DOCUMENTS\Colab Connect"
  ${EndIf}
  ; a whole drive (D:\) gets a "Colab Connect" folder on it
  StrLen $1 $ccDataDir
  ${If} $1 <= 3
    StrCpy $2 $ccDataDir 2
    StrCpy $ccDataDir "$2\Colab Connect"
  ${EndIf}
  CreateDirectory "$ccDataDir"
  WriteRegStr HKCU "Software\Colab Connect" "DataDir" "$ccDataDir"
  WriteRegStr HKCU "Software\Colab Connect" "DataDirNew" "1"
FunctionEnd
!endif ; BUILD_UNINSTALLER (the uninstaller has no data-folder page)
