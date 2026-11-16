# Сторонние файлы

В этой папке лежит чужой код — без каких-либо изменений. Всё остальное в ChatHands написано
для него самого.

| Файл | SHA-256 | Что это |
| --- | --- | --- |
| `WebView2/WebView2.ahk` | `3192ab02c276e06ea4fc16524128b2ecb02bddbbade79f118f5a76d61e4604fc` | обёртка WebView2 для AutoHotkey v2 (версия 2.0.5 от 2025-04-29) |
| `WebView2/64bit/WebView2Loader.dll` | `bf2fefaff7fd4775ea1e07328cc3142721943948f16d261fb82cbd978b7f99e2` | загрузчик WebView2, 64 разряда, версия 1.0.3595.46 |
| `WebView2/32bit/WebView2Loader.dll` | `88a23a619ee7f2f4d2e476533aeb59b6fef917baa3eecf369a1c14f7446c649c` | загрузчик WebView2, 32 разряда, версия 1.0.3595.46 |
| `ComVar.ahk` | `4102d3bfc358b17565547aee155214367f7ea8110db1d81ccde6398054ab3215` | вспомогательный класс для значений COM |
| `Promise.ahk` | `9369562490fb509943b93fd603fa553c42347f5fbd108dacc6079ea7759a4c30` | обещания (Promise) для AutoHotkey v2 |

Контрольные суммы сверяет `node tools/check.mjs`: изменённый или не описанный здесь файл в
папке `lib` — ошибка проверки.

## Откуда

- `WebView2.ahk`, `ComVar.ahk`, `Promise.ahk` и обе библиотеки `WebView2Loader.dll` взяты из
  репозитория [thqby/ahk2_lib](https://github.com/thqby/ahk2_lib), ветка `master`, состояние
  `06aed7a1c42f754dfcb67962d055311a480d0848` (2026-05-20).
- `WebView2Loader.dll` — часть Microsoft WebView2 SDK (пакет NuGet `Microsoft.Web.WebView2`).
  Оба файла подписаны Microsoft Corporation; подпись Authenticode проверена при сборке
  поставки. Проверить самому: «Свойства» файла → «Цифровые подписи».

Сам браузер (Microsoft Edge WebView2 Runtime) в поставку не входит: он установлен в Windows 11
и в обновлённой Windows 10 либо ставится отдельно с сайта Microsoft.

AutoHotkey v2 в поставку тоже не входит (лицензия GNU GPL v2): его нужно установить или
положить `AutoHotkey64.exe` рядом с `ChatHands.cmd`.

## Лицензии

### thqby/ahk2_lib (WebView2.ahk, ComVar.ahk, Promise.ahk)

```
MIT License

Copyright (c) 2023 thqby

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

### Microsoft WebView2 SDK (WebView2Loader.dll)

```
Copyright (C) Microsoft Corporation. All rights reserved.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are
met:

   * Redistributions of source code must retain the above copyright
notice, this list of conditions and the following disclaimer.
   * Redistributions in binary form must reproduce the above
copyright notice, this list of conditions and the following disclaimer
in the documentation and/or other materials provided with the
distribution.
   * The name of Microsoft Corporation, or the names of its contributors 
may not be used to endorse or promote products derived from this
software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS
"AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT
LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR
A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT
OWNER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL,
SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT
LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE,
DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY
THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
(INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
```
