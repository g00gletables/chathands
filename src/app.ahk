; ChatHands — окно инструмента: слева страница чата, справа панель.
;
; Здесь живёт всё, что связано с WebView2 и окнами Windows. Правил в этом файле нет:
; что можно делать с файлами и программами, решает ядро (core.ahk), а что выполнять и
; когда спрашивать пользователя — панель (web\panel). Этот файл только соединяет их.
;
; Две страницы — два уровня доверия:
;   • страница чата — чужой сайт. Её сообщения никогда не разбираются как запросы:
;     они целиком пересылаются панели как данные (HandsCore.FromChat);
;   • панель — наши файлы из папки web, открытые по адресу https://chathands.example/.
;     Только её сообщения считаются запросами, и только если пришли с её адреса.
; Объекты AutoHotkey страницам не передаются вовсе (AreHostObjectsAllowed = 0).
;
; Проверка: настоящий WebView2 в автотестах недоступен, поэтому всё общение с ним
; идёт через несколько методов-«швов» (OpenEnvironment, NewController, Alert, Launch…),
; которые тест tests\ahk\app.test.ahk подменяет. Тот же тест сверяет каждое обращение
; этого файла к WebView2 с описанием классов в lib\WebView2\WebView2.ahk.

#Requires AutoHotkey v2.0
#Include core.ahk
#Include ..\lib\WebView2\WebView2.ahk

class HandsApp {
    static PanelHost := 'chathands.example'
    static PanelRoot := 'https://chathands.example/'
    static PanelPrefix := 'https://chathands.example/panel/'
    static PanelUrl := 'https://chathands.example/panel/index.html'

    ; Команды браузера, которые панель может выполнить на странице чата. Тот же список —
    ; в web\shared\cdpinput.js (CDP_METHODS). Всё остальное (чтение куки, выполнение
    ; сценариев, переходы) панели недоступно.
    static CdpMethods := ['Input.insertText', 'Input.dispatchKeyEvent']

    ; Самая старая версия WebView2 Runtime, с которой инструмент согласен работать.
    static MinRuntime := '120.0'

    ; Наименьшая ширина страницы чата и панели, в точках до масштабирования экрана.
    static MinChatWidth := 320
    static MinPanelWidth := 320
    static MaxPanelWidth := 900

    static MaxChatMessage := 4 * 1024 * 1024

