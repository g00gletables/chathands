; ChatHands — ядро хоста: проводной формат, правила путей, файлы, программы, хранилище.
;
; Окон и браузера здесь нет. Ядро получает запросы панели строкой (FromPanel), выполняет
; их и отвечает через «клей» — объект с методами:
;   PostPanel(строка)            отправить строку панели;
;   PickFolder(начало)           диалог выбора папки, '' — отказ;
;   Confirm(заголовок, вопрос)   вопрос в окне Windows, true — «Да»;
;   ShellOpen(путь)              открыть файл или папку;
;   HostOp(операция, поля, id)   операции окна; 'unknown' — такой нет.
; Настоящий клей — HandsApp (app.ahk), в тестах — заглушка.
;
; Главные правила, которые ядро соблюдает независимо от панели:
;   • любой путь проходит через Resolve и не может выйти из рабочей папки;
;   • удаление и замена — только через корзину Windows;
;   • запуск программ выключен, пока пользователь не включит его в окне Windows.

#Requires AutoHotkey v2.0

class HandsError extends Error {
    __New(code, message) {
        super.__New(message)
        this.Code := code
    }
}

; ───────────────────────── проводной формат ─────────────────────────
; Сообщение — поля «длина:значение» подряд; длина — в единицах UTF-16.
class Frames {
    static Encode(values*) {
        return Frames.EncodeList(values)
    }

    static EncodeList(list) {
        out := ''
        for value in list {
            text := String(value)
            out .= StrLen(text) ':' text
        }
        return out
    }

    static Decode(packed) {
        fields := []
        pos := 1
        total := StrLen(packed)
        while pos <= total {
            colon := InStr(packed, ':', true, pos)
            if !colon || colon = pos || colon - pos > 8
                throw HandsError('bad_frame', 'повреждённое сообщение')
            digits := SubStr(packed, pos, colon - pos)
            if !RegExMatch(digits, '^[0-9]+$')
                throw HandsError('bad_frame', 'повреждённое сообщение')
            length := Integer(digits)
            if colon + length > total
                throw HandsError('bad_frame', 'повреждённое сообщение')
            fields.Push(SubStr(packed, colon + 1, length))
            pos := colon + 1 + length
        }
        return fields
    }
}

; ───────────────────────── пути ─────────────────────────
class HandsPaths {
    static Reserved := HandsPaths.MakeReserved()

