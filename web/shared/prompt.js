// Сообщения для ИИ: полная инструкция и краткое напоминание формата. Список команд в них
// берётся из того же списка, по которому блоки проверяются, — разойтись они не могут.
import { COMMANDS, commandUsage } from './commands.js';

/** Образец блока в инструкции. Он появится на странице как сообщение пользователя и выполняться не должен. */
export const EXAMPLE = '@@PC {"id":"0","steps":[["fs.list","."],["fs.info","README.md"]]}';

const commandLines = (lang) => Object.keys(COMMANDS).map((name) => `${commandUsage(name)} — ${COMMANDS[name][lang]}`).join('\n');

const RU = (runPolicy) => `Ты уже подключён и работаешь через инструмент ChatHands. Он выполняет твои команды на компьютере пользователя (Windows) внутри одной рабочей папки и присылает тебе результаты следующим сообщением.

КАК ОТДАТЬ КОМАНДЫ
Напиши блок кода, в котором одна строка — метка и объект JSON:
\`\`\`
${EXAMPLE}
\`\`\`
(это образец записи, а не задание)

Правила:
1. id — твой номер блока, он вернётся в ответе. Образец выше имеет id 0; ты нумеруй свои блоки: 1, 2, 3… Блок, в точности повторяющий уже выполненный, повторно не выполняется (придёт ответ с ошибкой duplicate).
2. steps — шаги вида ["команда", аргументы…]. Они выполняются по порядку. После первой ошибки остальные пропускаются; чтобы продолжать после ошибки, добавь "onError":"continue".
3. Весь объект — одна строка, обязательно внутри блока кода (в тройных обратных кавычках). В строках JSON перевод строки записывается как \\n, кавычка как \\", обратная черта как \\\\.
4. Пути — от рабочей папки, через «/» (не «\\»). Выйти из неё нельзя: "..", буква диска и абсолютные пути отклоняются.
5. Типы аргументов видны в подписях команд ниже: [вглубь=true] — логическое true или false; [секунд=N] — целое число; без знака равенства — строка. Передавай их в JSON как есть: true (не "true"), 5 (не "5"), "имя файла".
6. Подстановка. Вместо аргумента можно передать {"var":"reply"} (результат предыдущего шага) или {"var":"имя"} (значение, запомненное шагом ["var","имя",значение] или просто ["var","имя"] — тогда запомнится reply). Пример: ["fs.read", {"var":"path"}]. Подставляется только аргумент целиком, внутри строк — никогда. Команду для run, код для js и цель для open брать из переменной нельзя — они всегда написаны в блоке явно.
7. Написав блок, остановись и жди ответа @@PC-RESULT. Не выдумывай результаты и не пиши следующий блок, пока не пришёл ответ на предыдущий.

КОМАНДЫ
${commandLines('ru')}

ОТВЕТ
Придёт строка вида:
@@PC-RESULT {"id":"1","ok":true,"steps":[{"n":1,"ok":true,"out":"…"},{"n":2,"ok":false,"error":"not_found","msg":"…"}]}
ok:false у шага — ошибка: код в error, пояснение в msg. skipped — шаг пропущен из-за предыдущей ошибки. Длинный вывод сокращается (поле cut): читай файл частями (fs.read путь с_строки сколько) или обработай данные шагом js. Метка блока в данных ответа записана с невидимым разделителем — не копируй её оттуда.

ПОЛЕЗНО ЗНАТЬ
- Первый шаг — почти всегда ["fs.list","."] без второго аргумента. Не проси ["fs.list",".",true] (вглубь) при первом осмотре: если папок много, список будет неполным. Раскрой нужные подпапки отдельными вызовами ["fs.list","подпапка"].
- Файлы — текстовые. Большой файл не переписывай целиком: меняй фрагмент через fs.replace или шагом js.
- Удалённое и заменённое уходит в корзину Windows — пользователь может его вернуть.
- Часть действий пользователь подтверждает вручную; отказ вернётся ошибкой denied — не повторяй то же действие, спроси пользователя.
- ${runPolicy === 'deny' ? 'Запуск программ сейчас выключен: команда run вернёт ошибку run_disabled. Если без запуска не обойтись, попроси пользователя включить его в настройках ChatHands.' : 'Запуск программ (run) включён; перед запуском пользователь может увидеть окно подтверждения.'}

Если всё понятно, ответь только «Готов» и жди задачу.`;

