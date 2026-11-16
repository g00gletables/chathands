; Тесты окна (src\app.ahk) с заглушкой вместо WebView2: кто кому доверяет, какие адреса и
; команды разрешены, как расставляются страницы, что происходит при отказах запуска.
;
;   AutoHotkey64.exe /ErrorStdOut tests\ahk\app.test.ahk
;
; Настоящий WebView2 здесь не создаётся. Чтобы заглушка не разошлась с настоящей библиотекой,
; последний тест сверяет каждое обращение app.ahk к WebView2 (имя свойства или метода, чтение
; или запись, число аргументов) с описанием классов в lib\WebView2\WebView2.ahk.
#Requires AutoHotkey v2.0
#Include harness.ahk
#Include ..\..\src\app.ahk

; Заглушка объекта WebView2: запоминает все обращения к себе.
class Spy {
    static used := Map()

    __New(kind, props := 0) {
        this.DefineProp('kind', {value: kind})
        this.DefineProp('props', {value: props ? props : Map()})
        this.DefineProp('written', {value: Map()})
        this.DefineProp('calls', {value: []})
        this.DefineProp('handlers', {value: Map()})
    }

    __Get(name, params) {
        Spy.used[this.kind '.' name '|get'] := 0
        if this.written.Has(name)
            return this.written[name]
        if this.props.Has(name)
            return this.props[name]
        throw PropertyError('в заглушке нет свойства ' this.kind '.' name)
    }

    __Set(name, params, value) {
        Spy.used[this.kind '.' name '|set'] := 0
        this.written[name] := value
    }

    __Call(name, params) {
        Spy.used[this.kind '.' name '|call'] := params.Length
        this.calls.Push([name, params*])
        if SubStr(name, 1, 4) == 'add_' {
            this.handlers[SubStr(name, 5)] := params[1]
            return 1
        }
        if this.props.Has('#' name)
            return (this.props['#' name])(params*)
        return ''
    }

    ; Событие WebView2: вызвать обработчик, который зарегистрировал app.ahk.
    Fire(event, args) {
        (this.handlers[event])(this, args)
    }

    Count(name) {
        total := 0
        for call in this.calls
            total += call[1] == name ? 1 : 0
        return total
    }

    Last(name) {
        found := []
        for call in this.calls {
            if call[1] == name
                found := call
        }
        return found
    }

    as(cls, iid) {
        this.calls.Push(['as', cls, iid])
        return this
    }
}

class FakePromise {
    __New(value := '') {
        this.value := value
        this.ok := 0
        this.fail := 0
    }

    await2(timeout := -1) {
        return this.value
    }

    then(ok, fail := 0) {
        this.ok := ok
        this.fail := fail
        return this
    }
}

class TestApp extends HandsApp {
    alerts := []
    launched := []
    confirms := []
    answer := false
    quitCode := ''
    envError := 0
    controllerError := 0
    runtime := '131.0.2903.86'
    foreground := true
    flashes := 0
    client := [1400, 900]
    dpi := 1.0
    controllers := []
    promises := []
    envDir := ''

    OpenEnvironment(userDataDir) {
        this.envDir := userDataDir
        if this.envError
            throw this.envError
        return Spy('Environment', Map('BrowserVersionString', this.runtime))
    }

    NewController(env, hwnd) {
        if this.controllerError
            throw this.controllerError
        app := this
        core := Spy('Core', Map(
            'Source', 'about:blank', 'CanGoBack', 0, 'CanGoForward', 0, 'DocumentTitle', '',
            'Settings', Spy('Settings', Map('UserAgent', 'Mozilla/5.0 Test')),
            'Profile', Spy('Profile', Map('#ClearBrowsingDataAllAsync', () => FakePromise())),
            '#AddScriptToExecuteOnDocumentCreatedAsync', (script) => FakePromise('1'),
            '#CallDevToolsProtocolMethodAsync', (method, params) => TestApp.Remember(app, FakePromise())))
        controller := Spy('Controller', Map('CoreWebView2', core))
        this.controllers.Push(controller)
        return controller
    }

    static Remember(app, promise) {
        app.promises.Push(promise)
        return promise
    }

    Alert(text, title, icon) {
        this.alerts.Push(title '`n' text)
    }

    Confirm(title, question) {
        this.confirms.Push(title '`n' question)
        return this.answer
    }

    PickFolder(start) {
        return ''
    }

    Launch(target) {
        this.launched.Push(target)
    }

    Quit(code) {
        this.quitCode := code
    }

    IsForeground() {
        return this.foreground
    }

    Flash() {
        this.flashes += 1
    }

    ClientSize(&width, &height) {
        width := this.client[1]
        height := this.client[2]
    }

    Scale() {
        return this.dpi
    }
}