    __New(appDir, dataDir, debug := false) {
        this.appDir := RTrim(appDir, '\')
        this.dataDir := RTrim(dataDir, '\')
        this.debug := debug ? true : false
        this.core := 0
        this.gui := 0
        this.loading := 0
        this.env := 0
        this.chatCtl := 0
        this.chat := 0
        this.panelCtl := 0
        this.panel := 0
        this.splitter := 0
        this.draggingSplit := false
        this.ready := false
        this.closing := false
        this.recreating := false
        this.applyTries := 0
        this.panelWidth := 35
        this.appliedPanelWidth := 440
        this.popups := 'window'
        this.focusEmulation := true
        this.proxyArgs := ''
        this.proxyUser := ''
        this.proxyPass := ''
        this.lastFocus := 'chat'
        this.cdpPending := Map()
        this.panelCrashes := 0
        this.errorShown := false
        this.runtimeVersion := ''
    }

    ; ───────────────────────── запуск ─────────────────────────

    ; Создаёт окно и обе страницы. Возвращает false, если запуск не удался (пользователь
    ; уже увидел объяснение).
    Start() {
        try {
            DirCreate(this.dataDir)
            this.core := HandsCore(this.dataDir, this, this.appDir)
        } catch Any as err {
            this.Alert('Не удалось подготовить папку данных:`n' this.dataDir '`n`n' HandsApp.ErrorText(err), 'ChatHands', 'Iconx')
            return false
        }
        this.focusEmulation := IniRead(this.core.iniPath, 'chat', 'focusEmulation', '1') != '0'
        savedWidth := IniRead(this.core.iniPath, 'window', 'panelWidth', '35')
        this.panelWidth := RegExMatch(savedWidth, '^\d{1,2}$') ? Min(Max(Integer(savedWidth), 20), 60) : 35
        this.LoadProxySettings()
        problem := this.MissingFiles()
        if problem != '' {
            this.Alert('Не хватает файлов инструмента:`n' problem '`n`nРаспакуйте архив ChatHands заново.', 'ChatHands', 'Iconx')
            return false
        }
        this.BuildWindow()
        try {
            this.env := this.OpenEnvironment(this.dataDir '\webview')
        } catch Any as err {
            this.core.Log('webview2', err)
            this.Alert(HandsApp.RuntimeHelp(err), 'ChatHands — нужен WebView2', 'Iconx')
            return false
        }
        try this.runtimeVersion := this.env.BrowserVersionString
        if RegExMatch(this.runtimeVersion, '^[\d.]+', &found) && VerCompare(found[0], HandsApp.MinRuntime) < 0 {
            this.Alert('Установленный Microsoft Edge WebView2 Runtime слишком старый (версия ' found[0] ', нужна ' HandsApp.MinRuntime ' или новее).`n`n'
                . 'Обновите его: https://developer.microsoft.com/microsoft-edge/webview2/', 'ChatHands — нужен WebView2', 'Iconx')
            return false
        }
        try {
            this.chatCtl := this.NewController(this.env, this.gui.Hwnd)
            this.panelCtl := this.NewController(this.env, this.gui.Hwnd)
            this.chat := this.chatCtl.CoreWebView2
            this.panel := this.panelCtl.CoreWebView2
            this.SetupChat()
            this.SetupPanel()
        } catch Any as err {
            this.core.Log('start', err)
            this.Alert('Не удалось создать окно браузера.`n`n' HandsApp.ErrorText(err) '`n`nПодробности — в файле ' this.dataDir '\host.log', 'ChatHands', 'Iconx')
            return false
        }
        this.ready := true
        if this.loading
            this.loading.Visible := false
        this.Layout()
        this.panel.Navigate(HandsApp.PanelUrl)
        ; Пока страницы создавались, окно уже получило ввод с клавиатуры — передаём его
        ; странице чата. У другой программы ввод не отбирается.
        if this.IsForeground()
            try this.chatCtl.MoveFocus(0)
        return true
    }

    ; Файлы, без которых запуск бессмыслен. Пустая строка — всё на месте.
    MissingFiles() {
        for rel in ['web\panel\index.html', 'web\agent\agent.bundle.js', 'web\sandbox\frame.html', this.LoaderRel()] {
            if !FileExist(this.appDir '\' rel)
                return rel
        }
        return ''
    }

    LoaderRel() {
        return 'lib\WebView2\' (A_PtrSize * 8) 'bit\WebView2Loader.dll'
    }

    ; Шов: настоящий WebView2. Путь к библиотеке задаётся полностью — иначе Windows
    ; могла бы взять одноимённый файл из текущей папки.
    ; Ожидание — через await2: у await в lib\Promise.ahk ограничение по времени
    ; срабатывает намного раньше заданного.
    OpenEnvironment(userDataDir) {
        DirCreate(userDataDir)
        ; Прокси задаётся аргументами браузера до запуска его процесса. Локальные адреса
        ; (панель — виртуальный хост, localhost) в списке обхода: они мимо прокси всегда.
        ; Смена прокси без перезапуска инструмента — кнопка «Применить» (ApplyProxy):
        ; она пересоздаёт страницы с новым окружением.
        options := 0
        if this.proxyArgs != ''
            options := {AdditionalBrowserArguments: this.proxyArgs}
        return WebView2.CreateEnvironmentAsync(options, userDataDir, '', this.appDir '\' this.LoaderRel()).await2(90000)
    }

    ; Шов: одна страница браузера внутри окна.
    NewController(env, hwnd) {
        return env.CreateCoreWebView2ControllerAsync(hwnd).await2(90000)
    }

    ; Прокси для встроенного браузера берётся из настроек панели (store\settings.txt —
    ; плоский JSON, его пишет панель). Адрес превращается в аргументы браузера, логин и
    ; пароль запоминаются для ответов на запрос аутентификации. Испорченный файл или адрес,
    ; не похожий на http(s) без пробелов, — прокси просто выключен.
    LoadProxySettings() {
        this.proxyArgs := '', this.proxyUser := '', this.proxyPass := ''
        parsed := HandsApp.FlatJson(this.ReadFileQuiet(this.dataDir '\store\settings.txt'))
        if !parsed.Has('proxyEnabled') || !parsed.Has('proxyUrl') || parsed['proxyEnabled'] !== true
            return
        url := Trim(String(parsed['proxyUrl']))
        if !RegExMatch(url, '^https?://\S+$')
            return
        this.proxyArgs := '--proxy-server=' url ' --proxy-bypass-list=localhost;127.0.0.1;' HandsApp.PanelHost
        this.proxyUser := parsed.Has('proxyUser') ? String(parsed['proxyUser']) : ''
        this.proxyPass := parsed.Has('proxyPass') ? String(parsed['proxyPass']) : ''
    }

    ; Чтение настроек при запуске: файла может не быть (первый запуск) — это не ошибка.
    ReadFileQuiet(path) {
        try return FileRead(path, 'UTF-8')
        catch
            return ''
    }

    BuildWindow() {
        ; 0x02000000 (WS_CLIPCHILDREN): окно не закрашивает место, занятое страницами
        ; браузера, — без этого они мерцали бы при изменении размера.
        this.gui := Gui('+Resize +MinSize760x480 +0x02000000', 'ChatHands')
        this.gui.BackColor := 'F3F3F3'
        this.gui.MarginX := 0
        this.gui.MarginY := 0
        this.gui.SetFont('s11', 'Segoe UI')
        this.splitter := this.gui.AddText('x0 y0 w6 h480 Background808080')
        this.splitter.Opt('+0x100') ; SS_NOTIFY: allows the seam to receive mouse messages
        OnMessage(0x0201, (wParam, lParam, msg, hwnd) => this.OnSplitDown(hwnd))
        OnMessage(0x0200, (wParam, lParam, msg, hwnd) => this.OnSplitMove(hwnd))
        OnMessage(0x0202, (wParam, lParam, msg, hwnd) => this.OnSplitUp(hwnd))
        OnMessage(0x0020, (wParam, lParam, msg, hwnd) => this.OnSplitCursor(hwnd, wParam))
        this.loading := this.gui.AddText('x24 y20 w700 h60', 'ChatHands запускается…')
        this.gui.OnEvent('Size', (window, minMax, width, height) => this.OnSize(minMax))
        this.gui.OnEvent('Close', (window) => this.Close())
        OnMessage(0x0003, (wParam, lParam, msg, hwnd) => this.OnMoved(hwnd))
        OnMessage(0x0007, (wParam, lParam, msg, hwnd) => this.OnFocus(hwnd))
        if !this.RestorePlacement() {
            scale := this.Scale()
            this.gui.Show('w' Round(Min(1500, A_ScreenWidth / scale * 0.86)) ' h' Round(Min(950, A_ScreenHeight / scale * 0.8)))
        }
    }

    ; ── страница чата ──
    SetupChat() {
        view := this.chat
        settings := view.Settings
        settings.AreHostObjectsAllowed := false
        settings.IsWebMessageEnabled := true
        settings.AreDevToolsEnabled := true
        view.add_WebMessageReceived((sender, args) => this.OnChatMessage(args))
        view.add_NavigationStarting((sender, args) => this.OnChatNavigating(args))
        view.add_NavigationCompleted((sender, args) => this.OnChatLoaded(args))
        view.add_SourceChanged((sender, args) => this.OnChatMoved())
        view.add_HistoryChanged((sender, args) => this.OnChatMoved())
        view.add_DocumentTitleChanged((sender, args) => this.OnChatTitle())
        view.add_NewWindowRequested((sender, args) => this.OnChatPopup(args))
        view.add_ProcessFailed((sender, args) => this.OnProcessFailed('chat', args))
        ; Страница не должна запускать другие программы по ссылкам вида mailto: или ms-…:
        view.add_LaunchingExternalUriScheme((sender, args) => this.OnExternalScheme(args))
        ; Прокси с логином и паролем: учётные данные подставляются сами, без окна запроса.
        view.add_BasicAuthenticationRequested((sender, args) => this.OnBasicAuth(args))
        this.chatCtl.add_GotFocus((sender, args) => this.OnViewFocus('chat'))
        ; Наш сценарий попадает в каждую страницу чата до её собственных сценариев.
        ; Пока он не зарегистрирован, страницу открывать нельзя — поэтому здесь ожидание.
        agent := FileRead(this.appDir '\web\agent\agent.bundle.js', 'UTF-8')
        view.AddScriptToExecuteOnDocumentCreatedAsync(agent).await2(60000)
        this.EmulateFocus()
    }

    ; ── панель ──
    SetupPanel() {
        view := this.panel
        settings := view.Settings
        settings.AreHostObjectsAllowed := false
        settings.IsWebMessageEnabled := true
        settings.AreDevToolsEnabled := this.debug
        settings.IsStatusBarEnabled := false
        ; F5, Ctrl+R и подобные сочетания перезагрузили бы панель посреди работы.
        settings.AreBrowserAcceleratorKeysEnabled := this.debug
        ; Адрес chathands.example никуда не ведёт в интернете: он существует только внутри
        ; этой страницы и отдаёт файлы из папки web. Чтение разрешено всем её частям (1),
        ; потому что изолированной песочнице шагов js тоже нужен её собственный файл.
        view.SetVirtualHostNameToFolderMapping(HandsApp.PanelHost, this.appDir '\web', 1)
        view.add_WebMessageReceived((sender, args) => this.OnPanelMessage(args))
        view.add_NavigationStarting((sender, args) => this.OnPanelNavigating(args))
        view.add_NewWindowRequested((sender, args) => this.OnPanelPopup(args))
        view.add_PermissionRequested((sender, args) => this.OnPanelPermission(args))
        view.add_ProcessFailed((sender, args) => this.OnProcessFailed('panel', args))
        view.add_LaunchingExternalUriScheme((sender, args) => this.OnExternalScheme(args))
        this.panelCtl.add_GotFocus((sender, args) => this.OnViewFocus('panel'))
    }

    ; Страница чата считает себя активной, даже когда пользователь печатает в панели или
    ; работает в другой программе: тогда редакторы сайтов принимают вставленный текст так
    ; же, как при обычном наборе. Отключается строкой focusEmulation=0 в разделе [chat]
    ; файла config.ini.
    EmulateFocus() {
        if !this.focusEmulation || this.closing || !this.chat
            return
        try this.chat.CallDevToolsProtocolMethodAsync('Emulation.setFocusEmulationEnabled', '{"enabled":true}').then((result) => 0, (err) => 0)
    }

    ; ───────────────────────── события страницы чата ─────────────────────────

    ; Запрос логина и пароля (Basic-аутентификация): прокси или сам сайт. Различить их по
    ; событию нельзя, поэтому при настроенном прокси учётные данные отдаются на любой такой
    ; запрос; без данных ничего не подставляется — WebView2 покажет свой обычный запрос.
    OnBasicAuth(args) {
        try {
            if this.proxyUser = '' && this.proxyPass = ''
                return
            response := args.Response
            response.UserName := this.proxyUser
            response.Password := this.proxyPass
        } catch Any as err {
            this.core.Log('proxy-auth', err)
        }
    }

    OnChatMessage(args) {
        try {
            if this.closing
                return
            ; Сообщения принимаются только от самой страницы, но не от вложенных в неё
            ; чужих кадров (реклама, виджеты).
            if !HandsApp.SameOrigin(args.Source, this.chat.Source)
                return
            text := args.TryGetWebMessageAsString()
        } catch {
            return
        }
        if StrLen(text) > HandsApp.MaxChatMessage
            return
        this.core.FromChat(text)
    }

    OnChatNavigating(args) {
        try {
            if !RegExMatch(args.Uri, 'i)^(https?://|about:blank$)')
                args.Cancel := 1
        } catch Any as err {
            this.core.Log('chat-nav', err)
        }
    }

    OnChatLoaded(args) {
        try {
            if args.IsSuccess {
                this.core.Emit('chatload', 1, '')
            } else {
                status := args.WebErrorStatus
                ; 14 и 9 — переход отменён или заменён другим (в том числе скачиванием
                ; файла): это не ошибка загрузки.
                if status != 14 && status != 9
                    this.core.Emit('chatload', 0, HandsApp.WebErrorText(status))
            }
            this.EmulateFocus()
        } catch Any as err {
            this.core.Log('chat-loaded', err)
        }
    }

    OnChatMoved() {
        try {
            if this.closing
                return
            this.core.Emit('chatnav', this.chat.Source, this.chat.CanGoBack ? 1 : 0, this.chat.CanGoForward ? 1 : 0)
        } catch Any as err {
            this.core.Log('chat-moved', err)
        }
    }

    OnChatTitle() {
        try {
            if this.closing
                return
            title := this.chat.DocumentTitle
            this.core.Emit('chattitle', title)
            this.gui.Title := title == '' ? 'ChatHands' : 'ChatHands — ' SubStr(title, 1, 80)
        } catch Any as err {
            this.core.Log('chat-title', err)
        }
    }

    ; Сайт просит открыть новое окно. Режимы (настройка панели):
    ;   window  — обычное всплывающее окно WebView2: нужно для входа через Google и т. п.;
    ;   browser — открыть ссылку в обычном браузере;
    ;   same    — открыть ссылку на месте страницы чата.
    OnChatPopup(args) {
        try {
            if this.popups == 'window'
                return
            args.Handled := 1
            uri := args.Uri
            ; Без действия пользователя и не по адресу http(s) ничего не открывается.
            if !args.IsUserInitiated
                return
            ; Сам переход — после выхода из обработчика события.
            if this.popups == 'browser' {
                if HandsApp.IsWebUrl(uri)
                    SetTimer(() => this.TryLaunch(uri), -1)
            } else if HandsApp.IsPageUrl(uri) {
                SetTimer(() => this.TryNavigate(uri), -1)
            }
        } catch Any as err {
            this.core.Log('chat-popup', err)
        }
    }

    OnExternalScheme(args) {
        try args.Cancel := 1
    }

    OnViewFocus(which) {
        this.lastFocus := which
    }

    ; Сбой процессов браузера: 0 — весь браузер, 1 — страница завершилась, 2 — не отвечает.
    OnProcessFailed(which, args) {
        try {
            if this.closing
                return
            kind := args.ProcessFailedKind
            this.core.Log('process-failed', which ' ' kind)
            if kind = 0 {
                SetTimer(() => this.BrowserDied(), -1)
            } else if which == 'chat' && (kind = 1 || kind = 2) {
                this.core.Emit('chatload', 0, kind = 1 ? 'страница чата аварийно завершилась — нажмите «Обновить»' : 'страница чата не отвечает — нажмите «Обновить»')
            } else if which == 'panel' && kind = 1 {
                this.panelCrashes += 1
                if this.panelCrashes <= 3
                    SetTimer(() => this.TryReloadPanel(), -300)
                else
                    SetTimer(() => this.BrowserDied(), -1)
            }
        } catch Any as err {
            this.core.Log('process-failed', err)
        }
    }

    BrowserDied() {
        if this.closing
            return
        this.Alert('Встроенный браузер неожиданно завершил работу. ChatHands будет закрыт — запустите его снова.', 'ChatHands', 'Iconx')
        this.Close()
    }

    TryReloadPanel() {
        if this.closing
            return
        try this.panel.Navigate(HandsApp.PanelUrl)
    }

    TryNavigate(uri) {
        if this.closing
            return
        try this.chat.Navigate(uri)
    }

    TryLaunch(target) {
        try
            this.Launch(target)
        catch Any as err
            this.core.Log('launch', err)
    }

    ; ───────────────────────── события панели ─────────────────────────

    OnPanelMessage(args) {
        try {
            if this.closing
                return
            ; Запросом считается только сообщение самой панели. Песочница шагов js
            ; открыта с другого адреса (…/sandbox/) и сюда писать не может.
            if InStr(args.Source, HandsApp.PanelPrefix, true) != 1
                return
            text := args.TryGetWebMessageAsString()
        } catch {
            return
        }
        this.core.FromPanel(text)
    }

    ; Панель никогда не уходит со своего адреса.
    OnPanelNavigating(args) {
        try {
            if InStr(args.Uri, HandsApp.PanelRoot, true) != 1
                args.Cancel := 1
        } catch Any as err {
            this.core.Log('panel-nav', err)
        }
    }

    OnPanelPopup(args) {
        try {
            ; Разрешаем окно просмотра переписки: это наша страница, открывается из панели.
            uri := args.Uri
            if uri != '' && InStr(uri, 'chathands.example/panel/view')
                return  ; не блокируем — WebView2 создаст новое окно
            args.Handled := 1
        }
    }

    ; Панели не нужны ни камера, ни микрофон, ни что-либо ещё: всё отклоняется (2).
    OnPanelPermission(args) {
        try args.State := 2
    }

    ; ───────────────────────── что нужно ядру ─────────────────────────

    PostPanel(packed) {
        if this.closing || !this.panel
            return
        try this.panel.PostWebMessageAsString(packed)
    }

    PickFolder(start) {
        this.gui.Opt('+OwnDialogs')
        return DirSelect(start == '' ? '' : '*' start, 3, 'ChatHands — выберите рабочую папку. Команды ИИ смогут менять файлы только внутри неё.')
    }

    ; Вопрос, на который страницы ответить не могут: окно Windows, кнопка по умолчанию — «Нет».
    Confirm(title, question) {
        this.Attention()
        return MsgBox(question, title, 'YesNo Icon! Default2 Owner' this.gui.Hwnd) == 'Yes'
    }

    ShellOpen(target) {
        ; Косая черта в конце не даёт спутать папку с одноимённой программой.
        if DirExist(target)
            target := RTrim(target, '\') '\'
        this.Launch(target)
    }

    ; Операции окна. Возвращает массив значений ответа, '' — если ответ придёт позже,
    ; 'unknown' — если такой операции нет.
    HostOp(op, fields, reqId) {
        if !this.ready
            throw HandsError('not_ready', 'окно ещё не готово')
        switch op, true {
            case 'chat.post':
                HandsApp.Need(fields, 1, 1, op)
                if StrLen(fields[1]) > HandsApp.MaxChatMessage
                    throw HandsError('too_large', 'слишком длинное сообщение для страницы чата')
                this.chat.PostWebMessageAsString(fields[1])
                return []
            case 'chat.cdp':
                HandsApp.Need(fields, 2, 2, op)
                return this.ChatCdp(fields[1], fields[2], reqId)
            case 'chat.open':
                HandsApp.Need(fields, 1, 1, op)
                return this.ChatOpen(fields[1])
            case 'chat.nav':
                HandsApp.Need(fields, 1, 1, op)
                switch fields[1], true {
                    case 'back':
                        if this.chat.CanGoBack
                            this.chat.GoBack()
                    case 'forward':
                        if this.chat.CanGoForward
                            this.chat.GoForward()
                    case 'reload':
                        this.chat.Reload()
                    default:
                        throw HandsError('bad_args', 'неизвестное действие: ' fields[1])
                }
                return []
            case 'chat.focus':
                HandsApp.Need(fields, 0, 0, op)
                this.chatCtl.MoveFocus(0)
                this.lastFocus := 'chat'
                return []
            case 'chat.devtools':
                HandsApp.Need(fields, 0, 0, op)
                this.chat.OpenDevToolsWindow()
                return []
            case 'app.layout':
                HandsApp.Need(fields, 1, 1, op)
                if !RegExMatch(fields[1], '^\d{1,5}$')
                    throw HandsError('bad_args', 'ширина панели должна быть числом')
                this.panelWidth := Min(Max(Integer(fields[1]), 20), 60)
                IniWrite(this.panelWidth, this.core.iniPath, 'window', 'panelWidth')
                this.Layout()
                return [this.appliedPanelWidth]
            case 'app.clearprofile':
                HandsApp.Need(fields, 0, 0, op)
                this.chat.Profile.as(WebView2.Profile, WebView2.Profile.IID_2).ClearBrowsingDataAllAsync().await2(90000)
                this.chat.Reload()
                return []
            case 'app.popups':
                HandsApp.Need(fields, 1, 1, op)
                if fields[1] !== 'window' && fields[1] !== 'browser' && fields[1] !== 'same'
                    throw HandsError('bad_args', 'неизвестный режим новых окон: ' fields[1])
                this.popups := fields[1]
                return []
            case 'app.attention':
                HandsApp.Need(fields, 0, 0, op)
                this.Attention()
                return []
            case 'app.external':
                HandsApp.Need(fields, 1, 1, op)
                if !HandsApp.IsWebUrl(fields[1])
                    throw HandsError('bad_url', 'нужна ссылка http(s) без пробелов')
                this.Launch(fields[1])
                return []
            case 'app.view':
                HandsApp.Need(fields, 1, 1, op)
                html := fields[1]
                if StrLen(html) > 1048576
                    throw HandsError('too_large', 'слишком большой HTML для просмотра')
                viewFile := this.dataDir '\view-chat.html'
                try FileDelete(viewFile)
                FileAppend(html, viewFile, 'UTF-8')
                this.Launch(viewFile)
                return []
            case 'app.applyproxy':
                HandsApp.Need(fields, 0, 0, op)
                this.ApplyProxy()
                return []
        }
        return 'unknown'
    }

    static Need(fields, low, high, op) {
        if fields.Length < low || fields.Length > high
            throw HandsError('bad_args', 'неверное число аргументов для ' op)
    }

    ChatOpen(url) {
        if !HandsApp.IsPageUrl(url)
            throw HandsError('bad_url', 'нужен адрес страницы, начинающийся с http:// или https://')
        try
            this.chat.Navigate(url)
        catch Any
            throw HandsError('bad_url', 'браузер не принял этот адрес')
        return []
    }

    ; Ввод в страницу чата средствами браузера. Ответ панели уходит, когда браузер
    ; закончит, либо через 15 секунд — что случится раньше.
    ChatCdp(method, params, reqId) {
        allowed := false
        for name in HandsApp.CdpMethods {
            if name == method
                allowed := true
        }
        if !allowed
            throw HandsError('bad_args', 'команда браузера не разрешена: ' method)
        if SubStr(params, 1, 1) != '{' || StrLen(params) > HandsApp.MaxChatMessage
            throw HandsError('bad_args', 'неверные параметры команды браузера')
        this.cdpPending[reqId] := true
        SetTimer(() => this.CdpDone(reqId, 'браузер не ответил вовремя'), -15000)
        this.chat.CallDevToolsProtocolMethodAsync(method, params).then(
            (result) => this.CdpDone(reqId, ''),
            (err) => this.CdpDone(reqId, 'браузер не выполнил ввод: ' HandsApp.ErrorText(err)))
        return ''
    }

    CdpDone(reqId, problem) {
        if !this.cdpPending.Has(reqId)
            return
        this.cdpPending.Delete(reqId)
        if this.closing
            return
        if problem == ''
            this.core.ReplyOk(reqId, [])
        else
            this.core.ReplyErr(reqId, HandsError('cdp_failed', problem))
    }

    ; ───────────────────────── окно ─────────────────────────

    ; Размер клиентской области окна в настоящих точках экрана.
    ClientSize(&width, &height) {
        rect := Buffer(16, 0)
        DllCall('user32\GetClientRect', 'ptr', this.gui.Hwnd, 'ptr', rect)
        width := NumGet(rect, 8, 'int')
        height := NumGet(rect, 12, 'int')
    }

    Scale() {
        return A_ScreenDPI / 96
    }

    ; Расставляет страницы: чат слева, панель справа. Панель получает заданную ширину,
    ; но чату всегда остаётся не меньше MinChatWidth.
    Layout() {
        if !this.ready || this.closing || this.recreating
            return
        this.ClientSize(&width, &height)
        if width <= 0 || height <= 0
            return
        scale := this.Scale()
        room := width - Round(HandsApp.MinChatWidth * scale)
        panel := Min(Round(width * this.panelWidth / 100), room)
        panel := Max(panel, Min(Round(HandsApp.MinPanelWidth * scale), width))
        split := width - panel
        try {
            HandsApp.Place(this.chatCtl, 0, 0, split, height)
            HandsApp.Place(this.panelCtl, split, 0, width, height)
            this.appliedPanelWidth := Round(panel * 100 / width)
        } catch Any
            return
        if this.splitter && this.splitter.Hwnd {
            try {
                this.splitter.Move(split - 3, 0, 6, height)
                DllCall('user32\SetWindowPos', 'ptr', this.splitter.Hwnd, 'ptr', -1, 'int', 0, 'int', 0, 'int', 0, 'int', 0, 'uint', 0x13)
            } catch Any
                return
        }
    }

    OnSplitCursor(hwnd, targetHwnd) {
        if hwnd != this.splitter.Hwnd && targetHwnd != this.splitter.Hwnd
            return
        cursor := DllCall('user32\LoadCursor', 'ptr', 0, 'ptr', 32644, 'ptr') ; IDC_SIZEWE
        if cursor
            DllCall('user32\SetCursor', 'ptr', cursor, 'ptr')
        return 1
    }

    OnSplitDown(hwnd) {
        if hwnd != this.splitter.Hwnd
            return
        this.draggingSplit := true
        DllCall('user32\SetCapture', 'ptr', this.splitter.Hwnd)
        return 0
    }

    OnSplitMove(hwnd) {
        if hwnd = this.splitter.Hwnd && !this.draggingSplit {
            cursor := DllCall('user32\LoadCursor', 'ptr', 0, 'ptr', 32644, 'ptr') ; IDC_SIZEWE
            if cursor
                DllCall('user32\SetCursor', 'ptr', cursor, 'ptr')
            return 0
        }
        if !this.draggingSplit
            return
        point := Buffer(8, 0)
        DllCall('user32\GetCursorPos', 'ptr', point)
        DllCall('user32\ScreenToClient', 'ptr', this.gui.Hwnd, 'ptr', point)
        this.ClientSize(&width, &height)
        if width <= 0
            return 0
        panel := width - NumGet(point, 0, 'int')
        percent := Min(60, Max(20, Round(panel * 100 / width)))
        if percent != this.panelWidth {
            this.panelWidth := percent
            IniWrite(percent, this.core.iniPath, 'window', 'panelWidth')
            this.Layout()
        }
        return 0
    }

    OnSplitUp(hwnd) {
        if !this.draggingSplit
            return
        this.draggingSplit := false
        DllCall('user32\ReleaseCapture')
        return 0
    }

    static Place(controller, left, top, right, bottom) {
        rect := Buffer(16, 0)
        NumPut('int', left, 'int', top, 'int', right, 'int', bottom, rect)
        controller.Bounds := rect
    }

    OnSize(minMax) {
        if !this.ready || this.closing
            return
        try {
            ; Свёрнутому окну рисовать страницы незачем.
            visible := minMax != -1
            this.chatCtl.IsVisible := visible
            this.panelCtl.IsVisible := visible
            if visible
                this.Layout()
        } catch Any as err {
            this.core.Log('size', err)
        }
    }

    ; Окно передвинули: браузеру нужно знать об этом, иначе его всплывающие списки и
    ; подсказки останутся на старом месте.
    OnMoved(hwnd) {
        if !this.ready || this.closing || !this.gui || hwnd != this.gui.Hwnd
            return
        try {
            this.chatCtl.NotifyParentWindowPositionChanged()
            this.panelCtl.NotifyParentWindowPositionChanged()
        }
    }

    ; Окно снова стало активным: возвращаем ввод той странице, где он был.
    OnFocus(hwnd) {
        if !this.ready || this.closing || !this.gui || hwnd != this.gui.Hwnd
            return
        target := this.lastFocus == 'panel' ? this.panelCtl : this.chatCtl
        try target.MoveFocus(0)
    }

    Show() {
        if !this.gui
            return
        hwnd := this.gui.Hwnd
        if DllCall('user32\IsIconic', 'ptr', hwnd)
            DllCall('user32\ShowWindow', 'ptr', hwnd, 'int', 9)
        try WinActivate(hwnd)
    }

    IsForeground() {
        return this.gui && DllCall('user32\GetForegroundWindow', 'ptr') = this.gui.Hwnd
    }

    ; Просит внимания, не отбирая ввод у другой программы: мигает кнопка на панели задач.
    Attention() {
        if !this.gui || this.IsForeground()
            return
        this.Flash()
    }

    Flash() {
        size := A_PtrSize = 8 ? 32 : 20
        info := Buffer(size, 0)
        NumPut('uint', size, info)
        NumPut('ptr', this.gui.Hwnd, info, A_PtrSize)
        ; 2 — кнопка на панели задач, 12 — мигать, пока окно не станет активным.
        NumPut('uint', 14, 'uint', 0, 'uint', 0, info, 2 * A_PtrSize)
        DllCall('user32\FlashWindowEx', 'ptr', info)
    }

    ; Положение окна хранится в config.ini и возвращается при следующем запуске.
    SavePlacement() {
        try {
            placement := Buffer(44, 0)
            NumPut('uint', 44, placement)
            if !DllCall('user32\GetWindowPlacement', 'ptr', this.gui.Hwnd, 'ptr', placement)
                return
            maximized := NumGet(placement, 8, 'uint') = 3 ? 1 : 0
            saved := NumGet(placement, 28, 'int') ',' NumGet(placement, 32, 'int') ',' NumGet(placement, 36, 'int') ',' NumGet(placement, 40, 'int') ',' maximized
            IniWrite(saved, this.core.iniPath, 'window', 'placement')
        }
    }

    RestorePlacement() {
        saved := IniRead(this.core.iniPath, 'window', 'placement', '')
        if !RegExMatch(saved, '^(-?\d{1,6}),(-?\d{1,6}),(-?\d{1,6}),(-?\d{1,6}),([01])$', &part)
            return false
        left := Integer(part[1])
        top := Integer(part[2])
        right := Integer(part[3])
        bottom := Integer(part[4])
        if right - left < 400 || bottom - top < 300
            return false
        rect := Buffer(16, 0)
        NumPut('int', left, 'int', top, 'int', right, 'int', bottom, rect)
        ; Монитор, на котором было окно, могли отключить.
        if !DllCall('user32\MonitorFromRect', 'ptr', rect, 'uint', 0, 'ptr')
            return false
        placement := Buffer(44, 0)
        NumPut('uint', 44, placement)
        NumPut('uint', part[5] == '1' ? 3 : 1, placement, 8)
        NumPut('int', left, 'int', top, 'int', right, 'int', bottom, placement, 28)
        return DllCall('user32\SetWindowPlacement', 'ptr', this.gui.Hwnd, 'ptr', placement) != 0
    }

    Close() {
        if this.closing
            return
        this.closing := true
        if this.gui
            this.SavePlacement()
        ; Программы, запущенные по командам ИИ, без присмотра не остаются.
        if this.core
            try this.core.Shutdown()
        for controller in [this.chatCtl, this.panelCtl] {
            if controller
                try controller.Close()
        }
        this.chat := 0
        this.panel := 0
        this.chatCtl := 0
        this.panelCtl := 0
        this.env := 0
        this.Quit(0)
    }

    ; Применить прокси на лету, по кнопке «Применить» в настройках панели. Аргументы
    ; браузера задаются при запуске его процесса, поэтому страницы пересоздаются: окно
    ; и сам ChatHands остаются, перезапуск инструмента не нужен. Панель после этого
    ; перезагружается (она живёт в том же браузерном процессе) и сама переоткрывает
    ; страницу чата; логины сайтов сохраняются — папка данных та же.
    ApplyProxy() {
        if this.recreating || this.closing || !this.ready
            throw HandsError('busy', 'страницы уже пересоздаются или окно закрывается')
        this.recreating := true
        this.LoadProxySettings()
        try if this.loading {
            this.loading.Text := 'Перезагружаем страницы…'
            this.loading.Visible := true
        }
        for controller in [this.chatCtl, this.panelCtl]
            try controller.Close()
        this.chat := 0
        this.panel := 0
        this.chatCtl := 0
        this.panelCtl := 0
        this.env := 0
        ; Браузерный процесс уходит не мгновенно, а новое окружение с той же папкой данных
        ; прицепилось бы к живому процессу со старыми аргументами — ждём его завершения.
        this.applyTries := 0
        SetTimer(() => this.ApplyWait(), -300)
    }

    ApplyWait() {
        if this.closing
            return
        if this.WebViewProcessAlive() {
            this.applyTries += 1
            if this.applyTries <= 40 {
                SetTimer(() => this.ApplyWait(), -300)
                return
            }
            ; Не дождались (~12 c): пересоздаём всё равно. Худший случай — окружение
            ; прицепится к живому процессу со старым прокси; страницы останутся рабочими,
            ; а в host.log останется запись о причине.
            this.core.Log('apply-proxy', 'старый браузерный процесс не завершился сам, пересоздаём принудительно')
        }
        this.ApplyRecreate()
    }

    ApplyRecreate() {
        this.recreating := false
        if this.closing
            return
        try {
            this.env := this.OpenEnvironment(this.dataDir '\webview')
            this.chatCtl := this.NewController(this.env, this.gui.Hwnd)
            this.panelCtl := this.NewController(this.env, this.gui.Hwnd)
            this.chat := this.chatCtl.CoreWebView2
            this.panel := this.panelCtl.CoreWebView2
            this.SetupChat()
            this.SetupPanel()
            this.Layout()
            this.panel.Navigate(HandsApp.PanelUrl)
            if this.IsForeground()
                try this.chatCtl.MoveFocus(0)
        } catch Any as err {
            this.core.Log('apply-proxy', err)
            this.Alert('Не удалось пересоздать страницы после смены прокси.`n`n' HandsApp.ErrorText(err) '`n`nПодробности — в файле ' this.dataDir '\host.log', 'ChatHands', 'Iconx')
        }
        try if this.loading
            this.loading.Visible := false
    }

    ; Жив ли ещё браузерный процесс с нашей папкой данных: ищем msedgewebview2.exe,
    ; чья командная строка содержит наш путь. Спросить не удалось (WMI недоступен) —
    ; считаем, что процесс ещё жив: безопаснее подождать, чем прицепиться к старому.
    WebViewProcessAlive() {
        try {
            wmi := ComObjGet('winmgmts:{impersonationLevel=impersonate}!\\.\root\cimv2')
            for process in wmi.ExecQuery("SELECT CommandLine FROM Win32_Process WHERE Name='msedgewebview2.exe'")
                if InStr(String(process.CommandLine), this.dataDir '\webview')
                    return true
        } catch Any {
            return true
        }
        return false
    }

    ; ───────────────────────── швы для проверки ─────────────────────────

    Alert(text, title, icon) {
        options := icon
        if this.gui
            options .= ' Owner' this.gui.Hwnd
        MsgBox(text, title, options)
    }

    ; Открывает файл, папку или ссылку так, как это сделал бы двойной щелчок. Цель
    ; передаётся отдельным значением, а не командной строкой: пробелы и кавычки в имени
    ; не превращают её в запуск другой программы.
    Launch(target) {
        code := DllCall('shell32\ShellExecuteW', 'ptr', this.gui ? this.gui.Hwnd : 0, 'str', 'open', 'str', target, 'ptr', 0, 'ptr', 0, 'int', 1, 'ptr')
        if code <= 32
            throw HandsError('open_failed', 'Windows не смогла это открыть (код ' code ')')
    }

    Quit(code) {
        ExitApp(code)
    }

    ; Непредвиденная ошибка сценария: записать, один раз показать и продолжить работу.
    OnScriptError(err, mode) {
        if this.core
            this.core.Log('error', err)
        if !this.errorShown && !this.closing {
            this.errorShown := true
            detail := err is Error ? Type(err) ': ' err.Message '`n' err.File ' (строка ' err.Line ')' : String(err)
            text := 'В ChatHands произошла внутренняя ошибка. Работа продолжается, но что-то могло не выполниться.`n`n' detail
            text .= '`n`nСледующие ошибки будут только записываться в файл:`n' this.dataDir '\host.log'
            SetTimer(() => this.Alert(text, 'ChatHands', 'Icon!'), -1)
        }
        return 1
    }

    ; ───────────────────────── вспомогательное ─────────────────────────

    ; Ссылка, которую можно передать Windows для открытия в обычном браузере: http(s) без
    ; пробелов, кавычек и знаков, имеющих особый смысл в командной строке.
    static IsWebUrl(url) {
        return StrLen(url) <= 2000 && RegExMatch(url, 'i)^https?://[^\s"<>|^``\x00-\x1F\x7F]+$') != 0
    }

    ; Адрес, который можно открыть на месте страницы чата: http(s) без пробелов и кавычек.
    static IsPageUrl(url) {
        return StrLen(url) <= 2000 && RegExMatch(url, 'i)^https?://[^\s"<>\x00-\x1F\x7F]+$') != 0
    }

    ; Разбирает плоский JSON-объект в Map: ключ → строка/число/true/false. Хватает для
    ; store\settings.txt — панель пишет туда плоский JSON. Вложенные объекты и массивы
    ; пропускаются целиком (значением становится пустая строка); испорченный текст или
    ; не-объект дают пустой Map — вызывающий просто не найдёт своих ключей.
    static FlatJson(text) {
        out := Map()
        if !(text is String)
            return out
        i := 1
        n := StrLen(text)
        broken := false
        done := false
        ws() {
            while i <= n && InStr(' `t`r`n', SubStr(text, i, 1))
                i += 1
        }
        ; Строка с позиции открывающей кавычки; стандартные экранирования JSON.
        jstr() {
            value := ''
            i += 1
            while i <= n {
                c := SubStr(text, i, 1)
                if c = '"'
                    return (i += 1, value)
                if c != '\' {
                    value .= c
                    i += 1
                    continue
                }
                i += 1
                if i > n
                    break
                e := SubStr(text, i, 1)
                i += 1
                if e = '"' || e = '\' || e = '/'
                    value .= e
                else if e = 'n'
                    value .= '`n'
                else if e = 't'
                    value .= '`t'
                else if e = 'r'
                    value .= '`r'
                else if e = 'b'
                    value .= '`b'
                else if e = 'f'
                    value .= '`f'
                else if e = 'u' {
                    hex := SubStr(text, i, 4)
                    if RegExMatch(hex, '^[0-9a-fA-F]{4}$') {
                        value .= Chr(Integer('0x' hex))
                        i += 4
                    } else
                        return (broken := true, '')
                } else
                    return (broken := true, '')
            }
            broken := true
            return ''
        }
        ; Не-строковое значение: true/false/null, число; вложенный объект или массив
        ; пропускается целиком с учётом строк и экранирования.
        jatom() {
            rest := SubStr(text, i)
            if SubStr(rest, 1, 4) = 'true'
                return (i += 4, true)
            if SubStr(rest, 1, 5) = 'false'
                return (i += 5, false)
            if SubStr(rest, 1, 4) = 'null'
                return (i += 4, '')
            if RegExMatch(rest, '^(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)', &m)
                return (i += m.Len, Number(m[1]))
            if SubStr(rest, 1, 1) = '{' || SubStr(rest, 1, 1) = '[' {
                depth := 0
                inStr := false
                while i <= n {
                    ch := SubStr(text, i, 1)
                    if inStr {
                        if ch = '\'
                            i += 1
                        else if ch = '"'
                            inStr := false
                    } else if ch = '"'
                        inStr := true
                    else if ch = '{' || ch = '['
                        depth += 1
                    else if ch = '}' || ch = ']' {
                        depth -= 1
                        if depth = 0
                            return (i += 1, '')
                    }
                    i += 1
                }
                return (broken := true, '')
            }
            return (broken := true, '')
        }
        ws()
        if i <= n && SubStr(text, i, 1) = '{' {
            i += 1
            loop {
                ws()
                if i > n {
                    broken := true
                    break
                }
                c := SubStr(text, i, 1)
                if c = '}' {
                    i += 1
                    done := true
                    break
                }
                if c != '"' {
                    broken := true
                    break
                }
                key := jstr()
                if broken
                    break
                ws()
                if i > n || SubStr(text, i, 1) != ':' {
                    broken := true
                    break
                }
                i += 1
                ws()
                if i > n {
                    broken := true
                    break
                }
                out[key] := SubStr(text, i, 1) = '"' ? jstr() : jatom()
                if broken
                    break
                ws()
                if i > n {
                    broken := true
                    break
                }
                c := SubStr(text, i, 1)
                if c = ','
                    i += 1
                else if c != '}' {
                    broken := true
                    break
                }
            }
        } else
            broken := true
        return (broken || !done) ? Map() : out
    }

    ; Источник адреса: схема, узел и порт в нижнем регистре; пустая строка — не http(s).
    static OriginOf(url) {
        if !RegExMatch(url, 'i)^(https?)://(?:[^/?#@]*@)?([^/?#@]+)', &part)
            return ''
        return StrLower(part[1] '://' part[2])
    }

    static SameOrigin(a, b) {
        origin := HandsApp.OriginOf(a)
        return origin != '' && origin == HandsApp.OriginOf(b)
    }

    static ErrorText(err) {
        if err is TimeoutError
            return 'истекло время ожидания'
        if err is Error
            return err.Message
        return String(err)
    }

    static RuntimeHelp(err) {
        return 'Не удалось запустить встроенный браузер Microsoft Edge WebView2.`n`n'
            . 'В Windows 11 и в обновлённой Windows 10 он уже установлен. Если его нет, скачайте '
            . '«Evergreen Bootstrapper» со страницы`nhttps://developer.microsoft.com/microsoft-edge/webview2/`n'
            . 'и запустите его: права администратора не нужны.`n`nПричина: ' HandsApp.ErrorText(err)
    }

    static WebErrorText(status) {
        switch status {
            case 1, 2, 3, 4, 5: return 'сайт предъявил неверный сертификат безопасности'
            case 6, 12: return 'не удалось подключиться к сайту'
            case 7: return 'сайт не ответил вовремя'
            case 8: return 'сайт прислал непонятный ответ'
            case 10, 11: return 'соединение разорвано (проверьте интернет)'
            case 13: return 'адрес сайта не найден (нет интернета или ошибка в адресе)'
            case 15: return 'сайт перенаправляет по кругу'
            case 17, 18: return 'сайт или прокси требует входа'
        }
        return 'страница не загрузилась (код ' status ')'
    }
}
