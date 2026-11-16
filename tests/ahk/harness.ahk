; Простейшая основа для тестов AutoHotkey: сообщения идут в стандартный вывод,
; код завершения 1 — если что-то не прошло.
#Requires AutoHotkey v2.0

class T {
    static passed := 0
    static failed := 0
    static skipped := 0

    static Init(name) {
        T.Say('# ' name)
        OnError((err, mode) => T.Crash(err))
    }

    static Say(text) {
        FileAppend(text '`n', '*', 'UTF-8')
    }

    static Ok(condition, label) {
        if condition {
            T.passed += 1
            T.Say('ok - ' label)
        } else {
            T.failed += 1
            T.Say('NOT OK - ' label)
        }
    }

    static Eq(got, want, label) {
        if String(got) == String(want) {
            T.passed += 1
            T.Say('ok - ' label)
        } else {
            T.failed += 1
            T.Say('NOT OK - ' label '`n    ожидалось: ' T.Show(want) '`n    получено:  ' T.Show(got))
        }
    }

    static Show(value) {
        text := String(value)
        text := StrReplace(StrReplace(StrReplace(text, '`r', '\r'), '`n', '\n'), '`t', '\t')
        return StrLen(text) > 300 ? SubStr(text, 1, 300) '…' : text
    }

    static Skip(label, why) {
        T.skipped += 1
        T.Say('skip - ' label ' (' why ')')
    }

    static IsWine() {
        module := DllCall('GetModuleHandleW', 'str', 'ntdll.dll', 'ptr')
        return DllCall('GetProcAddress', 'ptr', module, 'astr', 'wine_get_version', 'ptr') != 0
    }

    static Crash(err) {
        T.failed += 1
        detail := err is Error ? Type(err) ': ' err.Message '`n    ' err.File ' строка ' err.Line : String(err)
        T.Say('NOT OK - необработанная ошибка: ' detail)
        T.Done()
        return 1
    }

    static Done() {
        T.Say('# passed ' T.passed ', failed ' T.failed ', skipped ' T.skipped)
        ExitApp(T.failed ? 1 : 0)
    }
}
