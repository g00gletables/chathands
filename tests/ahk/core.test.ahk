; Тесты ядра (src\core.ahk): проводной формат, правила путей, рабочая папка, файлы и
; кодировки, корзина, ссылки, запуск программ, хранилище, общий сценарий-договор.
;
;   AutoHotkey64.exe /ErrorStdOut tests\ahk\core.test.ahk
;
; В Windows тесты работают с настоящей корзиной и настоящими точками соединения; под Wine
; корзину заменяет папка, а признак «это ссылка» в части тестов подменяется.
#Requires AutoHotkey v2.0
#Include harness.ahk
#Include ..\..\src\core.ahk

class FakeGlue {
    __New() {
        this.sent := []
        this.confirms := []
        this.asked := []
        this.opened := []
        this.pick := ''
    }

    PostPanel(packed) {
        this.sent.Push(packed)
    }

    PickFolder(start) {
        return this.pick
    }

    ; Ответы на вопросы задаются заранее; без заданного ответа — «Нет».
    Confirm(title, question) {
        this.asked.Push(title '`n' question)
        return this.confirms.Length ? this.confirms.RemoveAt(1) : false
    }

    ShellOpen(target) {
        this.opened.Push(target)
    }

    HostOp(op, fields, reqId) {
        if op == 'test.echo'
            return fields
        return 'unknown'
    }
}