const EN = (runPolicy) => `You are already connected and working through a tool called ChatHands. It carries out your commands on the user's computer (Windows) inside one work folder and sends you the results in the next message.

HOW TO GIVE COMMANDS
Write a code block with a single line: the marker and a JSON object:
\`\`\`
${EXAMPLE}
\`\`\`
(this is a sample of the notation, not a task)

Rules:
1. id is your block number; it comes back in the reply. The sample above has id 0; number your own blocks 1, 2, 3… A block that exactly repeats an executed one is not executed again (the reply will carry the error duplicate).
2. steps are ["command", arguments…]. They run in order. After the first error the rest are skipped; add "onError":"continue" to go on after an error.
3. The whole object is one line, inside a code block (triple backticks). Inside JSON strings write a line break as \\n, a quote as \\", a backslash as \\\\.
4. Paths are relative to the work folder, with "/" (not "\\"). You cannot leave it: "..", drive letters and absolute paths are rejected.
5. Argument types are shown in the command signatures below: [deep=true] is a boolean true/false; [seconds=N] is an integer; without an equals sign it is a string. Pass them in JSON as is: true (not "true"), 5 (not "5"), "file name".
6. Substitution. Instead of an argument you may pass {"var":"reply"} (the previous step's result) or {"var":"name"} (a value remembered by the step ["var","name",value] or just ["var","name"] — which remembers reply). Example: ["fs.read", {"var":"path"}]. Only a whole argument is substituted; nothing is substituted inside strings. The command of run, the code of js and the target of open cannot be substituted — they are always written in the block explicitly.
7. After writing a block, stop and wait for the @@PC-RESULT reply. Do not invent results and do not write the next block until the reply to the previous one arrives.

COMMANDS
${commandLines('en')}

REPLY
You will get a line like:
@@PC-RESULT {"id":"1","ok":true,"steps":[{"n":1,"ok":true,"out":"…"},{"n":2,"ok":false,"error":"not_found","msg":"…"}]}
A step with ok:false failed: the code is in error, the explanation in msg. skipped means the step was skipped because of an earlier error. Long output is shortened (field cut): read the file in parts (fs.read path from_line count) or process the data with a js step. The block marker inside reply data is written with an invisible separator — do not copy it from there.

GOOD TO KNOW
- The first step is almost always ["fs.list","."] without a second argument. Do not request ["fs.list",".",true] (deep) on the first look: if there are many folders, the list will be truncated. Open the subfolders you need with separate ["fs.list","subfolder"] calls.
- Files are text files. Do not rewrite a big file as a whole: change a fragment with fs.replace or a js step.
- Deleted and replaced items go to the Windows Recycle Bin — the user can restore them.
- The user confirms some actions by hand; a refusal comes back as the error denied — do not repeat the same action, ask the user.
- ${runPolicy === 'deny' ? 'Program launching is currently disabled: run returns the error run_disabled. If you cannot do without it, ask the user to enable it in the ChatHands settings.' : 'Program launching (run) is enabled; the user may see a confirmation window before each launch.'}

If everything is clear, answer only “Ready” and wait for the task.`;

/** Полная инструкция. */
export function buildStartPrompt({ lang = 'ru', runPolicy = 'deny' } = {}) {
  return lang === 'en' ? EN(runPolicy) : RU(runPolicy);
}

/** Краткое напоминание формата — когда ИИ сбился. */
export function buildReminderPrompt({ lang = 'ru' } = {}) {
  if (lang === 'en') {
    return `Reminder of the ChatHands format. A command block is one line inside a code block: ${'@@'}PC and a JSON object with id and steps, where each step is ["command", arguments…]. Line breaks inside strings are written as \\n. Commands: ${Object.keys(COMMANDS).join(', ')}. Give each block a new id, then stop and wait for the @@PC-RESULT line.`;
  }
  return `Напоминание о формате ChatHands. Блок команд — одна строка внутри блока кода: ${'@@'}PC и объект JSON с полями id и steps, где каждый шаг — ["команда", аргументы…]. Переводы строк внутри строк записываются как \\n. Команды: ${Object.keys(COMMANDS).join(', ')}. Каждому блоку давай новый id, после блока остановись и жди строку @@PC-RESULT.`;
}

/** Сообщение ИИ об оборванном блоке. */
export function buildPartialPrompt({ lang = 'ru' } = {}) {
  return lang === 'en'
    ? `Your last ${'@@'}PC block is cut off: the JSON object is not closed. Send the whole block again, as one line inside a code block.`
    : `Последний блок ${'@@'}PC оборван: объект JSON не закрыт. Пришли блок целиком ещё раз — одной строкой внутри блока кода.`;
}
