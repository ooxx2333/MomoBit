' 以无窗口方式启动 MomoBit 桥接（不弹黑窗口）。
' 用法：wscript bridge_service.vbs
' 由计划任务「MomoBit Bridge」在登录时调用，所以桥接不再挂在会话的后台任务里。
Dim sh, fso, py, script, workdir
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

workdir = fso.GetParentFolderName(WScript.ScriptFullName)
py = "C:\Python314\pythonw.exe"
script = workdir & "\bridge.py"

If Not fso.FileExists(py) Then
    py = "C:\Python314\python.exe"
End If

sh.CurrentDirectory = workdir
sh.Run """" & py & """ """ & script & """", 0, False