; Папка для тестовых рабочих папок. Временная папка Windows лежит в AppData, а там рабочей
; папки быть не может — тогда берётся папка в профиле пользователя.
TestBase() {
    SplitPath(RTrim(A_AppData, '\'), , &appData)
    if appData != '' && HandsPaths.IsInside(A_Temp, appData)
        return RTrim(EnvGet('USERPROFILE'), '\') '\.chathands-test'
    return RTrim(A_Temp, '\')
}

class Rig {
    __New(tag) {
        this.home := TestBase() '\chathands-test-' tag '-' A_TickCount '-' Random(1000, 9999)
        this.ws := this.home '\ws'
        this.data := this.home '\data'
        DirCreate(this.ws)
        DirCreate(this.data)
        this.glue := FakeGlue()
        this.core := HandsCore(this.data, this.glue)
        this.core.isElevated := 0
        this.trash := this.home '\trash'
        this.UseTrash(this.core)
        this.count := 0
    }

    ; Под Wine вместо корзины Windows — папка-заглушка рядом с рабочей папкой.
    UseTrash(core) {
        global fakeTrash
        if !fakeTrash
            return
        trash := this.trash
        DirCreate(trash)
        core.recycler := (target) => MoveToTrash(target, trash)
    }

    ; Выполняет операцию и возвращает поля ответа: [номер, ok|err, ...].
    Call(op, args*) {
        this.count += 1
        before := this.glue.sent.Length
        this.core.Dispatch(Frames.EncodeList(['r' this.count, op, args*]))
        if this.glue.sent.Length = before
            this.core.DrainJobs(30000)
        if this.glue.sent.Length = before
            return ['r' this.count, 'err', 'no_reply', 'ответ не пришёл']
        return Frames.Decode(this.glue.sent[this.glue.sent.Length])
    }

    ; Код ошибки или ok.
    Code(op, args*) {
        reply := this.Call(op, args*)
        return reply[2] == 'ok' ? 'ok' : reply[3]
    }

    Put(rel, content, encoding := 'UTF-8-RAW') {
        target := this.ws '\' rel
        SplitPath(target, , &parent)
        DirCreate(parent)
        try FileDelete(target)
        FileAppend(content, target, encoding)
    }

    PutBytes(rel, bytes*) {
        target := this.ws '\' rel
        raw := Buffer(bytes.Length)
        for value in bytes
            NumPut('uchar', value, raw, A_Index - 1)
        handle := FileOpen(target, 'w')
        handle.RawWrite(raw, raw.Size)
        handle.Close()
    }

    Bytes(rel) {
        raw := FileRead(this.ws '\' rel, 'RAW')
        out := ''
        Loop raw.Size
            out .= Format('{:02X}', NumGet(raw, A_Index - 1, 'uchar'))
        return out
    }

    Cleanup() {
        try this.core.Shutdown()
        try DirDelete(this.home, true)
    }
}

DecodeField(raw) {
    if raw == '(empty)'
        return ''
    out := ''
    pos := 1
    while found := RegExMatch(raw, '%([0-9A-Fa-f]{2})', &hit, pos) {
        out .= SubStr(raw, pos, found - pos) Chr(Integer('0x' hit[1]))
        pos := found + 3
    }
    return out SubStr(raw, pos)
}

Repeat(piece, times) {
    out := ''
    Loop times
        out .= piece
    return out
}

MoveToTrash(target, trash) {
    SplitPath(target, &name)
    dest := trash '\' A_TickCount '-' Random(1000, 9999) '-' name
    if InStr(FileExist(target), 'D')
        DirMove(target, dest, 'R')
    else
        FileMove(target, dest)
}

CanRecycle() {
    probe := TestBase() '\chathands-recycle-probe-' A_TickCount '.txt'
    DirCreate(TestBase())
    FileAppend('x', probe)
    works := false
    try {
        ; Тем же вызовом, каким пользуется само ядро.
        HandsCore.ShellFileOp(3, probe, HandsCore.RecycleFlags)
        works := !FileExist(probe)
    }
    try FileDelete(probe)
    return works
}

T.Init('core')
fakeTrash := T.IsWine()
if fakeTrash {
    recycle := true
    T.Say('# Wine: корзина Windows заменена папкой-заглушкой')
} else {
    recycle := CanRecycle()
    if !recycle
        T.Say('# ВНИМАНИЕ: корзина здесь недоступна, тесты замены и удаления пропущены')
}

; ───────────── проводной формат ─────────────
TestFrames() {
    samples := [
        [],
        [''],
        ['', '', ''],
        ['a'],
        ['r1', 'fs.read', 'папка/файл.txt'],
        ['12:34', '5:', ':', '0:'],
        ['строка`nс переводом', '`t', ' '],
        ['😀 пара', Chr(0xD83D), 'x' Chr(0xDE00)],
        [Repeat('я', 70000), 'конец']
    ]
    for list in samples {
        back := Frames.Decode(Frames.EncodeList(list))
        same := back.Length = list.Length
        if same {
            for value in list
                same := same && back[A_Index] == value
        }
        T.Ok(same, 'проводной формат: набор ' A_Index ' возвращается без изменений')
    }
    T.Eq(Frames.Encode('r1', 'ok', 5), '2:r12:ok1:5', 'проводной формат: вид сообщения')
    T.Eq(Frames.Encode('😀'), '2:😀', 'длина считается в единицах UTF-16')
    for broken in ['abc', '5:ab', ':a', '1a:b', '-1:a', '2:a', '1:a2', '999999999:a', ' 1:a', '1 :a'] {
        code := ''
        try Frames.Decode(broken)
        catch HandsError as err
            code := err.Code
        T.Eq(code, 'bad_frame', 'повреждённое сообщение отклонено: ' broken)
    }
}
TestFrames()

; ───────────── правила путей: общий набор примеров ─────────────
TestPathVectors() {
    root := ''
    count := 0
    failed := 0
    for line in StrSplit(FileRead(A_ScriptDir '\..\vectors\paths.tsv', 'UTF-8'), '`n', '`r') {
        if line == '' || SubStr(line, 1, 1) == '#'
            continue
        part := StrSplit(line, '`t')
        if part[1] == '@root' {
            root := part[2]
            continue
        }
        input := DecodeField(part[1])
        want := part[2]
        got := ''
        try got := '=' StrReplace(HandsPaths.Normalize(input, root), '\', '/')
        catch HandsError as err
            got := '!' err.Code
        if SubStr(want, 1, 1) == '='
            want := '=' DecodeField(SubStr(want, 2))
        count += 1
        if got !== want {
            failed += 1
            T.Eq(got, want, 'правила путей: ' part[1])
        }
    }
    T.Ok(count >= 70 && failed = 0, 'правила путей: общий набор примеров (' count ') пройден')
}
TestPathVectors()

; ───────────── какая папка может быть рабочей ─────────────
RootCode(core, candidate) {
    try core.CheckRoot(candidate)
    catch HandsError as err
        return err.Code
    return 'ok'
}

TestRoots() {
    box := Rig('roots')
    core := box.core
    profile := RTrim(EnvGet('USERPROFILE'), '\')
    SplitPath(profile, , &aboveProfile)
    FileAppend('x', box.home '\file.txt')
    bad := [
        ['', 'пустой путь'],
        [SubStr(A_WinDir, 1, 3), 'корень диска'],
        [SubStr(A_WinDir, 1, 2), 'корень диска без черты'],
        ['relative\dir', 'относительный путь'],
        [A_WinDir, 'папка Windows'],
        [A_WinDir '\System32', 'папка внутри Windows'],
        [StrUpper(A_WinDir), 'папка Windows в другом регистре'],
        [EnvGet('ProgramFiles'), 'Program Files'],
        [profile, 'весь профиль пользователя'],
        [aboveProfile, 'папка, содержащая профиль'],
        [profile '\AppData', 'AppData'],
        [box.data, 'папка данных ChatHands'],
        [box.data '\store', 'папка внутри данных ChatHands'],
        [box.home '\нет-такой', 'несуществующая папка'],
        [box.home '\file.txt', 'файл, а не папка']
    ]
    for item in bad
        T.Eq(RootCode(core, item[1]), 'bad_root', 'рабочей папкой не может быть: ' item[2])
    if DirExist(profile '\AppData\Local')
        T.Eq(RootCode(core, profile '\AppData\Local'), 'bad_root', 'рабочей папкой не может быть: папка внутри AppData')
    T.Ok(HandsPaths.Same(core.CheckRoot(box.ws), box.ws), 'обычная папка принимается')
    T.Ok(HandsPaths.Same(core.CheckRoot(box.ws '\'), box.ws), 'черта в конце не мешает')
    T.Ok(HandsPaths.Same(core.CheckRoot(StrReplace(box.ws, '\', '/')), box.ws), 'косые черты принимаются')
    T.Ok(HandsPaths.Same(core.CheckRoot(box.ws '\..\ws'), box.ws), 'путь приводится к прямому виду')

    T.Eq(box.Code('fs.read', 'a.txt'), 'no_workspace', 'без рабочей папки файловые операции не работают')
    T.Eq(box.Code('ws.reveal'), 'no_workspace', 'без рабочей папки её нельзя показать')
    T.Eq(box.Code('ws.choose'), 'cancelled', 'отказ в диалоге выбора — не ошибка выбора')
    box.glue.pick := A_WinDir
    T.Eq(box.Code('ws.choose'), 'bad_root', 'диалог выбора не позволяет выбрать системную папку')
    T.Eq(core.root, '', 'после отказа рабочая папка не выбрана')
    box.glue.pick := box.ws
    reply := box.Call('ws.choose')
    T.Ok(reply[2] == 'ok' && HandsPaths.Same(reply[3], box.ws), 'выбор рабочей папки через диалог')
    again := HandsCore(box.data, box.glue)
    T.Ok(HandsPaths.Same(again.root, box.ws), 'рабочая папка запоминается между запусками')
    T.Eq(box.Code('ws.reveal'), 'ok', 'рабочая папка открывается в проводнике')
    T.Ok(box.glue.opened.Length = 1 && HandsPaths.Same(box.glue.opened[1], box.ws), 'открыта именно она')

    ; Папка стала непригодной (её удалили) — при запуске она не восстанавливается.
    gone := box.home '\gone'
    DirCreate(gone)
    core.SetRoot(gone)
    DirDelete(gone)
    T.Eq(HandsCore(box.data, box.glue).root, '', 'исчезнувшая рабочая папка при запуске не выбирается')

    ; Папка самого инструмента.
    DirCreate(box.home '\app\web')
    withApp := HandsCore(box.data, box.glue, box.home '\app')
    T.Eq(RootCode(withApp, box.home '\app'), 'bad_root', 'рабочей папкой не может быть: папка ChatHands')
    T.Eq(RootCode(withApp, box.home '\app\web'), 'bad_root', 'рабочей папкой не может быть: папка внутри ChatHands')
    T.Eq(RootCode(withApp, box.home), 'ok', 'папка, содержащая ChatHands, принимается (внутри он защищён)')
    box.Cleanup()
}
TestRoots()

; ───────────── выход из рабочей папки ─────────────
TestConfinement() {
    box := Rig('jail')
    box.core.SetRoot(box.ws)
    FileAppend('снаружи', box.home '\secret.txt', 'UTF-8-RAW')
    box.Put('inside.txt', 'внутри')

    attacks := Map(
        '..\secret.txt', 'traversal',
        '../secret.txt', 'traversal',
        'a\..\..\secret.txt', 'traversal',
        box.home '\secret.txt', 'bad_colon',
        '\secret.txt', 'absolute',
        '\\localhost\c$\secret.txt', 'absolute',
        'inside.txt:stream', 'bad_colon',
        'nul', 'reserved_name',
        'inside.txt.', 'bad_name',
        'inside.txt ', 'bad_name',
        '.. \secret.txt', 'bad_name',
        'in*.txt', 'bad_char'
    )
    for input, expected in attacks {
        T.Eq(box.Code('fs.read', input), expected, 'чтение отклонено (' expected '): ' input)
        T.Eq(box.Code('fs.write', input, 'x'), expected, 'запись отклонена (' expected '): ' input)
        T.Eq(box.Code('fs.delete', input), expected, 'удаление отклонено (' expected '): ' input)
    }
    T.Eq(FileRead(box.home '\secret.txt', 'UTF-8'), 'снаружи', 'файл вне рабочей папки не тронут')
    T.Ok(!FileExist(box.home '\x'), 'вне рабочей папки ничего не создано')

    T.Eq(box.Call('fs.read', box.ws '\inside.txt')[5], 'внутри', 'полный путь внутри рабочей папки принимается')
    T.Eq(box.Call('fs.read', StrUpper(box.ws) '\INSIDE.TXT')[5], 'внутри', 'регистр букв в пути не важен')
    T.Eq(box.Code('fs.delete', '.'), 'root_not_allowed', 'саму рабочую папку удалить нельзя')
    T.Eq(box.Code('fs.write', '', 'x'), 'root_not_allowed', 'саму рабочую папку нельзя записать как файл')
    T.Eq(box.Code('fs.read', Repeat('d\', 60) 'f.txt'), 'too_deep', 'слишком глубокий путь отклонён')
    T.Eq(box.Code('fs.read', Repeat('длинное-имя-папки\', 14) 'f.txt'), 'path_too_long', 'слишком длинный полный путь отклонён')
    T.Eq(box.Code('fs.read', Repeat('x', 1200)), 'path_too_long', 'слишком длинная строка пути отклонена')

    ; Ссылка внутри рабочей папки, ведущая наружу.
    outside := box.home '\outside'
    DirCreate(outside)
    FileAppend('чужое', outside '\data.txt', 'UTF-8-RAW')
    link := box.ws '\link'
    try RunWait('"' A_ComSpec '" /c mklink /J "' link '" "' outside '"', , 'Hide')
    if HandsPaths.LinkKind(link) {
        T.Eq(box.Code('fs.read', 'link\data.txt'), 'link_in_path', 'чтение через ссылку наружу отклонено')
        T.Eq(box.Code('fs.write', 'link\new.txt', 'x'), 'link_in_path', 'запись через ссылку наружу отклонена')
        T.Ok(!FileExist(outside '\new.txt'), 'через ссылку ничего не записано')
        listing := box.Call('fs.list', '.', '1')
        T.Ok(InStr(listing[5], 'l`t') && !InStr(listing[5], 'link/data.txt'), 'список показывает ссылку, но не заходит в неё')
        DirCreate(box.ws '\holder')
        RunWait('"' A_ComSpec '" /c mklink /J "' box.ws '\holder\jump" "' outside '"', , 'Hide')
        T.Eq(box.Code('fs.copy', 'holder', 'holder-copy'), 'link_inside', 'папка с настоящей ссылкой внутри не копируется')
        T.Eq(box.Code('fs.delete', 'holder'), 'link_inside', 'папка с настоящей ссылкой внутри не удаляется')
        T.Eq(FileRead(outside '\data.txt', 'UTF-8'), 'чужое', 'то, на что указывает ссылка, не тронуто')
        try DirDelete(box.ws '\holder\jump')
        try DirDelete(link)
    } else {
        T.Skip('ссылка наружу внутри рабочей папки', 'здесь не удалось создать точку соединения')
    }

    ; То же без настоящей ссылки — эта часть выполняется везде. Признак «это ссылка»
    ; (атрибут Windows) здесь подменён, а проверяется всё остальное: ядро спрашивает про
    ; каждую часть пути в каждой операции и не заходит за ссылку.
    DirCreate(box.ws '\gate\deep')
    FileAppend('за ссылкой', box.ws '\gate\top.txt', 'UTF-8-RAW')
    FileAppend('за ссылкой', box.ws '\gate\deep\data.txt', 'UTF-8-RAW')
    DirCreate(box.ws '\outer\inner')
    FileAppend('за ссылкой', box.ws '\outer\inner\data.txt', 'UTF-8-RAW')
    FileAppend('рядом', box.ws '\outer\plain.txt', 'UTF-8-RAW')
    box.Put('dotted\.cache\jump\f.txt', 'за ссылкой')
    try FileSetAttrib('+H', box.ws '\dotted\.cache', 'D')
    fakeLinks := [box.ws '\gate', box.ws '\outer\inner', box.ws '\dotted\.cache\jump']
    asked := []
    realLinkKind := HandsPaths.GetOwnPropDesc('LinkKind')
    FakeLinkKind(cls, target) {
        asked.Push(target)
        for known in fakeLinks {
            if HandsPaths.Same(target, known)
                return 1
        }
        return 0
    }
    HandsPaths.DefineProp('LinkKind', {call: FakeLinkKind})
    try {
        T.Eq(box.Code('fs.read', 'gate\top.txt'), 'link_in_path', 'чтение за ссылкой отклонено')
        T.Eq(box.Code('fs.read', 'GATE\deep\data.txt'), 'link_in_path', 'ссылка в середине пути: чтение отклонено')
        T.Eq(box.Code('fs.stat', 'gate'), 'link_in_path', 'сведения о самой ссылке не выдаются')
        T.Eq(box.Code('fs.list', 'gate'), 'link_in_path', 'список за ссылкой отклонён')
        T.Eq(box.Code('fs.write', 'gate\new.txt', 'x'), 'link_in_path', 'запись за ссылку отклонена')
        T.Eq(box.Code('fs.mkdir', 'gate\sub'), 'link_in_path', 'создание папки за ссылкой отклонено')
        T.Eq(box.Code('fs.copy', 'inside.txt', 'gate\copy.txt'), 'link_in_path', 'копирование за ссылку отклонено')
        T.Eq(box.Code('fs.copy', 'gate\top.txt', 'stolen.txt'), 'link_in_path', 'копирование из-за ссылки отклонено')
        T.Eq(box.Code('fs.move', 'inside.txt', 'gate\moved.txt'), 'link_in_path', 'перенос за ссылку отклонён')
        T.Eq(box.Code('fs.move', 'gate\top.txt', 'stolen.txt'), 'link_in_path', 'перенос из-за ссылки отклонён')
        T.Eq(box.Code('fs.delete', 'gate\top.txt'), 'link_in_path', 'удаление за ссылкой отклонено')
        T.Eq(box.Code('fs.delete', 'gate'), 'link_in_path', 'саму ссылку команды не трогают')
        T.Eq(box.Code('shell.open', 'gate\top.txt'), 'link_in_path', 'открытие за ссылкой отклонено')
        listing := box.Call('fs.list', '.', '1')
        T.Ok(InStr(listing[5], 'l`t') && InStr(listing[5], 'gate') && !InStr(listing[5], 'gate/top.txt') && !InStr(listing[5], 'gate/deep'), 'список показывает ссылку, но не заходит в неё')
        T.Ok(InStr(listing[5], 'outer/plain.txt') && !InStr(listing[5], 'outer/inner/data.txt'), 'вложенная ссылка в списке тоже не раскрывается')
        T.Eq(box.Code('fs.copy', 'outer', 'outer-copy'), 'link_inside', 'папка со ссылкой внутри не копируется')
        T.Ok(!FileExist(box.ws '\outer-copy'), 'копирование даже не начато')
        T.Eq(box.Code('fs.delete', 'outer'), 'link_inside', 'папка со ссылкой внутри не удаляется целиком')
        T.Eq(box.Code('fs.copy', 'inside.txt', 'outer', '1'), 'link_inside', 'папка со ссылкой внутри не заменяется копией')
        T.Eq(box.Code('fs.move', 'inside.txt', 'outer', '1'), 'link_inside', 'папка со ссылкой внутри не заменяется переносом')
        T.Ok(FileExist(box.ws '\outer\plain.txt') && FileExist(box.ws '\outer\inner\data.txt') && FileExist(box.ws '\inside.txt'), 'после отказов всё осталось на месте')
        T.Ok(InStr(box.Call('fs.delete', 'outer')[4], 'outer/inner'), 'в ошибке названа сама ссылка')
        T.Eq(box.Code('fs.copy', 'dotted', 'dotted-copy'), 'link_inside', 'ссылка в скрытой папке тоже замечена')
        T.Eq(box.Code('fs.delete', 'dotted'), 'link_inside', 'папка со ссылкой в скрытой подпапке не удаляется')
        T.Ok(!FileExist(box.ws '\dotted-copy') && FileExist(box.ws '\dotted\.cache\jump\f.txt'), 'ничего не скопировано и не удалено')
        T.Eq(box.Code('fs.move', 'outer', 'outer-moved'), 'ok', 'папка со ссылкой внутри переносится: это переименование')
        T.Ok(!FileExist(box.ws '\outer') && FileExist(box.ws '\outer-moved\inner\data.txt') && FileExist(box.ws '\outer-moved\plain.txt'), 'перенос не тронул то, что за ссылкой')
        probed := false
        for target in asked {
            if HandsPaths.Same(target, box.ws '\gate\deep')
                probed := true
        }
        T.Ok(!probed, 'после найденной ссылки путь дальше не проверяется и не используется')
    } finally {
        HandsPaths.DefineProp('LinkKind', realLinkKind)
    }
    T.Ok(!FileExist(box.ws '\gate\new.txt') && !DirExist(box.ws '\gate\sub') && !FileExist(box.ws '\gate\copy.txt') && !FileExist(box.ws '\gate\moved.txt'), 'за ссылкой ничего не создано')
    T.Ok(FileExist(box.ws '\gate\top.txt') && FileExist(box.ws '\inside.txt') && !FileExist(box.ws '\stolen.txt'), 'файлы по обе стороны ссылки остались на месте')
    T.Eq(box.Call('fs.read', 'gate\top.txt')[5], 'за ссылкой', 'без подмены та же папка читается как обычная')

    ; Служебная папка инструмента внутри рабочей папки (переносной режим).
    portable := Rig('portable')
    DirCreate(portable.ws '\tool\data\webview')
    FileAppend('куки', portable.ws '\tool\data\webview\Cookies', 'UTF-8-RAW')
    FileAppend('код', portable.ws '\tool\ChatHands.ahk', 'UTF-8-RAW')
    inner := HandsCore(portable.ws '\tool\data', portable.glue, portable.ws '\tool')
    inner.isElevated := 0
    portable.UseTrash(inner)
    portable.core := inner
    inner.SetRoot(portable.ws)
    portable.Put('other\x.txt', 'x')
    T.Eq(portable.Code('fs.read', 'tool\data\webview\Cookies'), 'protected', 'сохранённые входы на сайты прочитать нельзя')
    T.Eq(portable.Code('fs.read', 'TOOL\DATA\webview\Cookies'), 'protected', 'другой регистр букв защиту не обходит')
    T.Eq(portable.Code('fs.write', 'tool\ChatHands.ahk', 'x'), 'protected', 'файлы самого инструмента изменить нельзя')
    T.Eq(portable.Code('fs.write', 'tool\new.ahk', 'x'), 'protected', 'в папке инструмента нельзя создать файл')
    T.Eq(portable.Code('fs.list', 'tool'), 'protected', 'папку инструмента нельзя просмотреть')
    T.Eq(portable.Code('fs.stat', 'tool'), 'protected', 'сведения о папке инструмента не выдаются')
    T.Eq(portable.Code('fs.delete', 'tool'), 'protected', 'папку инструмента нельзя удалить')
    T.Eq(portable.Code('fs.move', 'tool', 'moved'), 'protected', 'такую папку нельзя перенести')
    T.Eq(portable.Code('fs.copy', 'tool', 'copy'), 'protected', 'такую папку нельзя скопировать (в ней сохранённые входы на сайты)')
    T.Eq(portable.Code('fs.copy', 'other\x.txt', 'tool\x.txt'), 'protected', 'в папку инструмента нельзя скопировать файл')
    T.Eq(portable.Code('fs.move', 'other', 'tool', '1'), 'protected', 'такую папку нельзя заменить другой')
    T.Eq(portable.Code('shell.open', 'tool\ChatHands.ahk'), 'protected', 'файл инструмента нельзя открыть командой')
    listing := portable.Call('fs.list', '.', '1')
    T.Ok(InStr(listing[5], 'other/x.txt') && !InStr(listing[5], 'tool'), 'в списке рабочей папки инструмента нет')
    ; Папка, внутри которой лежит инструмент.
    DirCreate(portable.ws '\wrap')
    DirMove(portable.ws '\tool', portable.ws '\wrap\tool', 'R')
    wrapped := HandsCore(portable.ws '\wrap\tool\data', portable.glue, portable.ws '\wrap\tool')
    wrapped.isElevated := 0
    portable.UseTrash(wrapped)
    portable.core := wrapped
    wrapped.SetRoot(portable.ws)
    T.Eq(portable.Code('fs.delete', 'wrap'), 'protected', 'папку, содержащую инструмент, нельзя удалить целиком')
    T.Eq(portable.Code('fs.move', 'wrap', 'wrap2'), 'protected', 'папку, содержащую инструмент, нельзя перенести')
    T.Eq(portable.Code('fs.copy', 'wrap', 'wrap2'), 'protected', 'папку, содержащую инструмент, нельзя скопировать')
    T.Ok(FileExist(portable.ws '\wrap\tool\data\webview\Cookies') && FileRead(portable.ws '\wrap\tool\ChatHands.ahk', 'UTF-8') == 'код', 'служебные файлы целы')
    portable.Cleanup()
    box.Cleanup()
}
TestConfinement()

; ───────────── текст и кодировки ─────────────
TestText() {
    global recycle
    box := Rig('text')
    box.core.SetRoot(box.ws)
    page := DllCall('GetACP', 'uint')

    box.PutBytes('latin.txt', 0x63, 0x61, 0x66, 0xE9)
    reply := box.Call('fs.read', 'latin.txt')
    T.Eq(reply[3], 'cp' page, 'файл не в UTF-8 читается в кодовой странице Windows')
    T.Eq(StrLen(reply[5]), 4, 'каждый байт такого файла стал знаком')
    box.PutBytes('bom.txt', 0xEF, 0xBB, 0xBF, 0xD1, 0x8F)
    reply := box.Call('fs.read', 'bom.txt')
    T.Eq(reply[3] '|' reply[5], 'utf-8-bom|я', 'метка UTF-8 распознаётся и в текст не попадает')
    box.PutBytes('wide.txt', 0xFF, 0xFE, 0x36, 0x04, 0x0D, 0x00, 0x0A, 0x00)
    reply := box.Call('fs.read', 'wide.txt')
    T.Eq(reply[3] '|' reply[4] '|' reply[5], 'utf-16le|crlf|ж`n', 'UTF-16 LE читается, переводы строк приводятся к \n')
    box.PutBytes('be.txt', 0xFE, 0xFF, 0x04, 0x36)
    T.Eq(box.Code('fs.read', 'be.txt'), 'unsupported_encoding', 'UTF-16 BE не поддерживается — и об этом сказано')
    box.PutBytes('bin.dat', 0x4D, 0x5A, 0x00, 0x01, 0x02)
    T.Eq(box.Code('fs.read', 'bin.dat'), 'binary', 'двоичный файл не читается как текст')
    T.Eq(box.Code('fs.write', 'bin.dat', 'x', 'append'), 'binary', 'к двоичному файлу текст не дописывается')
    T.Eq(box.Bytes('bin.dat'), '4D5A000102', 'двоичный файл после отказа не изменён')
    FileAppend('', box.ws '\empty.txt')
    reply := box.Call('fs.read', 'empty.txt')
    T.Eq(reply[2] '|' reply[3] '|' reply[5], 'ok|utf-8|', 'пустой файл читается как пустой текст')
    box.core.maxReadBytes := 3
    T.Eq(box.Code('fs.read', 'latin.txt'), 'too_big', 'слишком большой файл не читается')
    box.core.maxReadBytes := 8 * 1024 * 1024

    T.Eq(box.Code('fs.write', 'ru.txt', 'привет', 'create', 'cp1251'), 'ok', 'запись в заданной кодовой странице')
    T.Eq(box.Bytes('ru.txt'), 'EFF0E8E2E5F2', 'байты соответствуют кодовой странице 1251')
    T.Eq(box.Code('fs.write', 'ru2.txt', 'привет', 'create', 'cp1252'), 'encode_failed', 'текст, который не помещается в кодировку, не записывается')
    T.Ok(!FileExist(box.ws '\ru2.txt'), 'после отказа файл не создан')
    T.Eq(box.Code('fs.write', 'bad.txt', 'x' Chr(0xD800) 'y'), 'encode_failed', 'оборванная пара UTF-16 не записывается')
    T.Eq(box.Code('fs.write', 'wide2.txt', 'ж😀', 'create', 'utf-16le'), 'ok', 'запись в UTF-16 LE')
    T.Eq(box.Bytes('wide2.txt'), 'FFFE36043DD800DE', 'UTF-16 LE: метка и знаки, включая пару')
    T.Eq(box.Code('fs.write', 'new.txt', 'a`nb`n'), 'ok', 'новый файл')
    T.Eq(box.Bytes('new.txt'), '610D0A620D0A', 'новый файл: UTF-8 без метки, переводы строк Windows')
    box.PutBytes('unix.txt', 0x61, 0x0A, 0x62, 0x0A)
    box.PutBytes('keep.txt', 0x61, 0x0D, 0x0A)
    if recycle {
        T.Eq(box.Code('fs.write', 'latin.txt', '日本'), 'encode_failed', 'существующий файл: текст не в его кодировке отклоняется')
        T.Eq(box.Bytes('latin.txt'), '636166E9', 'после отказа файл не изменён')
        T.Eq(box.Code('fs.write', 'latin.txt', reply := box.Call('fs.read', 'latin.txt')[5] '!'), 'ok', 'замена сохраняет кодировку файла')
        T.Eq(box.Bytes('latin.txt'), '636166E921', 'байты прежней кодировки сохранены')
        T.Eq(box.Code('fs.write', 'bom.txt', 'яя'), 'ok', 'замена файла с меткой UTF-8')
        T.Eq(box.Bytes('bom.txt'), 'EFBBBFD18FD18F', 'метка UTF-8 сохранена')
        T.Eq(box.Code('fs.write', 'unix.txt', 'x`ny`n'), 'ok', 'замена файла с переводами строк Unix')
        T.Eq(box.Bytes('unix.txt'), '780A790A', 'переводы строк Unix сохранены')
        T.Eq(box.Code('fs.write', 'keep.txt', 'x`ny`r`nz', 'overwrite', 'auto', 'keep'), 'ok', 'запись «как есть»')
        T.Eq(box.Bytes('keep.txt'), '780A790D0A7A', 'в режиме keep переводы строк не меняются')
        T.Eq(box.Code('fs.write', 'bin.dat', 'теперь текст'), 'ok', 'двоичный файл можно заменить текстом (прежний — в корзине)')
        T.Eq(box.Code('fs.write', 'empty.txt', 'x', 'append'), 'ok', 'дописывание к пустому файлу')
        T.Eq(box.Bytes('empty.txt'), '78', 'пустой файл получил текст')
        leftovers := 0
        Loop Files, box.ws '\*.~pc*'
            leftovers += 1
        T.Eq(leftovers, 0, 'временных файлов после замены не осталось')
    } else {
        T.Skip('замена файлов с сохранением кодировки', 'корзина недоступна')
    }
    T.Eq(box.Code('fs.write', 'wide.txt', 'з', 'append'), 'ok', 'дописывание к файлу UTF-16')
    T.Eq(box.Bytes('wide.txt'), 'FFFE36040D000A003704', 'дописанное — в той же кодировке и без второй метки')
    T.Eq(box.Code('fs.write', 'new.txt', 'c`n', 'append'), 'ok', 'дописывание к файлу с переводами строк Windows')
    T.Eq(box.Bytes('new.txt'), '610D0A620D0A630D0A', 'дописанное получило те же переводы строк')
    T.Eq(HandsText.EolOf('a`r`nb`r`nc`n'), 'crlf', 'смешанные переводы строк: берётся преобладающий вид')
    T.Eq(HandsText.EolOf('a`nb`nc`r`n'), 'lf', 'смешанные переводы строк: преобладает Unix')
    T.Eq(HandsText.EolOf('abc'), '', 'текст без переводов строк')
    box.core.maxWriteChars := 5
    T.Eq(box.Code('fs.write', 'big.txt', '123456'), 'too_big', 'слишком большой текст не записывается')
    box.Cleanup()
}
TestText()

; ───────────── списки, сведения, папки, копирование, перенос, удаление ─────────────
TestTree() {
    global recycle
    box := Rig('tree')
    box.core.SetRoot(box.ws)
    box.Put('a.txt', '12345')
    box.Put('docs\b.md', 'b')
    box.Put('docs\deep\c.md', 'c')
    box.Put('.git\config', 'x')

    reply := box.Call('fs.list', '.')
    T.Eq(reply[3] '|' reply[4], '0|3', 'список: три записи верхнего уровня')
    T.Ok(RegExMatch(reply[5], 'm)^f\t5\t\d{14}\ta\.txt$') && RegExMatch(reply[5], 'm)^d\t0\t\d{14}\tdocs$') && RegExMatch(reply[5], 'm)^d\t0\t\d{14}\t\.git$'), 'список: вид, размер, время и имя каждой записи')
    reply := box.Call('fs.list', '.', '1')
    T.Ok(InStr(reply[5], 'docs/deep/c.md') && InStr(reply[5], '.git/config'), 'список вглубь содержит вложенные файлы')
    reply := box.Call('fs.list', '.', '1', '100', '.git|node_modules')
    T.Ok(InStr(reply[5], 'docs/deep/c.md') && !InStr(reply[5], '.git/config') && RegExMatch(reply[5], 'm)\t\.git$'), 'пропускаемая папка видна, но не раскрывается')
    reply := box.Call('fs.list', '.', '1', '2')
    T.Eq(reply[3] '|' reply[4], '1|2', 'список обрезается по лимиту и сообщает об этом')
    T.Eq(box.Code('fs.list', 'a.txt'), 'not_dir', 'список файла вместо папки — ошибка')
    T.Eq(box.Code('fs.list', 'нет'), 'not_found', 'список несуществующей папки — ошибка')

    reply := box.Call('fs.stat', 'a.txt')
    T.Eq(reply[3] '|' reply[4], 'file|5', 'stat файла: вид и размер')
    T.Ok(RegExMatch(reply[5], '^\d{14}$'), 'stat файла: время изменения')
    T.Eq(box.Call('fs.stat', 'docs')[3], 'dir', 'stat папки')
    T.Eq(box.Call('fs.stat', 'нет')[3], 'none', 'stat несуществующего пути — none, а не ошибка')
    T.Eq(box.Call('fs.stat', '.')[3], 'dir', 'stat самой рабочей папки')

    T.Eq(box.Call('fs.mkdir', 'new/sub/dir')[3], 1, 'папка создаётся вместе с промежуточными')
    T.Eq(box.Call('fs.mkdir', 'new/sub/dir')[3], 0, 'повторное создание папки — не ошибка')
    T.Eq(box.Code('fs.mkdir', 'a.txt'), 'exists', 'папку нельзя создать поверх файла')

    T.Eq(box.Code('fs.copy', 'a.txt', 'copy/a2.txt'), 'ok', 'файл копируется, папка назначения создаётся')
    T.Eq(FileRead(box.ws '\copy\a2.txt'), '12345', 'копия совпадает с оригиналом')
    T.Eq(box.Code('fs.copy', 'a.txt', 'copy/a2.txt'), 'exists', 'копирование не затирает существующий файл')
    T.Eq(box.Code('fs.copy', 'docs', 'docs2'), 'ok', 'папка копируется целиком')
    T.Ok(FileExist(box.ws '\docs2\deep\c.md') && FileExist(box.ws '\docs\deep\c.md'), 'копия папки полная, оригинал на месте')
    T.Eq(box.Code('fs.copy', 'нет.txt', 'x.txt'), 'not_found', 'копирование несуществующего — ошибка')

    T.Eq(box.Code('fs.move', 'copy/a2.txt', 'moved/a3.txt'), 'ok', 'файл переносится')
    T.Ok(!FileExist(box.ws '\copy\a2.txt') && FileExist(box.ws '\moved\a3.txt'), 'после переноса файл только на новом месте')
    T.Eq(box.Code('fs.move', 'docs2', 'archive/docs2'), 'ok', 'папка переносится')
    T.Ok(!FileExist(box.ws '\docs2') && FileExist(box.ws '\archive\docs2\deep\c.md'), 'после переноса папка только на новом месте')
    T.Eq(box.Code('fs.move', 'a.txt', 'a.txt'), 'same_path', 'перенос в самого себя — ошибка')
    T.Eq(box.Code('fs.move', 'docs', 'docs/inner'), 'bad_target', 'папку нельзя перенести внутрь самой себя')
    T.Eq(box.Code('fs.move', 'a.txt', 'moved/a3.txt'), 'exists', 'перенос не затирает существующий файл')
    T.Ok(FileExist(box.ws '\a.txt'), 'при отказе источник остаётся на месте')

    if recycle {
        T.Eq(box.Code('fs.move', 'a.txt', 'moved/a3.txt', '1'), 'ok', 'перенос с заменой разрешён явным флагом')
        T.Eq(box.Call('fs.delete', 'moved/a3.txt')[3], 'file', 'файл удаляется')
        T.Ok(!FileExist(box.ws '\moved\a3.txt'), 'удалённого файла больше нет в рабочей папке')
        T.Eq(box.Call('fs.delete', 'archive')[3], 'dir', 'папка удаляется целиком')
        T.Ok(!FileExist(box.ws '\archive'), 'удалённой папки больше нет в рабочей папке')
        if fakeTrash {
            found := 0
            Loop Files, box.trash '\*', 'FD'
                found += 1
            T.Eq(found, 3, 'всё удалённое и заменённое оказалось в корзине')
        }
    } else {
        T.Skip('замена при переносе и удаление', 'корзина недоступна')
    }
    T.Eq(box.Code('fs.delete', 'нет.txt'), 'not_found', 'удаление несуществующего — ошибка')

    ; Копия папки: вложенные и пустые папки, содержимое байт в байт, оригинал не тронут.
    box.Put('pack\one.txt', 'первый')
    box.Put('pack\sub\deeper\two.txt', 'второй')
    box.PutBytes('pack\sub\raw.bin', 0, 255, 13, 10, 0)
    DirCreate(box.ws '\pack\empty')
    FileAppend('', box.ws '\pack\zero.txt')
    box.Put('pack\.git\config', 'скрытое')
    box.Put('pack\.env', 'A=1')
    try FileSetAttrib('+H', box.ws '\pack\.git', 'D')
    try FileSetAttrib('+H', box.ws '\pack\.env')
    T.Eq(box.Code('fs.copy', 'pack', 'backup/pack'), 'ok', 'папка с вложенными папками копируется')
    T.Eq(FileRead(box.ws '\backup\pack\.git\config', 'UTF-8') '|' FileRead(box.ws '\backup\pack\.env', 'UTF-8'), 'скрытое|A=1', 'скрытые файлы и папки тоже скопированы')
    T.Eq(InStr(FileGetAttrib(box.ws '\backup\pack\.git'), 'H') ? 1 : 0, InStr(FileGetAttrib(box.ws '\pack\.git'), 'H') ? 1 : 0, 'скрытая папка остаётся скрытой и в копии')
    T.Eq(FileRead(box.ws '\backup\pack\one.txt', 'UTF-8') '|' FileRead(box.ws '\backup\pack\sub\deeper\two.txt', 'UTF-8'), 'первый|второй', 'файлы копии совпадают с оригиналом')
    T.Eq(box.Bytes('backup\pack\sub\raw.bin'), '00FF0D0A00', 'двоичный файл скопирован байт в байт')
    T.Ok(InStr(FileExist(box.ws '\backup\pack\empty'), 'D') && FileExist(box.ws '\backup\pack\zero.txt') && FileGetSize(box.ws '\backup\pack\zero.txt') = 0, 'пустая папка и пустой файл тоже скопированы')
    T.Ok(FileExist(box.ws '\pack\sub\deeper\two.txt'), 'оригинал на месте')
    T.Eq(box.Code('fs.copy', 'pack', 'backup/pack'), 'exists', 'копия папки не затирает существующую папку')
    T.Eq(box.Code('fs.copy', 'pack', 'pack/inside'), 'bad_target', 'папку нельзя скопировать внутрь самой себя')

    ; Windows считает «страница.htm» и папку «страница_files» связанными и в проводнике
    ; удаляет и переносит их вместе. Команда трогает только то, что в ней названо.
    box.Put('saved\page.htm', '<p>страница</p>')
    box.Put('saved\page_files\style.css', 'p{}')
    T.Eq(box.Code('fs.move', 'saved/page_files', 'saved/kept_files'), 'ok', 'папка «…_files» переносится')
    T.Ok(FileExist(box.ws '\saved\page.htm') && FileExist(box.ws '\saved\kept_files\style.css'), 'связанный с ней файл страницы остался на месте')
    T.Eq(box.Code('fs.move', 'saved/kept_files', 'saved/page_files'), 'ok', 'папка возвращена обратно')
    if recycle {
        T.Eq(box.Code('fs.delete', 'saved/page.htm'), 'ok', 'файл страницы удаляется')
        T.Ok(!FileExist(box.ws '\saved\page.htm') && FileExist(box.ws '\saved\page_files\style.css'), 'связанная папка «…_files» при этом не удалена')
        box.Put('saved\page.htm', '<p>страница</p>')
        T.Eq(box.Code('fs.delete', 'saved/page_files'), 'ok', 'папка «…_files» удаляется')
        T.Ok(!FileExist(box.ws '\saved\page_files') && FileExist(box.ws '\saved\page.htm'), 'связанный файл страницы при этом не удалён')
    } else {
        T.Skip('связанные файлы при удалении', 'корзина недоступна')
    }
    box.Cleanup()
}
TestTree()

; ───────────── вызов оболочки Windows ─────────────
; Ядро отправляет в корзину собственным вызовом SHFileOperationW. Здесь проверяется сам
; вызов (раскладка структуры, путь, код возврата) на безвозвратном удалении своих же
; временных файлов: такому вызову корзина не нужна, поэтому он работает и под Wine.
TestShellOp() {
    box := Rig('shellop')
    plain := 0x0414    ; без окон, без вопросов, без корзины
    victim := box.home '\scratch файл.txt'
    FileAppend('x', victim)
    keep := box.home '\scratch файл.txt.keep'
    FileAppend('y', keep)
    done := HandsCore.ShellFileOp(3, victim, plain)
    T.Eq(done.code, 0, 'вызов оболочки: удаление файла — код 0')
    T.Ok(!done.aborted, 'вызов оболочки: действие не прервано')
    T.Ok(!FileExist(victim), 'вызов оболочки: названный файл удалён')
    T.Ok(FileExist(keep), 'вызов оболочки: соседний файл с похожим именем не тронут')

    folder := box.home '\scratch-dir'
    DirCreate(folder '\inner')
    FileAppend('z', folder '\inner\f.txt')
    done := HandsCore.ShellFileOp(3, folder, plain)
    T.Ok(done.code = 0 && !FileExist(folder), 'вызов оболочки: папка удаляется целиком')

    done := HandsCore.ShellFileOp(3, box.home '\такого-нет.txt', plain)
    T.Ok(done.code != 0 || done.aborted, 'вызов оболочки: о несуществующем объекте сообщается ошибкой')
    T.Eq(HandsCore.RecycleFlags & 0x0040, 0x0040, 'признаки корзины: удаление идёт в корзину')
    T.Eq(HandsCore.RecycleFlags & 0x4000, 0x4000, 'признаки корзины: безвозвратное удаление — только с вопросом Windows')
    T.Eq(HandsCore.RecycleFlags & 0x2000, 0x2000, 'признаки корзины: только названный объект')
    T.Eq(HandsCore.RecycleFlags & 0x0400, 0, 'признаки корзины: сообщения Windows об ошибках не скрываются')

    ; Отказ корзины: она «ничего не сделала». Ядро само проверяет, что объект исчез,
    ; сообщает об ошибке и ничего не меняет.
    box.core.SetRoot(box.ws)
    box.Put('stay.txt', 'прежнее')
    DirCreate(box.ws '\stay-dir')
    box.core.recycler := (target) => 0
    T.Eq(box.Code('fs.delete', 'stay.txt'), 'recycle_failed', 'удаление: отказ корзины — ошибка')
    T.Eq(box.Code('fs.delete', 'stay-dir'), 'recycle_failed', 'удаление папки: отказ корзины — ошибка')
    T.Eq(box.Code('fs.write', 'stay.txt', 'новое'), 'recycle_failed', 'замена файла: отказ корзины — ошибка')
    T.Eq(box.Code('fs.copy', 'stay.txt', 'stay-dir', '1'), 'recycle_failed', 'замена папки копией: отказ корзины — ошибка')
    T.Eq(box.Code('fs.move', 'stay.txt', 'stay-dir', '1'), 'recycle_failed', 'замена папки переносом: отказ корзины — ошибка')
    T.Eq(FileRead(box.ws '\stay.txt', 'UTF-8'), 'прежнее', 'после отказа корзины файл не изменён')
    T.Ok(InStr(FileExist(box.ws '\stay-dir'), 'D'), 'после отказа корзины папка на месте')
    leftovers := 0
    Loop Files, box.ws '\*.~pc*'
        leftovers += 1
    T.Eq(leftovers, 0, 'после отказа корзины не осталось временных файлов')
    box.Cleanup()
}
TestShellOp()

; ───────────── запуск программ ─────────────
TestRun() {
    box := Rig('run')
    core := box.core
    core.SetRoot(box.ws)
    glue := box.glue

    T.Eq(box.Code('proc.run', 'echo 1'), 'run_disabled', 'запуск программ выключен по умолчанию')
    T.Eq(glue.asked.Length, 0, 'при выключенном запуске вопросов нет')
    T.Eq(box.Code('cfg.runPolicy', 'ask'), 'denied', 'включение без согласия в окне Windows отклонено')
    glue.confirms.Push(true)
    T.Eq(box.Call('cfg.runPolicy', 'ask')[3], 'ask', 'включение с согласием')
    T.Ok(InStr(glue.asked[2], 'Разрешить ИИ запускать программы'), 'вопрос о включении объясняет, что разрешается')
    T.Eq(HandsCore(box.data, glue).runPolicy, 'ask', 'правило запуска запоминается между запусками')

    ; С подтверждением: вопрос на каждый запуск, в нём — текст команды и папка.
    asked := glue.asked.Length
    T.Eq(box.Code('proc.run', 'echo secret-word'), 'denied', 'запуск без согласия отклонён')
    T.Ok(glue.asked.Length = asked + 1 && InStr(glue.asked[asked + 1], 'echo secret-word') && InStr(glue.asked[asked + 1], box.ws), 'в вопросе — команда целиком и папка запуска')
    glue.confirms.Push(true)
    reply := box.Call('proc.run', 'echo hello')
    T.Eq(reply[2] '|' reply[3] '|' reply[4] '|' reply[6], 'ok|0|0|0', 'команда выполнена: код 0, время не превышено, вывод не сокращён')
    T.Eq(Trim(reply[7], ' `n'), 'hello', 'вывод команды возвращён')
    ; Отметка подтверждения панели: запуск покрыт грантом на блок («Выполнить» или
    ; «разрешить всё в этом блоке») — окно Windows не показывается (Б-7 ТЗ).
    asked := glue.asked.Length
    reply := box.Call('proc.run', 'echo trusted', '60', '1')
    T.Eq(reply[2], 'ok', 'запуск с отметкой панели выполнен')
    T.Eq(glue.asked.Length, asked, 'окно Windows для отметки панели не показывается')
    T.Eq(box.Code('proc.run', 'echo flag', '60', '2'), 'bad_args', 'неверная отметка подтверждения отклонена')
    T.Eq(box.Code('proc.run', 'echo flag', '60', ''), 'bad_args', 'пустая отметка подтверждения отклонена')
    asked := glue.asked.Length
    T.Eq(box.Code('proc.run', ''), 'bad_args', 'пустая команда отклонена')
    T.Eq(box.Code('proc.run', 'echo 1`necho 2'), 'bad_args', 'команда из двух строк отклонена')
    T.Eq(box.Code('proc.run', Repeat('x', 7100)), 'bad_args', 'слишком длинная команда отклонена')
    T.Eq(glue.asked.Length, asked, 'о заведомо негодной команде пользователя не спрашивают')

    ; Без подтверждения.
    glue.confirms.Push(true)
    T.Eq(box.Call('cfg.runPolicy', 'allow')[3], 'allow', 'запуск без подтверждения включается тоже через окно Windows')
    asked := glue.asked.Length
    reply := box.Call('proc.run', 'exit /b 7')
    T.Eq(reply[3], 7, 'код завершения возвращается')
    T.Eq(glue.asked.Length, asked, 'в режиме без подтверждения вопросов нет')
    reply := box.Call('proc.run', 'echo out& echo err 1>&2')
    T.Ok(InStr(reply[7], 'out') && InStr(reply[7], 'err'), 'сообщения об ошибках попадают в тот же вывод')
    reply := box.Call('proc.run', 'cd')
    T.Ok(HandsPaths.Same(Trim(reply[7], ' `r`n'), box.ws), 'команда выполняется в рабочей папке')
    reply := box.Call('proc.run', 'echo "a b" ^& 100%! "c|d"')
    T.Eq(Trim(reply[7], ' `n'), '"a b" & 100%! "c|d"', 'кавычки и особые знаки доходят до интерпретатора как есть')
    reply := box.Call('proc.run', 'echo one& echo two')
    T.Eq(StrReplace(reply[7], ' '), 'one`ntwo`n', 'несколько команд в строке; переводы строк в выводе приведены к \n')
    box.Put('привет мир.txt', 'x')
    reply := box.Call('proc.run', 'if exist "привет мир.txt" (echo found) else (echo missing)')
    T.Eq(Trim(reply[7], ' `n'), 'found', 'русские буквы в команде доходят без искажений')
    reply := box.Call('proc.run', 'set /p answer=')
    T.Eq(reply[2], 'ok', 'программа, ждущая ввода, не зависает: ввод закрыт')
    reply := box.Call('proc.run', 'no-such-program-xyz')
    T.Ok(reply[2] == 'ok' && reply[3] != 0, 'несуществующая программа — ненулевой код, а не сбой')

    ; Вспомогательные сценарии: «спящий» и «печатающий».
    ahk := '"' A_AhkPath '"'
    FileAppend('#NoTrayIcon`nFileAppend(ProcessExist(), A_ScriptDir "\pid.txt")`nSleep(60000)`n', box.ws '\sleeper.ahk')
    FileAppend('#NoTrayIcon`nbig := "НАЧАЛО"`nLoop 3000`n    big .= "0123456789"`nFileAppend(big "КОНЕЦ", "*", "UTF-8")`n', box.ws '\printer.ahk', 'UTF-8')

    core.maxOutputBytes := 4096
    reply := box.Call('proc.run', ahk ' printer.ahk')
    T.Eq(reply[6], 1, 'длинный вывод помечен как сокращённый')
    T.Ok(SubStr(reply[7], 1, 6) == 'НАЧАЛО' && SubStr(reply[7], -5) == 'КОНЕЦ' && InStr(reply[7], 'вывод сокращён'), 'от длинного вывода остались начало и конец')
    T.Ok(StrLen(reply[7]) < 4400, 'сокращённый вывод укладывается в предел')
    core.maxOutputBytes := 256 * 1024

    ; Превышение времени: программа и всё, что она породила, завершаются.
    started := A_TickCount
    reply := box.Call('proc.run', ahk ' sleeper.ahk', '2')
    T.Eq(reply[2] '|' reply[4], 'ok|1', 'превышение времени отмечено в ответе')
    T.Ok(A_TickCount - started < 15000, 'ответ пришёл вскоре после истечения времени')
    Sleep(300)
    pid := FileExist(box.ws '\pid.txt') ? Integer(FileRead(box.ws '\pid.txt')) : 0
    T.Ok(pid && !ProcessExist(pid), 'порождённая программа завершена вместе с командой')
    try FileDelete(box.ws '\pid.txt')

    ; «Стоп».
    before := glue.sent.Length
    core.Dispatch(Frames.Encode('s1', 'proc.run', ahk ' sleeper.ahk', '60'))
    T.Eq(glue.sent.Length, before, 'ответ на запуск приходит не сразу')
    waited := 0
    while !FileExist(box.ws '\pid.txt') && waited < 100 {
        Sleep(100)
        waited += 1
    }
    T.Eq(box.Call('proc.stop')[3], 1, 'остановка сообщает число остановленных команд')
    core.DrainJobs(15000)
    answer := []
    for packed in glue.sent {
        fields := Frames.Decode(packed)
        if fields[1] == 's1'
            answer := fields
    }
    T.Ok(answer.Length >= 3 && answer[2] == 'err' && answer[3] == 'stopped', 'остановленная команда отвечает ошибкой stopped')
    Sleep(300)
    pid := FileExist(box.ws '\pid.txt') ? Integer(FileRead(box.ws '\pid.txt')) : 0
    T.Ok(pid && !ProcessExist(pid), 'остановленная программа завершена')
    try FileDelete(box.ws '\pid.txt')

    ; Выход из ChatHands: программы не остаются без присмотра.
    core.Dispatch(Frames.Encode('s2', 'proc.run', ahk ' sleeper.ahk', '60'))
    waited := 0
    while !FileExist(box.ws '\pid.txt') && waited < 100 {
        Sleep(100)
        waited += 1
    }
    pid := FileExist(box.ws '\pid.txt') ? Integer(FileRead(box.ws '\pid.txt')) : 0
    core.Shutdown()
    Sleep(500)
    T.Ok(pid && !ProcessExist(pid), 'при выходе запущенные программы завершаются')

    ; Открытие файлов.
    box.Put('doc.pdf', 'x')
    box.Put('tool.exe', 'x')
    box.Put('script.CMD', 'x')
    box.Put('noext', 'x')
    opened := glue.opened.Length
    T.Eq(box.Code('shell.open', 'doc.pdf'), 'ok', 'документ открывается без условий')
    T.Ok(glue.opened.Length = opened + 1 && HandsPaths.Same(glue.opened[opened + 1], box.ws '\doc.pdf'), 'открыт именно названный файл')
    T.Eq(box.Code('shell.open', '.'), 'ok', 'рабочая папка открывается')
    T.Eq(box.Code('shell.open', 'tool.exe'), 'ok', 'при запуске без подтверждения программа открывается')
    T.Eq(box.Call('cfg.runPolicy', 'ask')[3], 'ask', 'ужесточение правила вопросов не требует')
    asked := glue.asked.Length
    T.Eq(box.Code('shell.open', 'script.CMD'), 'denied', 'открытие сценария — это запуск: без согласия отклонено')
    T.Ok(glue.asked.Length = asked + 1 && InStr(glue.asked[asked + 1], 'script.CMD'), 'в вопросе назван открываемый файл')
    T.Eq(box.Code('shell.open', 'noext'), 'denied', 'файл без расширения — тоже запуск')
    T.Eq(box.Code('shell.open', 'doc.pdf'), 'ok', 'документ по-прежнему открывается без вопроса')
    T.Eq(box.Call('cfg.runPolicy', 'deny')[3], 'deny', 'запуск выключается без вопросов')
    T.Eq(box.Code('shell.open', 'tool.exe'), 'run_disabled', 'при выключенном запуске программа не открывается')
    T.Eq(box.Code('shell.open', 'нет.pdf'), 'not_found', 'несуществующий файл не открывается')

    ; Права администратора: команды run доступны только с полным доверием.
    core.isElevated := 1
    glue.confirms.Push(true)
    T.Eq(box.Call('cfg.runPolicy', 'allow')[3], 'allow', 'с правами администратора правило запуска ослабить можно')
    T.Eq(box.Code('proc.run', 'echo 1'), 'run_disabled', 'с правами администратора без полного доверия запуск отключён')
    T.Eq(box.Code('shell.open', 'tool.exe'), 'run_disabled', 'с правами администратора без полного доверия программы не открываются')
    T.Eq(box.Code('shell.open', 'doc.pdf'), 'ok', 'документы открываются и с правами администратора')
    T.Eq(box.Code('cfg.fullTrust', '1'), 'denied', 'полное доверие без согласия в окне Windows не включается')
    glue.confirms.Push(true)
    T.Eq(box.Call('cfg.fullTrust', '1')[3], '1', 'с правами администратора полное доверие включается')
    T.Ok(InStr(glue.asked[glue.asked.Length], 'правами администратора'), 'вопрос о полном доверии предупреждает о правах администратора')
    T.Eq(box.Code('proc.run', 'echo 1'), 'ok', 'с полным доверием команды run выполняются и с правами администратора')
    T.Eq(box.Code('shell.open', 'tool.exe'), 'ok', 'с полным доверием программы открываются и с правами администратора')
    T.Eq(box.Call('cfg.fullTrust', '0')[3], '0', 'выключение полного доверия вопросов не требует')
    T.Eq(box.Code('proc.run', 'echo 1'), 'run_disabled', 'после выключения полного доверия запуск снова отключён')
    T.Eq(box.Call('cfg.runPolicy', 'ask')[3], 'ask', 'с правами администратора правило запуска менять можно')
    T.Eq(box.Call('cfg.runPolicy')[4], 1, 'панель узнаёт о правах администратора')
    core.isElevated := 0
    T.Ok(StrLen(HandsCore.ForDialog(Repeat('x', 5000))) < 1600 && !InStr(HandsCore.ForDialog('a`nb'), '`n'), 'текст для окна подтверждения укорочен и без управляющих знаков')

    ; Полное доверие: включение требует окна Windows, выключение — нет.
    T.Eq(box.Call('cfg.fullTrust')[3], '0', 'по умолчанию полное доверие выключено')
    T.Eq(box.Code('cfg.fullTrust', '2'), 'bad_args', 'полное доверие: только 0 или 1')
    T.Eq(box.Code('cfg.fullTrust', '1'), 'denied', 'включение без согласия в окне Windows отклонено')
    glue.confirms.Push(true)
    T.Eq(box.Call('cfg.fullTrust', '1')[3], '1', 'включение с согласием')
    T.Ok(InStr(glue.asked[glue.asked.Length], 'Полное доверие'), 'вопрос о включении содержит предупреждение об опасности')
    ; При полном доверии proc.run не вызывает окно Windows, но CheckRunAllowed действует.
    asked := glue.asked.Length
    reply := box.Call('proc.run', 'echo trusted')
    T.Eq(reply[2] '|' reply[3], 'ok|0', 'команда выполнена при полном доверии')
    T.Eq(glue.asked.Length, asked, 'окно Windows не показано при полном доверии')
    T.Eq(HandsCore(box.data, glue).fullTrust, true, 'полное доверие запоминается между запусками')
    ; Выключение подтверждения не требует.
    asked := glue.asked.Length
    T.Eq(box.Call('cfg.fullTrust', '0')[3], '0', 'выключение без вопроса')
    T.Eq(glue.asked.Length, asked, 'выключение не вызывает окно Windows')
    ; После выключения окно Windows снова показывается.
    T.Eq(box.Code('proc.run', 'echo untrusted'), 'denied', 'после выключения полного доверия запуск без согласия отклонён')
    box.Cleanup()
}
TestRun()

; ───────────── хранилище панели и обмен сообщениями ─────────────
TestStoreAndDispatch() {
    box := Rig('store')
    core := box.core
    glue := box.glue
    T.Eq(box.Call('store.get', 'settings')[3], '', 'пустой раздел читается как пустая строка')
    text := '{"имя":"значение 😀","строки":"a\nb"}'
    T.Eq(box.Code('store.set', 'profiles', text), 'ok', 'раздел записывается')
    T.Eq(box.Call('store.get', 'profiles')[3], text, 'и читается без изменений')
    T.Eq(HandsCore(box.data, glue).OpStoreGet('x', ['profiles'])[1], text, 'раздел переживает перезапуск')
    T.Eq(box.Code('store.get', 'passwords'), 'bad_args', 'неизвестный раздел отклонён')
    T.Eq(box.Code('store.set', '..\config', 'x'), 'bad_args', 'имя раздела не может быть путём')
    core.maxStoreChars := 10
    T.Eq(box.Code('store.set', 'settings', '12345678901'), 'too_big', 'слишком большой раздел отклонён')
    core.maxStoreChars := 4 * 1024 * 1024
    T.Eq(box.Code('store.append', 'journal', 'строка`r`nс переводом'), 'ok', 'журнал дополняется')
    T.Eq(box.Call('store.get', 'journal')[3], 'строка с переводом`n', 'запись журнала — всегда одна строка')
    T.Eq(box.Code('store.set', 'journal', 'x'), 'bad_args', 'журнал нельзя переписать')
    T.Eq(box.Code('store.append', 'settings', 'x'), 'bad_args', 'дополнять можно только журнал')
    big := Repeat('запись журнала номер такой-то ', 40)
    Loop 1200
        core.OpStoreAppend('x', ['journal', A_Index ' ' big])
    size := FileGetSize(core.storeDir '\journal.txt')
    T.Ok(size < 2600000, 'журнал не растёт бесконечно')
    journal := box.Call('store.get', 'journal')[3]
    T.Ok(InStr(journal, '1200 запись') && !InStr(journal, '`n1 запись') && RegExMatch(journal, '^\d+ запись'), 'остались последние записи, начало — с целой строки')

    ; Запросы и ответы.
    before := glue.sent.Length
    core.Dispatch('не сообщение')
    core.Dispatch(Frames.Encode('плохой номер', 'hello'))
    core.Dispatch(Frames.Encode('r1'))
    T.Eq(glue.sent.Length, before, 'на непонятное сообщение ответа нет')
    T.Ok(InStr(FileRead(box.data '\host.log', 'UTF-8'), 'bad-request'), 'но оно записано в host.log')
    T.Eq(box.Code('fs.nope'), 'unknown_op', 'неизвестная операция — ошибка')
    T.Eq(box.Code('fs.read'), 'bad_args', 'слишком мало аргументов — ошибка')
    T.Eq(box.Code('fs.read', 'a', 'b'), 'bad_args', 'слишком много аргументов — ошибка')
    reply := box.Call('test.echo', 'x', 'y')
    T.Eq(reply[2] '|' reply[3] '|' reply[4], 'ok|x|y', 'операции окна выполняет клей')
    reply := box.Call('hello')
    T.Eq(reply[3] '|' reply[7] '|' reply[9] '|' reply[10] '|' reply[11], HandsCore.Version '|deny|0|0|0', 'hello: версия, правило запуска, права, сетевая папка, полное доверие')

    ; Очередь: сообщения панели и страницы чата обрабатываются по порядку, позже.
    before := glue.sent.Length
    core.FromPanel(Frames.Encode('q1', 'hello'))
    core.FromChat('{"t":"blocks","команда":"fs.delete"}')
    core.FromPanel(Frames.Encode('q2', 'store.get', 'settings'))
    T.Eq(glue.sent.Length, before, 'обработчик события ничего не выполняет сам')
    core.Pump()
    T.Eq(glue.sent.Length, before + 3, 'после — выполнено всё')
    relayed := Frames.Decode(glue.sent[before + 2])
    T.Eq(relayed.Length '|' relayed[1] '|' relayed[2] '|' relayed[3], '3|!|chat|{"t":"blocks","команда":"fs.delete"}', 'сообщение страницы чата не разбирается, а пересылается панели как данные')
    ; Сообщение страницы чата, выглядящее как запрос, запросом не становится.
    before := glue.sent.Length
    core.FromChat(Frames.Encode('x1', 'fs.write', 'evil.txt', 'x'))
    core.Pump()
    T.Eq(Frames.Decode(glue.sent[before + 1])[1], '!', 'запрос, присланный страницей чата, не выполняется')
    core.queue := []
    Loop core.maxQueue + 50
        core.FromChat('x')
    T.Eq(core.queue.Length, core.maxQueue, 'очередь сообщений страницы чата ограничена')
    core.queue := []
    core.FromChat(Repeat('x', 4 * 1024 * 1024 + 1))
    before := glue.sent.Length
    core.Pump()
    T.Eq(glue.sent.Length, before, 'слишком большое сообщение страницы чата отбрасывается')
    core.Emit('chatnav', 'https://example.com/', 1, 0)
    T.Eq(glue.sent[glue.sent.Length], Frames.Encode('!', 'chatnav', 'https://example.com/', 1, 0), 'события окна уходят панели')
    box.Cleanup()
}
TestStoreAndDispatch()

; ───────────── общий сценарий-договор с моделью хоста ─────────────
TestContract() {
    box := Rig('contract')
    box.core.SetRoot(box.ws)
    count := 0
    failed := 0
    for number, line in StrSplit(FileRead(A_ScriptDir '\..\vectors\host-contract.tsv', 'UTF-8'), '`n', '`r') {
        if line == '' || SubStr(line, 1, 1) == '#'
            continue
        part := StrSplit(line, '`t')
        if part[1] == '@confirm' {
            box.glue.confirms.Push(part[2] == 'да')
            continue
        }
        request := []
        expected := []
        target := request
        for field in part {
            if field == '=>' && target == request {
                target := expected
                continue
            }
            target.Push(field)
        }
        args := []
        for field in request {
            if A_Index > 1
                args.Push(DecodeField(field))
        }
        reply := box.Call(request[1], args*)
        reply.RemoveAt(1)
        problem := ''
        if reply[1] !== expected[1] {
            problem := 'ожидалось ' expected[1] ', получено ' reply[1] (reply.Length > 1 ? ' ' reply[2] : '')
        } else if expected[1] == 'err' {
            if reply[2] !== expected[2]
                problem := 'ожидался код ' expected[2] ', получен ' reply[2]
        } else if reply.Length != expected.Length {
            problem := 'ожидалось значений: ' (expected.Length - 1) ', получено: ' (reply.Length - 1)
        } else {
            for want in expected {
                got := reply[A_Index]
                if want == '*'
                    continue
                if SubStr(want, 1, 1) == '~' {
                    if !RegExMatch(got, SubStr(want, 2))
                        problem := 'значение ' (A_Index - 1) ' не подходит под ' want ': ' T.Show(got)
                } else if got !== DecodeField(want) {
                    problem := 'значение ' (A_Index - 1) ': ожидалось ' T.Show(DecodeField(want)) ', получено ' T.Show(got)
                }
            }
        }
        count += 1
        if problem != '' {
            failed += 1
            T.Ok(false, 'договор, строка ' number ': ' StrReplace(line, '`t', ' | ') ' — ' problem)
        }
    }
    T.Ok(count >= 95 && failed = 0, 'ядро проходит общий сценарий-договор (' count ' запросов)')
    box.Cleanup()
}
TestContract()

try DirDelete(RTrim(EnvGet('USERPROFILE'), '\') '\.chathands-test')
T.Done()