    static MakeReserved() {
        names := Map()
        for name in ['CON', 'PRN', 'AUX', 'NUL', 'CONIN$', 'CONOUT$', 'CLOCK$']
            names[name] := true
        for digit in ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9', '¹', '²', '³'] {
            names['COM' digit] := true
            names['LPT' digit] := true
        }
        return names
    }

    ; Путь от панели → путь от рабочей папки с обратными чертами ('' — сама папка).
    ; Те же правила — в web\shared\paths.js; общий набор примеров — tests\vectors\paths.tsv.
    static Normalize(input, root := '') {
        text := String(input)
        if StrLen(text) > 1000
            throw HandsError('path_too_long', 'слишком длинный путь')
        if RegExMatch(text, '[\x00-\x1F\x7F]')
            throw HandsError('bad_char', 'в пути есть управляющий знак')
        text := StrReplace(text, '/', '\')
        ; Полный путь внутри рабочей папки принимается: её начало отбрасывается.
        if root != '' {
            if HandsPaths.Same(text, root)
                return ''
            if HandsPaths.IsInside(text, root)
                text := SubStr(text, StrLen(root) + 2)
        }
        if SubStr(text, 1, 1) == '\'
            throw HandsError('absolute', 'путь должен быть относительным — от рабочей папки')
        if InStr(text, ':')
            throw HandsError('bad_colon', 'двоеточие в пути недопустимо: пути задаются от рабочей папки, без буквы диска')
        parts := []
        for seg in StrSplit(text, '\') {
            if seg == '' || seg == '.'
                continue
            if seg == '..'
                throw HandsError('traversal', 'выход из рабочей папки через «..» запрещён')
            if RegExMatch(seg, '[*?"<>|]')
                throw HandsError('bad_char', 'в имени есть недопустимый знак: ' seg)
            last := SubStr(seg, -1)
            if last == '.' || last == ' '
                throw HandsError('bad_name', 'имя не может оканчиваться точкой или пробелом: ' seg)
            if StrLen(seg) > 255
                throw HandsError('bad_name', 'слишком длинное имя')
            stem := StrUpper(RTrim(StrSplit(seg, '.')[1], ' '))
            if HandsPaths.Reserved.Has(stem)
                throw HandsError('reserved_name', 'это имя устройства Windows, а не файла: ' seg)
            parts.Push(seg)
        }
        if parts.Length > 32
            throw HandsError('too_deep', 'слишком глубокая вложенность')
        rel := ''
        for seg in parts
            rel .= (A_Index > 1 ? '\' : '') seg
        return rel
    }

    ; 1 — объект по этому пути является ссылкой или точкой соединения (ведёт в другое
    ; место), 0 — обычный объект или его нет. Облачные заглушки OneDrive ссылками не
    ; считаются: у них другой тег.
    static LinkKind(target) {
        attr := DllCall('GetFileAttributesW', 'str', target, 'uint')
        if attr = 0xFFFFFFFF || !(attr & 0x400)
            return 0
        findData := Buffer(592, 0)
        handle := DllCall('FindFirstFileW', 'str', target, 'ptr', findData, 'ptr')
        if handle = -1
            return 1
        DllCall('FindClose', 'ptr', handle)
        return (NumGet(findData, 36, 'uint') & 0x20000000) ? 1 : 0
    }

    static FullPath(target) {
        need := DllCall('GetFullPathNameW', 'str', target, 'uint', 0, 'ptr', 0, 'ptr', 0, 'uint')
        if !need
            throw HandsError('bad_path', 'путь не удалось разобрать')
        buf := Buffer(need * 2 + 2, 0)
        DllCall('GetFullPathNameW', 'str', target, 'uint', need, 'ptr', buf, 'ptr', 0, 'uint')
        return RTrim(StrGet(buf, 'UTF-16'), '\')
    }

    ; Заменяет короткие имена вида PROGRA~1 настоящими. Для ещё не существующего пути
    ; преобразуется та его часть, которая существует.
    static LongPath(target) {
        existing := target
        rest := ''
        while existing != '' && !FileExist(existing) {
            SplitPath(existing, &name, &dir)
            if dir == '' || dir == existing
                break
            rest := '\' name rest
            existing := dir
        }
        buf := Buffer(2048, 0)
        got := DllCall('GetLongPathNameW', 'str', existing, 'ptr', buf, 'uint', 1024, 'uint')
        if got > 0 && got < 1024
            existing := StrGet(buf, 'UTF-16')
        return RTrim(existing, '\') rest
    }

    ; Сравнение так, как сравнивает имена файловая система: без учёта регистра любых букв.
    static SameText(a, b) {
        return DllCall('CompareStringOrdinal', 'str', a, 'int', -1, 'str', b, 'int', -1, 'int', 1, 'int') = 2
    }

    static Same(a, b) {
        return HandsPaths.SameText(RTrim(a, '\'), RTrim(b, '\'))
    }

    ; path лежит внутри folder (но не совпадает с ней).
    static IsInside(path, folder) {
        folder := RTrim(folder, '\')
        size := StrLen(folder)
        if StrLen(path) <= size + 1 || SubStr(path, size + 1, 1) != '\'
            return false
        return HandsPaths.SameText(SubStr(path, 1, size), folder)
    }
}

; ───────────────────────── текст и кодировки ─────────────────────────
class HandsText {
    ; Байты файла → {text, enc}. Кодировки: utf-8, utf-8-bom, utf-16le, cpNNN.
    static Decode(raw, size) {
        if size >= 2 && NumGet(raw, 0, 'ushort') = 0xFEFF {
            count := (size - 2) // 2
            if Mod(size, 2)
                throw HandsError('binary', 'это не текстовый файл')
            ; Копия с нулевым знаком в конце: по ней видно, нет ли нулевых знаков внутри.
            copy := Buffer((count + 1) * 2, 0)
            if count
                DllCall('RtlMoveMemory', 'ptr', copy, 'ptr', raw.Ptr + 2, 'uptr', count * 2)
            if DllCall('lstrlenW', 'ptr', copy, 'int') < count
                throw HandsError('binary', 'это не текстовый файл')
            return {text: StrGet(copy, count, 'UTF-16'), enc: 'utf-16le'}
        }
        if size >= 2 && NumGet(raw, 0, 'ushort') = 0xFFFE
            throw HandsError('unsupported_encoding', 'кодировка UTF-16 BE не поддерживается')
        if DllCall('msvcrt\memchr', 'ptr', raw, 'int', 0, 'uptr', size, 'cdecl ptr')
            throw HandsError('binary', 'это не текстовый файл (в нём есть нулевые байты)')
        if size >= 3 && NumGet(raw, 0, 'uchar') = 0xEF && NumGet(raw, 1, 'uchar') = 0xBB && NumGet(raw, 2, 'uchar') = 0xBF {
            if !HandsText.FromBytes(raw.Ptr + 3, size - 3, 65001, true, &text)
                throw HandsError('binary', 'файл помечен как UTF-8, но содержит неверные последовательности')
            return {text: text, enc: 'utf-8-bom'}
        }
        if HandsText.FromBytes(raw.Ptr, size, 65001, true, &text)
            return {text: text, enc: 'utf-8'}
        page := DllCall('GetACP', 'uint')
        HandsText.FromBytes(raw.Ptr, size, page, false, &text)
        return {text: text, enc: 'cp' page}
    }

    ; Байты в кодовой странице → строка. strict: неверная последовательность — отказ (false).
    static FromBytes(ptr, size, page, strict, &text) {
        text := ''
        if size <= 0
            return true
        flags := strict ? 8 : 0
        need := DllCall('MultiByteToWideChar', 'uint', page, 'uint', flags, 'ptr', ptr, 'int', size, 'ptr', 0, 'int', 0, 'int')
        if need <= 0
            return false
        buf := Buffer(need * 2 + 2, 0)
        DllCall('MultiByteToWideChar', 'uint', page, 'uint', flags, 'ptr', ptr, 'int', size, 'ptr', buf, 'int', need, 'int')
        ; Нулевой знак оборвал бы строку: он заменяется знаком «неизвестный символ».
        cursor := buf.Ptr
        left := need
        while left > 0 {
            run := DllCall('lstrlenW', 'ptr', cursor, 'int')
            if run >= left
                break
            NumPut('ushort', 0xFFFD, cursor + run * 2)
            cursor += (run + 1) * 2
            left -= run + 1
        }
        text := StrGet(buf, need, 'UTF-16')
        return true
    }

    static PageOf(enc) {
        switch StrLower(enc) {
            case 'utf-8', 'utf-8-bom': return 65001
            case 'ansi': return DllCall('GetACP', 'uint')
            case 'oem': return DllCall('GetOEMCP', 'uint')
        }
        if RegExMatch(enc, 'i)^cp(\d{3,5})$', &found) && DllCall('IsValidCodePage', 'uint', Integer(found[1]), 'int')
            return Integer(found[1])
        throw HandsError('bad_encoding', 'неизвестная кодировка: ' enc ' (поддерживаются utf-8, utf-8-bom, utf-16le, ansi, oem, cpNNN)')
    }

    ; Строка → байты в заданной кодировке. Текст, который нельзя записать без потерь, отклоняется.
    static Encode(text, enc, withBom := 1) {
        enc := StrLower(enc)
        length := StrLen(text)
        if enc == 'utf-16le' || enc == 'utf-16' {
            head := withBom ? 2 : 0
            bytes := Buffer(head + length * 2, 0)
            if withBom
                NumPut('ushort', 0xFEFF, bytes)
            if length
                DllCall('RtlMoveMemory', 'ptr', bytes.Ptr + head, 'str', text, 'uptr', length * 2)
            return bytes
        }
        page := HandsText.PageOf(enc)
        head := (enc == 'utf-8-bom' && withBom) ? 3 : 0
        need := 0
        lost := 0
        if length {
            if page = 65001
                need := DllCall('WideCharToMultiByte', 'uint', page, 'uint', 0x80, 'str', text, 'int', length, 'ptr', 0, 'int', 0, 'ptr', 0, 'ptr', 0, 'int')
            else
                need := DllCall('WideCharToMultiByte', 'uint', page, 'uint', 0x400, 'str', text, 'int', length, 'ptr', 0, 'int', 0, 'ptr', 0, 'int*', &lost, 'int')
            if need <= 0 || lost
                throw HandsError('encode_failed', 'этот текст нельзя записать в кодировке ' enc ' без потерь; укажите кодировку utf-8')
        }
        bytes := Buffer(head + need, 0)
        if head {
            NumPut('uchar', 0xEF, 'uchar', 0xBB, 'uchar', 0xBF, bytes)
        }
        if need
            DllCall('WideCharToMultiByte', 'uint', page, 'uint', page = 65001 ? 0x80 : 0x400, 'str', text, 'int', length, 'ptr', bytes.Ptr + head, 'int', need, 'ptr', 0, 'ptr', 0, 'int')
        return bytes
    }

    ; Вид переводов строк: crlf, lf или '' (переводов строк нет). В смешанном тексте — тот, которого больше.
    static EolOf(text) {
        StrReplace(text, '`n', , true, &all)
        if !all
            return ''
        StrReplace(text, '`r`n', , true, &windows)
        return windows * 2 >= all ? 'crlf' : 'lf'
    }

    static ApplyEol(text, eol) {
        if eol == 'keep'
            return text
        text := StrReplace(text, '`r`n', '`n')
        return eol == 'crlf' ? StrReplace(text, '`n', '`r`n') : text
    }

    ; Вывод программы → текст: UTF-8, если это верный UTF-8, иначе кодовая страница консоли.
    static FromOutput(ptr, size) {
        if size <= 0
            return ''
        if HandsText.FromBytes(ptr, size, 65001, true, &text)
            return text
        HandsText.FromBytes(ptr, size, DllCall('GetOEMCP', 'uint'), false, &text)
        return text
    }
}

; ───────────────────────── ядро ─────────────────────────
class HandsCore {
    static Version := '0.2.78'

    ; Типы файлов, которые команда open открывает без включённого запуска программ.
    static SafeOpenTypes := HandsCore.MakeSet('txt md log csv tsv json xml yaml yml ini pdf png jpg jpeg gif bmp webp docx xlsx pptx rtf odt ods odp html htm')

    static StoreKeys := HandsCore.MakeSet('settings profiles prompts memory blockStart journal')

    ; операция → [наименьшее число аргументов, наибольшее, метод]
    static Ops := Map(
        'hello', [0, 0, 'OpHello'],
        'ws.choose', [0, 0, 'OpWsChoose'],
        'ws.reveal', [0, 0, 'OpWsReveal'],
        'fs.stat', [1, 1, 'OpFsStat'],
        'fs.list', [1, 4, 'OpFsList'],
        'fs.read', [1, 1, 'OpFsRead'],
        'fs.write', [2, 5, 'OpFsWrite'],
        'fs.mkdir', [1, 1, 'OpFsMkdir'],
        'fs.move', [2, 3, 'OpFsMove'],
        'fs.copy', [2, 3, 'OpFsCopy'],
        'fs.delete', [1, 1, 'OpFsDelete'],
        'proc.run', [1, 3, 'OpProcRun'],
        'proc.stop', [0, 0, 'OpProcStop'],
        'shell.open', [1, 2, 'OpShellOpen'],
        'store.get', [1, 1, 'OpStoreGet'],
        'store.set', [2, 2, 'OpStoreSet'],
        'store.append', [2, 2, 'OpStoreAppend'],
        'cfg.runPolicy', [0, 1, 'OpCfgRunPolicy'],
        'cfg.fullTrust', [0, 1, 'OpCfgFullTrust'])

    static MakeSet(words) {
        set := Map()
        for word in StrSplit(words, ' ')
            set[word] := true
        return set
    }

    __New(dataDir, glue, appDir := '') {
        this.glue := glue
        this.dataDir := HandsPaths.LongPath(HandsPaths.FullPath(dataDir))
        this.appDir := appDir == '' ? '' : HandsPaths.LongPath(HandsPaths.FullPath(appDir))
        this.storeDir := this.dataDir '\store'
        this.tmpDir := this.dataDir '\tmp'
        this.iniPath := this.dataDir '\config.ini'
        DirCreate(this.storeDir)
        DirCreate(this.tmpDir)
        ; Файл настроек создаётся в UTF-16: иначе русские буквы в пути к рабочей папке
        ; зависели бы от кодовой страницы Windows.
        if !FileExist(this.iniPath)
            FileAppend('', this.iniPath, 'UTF-16')
        try FileDelete(this.tmpDir '\run-*.txt')
        this.protectedDirs := [this.dataDir]
        if this.appDir != '' {
            this.protectedDirs.Push(this.appDir)
            this.PrependRuntimePath()
        }
        this.isElevated := A_IsAdmin ? 1 : 0
        this.recycler := 0
        this.queue := []
        this.maxQueue := 2000
        this.jobs := Map()
        this.lingering := []
        this.pumpTimer := ObjBindMethod(this, 'Pump')
        this.jobTimer := ObjBindMethod(this, 'CheckJobs')
        this.maxListEntries := 5000
        this.maxWriteChars := 8 * 1024 * 1024
        this.maxStoreChars := 4 * 1024 * 1024
        this.maxReadBytes := this.Limit('maxReadBytes', 8 * 1024 * 1024, 1024, 64 * 1024 * 1024)
        this.maxOutputBytes := this.Limit('maxOutputBytes', 256 * 1024, 4096, 4 * 1024 * 1024)
        this.maxRunSeconds := this.Limit('maxRunSeconds', 600, 5, 86400)
        policy := IniRead(this.iniPath, 'run', 'policy', 'deny')
        this.runPolicy := (policy == 'ask' || policy == 'allow') ? policy : 'deny'
        this.fullTrust := IniRead(this.iniPath, 'run', 'fullTrust', '0') == '1'
        this.root := ''
        this.networkRoot := false
        saved := IniRead(this.iniPath, 'workspace', 'root', '')
        if saved != '' {
            try this.root := this.CheckRoot(saved)
        }
    }

    PrependRuntimePath() {
        extra := []
        for sub in ['bin\node', 'bin\python', 'bin\python\Scripts'] {
            dir := this.appDir '\' sub
            if DirExist(dir)
                extra.Push(dir)
        }
        if !extra.Length
            return
        cur := EnvGet('PATH')
        prefix := ''
        for dir in extra {
            if !InStr(';' cur ';', ';' dir ';')
                prefix .= dir ';'
        }
        if prefix != ''
            EnvSet('PATH', prefix cur)
    }

    Limit(name, fallback, low, high) {
        value := IniRead(this.iniPath, 'limits', name, '')
        if !RegExMatch(value, '^\d{1,10}$')
            return fallback
        return Min(Max(Integer(value), low), high)
    }

    ; Непредвиденное записывается в host.log; сам журнал не должен ничего ломать.
    Log(tag, detail) {
        try {
            text := detail is Error ? Type(detail) ': ' detail.Message ' [' detail.File ':' detail.Line ']' : String(detail)
            logPath := this.dataDir '\host.log'
            if FileExist(logPath) && FileGetSize(logPath) > 1024 * 1024
                FileDelete(logPath)
            FileAppend(FormatTime(, 'yyyy-MM-dd HH:mm:ss') ' ' tag ' ' text '`n', logPath, 'UTF-8-RAW')
        }
    }

    ; ───────────────────────── обмен сообщениями ─────────────────────────

    ; Сообщения только ставятся в очередь: обработчик события браузера возвращается сразу,
    ; а работа идёт позже, по таймеру.
    FromPanel(packed) {
        this.queue.Push(['panel', packed])
        SetTimer(this.pumpTimer, -1)
    }

    ; Страница чата может слать сообщения без ограничений; очередь не должна расти
    ; бесконечно, поэтому при переполнении её сообщения отбрасываются.
    FromChat(packed) {
        if this.queue.Length >= this.maxQueue
            return
        this.queue.Push(['chat', packed])
        SetTimer(this.pumpTimer, -1)
    }

    Pump() {
        while this.queue.Length {
            item := this.queue.RemoveAt(1)
            try {
                if item[1] == 'chat'
                    this.RelayChat(item[2])
                else
                    this.Dispatch(item[2])
            } catch Any as err {
                this.Log('pump', err)
            }
        }
    }

    ; Страница чата недоверенная: её сообщение не разбирается, а только пересылается
    ; панели как данные.
    RelayChat(packed) {
        if StrLen(packed) > 4 * 1024 * 1024
            return
        this.glue.PostPanel(Frames.Encode('!', 'chat', packed))
    }

    Emit(kind, values*) {
        this.glue.PostPanel(Frames.EncodeList(['!', kind, values*]))
    }

    Dispatch(packed) {
        reqId := ''
        try {
            fields := Frames.Decode(packed)
            if fields.Length < 2
                throw HandsError('bad_request', 'пустой запрос')
            if !RegExMatch(fields[1], '^[A-Za-z0-9_-]{1,24}$')
                throw HandsError('bad_request', 'неверный номер запроса')
            reqId := fields[1]
            op := fields[2]
            fields.RemoveAt(1, 2)
            result := this.Execute(op, fields, reqId)
            ; Пустая строка вместо массива — ответ придёт позже (proc.run, chat.cdp).
            if result is Array
                this.ReplyOk(reqId, result)
        } catch Any as err {
            if reqId != ''
                this.ReplyErr(reqId, err)
            else
                this.Log('bad-request', err)
        }
    }

    Execute(op, a, reqId) {
        if !HandsCore.Ops.Has(op) {
            result := this.glue.HostOp(op, a, reqId)
            if result is String && result == 'unknown'
                throw HandsError('unknown_op', 'неизвестная операция: ' SubStr(op, 1, 60))
            return result
        }
        spec := HandsCore.Ops[op]
        if a.Length < spec[1] || a.Length > spec[2]
            throw HandsError('bad_args', 'неверное число аргументов для ' op)
        return this.%spec[3]%(reqId, a)
    }

    ReplyOk(reqId, values) {
        this.glue.PostPanel(Frames.EncodeList([reqId, 'ok', values*]))
    }

    ReplyErr(reqId, err) {
        if err is HandsError {
            code := err.Code
            text := err.Message
        } else {
            this.Log('op', err)
            code := err is OSError ? 'os_error' : 'internal'
            text := err is Error ? err.Message : String(err)
        }
        this.glue.PostPanel(Frames.EncodeList([reqId, 'err', code, text]))
    }

    ; ───────────────────────── рабочая папка и пути ─────────────────────────

    ; Проверяет, годится ли папка в рабочие, и возвращает её полный путь.
    static IsRemotePath(path) {
        ; DRIVE_REMOTE=4: UNC-путь или подключённый сетевой диск.
        probe := StrReplace(path, '\\?\UNC\', '\\')
        probe := StrReplace(probe, '\\?\', '')
        if RegExMatch(probe, 'i)^([a-z]:)')
            probe := SubStr(probe, 1, 2) '\'
        return DllCall('kernel32\GetDriveTypeW', 'str', probe, 'uint') = 4
    }

    CheckRoot(candidate) {
        path := Trim(String(candidate))
        if path == ''
            throw HandsError('bad_root', 'папка не указана')
        isUnc := SubStr(path, 1, 2) == '\\'
        if !isUnc && !RegExMatch(path, 'i)^[a-z]:[\\/]')
            throw HandsError('bad_root', 'нужен полный путь к папке')
        networkRoot := isUnc || HandsCore.IsRemotePath(path)
        path := HandsPaths.FullPath(path)
        if !isUnc && StrLen(path) < 4
            throw HandsError('bad_root', 'корень диска рабочей папкой быть не может: выберите отдельную папку')
        if !InStr(FileExist(path), 'D')
            throw HandsError('bad_root', 'такой папки нет: ' path)
        path := HandsPaths.LongPath(path)
        ; Системные места: ни они сами, ни что-либо внутри них.
        profile := RTrim(EnvGet('USERPROFILE'), '\')
        systemDirs := [A_WinDir, EnvGet('ProgramFiles'), EnvGet('ProgramFiles(x86)'), EnvGet('ProgramW6432'), EnvGet('ProgramData'), A_AppDataCommon]
        if profile != ''
            systemDirs.Push(profile '\AppData')
        for folder in systemDirs {
            folder := RTrim(folder, '\')
            if folder != '' && (HandsPaths.Same(path, folder) || HandsPaths.IsInside(path, folder))
                throw HandsError('bad_root', 'системная папка рабочей папкой быть не может: ' folder)
        }
        ; Профиль пользователя целиком и всё, что его содержит (например, C:\Users).
        if profile != '' && (HandsPaths.Same(path, profile) || HandsPaths.IsInside(profile, path))
            throw HandsError('bad_root', 'весь профиль пользователя рабочей папкой быть не может: выберите папку внутри него')
        ; Сам инструмент и его данные.
        for folder in this.protectedDirs {
            if HandsPaths.Same(path, folder) || HandsPaths.IsInside(path, folder)
                throw HandsError('bad_root', 'папка самого ChatHands или его данных рабочей папкой быть не может')
        }
        this.networkRoot := networkRoot
        return path
    }

    SetRoot(candidate) {
        this.root := this.CheckRoot(candidate)
        IniWrite(this.root, this.iniPath, 'workspace', 'root')
        return this.root
    }

    ; Служебные папки (сам инструмент и его данные) недоступны командам, даже если лежат
    ; внутри рабочей папки: иначе ИИ мог бы изменить инструмент или прочитать сохранённые
    ; входы на сайты.
    IsProtected(path) {
        for folder in this.protectedDirs {
            if HandsPaths.Same(path, folder) || HandsPaths.IsInside(path, folder)
                return true
        }
        return false
    }

    ; Папку, внутри которой лежит служебная, нельзя удалить, перенести или скопировать целиком.
    GuardTree(target) {
        for folder in this.protectedDirs {
            if HandsPaths.IsInside(folder, target)
                throw HandsError('protected', 'внутри этой папки находится служебная папка ChatHands: действие над ней целиком запрещено')
        }
    }

    ; Папку, внутри которой есть ссылка или точка соединения, нельзя целиком скопировать,
    ; удалить или заменить: такое действие затронуло бы и то место, куда ссылка ведёт, а
    ; оно может находиться вне рабочей папки. Перенос разрешён: это переименование, в
    ; содержимое папки оно не заглядывает.
    GuardLinks(folder) {
        pending := [folder]
        while pending.Length {
            current := pending.Pop()
            Loop Files, current '\*', 'FD' {
                entry := A_LoopFileFullPath
                if HandsPaths.LinkKind(entry)
                    throw HandsCore.LinkInside(this.RelOf(entry))
                if InStr(A_LoopFileAttrib, 'D')
                    pending.Push(entry)
            }
        }
    }

    static LinkInside(rel) {
        return HandsError('link_inside', 'внутри папки есть ссылка или точка соединения: ' rel
            . '. Такую папку нельзя целиком скопировать, удалить или заменить — работайте с её содержимым по частям')
    }

    ; Путь от панели → полный путь внутри рабочей папки. Единственный вход для всех
    ; файловых операций.
    Resolve(input, allowRoot := true) {
        if this.root == ''
            throw HandsError('no_workspace', 'рабочая папка не выбрана')
        rel := HandsPaths.Normalize(input, this.root)
        if rel == '' {
            if !allowRoot
                throw HandsError('root_not_allowed', 'эта операция не применяется к самой рабочей папке')
            return this.root
        }
        full := this.root '\' rel
        if StrLen(full) > 248
            throw HandsError('path_too_long', 'слишком длинный путь')
        probe := this.root
        for seg in StrSplit(rel, '\') {
            probe .= '\' seg
            if HandsPaths.LinkKind(probe)
                throw HandsError('link_in_path', 'в пути есть ссылка или точка соединения: ' seg)
        }
        ; Короткие имена (PROGRA~1) заменяются настоящими, чтобы служебную папку нельзя
        ; было назвать по-другому.
        canon := HandsPaths.LongPath(HandsPaths.FullPath(full))
        if !HandsPaths.IsInside(canon, this.root)
            throw HandsError('outside_workspace', 'путь выходит за пределы рабочей папки')
        if this.IsProtected(canon)
            throw HandsError('protected', 'служебная папка ChatHands недоступна')
        return canon
    }

    RelOf(full) {
        return StrReplace(SubStr(full, StrLen(this.root) + 2), '\', '/')
    }

    static KindOf(target) {
        attr := FileExist(target)
        if attr == ''
            return 'none'
        if HandsPaths.LinkKind(target)
            return 'link'
        return InStr(attr, 'D') ? 'dir' : 'file'
    }

    MustExist(target) {
        kind := HandsCore.KindOf(target)
        if kind == 'none'
            throw HandsError('not_found', 'не найдено: ' this.RelOf(target))
        return kind
    }

    static Flag(value) {
        return (value == '1' || value == 'true') ? 1 : 0
    }

    static Extension(name) {
        SplitPath(name, , , &ext)
        return StrLower(ext)
    }

    ; ───────────────────────── корзина ─────────────────────────

    ; Удаление и замена — только через корзину Windows. Свойство recycler позволяет
    ; тестам подставить замену там, где корзины нет (Wine).
    Recycle(target) {
        if this.recycler {
            (this.recycler)(target)
        } else {
            done := HandsCore.ShellFileOp(3, target, HandsCore.RecycleFlags)
        }
        ; Мерило успеха — объекта на прежнем месте больше нет. Если он остался (ошибка
        ; Windows, отказ пользователя в её собственном окне), действие не выполнено.
        if FileExist(target) {
            why := ''
            if IsSet(done)
                why := done.code ? ' (код Windows ' done.code ')' : done.aborted ? ' (действие отменено)' : ''
            throw HandsError('recycle_failed', 'не удалось отправить в корзину: ' this.RelOf(target) why)
        }
    }

    ; Признаки для отправки в корзину (те же, что у встроенной FileRecycle, плюс последний):
    ;   0x0004 — без окна хода работы;
    ;   0x0010 — без вопроса «переместить в корзину?»;
    ;   0x0040 — в корзину, а не насовсем;
    ;   0x4000 — если в корзину нельзя (она отключена, объект слишком велик), Windows сама
    ;            спросит пользователя, удалять ли безвозвратно;
    ;   0x2000 — только названный объект: без этого Windows вместе с файлом «страница.htm»
    ;            удалила бы и папку «страница_files» (и наоборот), которую никто не называл.
    static RecycleFlags := 0x6054

    ; Действие оболочки Windows над одним объектом (SHFileOperationW): 3 — удаление.
    ; Возвращает код ошибки (0 — успех) и признак «прервано».
    static ShellFileOp(action, target, flags) {
        ; Список путей заканчивается двумя нулевыми знаками.
        from := Buffer((StrLen(target) + 2) * 2, 0)
        StrPut(target, from, 'UTF-16')
        ; SHFILEOPSTRUCTW: в 32-разрядной Windows поля идут без выравнивания (30 байт),
        ; в 64-разрядной — с обычным выравниванием (56 байт).
        wide := A_PtrSize = 8
        op := Buffer(wide ? 56 : 30, 0)
        NumPut('uint', action, op, A_PtrSize)
        NumPut('ptr', from.Ptr, op, wide ? 16 : 8)
        NumPut('ushort', flags, op, wide ? 32 : 16)
        code := DllCall('shell32\SHFileOperationW', 'ptr', op, 'int')
        return {code: code, aborted: NumGet(op, wide ? 36 : 18, 'int') != 0}
    }

    ; ───────────────────────── операции: общее ─────────────────────────

    OpHello(reqId, a) {
        return [HandsCore.Version, A_AhkVersion, A_OSVersion, this.root, this.runPolicy, this.dataDir, this.isElevated, this.networkRoot, this.fullTrust ? '1' : '0']
    }

    OpWsChoose(reqId, a) {
        picked := this.glue.PickFolder(this.root)
        if picked == ''
            throw HandsError('cancelled', 'папка не выбрана')
        root := this.SetRoot(picked)
        return [root, this.networkRoot]
    }

    OpWsReveal(reqId, a) {
        if this.root == ''
            throw HandsError('no_workspace', 'рабочая папка не выбрана')
        this.glue.ShellOpen(this.root)
        return []
    }

    ; ───────────────────────── операции: файлы ─────────────────────────

    ; Ответ: вид (file, dir, none), размер, время изменения.
    OpFsStat(reqId, a) {
        full := this.Resolve(a[1])
        kind := HandsCore.KindOf(full)
        if kind == 'none'
            return ['none', 0, '']
        return [kind, kind == 'file' ? FileGetSize(full) : 0, FileGetTime(full, 'M')]
    }

    ; fs.list <папка> [вглубь 0|1] [лимит] [пропускать|имена|папок]
    ; Ответ: обрезано, число записей, строки «вид<TAB>размер<TAB>время<TAB>путь».
    OpFsList(reqId, a) {
        full := this.Resolve(a[1])
        if this.MustExist(full) != 'dir'
            throw HandsError('not_dir', 'это не папка: ' this.RelOf(full))
        state := {count: 0, limit: this.maxListEntries, truncated: 0, out: '', deep: a.Length >= 2 && HandsCore.Flag(a[2]), skip: Map()}
        if a.Length >= 3 && RegExMatch(a[3], '^\d{1,6}$')
            state.limit := Min(Max(Integer(a[3]), 1), this.maxListEntries)
        if a.Length >= 4 {
            for name in StrSplit(a[4], '|') {
                if name != ''
                    state.skip[StrLower(name)] := true
            }
        }
        this.ListInto(full, '', 0, state)
        return [state.truncated, state.count, state.out]
    }

    ListInto(folder, prefix, depth, state) {
        subfolders := []
        Loop Files, folder '\*', 'FD' {
            if state.count >= state.limit {
                state.truncated := 1
                return
            }
            entry := A_LoopFileFullPath
            if this.IsProtected(entry)
                continue
            isDir := InStr(A_LoopFileAttrib, 'D') ? 1 : 0
            isLink := HandsPaths.LinkKind(entry)
            state.count += 1
            state.out .= (isLink ? 'l' : isDir ? 'd' : 'f') '`t' (isDir ? 0 : A_LoopFileSize) '`t' A_LoopFileTimeModified '`t' prefix A_LoopFileName '`n'
            if isDir && !isLink && state.deep && depth < 12 && !state.skip.Has(StrLower(A_LoopFileName))
                subfolders.Push(A_LoopFileName)
        }
        for name in subfolders {
            if state.truncated
                return
            this.ListInto(folder '\' name, prefix name '/', depth + 1, state)
        }
    }

    ReadDecoded(full) {
        size := FileGetSize(full)
        if size > this.maxReadBytes
            throw HandsError('too_big', 'файл ' size ' байт больше предела ' this.maxReadBytes)
        if size = 0
            return {text: '', enc: 'utf-8'}
        raw := FileRead(full, 'RAW')
        return HandsText.Decode(raw, raw.Size)
    }

    ; Ответ: кодировка, вид переводов строк, текст (переводы строк приведены к \n).
    OpFsRead(reqId, a) {
        full := this.Resolve(a[1], false)
        kind := this.MustExist(full)
        if kind != 'file'
            throw HandsError('not_file', 'это не файл: ' this.RelOf(full))
        decoded := this.ReadDecoded(full)
        return [decoded.enc, HandsText.EolOf(decoded.text), StrReplace(decoded.text, '`r`n', '`n')]
    }

    ; fs.write <путь> <текст> [create|overwrite|append] [кодировка|auto] [crlf|lf|keep|auto]
    ; Ответ: размер файла, была ли прежняя версия отправлена в корзину, кодировка.
    OpFsWrite(reqId, a) {
        full := this.Resolve(a[1], false)
        content := a[2]
        mode := a.Length >= 3 ? a[3] : 'overwrite'
        enc := a.Length >= 4 ? a[4] : 'auto'
        eol := a.Length >= 5 ? a[5] : 'auto'
        if !(mode == 'create' || mode == 'overwrite' || mode == 'append')
            throw HandsError('bad_args', 'режим записи: create, overwrite или append')
        if !(eol == 'auto' || eol == 'crlf' || eol == 'lf' || eol == 'keep')
            throw HandsError('bad_args', 'переводы строк: auto, crlf, lf или keep')
        if StrLen(content) > this.maxWriteChars
            throw HandsError('too_big', 'слишком большой текст для одной записи')
        kind := HandsCore.KindOf(full)
        if kind == 'dir' || kind == 'link'
            throw HandsError('not_file', 'по этому пути находится папка или ссылка')
        exists := kind == 'file'
        if exists && mode == 'create'
            throw HandsError('exists', 'файл уже существует: ' this.RelOf(full))
        appending := exists && mode == 'append' && FileGetSize(full) > 0
        oldEnc := ''
        oldEol := ''
        if exists && (enc == 'auto' || eol == 'auto' || appending) {
            try {
                old := this.ReadDecoded(full)
                oldEnc := old.enc
                oldEol := HandsText.EolOf(old.text)
            } catch Any as err {
                ; Дописывать можно только к тексту; заменить можно и нетекстовый файл.
                if appending
                    throw err
            }
        }
        if enc == 'auto'
            enc := oldEnc != '' ? oldEnc : 'utf-8'
        if eol == 'auto'
            eol := oldEol != '' ? oldEol : 'crlf'
        bytes := HandsText.Encode(HandsText.ApplyEol(content, eol), enc, appending ? 0 : 1)
        SplitPath(full, , &parent)
        if !InStr(FileExist(parent), 'D')
            DirCreate(parent)
        replaced := 0
        if appending {
            target := FileOpen(full, 'a')
            target.RawWrite(bytes, bytes.Size)
            target.Close()
        } else if !exists {
            HandsCore.WriteBytes(full, bytes)
        } else {
            ; Сначала новая версия пишется рядом, затем старая уходит в корзину.
            staged := full '.~pc' Random(100000, 999999)
            HandsCore.WriteBytes(staged, bytes)
            try {
                this.Recycle(full)
            } catch Any as err {
                ; Прежняя версия осталась на месте — новая не записывается.
                if FileExist(full) {
                    try FileDelete(staged)
                    throw HandsError('recycle_failed', 'не удалось отправить прежнюю версию в корзину; файл не изменён')
                }
            }
            FileMove(staged, full)
            replaced := 1
        }
        return [FileGetSize(full), replaced, enc]
    }

    static WriteBytes(target, bytes) {
        handle := FileOpen(target, 'w')
        if bytes.Size
            handle.RawWrite(bytes, bytes.Size)
        handle.Close()
    }

    OpFsMkdir(reqId, a) {
        full := this.Resolve(a[1], false)
        kind := HandsCore.KindOf(full)
        if kind == 'dir'
            return [0]
        if kind != 'none'
            throw HandsError('exists', 'по этому пути уже есть файл: ' this.RelOf(full))
        DirCreate(full)
        return [1]
    }

    ; Общая часть move и copy: проверки и подготовка места назначения. Все проверки —
    ; до первого изменения на диске.
    PrepareTransfer(a, copying := false) {
        source := this.Resolve(a[1], false)
        dest := this.Resolve(a[2], false)
        kind := this.MustExist(source)
        this.GuardTree(source)
        if copying && kind == 'dir'
            this.GuardLinks(source)
        if HandsPaths.Same(source, dest)
            throw HandsError('same_path', 'источник и назначение совпадают')
        if HandsPaths.IsInside(dest, source)
            throw HandsError('bad_target', 'нельзя переносить папку внутрь самой себя')
        destKind := HandsCore.KindOf(dest)
        replaced := 0
        if destKind != 'none' {
            if !(a.Length >= 3 && HandsCore.Flag(a[3]))
                throw HandsError('exists', 'назначение уже существует: ' this.RelOf(dest))
            if HandsPaths.IsInside(source, dest)
                throw HandsError('bad_target', 'назначение содержит источник')
            this.GuardTree(dest)
            if destKind == 'dir'
                this.GuardLinks(dest)
            this.Recycle(dest)
            replaced := 1
        }
        SplitPath(dest, , &parent)
        if !InStr(FileExist(parent), 'D')
            DirCreate(parent)
        return {source: source, dest: dest, kind: kind, replaced: replaced}
    }

    OpFsMove(reqId, a) {
        plan := this.PrepareTransfer(a)
        ; Папка переносится переименованием («R»): целиком или никак, без обхода её
        ; содержимого. Обычный перенос папок идёт через оболочку Windows, которая могла бы
        ; прихватить и «связанный» файл по соседству (страница.htm для папки страница_files).
        if plan.kind == 'dir'
            DirMove(plan.source, plan.dest, 'R')
        else
            FileMove(plan.source, plan.dest)
        return [plan.kind, plan.replaced]
    }

    OpFsCopy(reqId, a) {
        plan := this.PrepareTransfer(a, true)
        if plan.kind == 'dir'
            this.CopyTree(plan.source, plan.dest)
        else
            FileCopy(plan.source, plan.dest)
        return [plan.kind, plan.replaced]
    }

    ; Папка копируется своими силами, по одному файлу, а не оболочкой Windows: та вместо
    ; точки соединения скопировала бы содержимое места, куда она ведёт. Ссылок внутри уже
    ; нет (GuardLinks), но если одна появилась после проверки, копирование останавливается.
    CopyTree(source, dest) {
        DirCreate(dest)
        Loop Files, source '\*', 'FD' {
            entry := A_LoopFileFullPath
            target := dest '\' A_LoopFileName
            attrib := A_LoopFileAttrib
            if HandsPaths.LinkKind(entry)
                throw HandsCore.LinkInside(this.RelOf(entry))
            if InStr(attrib, 'D') {
                this.CopyTree(entry, target)
                ; Скрытая папка (например, .git) остаётся скрытой и в копии.
                if InStr(attrib, 'H')
                    try FileSetAttrib('+H', target, 'D')
            } else {
                FileCopy(entry, target)
            }
        }
    }

    OpFsDelete(reqId, a) {
        full := this.Resolve(a[1], false)
        kind := this.MustExist(full)
        this.GuardTree(full)
        if kind == 'dir'
            this.GuardLinks(full)
        this.Recycle(full)
        return [kind]
    }

    ; ───────────────────────── операции: программы ─────────────────────────

    ; Запреты, которые не зависят от ответа пользователя. Запуск с правами
    ; администратора разрешён только при полном доверии: его включение подтверждается
    ; окном Windows с предупреждением об опасности, так что решение пользователь
    ; принимает осознанно и знает, что команды выполняются с правами администратора.
    CheckRunAllowed() {
        if this.runPolicy == 'deny'
            throw HandsError('run_disabled', 'запуск программ выключен. Пользователь может включить его в настройках ChatHands')
        if this.root == ''
            throw HandsError('no_workspace', 'рабочая папка не выбрана')
        if this.isElevated && !this.fullTrust
            throw HandsError('run_disabled', 'ChatHands запущен с правами администратора — команды run доступны только с включённым «Полным доверием»')
    }

    ; В состоянии «с подтверждением» каждый запуск подтверждается окном Windows. Окно
    ; пропускается при полном доверии, а также когда панель передала отметку trusted='1':
    ; запуск уже покрыт грантом на блок («Выполнить» или «разрешить всё в этом блоке»),
    ; и команда была видна в карточке блока или в вопросе панели (Б-7 ТЗ).
    ; CheckRunAllowed действует всегда: deny, администратор без полного доверия, нет папки.
    RequireRun(question, trusted := false) {
        this.CheckRunAllowed()
        if this.runPolicy == 'ask' && !this.fullTrust && !trusted && !this.glue.Confirm('ChatHands — запуск программы', question '`n`nРазрешить?')
            throw HandsError('denied', 'пользователь не разрешил запуск')
    }

    ; Текст для окна подтверждения: без управляющих знаков и не длиннее разумного.
    static ForDialog(text) {
        text := RegExReplace(text, '[\x00-\x1F\x7F]', '␣')
        if StrLen(text) > 1500
            text := SubStr(text, 1, 1000) '`n… [пропущено знаков: ' (StrLen(text) - 1400) '] …`n' SubStr(text, -400)
        return text
    }

    ; proc.run <командная строка> [секунд] [подтверждено_панелью]. Ответ приходит позже:
    ; код завершения, превышено ли время, длительность мс, обрезан ли вывод, вывод.
    ; Третьим аргументом панель передаёт отметку подтверждения: '1' — запуск покрыт грантом
    ; на блок, окно Windows не показывается (Б-7 ТЗ); пусто или '0' — спрашиваем как обычно.
    OpProcRun(reqId, a) {
        command := a[1]
        seconds := 60
        if a.Length >= 2 {
            if !RegExMatch(a[2], '^\d{1,6}$')
                throw HandsError('bad_args', 'время ожидания должно быть числом секунд')
            seconds := Integer(a[2])
        }
        trusted := a.Length >= 3 ? a[3] : '0'
        if trusted != '0' && trusted != '1'
            throw HandsError('bad_args', 'отметка подтверждения панели: 0 или 1')
        trusted := trusted == '1'
        seconds := Min(Max(seconds, 1), this.maxRunSeconds)
        ; Сначала запреты и проверка самой команды, и только потом вопрос пользователю:
        ; спрашивать согласие на команду, которая всё равно не запустится, незачем.
        this.CheckRunAllowed()
        if Trim(command) == ''
            throw HandsError('bad_args', 'пустая команда')
        if RegExMatch(command, '[\x00-\x08\x0A-\x1F]')
            throw HandsError('bad_args', 'команда должна быть одной строкой; для сценария создайте файл и запустите его')
        if StrLen(command) > 7000
            throw HandsError('bad_args', 'слишком длинная команда')
        if this.jobs.Count >= 8
            throw HandsError('busy', 'уже выполняется слишком много программ')
        this.RequireRun('Команда:`n`n' HandsCore.ForDialog(command) '`n`nПапка запуска: ' this.root '`nОграничение по времени: ' seconds ' с', trusted)
        job := {started: A_TickCount, deadline: A_TickCount + seconds * 1000, timedOut: 0, stopped: 0, process: 0, group: 0}
        job.outFile := this.tmpDir '\run-' A_TickCount '-' Random(1000, 9999) '.txt'
        ; Команда передаётся интерпретатору cmd напрямую, одной строкой: «/s /c "…"» означает
        ; «убрать крайние кавычки и выполнить остальное как есть», поэтому кавычки и особые
        ; знаки внутри команды толкует только он сам — так же, как в окне консоли.
        ; Интерпретатор вызывается по полному пути: одноимённый файл в рабочей папке его
        ; не подменит.
        line := '"' A_ComSpec '" /d /s /c "' command '"'
        HandsCore.Spawn(A_ComSpec, line, this.root, job)
        this.PruneLingering()
        this.jobs[reqId] := job
        SetTimer(this.jobTimer, 150)
        return ''
    }

    ; Запускает процесс: вывод и сообщения об ошибках — в файл, ввод закрыт, окна консоли
    ; нет. Процесс создаётся приостановленным, помещается в отдельную группу (объект-задание
    ; Windows) и только потом начинает работать: всё, что он породит, окажется в той же
    ; группе и будет завершено вместе с ним.
    static Spawn(program, line, workDir, job) {
        wide := A_PtrSize = 8
        ; Описатели файла вывода и «пустого» ввода создаются наследуемыми.
        security := Buffer(wide ? 24 : 12, 0)
        NumPut('uint', security.Size, security)
        NumPut('int', 1, security, wide ? 16 : 8)
        output := DllCall('CreateFileW', 'str', job.outFile, 'uint', 0x40000000, 'uint', 3, 'ptr', security, 'uint', 2, 'uint', 0x80, 'ptr', 0, 'ptr')
        if output = -1
            throw HandsError('run_failed', 'не удалось создать файл для вывода программы (код Windows ' A_LastError ')')
        input := DllCall('CreateFileW', 'str', 'NUL', 'uint', 0x80000000, 'uint', 3, 'ptr', security, 'uint', 3, 'uint', 0, 'ptr', 0, 'ptr')
        try {
            startup := Buffer(wide ? 104 : 68, 0)
            NumPut('uint', startup.Size, startup)
            ; 0x1 — учитывать поле «показ окна» (оно нулевое: окно скрыто), 0x100 — свои ввод и вывод
            NumPut('uint', 0x101, startup, wide ? 60 : 44)
            NumPut('ptr', input = -1 ? 0 : input, 'ptr', output, 'ptr', output, startup, wide ? 80 : 56)
            made := Buffer(wide ? 24 : 16, 0)
            text := Buffer((StrLen(line) + 1) * 2, 0)
            StrPut(line, text, 'UTF-16')
            ; 0x08000000 — без окна консоли, 0x4 — приостановленным
            if !DllCall('CreateProcessW', 'str', program, 'ptr', text, 'ptr', 0, 'ptr', 0, 'int', 1, 'uint', 0x08000004, 'ptr', 0, 'str', workDir, 'ptr', startup, 'ptr', made, 'int')
                throw HandsError('run_failed', 'не удалось запустить интерпретатор команд (код Windows ' A_LastError ')')
        } finally {
            DllCall('CloseHandle', 'ptr', output)
            if input != -1
                DllCall('CloseHandle', 'ptr', input)
        }
        job.process := NumGet(made, 0, 'ptr')
        thread := NumGet(made, A_PtrSize, 'ptr')
        group := DllCall('CreateJobObjectW', 'ptr', 0, 'ptr', 0, 'ptr')
        if group {
            ; 0x2000: когда группа закрывается, её процессы завершаются.
            limits := Buffer(wide ? 144 : 112, 0)
            NumPut('uint', 0x2000, limits, 16)
            DllCall('SetInformationJobObject', 'ptr', group, 'int', 9, 'ptr', limits, 'uint', limits.Size)
            if DllCall('AssignProcessToJobObject', 'ptr', group, 'ptr', job.process)
                job.group := group
            else
                DllCall('CloseHandle', 'ptr', group)
        }
        DllCall('ResumeThread', 'ptr', thread)
        DllCall('CloseHandle', 'ptr', thread)
    }

    KillJob(job) {
        if job.group
            DllCall('TerminateJobObject', 'ptr', job.group, 'uint', 1)
        else if job.process
            DllCall('TerminateProcess', 'ptr', job.process, 'uint', 1)
    }

    CheckJobs() {
        for reqId, job in this.jobs.Clone() {
            done := DllCall('WaitForSingleObject', 'ptr', job.process, 'uint', 0, 'uint') = 0
            if !done && !job.timedOut && !job.stopped && A_TickCount > job.deadline {
                job.timedOut := 1
                this.KillJob(job)
            } else if done {
                try this.FinishJob(reqId, job)
                catch Any as err
                    this.Log('finish-job', err)
            }
        }
        if !this.jobs.Count
            SetTimer(this.jobTimer, 0)
    }

    FinishJob(reqId, job) {
        this.jobs.Delete(reqId)
        exitCode := 0
        DllCall('GetExitCodeProcess', 'ptr', job.process, 'uint*', &exitCode)
        DllCall('CloseHandle', 'ptr', job.process)
        ; Программа могла оставить работать другие (например, открыть окно редактора).
        ; Их группа остаётся открытой до выхода из ChatHands и закрывается вместе с ним.
        if job.group {
            if job.timedOut || job.stopped
                DllCall('CloseHandle', 'ptr', job.group)
            else
                this.lingering.Push(job.group)
        }
        output := ''
        truncated := 0
        try output := StrReplace(this.ReadOutput(job.outFile, &truncated), '`r`n', '`n')
        try FileDelete(job.outFile)
        if job.stopped
            this.ReplyErr(reqId, HandsError('stopped', 'остановлено пользователем'))
        else
            this.ReplyOk(reqId, [exitCode, job.timedOut, A_TickCount - job.started, truncated, output])
    }

    ; Вывод программы из файла; слишком длинный сокращается: остаются начало (четверть
    ; предела) и конец (три четверти).
    ReadOutput(path, &truncated) {
        truncated := 0
        if !FileExist(path)
            return ''
        size := FileGetSize(path)
        if size = 0
            return ''
        limit := this.maxOutputBytes
        source := FileOpen(path, 'r')
        try {
            if size <= limit {
                raw := Buffer(size)
                got := source.RawRead(raw, size)
                return HandsText.FromOutput(raw.Ptr, got)
            }
            truncated := 1
            headSize := limit // 4
            tailSize := limit - headSize
            head := Buffer(headSize)
            source.RawRead(head, headSize)
            source.Seek(size - tailSize, 0)
            tail := Buffer(tailSize)
            tailGot := source.RawRead(tail, tailSize)
        } finally {
            source.Close()
        }
        ; Разрез мог пройти посреди знака UTF-8: неполные знаки у краёв отбрасываются.
        headEnd := headSize
        Loop 3 {
            if headEnd > 0 && (NumGet(head, headEnd - 1, 'uchar') & 0x80)
                headEnd -= 1
            else
                break
        }
        tailStart := 0
        while tailStart < 3 && tailStart < tailGot && (NumGet(tail, tailStart, 'uchar') & 0xC0) = 0x80
            tailStart += 1
        return HandsText.FromOutput(head.Ptr, headEnd) '`n… [вывод сокращён: пропущено байт: ' (size - limit) '] …`n' HandsText.FromOutput(tail.Ptr + tailStart, tailGot - tailStart)
    }

    ; Группы завершившихся команд, в которых больше нет работающих программ, закрываются.
    PruneLingering() {
        if this.lingering.Length < 32
            return
        kept := []
        info := Buffer(48, 0)
        for group in this.lingering {
            alive := 1
            ; JobObjectBasicAccountingInformation: число работающих процессов — по смещению 40.
            if DllCall('QueryInformationJobObject', 'ptr', group, 'int', 1, 'ptr', info, 'uint', 48, 'ptr', 0)
                alive := NumGet(info, 40, 'uint')
            if alive
                kept.Push(group)
            else
                DllCall('CloseHandle', 'ptr', group)
        }
        this.lingering := kept
    }

    ; Останавливает выполняющиеся команды. Ответ на каждую — ошибка stopped.
    StopJobs() {
        count := 0
        for reqId, job in this.jobs {
            if !job.stopped {
                job.stopped := 1
                this.KillJob(job)
                count += 1
            }
        }
        return count
    }

    OpProcStop(reqId, a) {
        return [this.StopJobs()]
    }

    ; Ждёт завершения выполняющихся команд не дольше заданного времени (для тестов и выхода).
    DrainJobs(timeoutMs) {
        limit := A_TickCount + timeoutMs
        while this.jobs.Count && A_TickCount < limit {
            this.CheckJobs()
            if this.jobs.Count
                Sleep(20)
        }
        return !this.jobs.Count
    }

    ; Выход из программы: всё запущенное по командам ИИ завершается.
    Shutdown() {
        SetTimer(this.pumpTimer, 0)
        SetTimer(this.jobTimer, 0)
        for reqId, job in this.jobs {
            this.KillJob(job)
            if job.group
                DllCall('CloseHandle', 'ptr', job.group)
            DllCall('CloseHandle', 'ptr', job.process)
            try FileDelete(job.outFile)
        }
        this.jobs := Map()
        for group in this.lingering {
            DllCall('TerminateJobObject', 'ptr', group, 'uint', 1)
            DllCall('CloseHandle', 'ptr', group)
        }
        this.lingering := []
        this.queue := []
    }

    ; shell.open <путь> [подтверждено_панелью]: открыть файл или папку программой по умолчанию.
    ; Файл любого типа, кроме короткого списка документов, — это запуск программы со всеми
    ; его правилами; отметка подтверждения панели снимает окно Windows так же, как у proc.run.
    OpShellOpen(reqId, a) {
        full := this.Resolve(a[1])
        trusted := a.Length >= 2 ? a[2] : '0'
        if trusted != '0' && trusted != '1'
            throw HandsError('bad_args', 'отметка подтверждения панели: 0 или 1')
        kind := this.MustExist(full)
        if kind == 'link'
            throw HandsError('link_in_path', 'ссылки не открываются')
        if kind == 'file' && !HandsCore.SafeOpenTypes.Has(HandsCore.Extension(full)) {
            this.CheckRunAllowed()
            this.RequireRun('Открыть файл (для Windows это запуск программы):`n`n' HandsCore.ForDialog(this.RelOf(full)), trusted == '1')
        }
        this.glue.ShellOpen(full)
        return [kind]
    }

    ; cfg.runPolicy [deny|ask|allow]: узнать или изменить правило запуска программ.
    ; Ослабление правила подтверждается окном Windows, которое страница показать не может.
    ; При правах администратора правило менять можно: сами команды run при этом
    ; всё равно открываются только с полным доверием (CheckRunAllowed).
    OpCfgRunPolicy(reqId, a) {
        if a.Length >= 1 {
            wanted := a[1]
            rank := Map('deny', 0, 'ask', 1, 'allow', 2)
            if !rank.Has(wanted)
                throw HandsError('bad_args', 'правило запуска: deny, ask или allow')
            if rank[wanted] > rank[this.runPolicy] {
                question := wanted == 'ask'
                    ? 'Разрешить ИИ запускать программы на этом компьютере?`n`nПеред каждым запуском ChatHands покажет такое же окно с текстом команды.`n`nЗапущенная программа работает с вашими правами и рабочей папкой не ограничена.'
                    : 'Разрешить ИИ запускать программы БЕЗ подтверждения каждого запуска?`n`nЗапущенная программа работает с вашими правами и рабочей папкой не ограничена. Включайте это, только если доверяете и чату, и данным, которые ИИ читает.'
                if !this.glue.Confirm('ChatHands — запуск программ', question)
                    throw HandsError('denied', 'правило запуска не изменено')
            }
            this.runPolicy := wanted
            IniWrite(wanted, this.iniPath, 'run', 'policy')
        }
        return [this.runPolicy, this.isElevated]
    }

    ; cfg.fullTrust [0|1]: узнать или изменить режим полного доверия.
    ; Полное доверие снимает окно Windows перед запуском программы (RequireRun пропускает
    ; диалог, но CheckRunAllowed всё равно проверяет: deny, администратор без полного
    ; доверия, нет рабочей папки). Именно с полным доверием разрешён запуск и при правах
    ; администратора — решение подтверждается окном Windows с предупреждением.
    ; Включение требует подтверждения окном Windows — это снятие защитного барьера.
    ; Выключение подтверждения не требует (ужесточение всегда разрешено без вопроса).
    OpCfgFullTrust(reqId, a) {
        if a.Length >= 1 {
            wanted := a[1]
            if wanted != '0' && wanted != '1'
                throw HandsError('bad_args', 'полное доверие: 0 или 1')
            if wanted == '1' && !this.fullTrust {
                question := 'Включить «Полное доверие»?`n`nВ режиме «Авто в папке» команды run будут выполняться БЕЗ подтверждения — ни в панели, ни окном Windows. Запущенная программа работает с вашими правами и рабочей папкой не ограничена. Включайте, только если полностью доверяете и чату, и данным, которые ИИ читает.'
                if this.isElevated
                    question .= '`n`nСейчас ChatHands запущен с правами администратора: команды будут выполняться с правами администратора и без подтверждений.'
                if !this.glue.Confirm('ChatHands — полное доверие', question)
                    throw HandsError('denied', 'полное доверие не включено')
            }
            this.fullTrust := wanted == '1'
            IniWrite(wanted, this.iniPath, 'run', 'fullTrust')
        }
        return [this.fullTrust ? '1' : '0', this.isElevated]
    }

    ; ───────────────────────── операции: хранилище панели ─────────────────────────

    StorePath(key) {
        if !HandsCore.StoreKeys.Has(key)
            throw HandsError('bad_args', 'неизвестный раздел хранилища')
        return this.storeDir '\' key '.txt'
    }

    OpStoreGet(reqId, a) {
        path := this.StorePath(a[1])
        if !FileExist(path)
            return ['']
        raw := FileRead(path, 'RAW')
        HandsText.FromBytes(raw.Ptr, raw.Size, 65001, false, &text)
        return [text]
    }

    ; Запись — сначала во временный файл, затем подмена: сбой посреди записи не портит раздел.
    OpStoreSet(reqId, a) {
        path := this.StorePath(a[1])
        if a[1] == 'journal'
            throw HandsError('bad_args', 'журнал только дополняется')
        if StrLen(a[2]) > this.maxStoreChars
            throw HandsError('too_big', 'слишком большой раздел хранилища')
        staged := path '.new'
        HandsCore.WriteBytes(staged, HandsText.Encode(a[2], 'utf-8'))
        FileMove(staged, path, 1)
        return []
    }

    ; store.append journal <строка>: журнал действий. Когда он вырастает, старая половина отбрасывается.
    OpStoreAppend(reqId, a) {
        if a[1] != 'journal'
            throw HandsError('bad_args', 'дополнять можно только журнал')
        path := this.StorePath(a[1])
        line := RegExReplace(SubStr(a[2], 1, 20000), '[\r\n]+', ' ')
        if FileExist(path) && FileGetSize(path) > 2 * 1024 * 1024 {
            raw := FileRead(path, 'RAW')
            keep := raw.Size // 2
            start := raw.Size - keep
            ; Начать с целой строки.
            while start < raw.Size && NumGet(raw, start, 'uchar') != 10
                start += 1
            start := Min(start + 1, raw.Size)
            rest := Buffer(raw.Size - start)
            if rest.Size
                DllCall('RtlMoveMemory', 'ptr', rest, 'ptr', raw.Ptr + start, 'uptr', rest.Size)
            HandsCore.WriteBytes(path, rest)
        }
        target := FileOpen(path, 'a')
        bytes := HandsText.Encode(line '`n', 'utf-8')
        target.RawWrite(bytes, bytes.Size)
        target.Close()
        return []
    }
}
