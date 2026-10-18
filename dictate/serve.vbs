' start the dictate server without a console window
Dim fso, shell, dir, node, cmd
Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
dir = fso.GetParentFolderName(WScript.ScriptFullName)

node = "C:\Program Files\nodejs\node.exe"
If Not fso.FileExists(node) Then
  node = shell.ExpandEnvironmentStrings("%LOCALAPPDATA%") & "\Programs\nodejs\node.exe"
End If
If Not fso.FileExists(node) Then node = "node"

cmd = """" & node & """ """ & dir & "\server.mjs"""
shell.CurrentDirectory = dir
shell.Run cmd, 0, False
