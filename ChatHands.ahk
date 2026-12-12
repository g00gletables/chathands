; ChatHands — запуск.
;
; ChatHands.ahk                открыть окно
; ChatHands.ahk /check         проверить, всё ли готово к запуску (окно не открывается);
;                              отчёт — в окне сообщения и в файле check.txt в папке данных
; ChatHands.ahk /check /quiet  то же без окна сообщения; код завершения 1 — есть проблемы
; ChatHands.ahk /data:<папка>  хранить данные в этой папке
; ChatHands.ahk /debug         инструменты разработчика и для панели
;
; Данные (настройки, журнал, входы на сайты) лежат в папке data рядом с этим файлом, если она
; есть (переносной режим), иначе в %LOCALAPPDATA%\ChatHands.
; Иконка в трее берётся из файла icon.ico рядом с этим файлом, если он есть.

#Requires AutoHotkey v2.0
#SingleInstance Off
#Include src\app.ahk

ChatHandsMain()

ChatHandsOptions(args) {
    options := {check: false, quiet: false, debug: false, dataDir: ''}
    for arg in args {
        switch StrLower(arg) {
            case '/check':
                options.check := true
            case '/quiet':
                options.quiet := true
            case '/debug':
                options.debug := true
            default:
                if SubStr(StrLower(arg), 1, 6) == '/data:'
                    options.dataDir := Trim(SubStr(arg, 7), '"')
        }
    }
    return options
}

ChatHandsDataDir(appDir, wanted) {
    if wanted != ''
        return HandsPaths.FullPath(wanted)
    if DirExist(appDir '\data')
        return appDir '\data'
    return RTrim(EnvGet('LOCALAPPDATA'), '\') '\ChatHands'
}

; Версия установленного WebView2 Runtime или пустая строка.
ChatHandsRuntimeVersion() {
    id := '{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}'
    for key in ['HKLM\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\' id,
                'HKLM\SOFTWARE\Microsoft\EdgeUpdate\Clients\' id,
                'HKCU\Software\Microsoft\EdgeUpdate\Clients\' id] {
        version := ''
        try version := RegRead(key, 'pv')
        if version != '' && version != '0.0.0.0'
            return version
    }
    return ''
}

; Проверка установки. Возвращает 0, если всё готово, иначе 1.
ChatHandsCheck(appDir, dataDir, quiet) {
    lines := []
    problems := 0
    Note(ok, text) {
        lines.Push((ok ? '[готово]   ' : '[ПРОБЛЕМА] ') text)
        if !ok
            problems += 1
    }

    Note(true, 'AutoHotkey ' A_AhkVersion ' (' (A_PtrSize * 8) ' разрядов)')
    for rel in ['web\panel\index.html', 'web\agent\agent.bundle.js', 'web\sandbox\frame.html',
                'lib\WebView2\' (A_PtrSize * 8) 'bit\WebView2Loader.dll', 'lib\WebView2\WebView2.ahk'] {
        if !FileExist(appDir '\' rel)
            Note(false, 'нет файла ' rel ' — распакуйте архив ChatHands заново')
    }
    if !problems
        Note(true, 'файлы инструмента на месте: ' appDir)

    runtime := ChatHandsRuntimeVersion()
    if runtime == ''
        Note(false, 'Microsoft Edge WebView2 Runtime не найден. Установите «Evergreen Bootstrapper»: https://developer.microsoft.com/microsoft-edge/webview2/')
    else if VerCompare(runtime, HandsApp.MinRuntime) < 0
        Note(false, 'WebView2 Runtime версии ' runtime ' слишком старый (нужна ' HandsApp.MinRuntime ' или новее) — обновите его')
    else
        Note(true, 'WebView2 Runtime ' runtime)

    writable := false
    try {
        DirCreate(dataDir)
        probe := dataDir '\check-' A_TickCount '.tmp'
        FileAppend('x', probe)
        FileDelete(probe)
        writable := true
    }
    Note(writable, writable ? 'папка данных доступна для записи: ' dataDir
                            : 'в папку данных нельзя записать: ' dataDir)

    if A_IsAdmin
        lines.Push('[заметьте] ChatHands запущен с правами администратора: запуск программ по командам ИИ будет отключён')

    report := 'ChatHands ' HandsCore.Version ': проверка установки`n`n'
    for line in lines
        report .= line '`n'
    report .= '`n' (problems ? 'Найдено проблем: ' problems '.' : 'Всё готово к запуску.') '`n'

    if writable {
        try FileDelete(dataDir '\check.txt')
        try FileAppend(report, dataDir '\check.txt', 'UTF-8')
    }
    if !quiet
        MsgBox(report, 'ChatHands — проверка', problems ? 'Icon!' : 'Iconi')
    return problems ? 1 : 0
}

ChatHandsMain() {
    appDir := A_ScriptDir
    options := ChatHandsOptions(A_Args)
    dataDir := ChatHandsDataDir(appDir, options.dataDir)

    if options.check
        ExitApp(ChatHandsCheck(appDir, dataDir, options.quiet))

    ; Один экземпляр на папку данных: второй запуск только показывает уже открытое окно.
    tag := 'ChatHands-' ChatHandsTag(StrLower(dataDir))
    wake := DllCall('RegisterWindowMessageW', 'str', tag, 'uint')
    DllCall('CreateMutexW', 'ptr', 0, 'int', 0, 'str', 'Local\' tag, 'ptr')
    if A_LastError = 183 {
        DllCall('PostMessageW', 'ptr', 0xFFFF, 'uint', wake, 'ptr', 0, 'ptr', 0)
        ExitApp(0)
    }

    app := HandsApp(appDir, dataDir, options.debug)
    OnMessage(wake, (*) => app.Show())
    OnError((err, mode) => app.OnScriptError(err, mode))

    A_IconTip := 'ChatHands'
    if FileExist(appDir '\icon.ico')
        TraySetIcon(appDir '\icon.ico')
    tray := A_TrayMenu
    tray.Delete()
    tray.Add('Показать окно', (*) => app.Show())
    tray.Add('Открыть папку данных', (*) => app.TryLaunch(dataDir))
    tray.Add()
    tray.Add('Выход', (*) => app.Close())
    tray.Default := 'Показать окно'

    if !app.Start()
        ExitApp(1)
}

; Короткая метка папки данных для имён объектов Windows.
ChatHandsTag(text) {
    hash := 2166136261
    Loop Parse, text
        hash := Mod((hash ^ Ord(A_LoopField)) * 16777619, 4294967296)
    return Format('{:08x}', hash)
}