TestBase() {
    SplitPath(RTrim(A_AppData, '\'), , &appData)
    if appData != '' && HandsPaths.IsInside(A_Temp, appData)
        return RTrim(EnvGet('USERPROFILE'), '\') '\.chathands-test'
    return RTrim(A_Temp, '\')
}

; Папка «установленного» инструмента с нужными для запуска файлами и папка данных.
MakeHome(tag) {
    home := TestBase() '\chathands-app-' tag '-' A_TickCount '-' Random(1000, 9999)
    for rel in ['web\panel', 'web\agent', 'web\sandbox', 'lib\WebView2\64bit', 'lib\WebView2\32bit']
        DirCreate(home '\app\' rel)
    FileAppend('<!doctype html>', home '\app\web\panel\index.html')
    FileAppend('/* сценарий страницы */', home '\app\web\agent\agent.bundle.js', 'UTF-8-RAW')
    FileAppend('<!doctype html>', home '\app\web\sandbox\frame.html')
    FileAppend('x', home '\app\lib\WebView2\64bit\WebView2Loader.dll')
    FileAppend('x', home '\app\lib\WebView2\32bit\WebView2Loader.dll')
    return home
}

NewApp(tag, debug := false) {
    home := MakeHome(tag)
    app := TestApp(home '\app', home '\data', debug)
    app.home := home
    return app
}

Started(tag, debug := false) {
    app := NewApp(tag, debug)
    app.Start()
    return app
}

; Сообщения, отправленные панели (в проводном формате), начиная с номера first.
PanelFrames(app, first := 1) {
    received := []
    for call in app.panelCtl.CoreWebView2.calls {
        if call[1] == 'PostWebMessageAsString'
            received.Push(Frames.Decode(call[2]))
    }
    while first > 1 && received.Length {
        received.RemoveAt(1)
        first -= 1
    }
    return received
}

; Запрос панели → поля ответа.
Ask(app, op, args*) {
    static seq := 0
    seq += 1
    before := PanelFrames(app).Length
    app.core.Dispatch(Frames.EncodeList(['t' seq, op, args*]))
    received := PanelFrames(app)
    return received.Length > before ? received[received.Length] : []
}

Code(app, op, args*) {
    reply := Ask(app, op, args*)
    return reply.Length < 2 ? 'нет ответа' : reply[2] == 'ok' ? 'ok' : reply[3]
}

MakeArgs(kind, props*) {
    values := Map()
    Loop props.Length // 2
        values[props[A_Index * 2 - 1]] := props[A_Index * 2]
    return Spy(kind, values)
}

Cleanup(app) {
    app.closing := true
    try app.core.Shutdown()
    try app.gui.Destroy()
    try DirDelete(app.home, true)
}

T.Init('app')

; ───────────── запуск ─────────────
TestStart() {
    app := NewApp('start')
    T.Ok(app.Start(), 'окно запускается')
    T.Eq(app.alerts.Length, 0, 'без сообщений об ошибках')
    T.Eq(app.controllers.Length, 2, 'созданы две страницы: чат и панель')
    T.Ok(HandsPaths.Same(app.envDir, app.dataDir '\webview'), 'данные браузера (входы на сайты) — в папке данных инструмента')
    chat := app.chat
    panel := app.panel
    chatSet := chat.Settings.written
    panelSet := panel.Settings.written
    T.Eq(chatSet['AreHostObjectsAllowed'] '|' panelSet['AreHostObjectsAllowed'], '0|0', 'объекты хоста страницам не передаются')
    T.Eq(chatSet['IsWebMessageEnabled'] '|' panelSet['IsWebMessageEnabled'], '1|1', 'обмен сообщениями включён')
    T.Eq(panelSet['AreDevToolsEnabled'] '|' panelSet['AreBrowserAcceleratorKeysEnabled'] '|' panelSet['IsStatusBarEnabled'], '0|0|0', 'панель: без инструментов разработчика, без F5, без строки состояния')
    mapping := panel.Last('SetVirtualHostNameToFolderMapping')
    T.Ok(mapping.Length = 4 && mapping[2] == 'chathands.example' && HandsPaths.Same(mapping[3], app.appDir '\web') && mapping[4] = 1, 'адрес панели отдаёт только папку web инструмента')
    T.Eq(panel.Last('Navigate')[2], 'https://chathands.example/panel/index.html', 'панель открыта по своему адресу')
    T.Eq(chat.Last('AddScriptToExecuteOnDocumentCreatedAsync')[2], '/* сценарий страницы */', 'сценарий страницы чата зарегистрирован до открытия сайта')
    T.Eq(chat.Count('Navigate'), 0, 'сайт чата открывает панель, а не окно')
    T.Eq(chat.Last('CallDevToolsProtocolMethodAsync')[2], 'Emulation.setFocusEmulationEnabled', 'странице чата включён режим «активной страницы»')
    T.Eq(panel.Count('AddScriptToExecuteOnDocumentCreatedAsync'), 0, 'в панель посторонний сценарий не вставляется')
    for event in ['WebMessageReceived', 'NavigationStarting', 'NavigationCompleted', 'SourceChanged', 'HistoryChanged', 'DocumentTitleChanged', 'NewWindowRequested', 'ProcessFailed', 'LaunchingExternalUriScheme']
        T.Ok(chat.handlers.Has(event), 'страница чата: обработчик события ' event)
    for event in ['WebMessageReceived', 'NavigationStarting', 'NewWindowRequested', 'PermissionRequested', 'ProcessFailed', 'LaunchingExternalUriScheme']
        T.Ok(panel.handlers.Has(event), 'панель: обработчик события ' event)
    T.Ok(app.chatCtl.Count('MoveFocus') >= 1, 'ввод с клавиатуры передан странице чата')
    T.Ok(app.ready, 'окно готово принимать запросы')

    debug := Started('debug', true)
    T.Eq(debug.panel.Settings.written['AreDevToolsEnabled'], 1, 'ключ /debug включает инструменты разработчика для панели')
    Cleanup(debug)

    ; Сам запуск передаёт ввод странице чата, только если окно ChatHands активно. (Ещё один
    ; раз ввод передаётся, когда Windows сообщает окну, что оно стало активным, — в обоих случаях.)
    background := NewApp('background')
    background.foreground := false
    background.Start()
    T.Eq(app.chatCtl.Count('MoveFocus') - background.chatCtl.Count('MoveFocus'), 1, 'у другой программы ввод не отбирается')
    Cleanup(background)

    off := NewApp('nofocus')
    DirCreate(off.dataDir)
    FileAppend('', off.dataDir '\config.ini', 'UTF-16')
    IniWrite('0', off.dataDir '\config.ini', 'chat', 'focusEmulation')
    off.Start()
    T.Eq(off.chat.Count('CallDevToolsProtocolMethodAsync'), 0, 'режим «активной страницы» отключается в config.ini')
    Cleanup(off)
    Cleanup(app)
}
TestStart()

TestStartFailures() {
    app := NewApp('nofiles')
    FileDelete(app.appDir '\web\agent\agent.bundle.js')
    T.Ok(!app.Start() && InStr(app.alerts[1], 'web\agent\agent.bundle.js'), 'не хватает файла: понятное сообщение, окно не запускается')
    T.Eq(app.controllers.Length, 0, 'браузер при этом не создаётся')
    Cleanup(app)

    app := NewApp('noruntime')
    app.envError := OSError(2)
    T.Ok(!app.Start(), 'нет WebView2: окно не запускается')
    T.Ok(InStr(app.alerts[1], 'нужен WebView2') && InStr(app.alerts[1], 'Evergreen Bootstrapper') && InStr(app.alerts[1], 'https://developer.microsoft.com/microsoft-edge/webview2/'), 'нет WebView2: сказано, что установить и откуда')
    T.Ok(InStr(FileRead(app.dataDir '\host.log', 'UTF-8'), 'webview2'), 'причина записана в host.log')
    Cleanup(app)

    app := NewApp('oldruntime')
    app.runtime := '109.0.1518.78'
    T.Ok(!app.Start() && InStr(app.alerts[1], 'слишком старый') && InStr(app.alerts[1], '109.0.1518.78'), 'слишком старый WebView2: понятное сообщение')
    Cleanup(app)

    app := NewApp('nocontroller')
    app.controllerError := Error('сбой создания')
    T.Ok(!app.Start() && InStr(app.alerts[1], 'Не удалось создать окно браузера') && InStr(app.alerts[1], 'сбой создания'), 'сбой создания страницы: понятное сообщение')
    T.Ok(!app.ready, 'после сбоя окно не считается готовым')
    refused := ''
    try app.HostOp('chat.focus', [], 'x')
    catch HandsError as err
        refused := err.Code
    T.Eq(refused, 'not_ready', 'операции окна до готовности отклоняются')
    Cleanup(app)

    app := NewApp('timeout')
    app.envError := TimeoutError()
    app.Start()
    T.Ok(InStr(app.alerts[1], 'истекло время ожидания'), 'истечение времени при запуске названо своими словами')
    Cleanup(app)
}
TestStartFailures()

; ───────────── кто кому доверяет ─────────────
TestTrust() {
    app := Started('trust')
    chat := app.chat
    panel := app.panel
    chat.props['Source'] := 'https://chat.example.com/c/1'

    ; Страница чата: её сообщение не разбирается, а целиком пересылается панели как данные.
    before := PanelFrames(app).Length
    evil := Frames.Encode('x1', 'fs.write', 'evil.txt', 'x')
    chat.Fire('WebMessageReceived', MakeArgs('WebMessageReceivedEventArgs', 'Source', 'https://chat.example.com/c/1', '#TryGetWebMessageAsString', () => evil))
    app.core.Pump()
    received := PanelFrames(app, before + 1)
    T.Eq(received.Length, 1, 'сообщение страницы чата доходит до панели')
    T.Eq(received[1][1] '|' received[1][2] '|' (received[1][3] == evil), '!|chat|1', 'оно вложено в событие «chat» без разбора: запросом к компьютеру не становится')
    T.Ok(!FileExist(app.dataDir '\evil.txt'), 'запрос, присланный страницей чата, не выполнен')

    before := PanelFrames(app).Length
    for source in ['https://ads.example.net/frame', 'https://chat.example.com.evil.net/', 'http://chat.example.com/c/1', 'about:blank', ''] {
        chat.Fire('WebMessageReceived', MakeArgs('WebMessageReceivedEventArgs', 'Source', source, '#TryGetWebMessageAsString', () => '{"t":"blocks"}'))
    }
    app.core.Pump()
    T.Eq(PanelFrames(app).Length, before, 'сообщения вложенных кадров другого происхождения отбрасываются')
    chat.Fire('WebMessageReceived', MakeArgs('WebMessageReceivedEventArgs', 'Source', 'https://CHAT.example.com/other', '#TryGetWebMessageAsString', () => 'ok'))
    app.core.Pump()
    T.Eq(PanelFrames(app).Length, before + 1, 'происхождение сравнивается без учёта регистра и пути')
    big := 'x'
    Loop 23
        big .= big
    chat.Fire('WebMessageReceived', MakeArgs('WebMessageReceivedEventArgs', 'Source', 'https://chat.example.com/', '#TryGetWebMessageAsString', () => big))
    app.core.Pump()
    T.Eq(PanelFrames(app).Length, before + 1, 'слишком длинное сообщение страницы чата отбрасывается')

    ; Панель: запросом считается только сообщение с её адреса.
    hello := Frames.Encode('h1', 'hello')
    before := PanelFrames(app).Length
    for source in ['https://chathands.example/sandbox/frame.html', 'https://chathands.example.evil.net/panel/index.html', 'https://chathands.example/panel', 'https://chat.example.com/', 'HTTPS://CHATHANDS.EXAMPLE/PANEL/index.html', ''] {
        panel.Fire('WebMessageReceived', MakeArgs('WebMessageReceivedEventArgs', 'Source', source, '#TryGetWebMessageAsString', () => hello))
    }
    app.core.Pump()
    T.Eq(PanelFrames(app).Length, before, 'запросы не с адреса панели (в том числе из песочницы) не выполняются')
    panel.Fire('WebMessageReceived', MakeArgs('WebMessageReceivedEventArgs', 'Source', 'https://chathands.example/panel/index.html', '#TryGetWebMessageAsString', () => hello))
    T.Eq(PanelFrames(app).Length, before, 'запрос панели выполняется не внутри обработчика события')
    app.core.Pump()
    received := PanelFrames(app, before + 1)
    T.Ok(received.Length = 1 && received[1][1] == 'h1' && received[1][2] == 'ok' && received[1][3] == HandsCore.Version, 'запрос с адреса панели выполнен')

    ; Переходы.
    Nav(view, uri) {
        args := MakeArgs('NavigationStartingEventArgs', 'Uri', uri)
        view.Fire('NavigationStarting', args)
        return args.written.Has('Cancel') ? 'отменён' : 'разрешён'
    }
    for uri in ['https://chat.example.com/', 'http://localhost:3000/chat', 'HTTPS://Example.org/', 'about:blank']
        T.Eq(Nav(chat, uri), 'разрешён', 'страница чата может перейти на ' uri)
    for uri in ['file:///C:/Windows/win.ini', 'javascript:alert(1)', 'edge://settings', 'chrome://version', 'data:text/html,x', 'ms-settings:privacy', 'about:blank#x', 'ftp://example.com/']
        T.Eq(Nav(chat, uri), 'отменён', 'страница чата не может перейти на ' uri)
    T.Eq(Nav(panel, 'https://chathands.example/panel/index.html'), 'разрешён', 'панель остаётся на своём адресе')
    for uri in ['https://example.com/', 'https://chathands.example.evil.net/', 'file:///C:/x.html', 'about:blank', 'HTTPS://CHATHANDS.EXAMPLE.EVIL/']
        T.Eq(Nav(panel, uri), 'отменён', 'панель не может уйти на ' uri)

    ; Новые окна, разрешения, внешние программы.
    popup := MakeArgs('NewWindowRequestedEventArgs', 'Uri', 'https://example.com/', 'IsUserInitiated', 1)
    panel.Fire('NewWindowRequested', popup)
    T.Eq(popup.written['Handled'], 1, 'панель не открывает новых окон')
    permission := MakeArgs('PermissionRequestedEventArgs')
    panel.Fire('PermissionRequested', permission)
    T.Eq(permission.written['State'], 2, 'панель не получает разрешений браузера (камера, микрофон и т. п.)')
    for view in [chat, panel] {
        launch := MakeArgs('LaunchingExternalUriSchemeEventArgs')
        view.Fire('LaunchingExternalUriScheme', launch)
        T.Eq(launch.written['Cancel'], 1, 'ссылки вида mailto: и ms-…: не запускают другие программы (' view.kind ')')
    }
    T.Eq(app.launched.Length, 0, 'ничего постороннего не запущено')
    Cleanup(app)
}
TestTrust()

; ───────────── новые окна сайта ─────────────
TestPopups() {
    app := Started('popups')
    chat := app.chat
    Popup(uri, byUser := 1) {
        args := MakeArgs('NewWindowRequestedEventArgs', 'Uri', uri, 'IsUserInitiated', byUser)
        chat.Fire('NewWindowRequested', args)
        Sleep(60)
        return args.written.Has('Handled') ? 'перехвачено' : 'обычное окно'
    }
    T.Eq(Popup('https://accounts.example.com/login'), 'обычное окно', 'по умолчанию сайт открывает обычное окно (нужно для входа через сторонние службы)')
    T.Eq(Code(app, 'app.popups', 'browser'), 'ok', 'режим «в обычном браузере»')
    T.Eq(Popup('https://example.com/a?b=1'), 'перехвачено', 'в этом режиме окно перехватывается')
    T.Eq(app.launched.Length ? app.launched[1] : '', 'https://example.com/a?b=1', 'ссылка открыта в обычном браузере')
    Popup('https://example.com/auto', 0)
    Popup('javascript:alert(1)')
    Popup('https://example.com/a b')
    Popup('file:///C:/x')
    T.Eq(app.launched.Length, 1, 'без действия пользователя и не по адресу http(s) ничего не открывается')
    T.Eq(Code(app, 'app.popups', 'same'), 'ok', 'режим «на месте чата»')
    navigations := chat.Count('Navigate')
    Popup('https://example.com/next')
    T.Ok(chat.Count('Navigate') = navigations + 1 && chat.Last('Navigate')[2] == 'https://example.com/next', 'ссылка открыта на месте страницы чата')
    Popup('edge://settings')
    T.Eq(chat.Count('Navigate'), navigations + 1, 'на месте чата тоже открываются только адреса http(s)')
    T.Eq(Code(app, 'app.popups', 'tabs'), 'bad_args', 'неизвестный режим новых окон отклонён')
    Cleanup(app)
}
TestPopups()

; ───────────── операции окна ─────────────
TestHostOps() {
    app := Started('ops')
    chat := app.chat

    T.Eq(Code(app, 'chat.post', '{"t":"req","id":1,"op":"read"}'), 'ok', 'chat.post: поручение уходит странице чата')
    T.Eq(chat.Last('PostWebMessageAsString')[2], '{"t":"req","id":1,"op":"read"}', 'текст поручения передан без изменений')
    T.Eq(Code(app, 'chat.post'), 'bad_args', 'chat.post без текста отклонён')

    T.Eq(Code(app, 'chat.open', 'https://chat.example.com/'), 'ok', 'chat.open: переход на адрес подключения')
    T.Eq(chat.Last('Navigate')[2], 'https://chat.example.com/', 'страница чата перешла по адресу')
    navigations := chat.Count('Navigate')
    for bad in ['file:///C:/x.html', 'javascript:alert(1)', 'chat.example.com', 'https://a b', 'edge://settings', '']
        T.Eq(Code(app, 'chat.open', bad), 'bad_url', 'chat.open отклоняет адрес: ' bad)
    T.Eq(chat.Count('Navigate'), navigations, 'после отказов переходов не было')
    T.Eq(Code(app, 'chat.open', 'https://chat.example.com/', 'Mozilla/5.0 Custom'), 'ok', 'chat.open со своей строкой User-Agent')
    T.Eq(chat.Settings.written['UserAgent'], 'Mozilla/5.0 Custom', 'строка User-Agent установлена')
    T.Eq(Code(app, 'chat.open', 'https://chat.example.com/'), 'ok', 'chat.open без строки User-Agent')
    T.Eq(chat.Settings.written['UserAgent'], 'Mozilla/5.0 Test', 'обычная строка User-Agent возвращена')
    T.Eq(Code(app, 'chat.open', 'https://chat.example.com/', 'UA`nX-Injected: 1'), 'bad_args', 'строка User-Agent с переводом строки отклонена')

    chat.props['CanGoBack'] := 1
    T.Eq(Code(app, 'chat.nav', 'back') '|' chat.Count('GoBack'), 'ok|1', 'chat.nav back')
    T.Eq(Code(app, 'chat.nav', 'forward') '|' chat.Count('GoForward'), 'ok|0', 'chat.nav forward: вперёд идти некуда — не идём')
    T.Eq(Code(app, 'chat.nav', 'reload') '|' chat.Count('Reload'), 'ok|1', 'chat.nav reload')
    T.Eq(Code(app, 'chat.nav', 'home'), 'bad_args', 'chat.nav: неизвестное действие отклонено')
    focus := app.chatCtl.Count('MoveFocus')
    T.Eq(Code(app, 'chat.focus') '|' (app.chatCtl.Count('MoveFocus') - focus), 'ok|1', 'chat.focus передаёт ввод странице чата')
    T.Eq(Code(app, 'chat.devtools') '|' chat.Count('OpenDevToolsWindow'), 'ok|1', 'chat.devtools открывает инструменты разработчика страницы чата')
    profile := chat.Profile
    reloads := chat.Count('Reload')
    T.Eq(Code(app, 'app.clearprofile') '|' profile.Count('ClearBrowsingDataAllAsync') '|' (chat.Count('Reload') - reloads), 'ok|1|1', 'очистка профиля удаляет данные и перезагружает страницу чата')
    T.Eq(Code(app, 'app.clearprofile', 'лишнее'), 'bad_args', 'очистка профиля не принимает параметры')

    ; Команды браузера: только ввод.
    app.promises := []
    reply := Ask(app, 'chat.cdp', 'Input.insertText', '{"text":"привет"}')
    T.Eq(reply.Length, 0, 'chat.cdp: ответ приходит, когда браузер закончит')
    call := chat.Last('CallDevToolsProtocolMethodAsync')
    T.Eq(call[2] '|' call[3], 'Input.insertText|{"text":"привет"}', 'команда ввода передана браузеру')
    before := PanelFrames(app).Length
    (app.promises[1].ok)('{}')
    received := PanelFrames(app, before + 1)
    T.Ok(received.Length = 1 && received[1][2] == 'ok', 'chat.cdp: успех возвращается панели')
    (app.promises[1].ok)('{}')
    T.Eq(PanelFrames(app).Length, before + 1, 'второй раз на тот же запрос ответа нет')
    Ask(app, 'chat.cdp', 'Input.dispatchKeyEvent', '{"type":"keyDown"}')
    before := PanelFrames(app).Length
    (app.promises[2].fail)(Error('страница занята'))
    received := PanelFrames(app, before + 1)
    T.Ok(received.Length = 1 && received[1][3] == 'cdp_failed' && InStr(received[1][4], 'страница занята'), 'chat.cdp: отказ браузера возвращается ошибкой')
    cdp := chat.Count('CallDevToolsProtocolMethodAsync')
    for method in ['Runtime.evaluate', 'Network.getAllCookies', 'Page.navigate', 'Storage.getCookies', 'Input.insertText ', 'input.inserttext', '']
        T.Eq(Code(app, 'chat.cdp', method, '{}'), 'bad_args', 'chat.cdp отклоняет команду: ' method)
    T.Eq(Code(app, 'chat.cdp', 'Input.insertText', 'text'), 'bad_args', 'chat.cdp отклоняет параметры не в виде объекта')
    T.Eq(chat.Count('CallDevToolsProtocolMethodAsync'), cdp, 'запрещённые команды до браузера не дошли')

    ; Внешние ссылки.
    T.Eq(Code(app, 'app.external', 'https://example.com/a?b=1&c=%20'), 'ok', 'app.external открывает ссылку в обычном браузере')
    T.Eq(app.launched[app.launched.Length], 'https://example.com/a?b=1&c=%20', 'ссылка передана Windows как есть')
    launched := app.launched.Length
    for bad in ['file:///C:/Windows/System32/calc.exe', 'C:\Windows\System32\calc.exe', 'calc.exe', 'https://a b', 'https://x/" & calc', 'https://x/|calc', 'https://x/^calc', 'javascript:alert(1)', 'ms-settings:', 'https://x/`ny']
        T.Eq(Code(app, 'app.external', bad), 'bad_url', 'app.external отклоняет: ' StrReplace(bad, '`n', '\n'))
    T.Eq(app.launched.Length, launched, 'после отказов ничего не запущено')

    ; Привлечение внимания.
    app.foreground := true
    Code(app, 'app.attention')
    T.Eq(app.flashes, 0, 'активное окно внимания не просит')
    app.foreground := false
    T.Eq(Code(app, 'app.attention') '|' app.flashes, 'ok|1', 'неактивное окно мигает кнопкой на панели задач')

    T.Eq(Code(app, 'app.nope'), 'unknown_op', 'неизвестная операция окна — ошибка')
    T.Eq(Code(app, 'chat.focus', 'лишнее'), 'bad_args', 'лишний аргумент — ошибка')

    ; Вопросы и открытие файлов — через окно Windows, а не через страницу.
    app.answer := true
    T.Ok(app.core.glue.Confirm('заголовок', 'вопрос') && app.confirms.Length = 1, 'вопрос о запуске программ задаёт окно Windows')
    DirCreate(app.home '\folder')
    app.ShellOpen(app.home '\folder')
    T.Eq(app.launched[app.launched.Length], app.home '\folder\', 'папка открывается с чертой в конце — её нельзя спутать с программой')
    Cleanup(app)
}
TestHostOps()

; ───────────── расстановка страниц и события окна ─────────────
TestWindow() {
    app := Started('layout')
    Bounds(controller) {
        rect := controller.written['Bounds']
        return NumGet(rect, 0, 'int') ',' NumGet(rect, 4, 'int') ',' NumGet(rect, 8, 'int') ',' NumGet(rect, 12, 'int')
    }
    T.Eq(Bounds(app.chatCtl) '|' Bounds(app.panelCtl), '0,0,910,900|910,0,1400,900', 'чат слева, панель справа шириной 35 процентов')
    reply := Ask(app, 'app.layout', '40')
    T.Eq(reply[3] '|' Bounds(app.panelCtl), '40|840,0,1400,900', 'ширина панели меняется в процентах')
    T.Eq(Ask(app, 'app.layout', '20')[3], 23, 'минимальная фактическая ширина панели сохраняется')
    T.Eq(Ask(app, 'app.layout', '60')[3], 60, 'процент ширины ограничен сверху')
    for bad in ['', 'abc', '-5', '4.5', '123456']
        T.Eq(Code(app, 'app.layout', bad), 'bad_args', 'процент ширины панели должен быть числом: ' bad)
    app.client := [1000, 700]
    reply := Ask(app, 'app.layout', '60')
    T.Eq(reply[3] '|' Bounds(app.chatCtl), '60|0,0,400,700', 'странице чата всегда остаётся не меньше 320 точек')
    app.client := [1500, 800]
    app.dpi := 1.5
    reply := Ask(app, 'app.layout', '35')
    T.Eq(reply[3] '|' Bounds(app.panelCtl), '35|975,0,1500,800', 'процент ширины учитывает масштаб экрана')
    app.dpi := 1.0

    ; Свёрнутое окно страницы не рисует.
    app.OnSize(-1)
    T.Eq(app.chatCtl.written['IsVisible'] '|' app.panelCtl.written['IsVisible'], '0|0', 'свёрнутое окно: страницы скрыты')
    app.OnSize(0)
    T.Eq(app.chatCtl.written['IsVisible'] '|' app.panelCtl.written['IsVisible'], '1|1', 'развёрнутое окно: страницы показаны')
    moves := app.chatCtl.Count('NotifyParentWindowPositionChanged')
    app.OnMoved(app.gui.Hwnd)
    T.Eq(app.chatCtl.Count('NotifyParentWindowPositionChanged') - moves, 1, 'браузер узнаёт о перемещении окна')
    app.OnMoved(12345)
    T.Eq(app.chatCtl.Count('NotifyParentWindowPositionChanged') - moves, 1, 'чужие окна не в счёт')

    ; Возврат ввода той странице, где он был.
    app.chatCtl.Fire('GotFocus', 0)
    chatFocus := app.chatCtl.Count('MoveFocus')
    app.OnFocus(app.gui.Hwnd)
    T.Eq(app.chatCtl.Count('MoveFocus') - chatFocus, 1, 'окно снова активно: ввод возвращён странице чата')
    app.panelCtl.Fire('GotFocus', 0)
    panelFocus := app.panelCtl.Count('MoveFocus')
    app.OnFocus(app.gui.Hwnd)
    T.Eq(app.panelCtl.Count('MoveFocus') - panelFocus, 1, 'если ввод был в панели — он возвращается панели')

    ; События страницы чата доходят до панели.
    chat := app.chat
    chat.props['Source'] := 'https://chat.example.com/c/7'
    chat.props['CanGoBack'] := 1
    before := PanelFrames(app).Length
    chat.Fire('SourceChanged', 0)
    chat.props['DocumentTitle'] := 'Новый чат'
    chat.Fire('DocumentTitleChanged', 0)
    chat.Fire('NavigationCompleted', MakeArgs('NavigationCompletedEventArgs', 'IsSuccess', 1))
    chat.Fire('NavigationCompleted', MakeArgs('NavigationCompletedEventArgs', 'IsSuccess', 0, 'WebErrorStatus', 13))
    chat.Fire('NavigationCompleted', MakeArgs('NavigationCompletedEventArgs', 'IsSuccess', 0, 'WebErrorStatus', 14))
    received := PanelFrames(app, before + 1)
    T.Eq(received.Length, 4, 'панель получает события страницы чата (отменённый переход ошибкой не считается)')
    T.Eq(received[1][2] '|' received[1][3] '|' received[1][4] '|' received[1][5], 'chatnav|https://chat.example.com/c/7|1|0', 'событие: адрес и можно ли идти назад')
    T.Eq(received[2][2] '|' received[2][3], 'chattitle|Новый чат', 'событие: заголовок')
    T.Eq(received[3][2] '|' received[3][3], 'chatload|1', 'событие: страница загрузилась')
    T.Ok(received[4][3] == '0' && InStr(received[4][4], 'адрес сайта не найден'), 'событие: ошибка загрузки названа словами')
    T.Eq(app.gui.Title, 'ChatHands — Новый чат', 'заголовок окна повторяет заголовок страницы')

    ; Сбои процессов браузера.
    before := PanelFrames(app).Length
    chat.Fire('ProcessFailed', MakeArgs('ProcessFailedEventArgs', 'ProcessFailedKind', 1))
    received := PanelFrames(app, before + 1)
    T.Ok(received.Length = 1 && received[1][2] == 'chatload' && InStr(received[1][4], 'аварийно завершилась'), 'сбой страницы чата: панель узнаёт о нём')
    navigations := app.panel.Count('Navigate')
    app.panel.Fire('ProcessFailed', MakeArgs('ProcessFailedEventArgs', 'ProcessFailedKind', 1))
    Sleep(500)
    T.Eq(app.panel.Count('Navigate') - navigations, 1, 'сбой панели: она открывается заново')
    T.Eq(app.quitCode, '', 'при этом окно не закрывается')
    chat.Fire('ProcessFailed', MakeArgs('ProcessFailedEventArgs', 'ProcessFailedKind', 0))
    Sleep(200)
    T.Ok(app.alerts.Length = 1 && InStr(app.alerts[1], 'неожиданно завершил работу'), 'сбой всего браузера: пользователь видит объяснение')
    T.Eq(app.quitCode, 0, 'и окно закрывается')
    try app.gui.Destroy()
    try DirDelete(app.home, true)
}
TestWindow()

; ───────────── закрытие и положение окна ─────────────
TestClose() {
    app := Started('close')
    home := app.home
    chatCtl := app.chatCtl
    panelCtl := app.panelCtl
    app.core.SetRoot(MakeWorkspace(home))
    stopped := false
    app.core.DefineProp('Shutdown', {call: (core) => stopped := true})
    app.gui.Move(120, 90, 900, 640)
    app.Close()
    T.Eq(app.quitCode, 0, 'закрытие окна завершает программу')
    T.Ok(stopped, 'при закрытии останавливаются программы, запущенные по командам ИИ')
    T.Eq(chatCtl.Count('Close') '|' panelCtl.Count('Close'), '1|1', 'обе страницы закрыты')
    saved := IniRead(home '\data\config.ini', 'window', 'placement', '')
    T.Ok(RegExMatch(saved, '^-?\d+,-?\d+,-?\d+,-?\d+,[01]$'), 'положение окна сохранено: ' saved)
    app.Close()
    T.Eq(chatCtl.Count('Close'), 1, 'повторное закрытие ничего не делает')
    before := app.launched.Length
    app.PostPanel('x')
    T.Eq(app.launched.Length, before, 'после закрытия сообщения панели не отправляются')
    try app.gui.Destroy()

    ; Следующий запуск возвращает окно на место.
    again := TestApp(home '\app', home '\data')
    again.Start()
    again.gui.GetPos(&x, &y, &w, &h)
    T.Eq(x ',' y ',' w ',' h, '120,90,900,640', 'при следующем запуске окно на прежнем месте')
    Cleanup(again)

    ; Испорченная запись о положении не мешает запуску.
    broken := NewApp('placement')
    DirCreate(broken.dataDir)
    FileAppend('', broken.dataDir '\config.ini', 'UTF-16')
    IniWrite('мусор,1,2', broken.dataDir '\config.ini', 'window', 'placement')
    T.Ok(broken.Start(), 'испорченная запись о положении окна не мешает запуску')
    Cleanup(broken)
}

MakeWorkspace(home) {
    DirCreate(home '\ws')
    return home '\ws'
}
TestClose()

; ───────────── вспомогательные правила ─────────────
TestHelpers() {
    for url in ['https://example.com/', 'http://localhost:8080/a?b=c#d', 'HTTPS://EXAMPLE.COM/путь', 'https://example.com/a%20b']
        T.Ok(HandsApp.IsWebUrl(url) && HandsApp.IsPageUrl(url), 'годная ссылка: ' url)
    for url in ['', 'example.com', 'ftp://example.com/', 'file:///C:/x', 'javascript:alert(1)', 'https://a b/', 'https://a/"b', 'https://a/<b>', ' https://a/', 'https://a/`tb', 'https:/a', 'https://']
        T.Ok(!HandsApp.IsWebUrl(url) && !HandsApp.IsPageUrl(url), 'негодная ссылка: ' StrReplace(url, '`t', '\t'))
    for url in ['https://a/|b', 'https://a/^b', 'https://a/``b']
        T.Ok(!HandsApp.IsWebUrl(url) && HandsApp.IsPageUrl(url), 'знак командной строки: не для Windows, но годится для страницы чата: ' url)
    long := 'https://example.com/'
    Loop 2000
        long .= 'x'
    T.Ok(!HandsApp.IsWebUrl(long) && !HandsApp.IsPageUrl(long), 'слишком длинная ссылка отклонена')
    T.Eq(HandsApp.OriginOf('HTTPS://User:Pass@Example.COM:8443/a/b?c#d'), 'https://example.com:8443', 'происхождение: схема, узел и порт')
    T.Eq(HandsApp.OriginOf('about:blank') HandsApp.OriginOf('file:///C:/x') HandsApp.OriginOf(''), '', 'у адресов не http(s) происхождения нет')
    T.Ok(HandsApp.SameOrigin('https://a.example/x', 'https://A.example/y?z'), 'одно происхождение')
    T.Ok(!HandsApp.SameOrigin('https://a.example/', 'http://a.example/') && !HandsApp.SameOrigin('https://a.example/', 'https://a.example:8443/') && !HandsApp.SameOrigin('about:blank', 'about:blank') && !HandsApp.SameOrigin('https://a.example.evil.net/', 'https://a.example/'), 'разные происхождения')
    T.Eq(HandsApp.ErrorText(TimeoutError()), 'истекло время ожидания', 'текст ошибки: истечение времени')
    T.Eq(HandsApp.ErrorText(Error('текст')) HandsApp.ErrorText('строка'), 'текстстрока', 'текст ошибки: сообщение как есть')
    T.Ok(InStr(HandsApp.WebErrorText(13), 'адрес сайта не найден') && InStr(HandsApp.WebErrorText(1), 'сертификат') && InStr(HandsApp.WebErrorText(99), 'код 99'), 'ошибки загрузки названы словами')
    T.Ok(InStr(HandsApp.RuntimeHelp(Error('x')), 'https://developer.microsoft.com/microsoft-edge/webview2/'), 'подсказка об установке WebView2 содержит адрес')

    ; Непредвиденная ошибка: показывается один раз, дальше только журнал.
    app := Started('errors')
    T.Eq(app.OnScriptError(Error('первая'), 'Return'), 1, 'непредвиденная ошибка не завершает программу')
    app.OnScriptError(Error('вторая'), 'Return')
    Sleep(100)
    T.Ok(app.alerts.Length = 1 && InStr(app.alerts[1], 'первая'), 'пользователю показана только первая ошибка')
    log := FileRead(app.dataDir '\host.log', 'UTF-8')
    T.Ok(InStr(log, 'первая') && InStr(log, 'вторая'), 'все ошибки записаны в host.log')
    Cleanup(app)
}
TestHelpers()

; ───────────── сверка с библиотекой WebView2 ─────────────
; Описание свойства или метода в классе библиотеки или в одном из его предков.
FindDesc(proto, name) {
    current := proto
    while current && current != Any.Prototype {
        if ObjHasOwnProp(current, name)
            return current.GetOwnPropDesc(name)
        current := ObjGetBase(current)
    }
    return 0
}

TestLibraryConformance() {
    checked := 0
    for key, count in Spy.used {
        RegExMatch(key, '^(\w+)\.(\w+)\|(\w+)$', &part)
        kind := part[1]
        name := part[2]
        how := part[3]
        if !WebView2.HasOwnProp(kind) {
            T.Ok(false, 'в библиотеке WebView2 есть класс ' kind)
            continue
        }
        desc := FindDesc(WebView2.%kind%.Prototype, name)
        good := false
        if desc {
            if how == 'call' {
                good := desc.HasOwnProp('Call')
                ; Число аргументов сверяется там, где метод описан обычной функцией.
                if good && desc.Call is Func && !(desc.Call is BoundFunc) && !desc.Call.IsVariadic
                    good := count + 1 >= desc.Call.MinParams && count + 1 <= desc.Call.MaxParams
            } else if how == 'get' {
                good := desc.HasOwnProp('Get')
            } else {
                good := desc.HasOwnProp('Set')
            }
        }
        checked += 1
        T.Ok(good, 'библиотека WebView2: ' kind '.' name ' (' (how == 'call' ? 'вызов, аргументов: ' count : how == 'get' ? 'чтение' : 'запись') ')')
    }
    T.Ok(checked >= 45, 'сверено обращений к WebView2: ' checked)
    ; Запуск настоящего браузера: имена и число аргументов тех вызовов, которые в тестах подменены.
    T.Ok(WebView2.HasOwnProp('CreateEnvironmentAsync') && WebView2.CreateEnvironmentAsync.MaxParams >= 5, 'библиотека WebView2: CreateEnvironmentAsync принимает путь к загрузчику')
    environment := FindDesc(WebView2.Environment.Prototype, 'CreateCoreWebView2ControllerAsync')
    T.Ok(environment && environment.HasOwnProp('Call'), 'библиотека WebView2: Environment.CreateCoreWebView2ControllerAsync')
    T.Ok(HasMethod(Promise.Prototype, 'await2') && HasMethod(Promise.Prototype, 'then'), 'библиотека Promise: await2 и then')
}
TestLibraryConformance()

try DirDelete(RTrim(EnvGet('USERPROFILE'), '\') '\.chathands-test')
T.Done()
