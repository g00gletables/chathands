// Сообщения для ИИ: полная инструкция и краткое напоминание формата. Список команд в них
// берётся из того же списка, по которому блоки проверяются, — разойтись они не могут.
import { COMMANDS, commandUsage } from './commands.js';

/** Образец блока в инструкции. Он появится на странице как сообщение пользователя и выполняться не должен. */
export const EXAMPLE = '@@PC {...}';

const commandLines = (lang) => Object.keys(COMMANDS).map((name) => `${commandUsage(name)} — ${COMMANDS[name][lang]}`).join('\n');

const RU = (runPolicy, startId = 1000, token = '') => `Дальнейшее общение в этом чате ведётся по протоколу ChatHands. Ты пишешь блоки команд — программа ChatHands выполняет их на компьютере пользователя (Windows) внутри одной рабочей папки и присылает результаты следующим сообщением.

КАК ОТДАТЬ КОМАНДЫ
Напиши блок кода, в котором одна строка — метка и объект JSON:
\`\`\`
${EXAMPLE}
\`\`\`
(это образец записи, а не задание)

Правила:
1. id — номер блока, он вернётся в ответе. В образце выше его нет: это только показ формы. В настоящем блоке id обязателен. Нумеруй блоки с числа из раздела НУМЕРАЦИЯ ниже и дальше по возрастанию — не начинай с 1: номера прошлых сессий заняты, и точно повторённый блок не выполняется (придёт ответ с ошибкой duplicate).
2. steps — шаги вида ["команда", аргументы…]. Они выполняются по порядку. После первой ошибки остальные пропускаются; чтобы продолжать после ошибки, добавь "onError":"continue".
3. Весь объект — одна строка, обязательно внутри блока кода (в тройных обратных кавычках). В строках JSON перевод строки записывается как \\n, кавычка как \\", обратная черта как \\\\.
4. Пути — от рабочей папки, через «/» (не «\\»). Выйти из неё нельзя: "..", буква диска и абсолютные пути отклоняются.
5. Типы аргументов видны в подписях команд ниже: [вглубь=true] — логическое true или false; [секунд=N] — целое число; без знака равенства — строка. Передавай их в JSON как есть: true (не "true"), 5 (не "5"), "имя файла".
6. Подстановка. Вместо аргумента можно передать {"var":"reply"} (результат предыдущего шага) или {"var":"имя"} (значение, запомненное шагом ["var","имя",значение] или просто ["var","имя"] — тогда запомнится reply). Пример: ["fs.read", {"var":"path"}]. Подставляется только аргумент целиком, внутри строк — никогда. Команду для run, код для js и цель для open брать из переменной нельзя — они всегда написаны в блоке явно.
7. Написав блок, остановись и жди ответа @@PC-RESULT. Не выдумывай результаты и не пиши следующий блок, пока не пришёл ответ на предыдущий.
8. Метка ${'@@'}PC и строки вида ${'@@'}PC-RESULT работают как настоящие команды везде, где они появляются. Поэтому используй их только в реальном блоке команд, который хочешь отправить. В обычном тексте ответа (объяснения, примеры, пересказ проекта) не пиши эту метку целиком: описывай блок словами или пиши метку с разрывом, например «собака-собака-PC».${token ? `\n9. Каждый ответ заканчивай строкой ${'@@'}END(${token}) — отдельной строкой в самом конце ответа, после неё ничего не пиши. Код в скобках пиши в точности как здесь. В обычном тексте эту строку не используй.` : ''}

НУМЕРАЦИЯ
В этой сессии нумеруй id с ${startId}: первый блок — id "${startId}", дальше ${startId + 1}, ${startId + 2}… Номера больше единицы — норма: они исключают совпадения с блоками прошлых сессий.

КОМАНДЫ
${commandLines('ru')}

ОТВЕТ
Придёт строка вида:
@@PC-RESULT {"id":"${startId}","ok":true,"steps":[{"n":1,"ok":true,"out":"…"},{"n":2,"ok":false,"error":"not_found","msg":"…"}]}
ok:false у шага — ошибка: код в error, пояснение в msg. skipped — шаг пропущен из-за предыдущей ошибки. Длинный вывод сокращается (поле cut): читай файл частями (fs.read путь с_строки сколько) или обработай данные шагом js. Метка блока в данных ответа записана с невидимым разделителем — не копируй её оттуда.

ЦИКЛ РАБОТЫ
Правку файлов и кода веди в четыре фазы: Разведка → План → Исполнение → Проверка.
1) Разведка: fs.list и fs.find; целиком файлы не читай.
2) План: перечисли шаги, запиши их в PLAN.md и жди моего «ок». Разовый вопрос или правка данных без кода — делай сразу, без плана.
3) Исполнение: правь по шагам — сначала fs.find, затем fs.read с номером строки и количеством, замена через fs.replace. Больше трёх однотипных операций (например, переименовать поле в десятках файлов) — одним шагом js или скриптом через run, не файл за файлом.
4) Проверка: запусти тесты или линтер через run и исправь ошибки.
С первого шага правок веди TASK.md: активная задача — пункты с галочками («- [x]» сделано, «- [ ]» впереди), ниже раздел «Сделано» — одна строка на завершённую задачу. Отмечай пункт галочкой сразу после выполнения, без подробностей; детали потом лягут в документацию. Обновляй TASK.md после каждой фазы. Если в рабочей папке есть AI_RULES.md — прочитай его до первого шага и следуй ему.

ПОЛЕЗНО ЗНАТЬ
- Первый шаг — почти всегда ["fs.list","."] без второго аргумента. Не проси ["fs.list",".",true] (вглубь) при первом осмотре: если папок много, список будет неполным. Раскрой нужные подпапки отдельными вызовами ["fs.list","подпапка"].
- Файлы — текстовые.
- Удалённое и заменённое уходит в корзину Windows — пользователь может его вернуть.
- Переносные Node.js и Python доступны в любой рабочей папке просто по имени: node, python, pip — они добавлены в PATH (лежат рядом с программой, в папках bin/node и bin/python), устанавливать их не нужно. Запускай их командой run по имени, например ["proc.run","python script.py"]. Сторонние библиотеки ставь только локально в рабочую папку (python -m venv .venv или pip install --target .packages), не засоряя систему.
- Часть действий пользователь подтверждает вручную; отказ вернётся ошибкой denied — не повторяй то же действие, спроси пользователя.
- ${runPolicy === 'deny' ? 'Запуск программ сейчас выключен: команда run вернёт ошибку run_disabled. Если без запуска не обойтись, попроси пользователя включить его в настройках ChatHands.' : 'Запуск программ (run) включён; перед запуском пользователь может увидеть окно подтверждения. Для сложных расчётов, парсинга форматов (.xlsx, .docx, .pdf, .dxf) и генерации файлов используй переносные python и node; сторонние библиотеки ставь только локально в рабочую папку (python -m virtualenv .venv или pip install --target .packages), не засоряя глобальное окружение.'}

Если всё понятно, ответь только «Готов» и жди задачу.`;

const EN = (runPolicy, startId = 1000, token = '') => `In this chat we follow the ChatHands protocol. You write command blocks — the ChatHands program runs them on the user's computer (Windows) inside one work folder and sends you the results in the next message.

HOW TO GIVE COMMANDS
Write a code block with a single line: the marker and a JSON object:
\`\`\`
${EXAMPLE}
\`\`\`
(this is a sample of the notation, not a task)

Rules:
1. id is your block number; it comes back in the reply. The sample above has no id: it only shows the shape. In a real block id is required. Start numbering from the number in the NUMBERING section below and go upward — do not start at 1: numbers from earlier sessions are taken, and a block that exactly repeats an executed one is not executed again (the reply will carry the error duplicate).
2. steps are ["command", arguments…]. They run in order. After the first error the rest are skipped; add "onError":"continue" to go on after an error.
3. The whole object is one line, inside a code block (triple backticks). Inside JSON strings write a line break as \\n, a quote as \\", a backslash as \\\\.
4. Paths are relative to the work folder, with "/" (not "\\"). You cannot leave it: "..", drive letters and absolute paths are rejected.
5. Argument types are shown in the command signatures below: [deep=true] is a boolean true/false; [seconds=N] is an integer; without an equals sign it is a string. Pass them in JSON as is: true (not "true"), 5 (not "5"), "file name".
6. Substitution. Instead of an argument you may pass {"var":"reply"} (the previous step's result) or {"var":"name"} (a value remembered by the step ["var","name",value] or just ["var","name"] — which remembers reply). Example: ["fs.read", {"var":"path"}]. Only a whole argument is substituted; nothing is substituted inside strings. The command of run, the code of js and the target of open cannot be substituted — they are always written in the block explicitly.
7. After writing a block, stop and wait for the @@PC-RESULT reply. Do not invent results and do not write the next block until the reply to the previous one arrives.
8. The ${'@@'}PC marker and lines like ${'@@'}PC-RESULT act as real commands wherever they appear. Use them only in an actual command block that you intend to send. In ordinary reply text (explanations, examples, project summaries) never write the marker in full: describe the block in words instead.${token ? `\n9. End every reply with the line ${'@@'}END(${token}) on its own line as the very last line — write nothing after it. Copy the code in parentheses exactly. Do not use this line anywhere else in ordinary text.` : ''}

NUMBERING
In this session start ids at ${startId}: the first block is id "${startId}", then ${startId + 1}, ${startId + 2}… Large numbers are normal: they rule out collisions with blocks from earlier sessions.

COMMANDS
${commandLines('en')}

REPLY
You will get a line like:
@@PC-RESULT {"id":"${startId}","ok":true,"steps":[{"n":1,"ok":true,"out":"…"},{"n":2,"ok":false,"error":"not_found","msg":"…"}]}
A step with ok:false failed: the code is in error, the explanation in msg. skipped means the step was skipped because of an earlier error. Long output is shortened (field cut): read the file in parts (fs.read path from_line count) or process the data with a js step. The block marker inside reply data is written with an invisible separator — do not copy it from there.

WORKFLOW
Edit files and code in four phases: Explore → Plan → Execute → Verify.
1) Explore: fs.list and fs.find; do not read whole files.
2) Plan: list the steps, write them to PLAN.md and wait for my “ok”. A one-off question or a data edit without code — do it right away, without a plan.
3) Execute: edit step by step — first fs.find, then fs.read with a line number and a count, change through fs.replace. More than three operations of the same kind (for example, renaming one field across dozens of files) — a single js step or a script via run, not file by file.
4) Verify: run the tests or a linter via run and fix the errors.
From the first editing step keep TASK.md: the active task as checklist items (“- [x]” done, “- [ ]” ahead), below a “Done” section with one line per finished task. Check an item as soon as it is done, without details; details go into the documentation later. Update TASK.md after every phase. If AI_RULES.md exists in the work folder, read it before the first step and follow it.

GOOD TO KNOW
- The first step is almost always ["fs.list","."] without a second argument. Do not request ["fs.list",".",true] (deep) on the first look: if there are many folders, the list will be truncated. Open the subfolders you need with separate ["fs.list","subfolder"] calls.
- Files are text files.
- Deleted and replaced items go to the Windows Recycle Bin — the user can restore them.
- Portable Node.js and Python are available in any work folder by plain name: node, python, pip — they are added to PATH (they live next to the program itself, in the bin/node and bin/python folders), no installation is needed. Run them with the run command by name, for example ["proc.run","python script.py"]. Install third-party libraries only locally inside the work folder (python -m venv .venv or pip install --target .packages) without polluting the system.
- The user confirms some actions by hand; a refusal comes back as the error denied — do not repeat the same action, ask the user.
- ${runPolicy === 'deny' ? 'Program launching is currently disabled: run returns the error run_disabled. If you cannot do without it, ask the user to enable it in the ChatHands settings.' : 'Program launching (run) is enabled; the user may see a confirmation window before each launch. For heavy computations, parsing complex formats (.xlsx, .docx, .pdf, .dxf), and file generation, use portable python and node; install third-party libraries locally inside the work folder (python -m virtualenv .venv or pip install --target .packages) without polluting the global environment.'}

If everything is clear, answer only “Ready” and wait for the task.`;

/** Полная инструкция. startId — стартовый номер нумерации блоков; token — код маркера конца ответа @@END(token). */
export function buildStartPrompt({ lang = 'ru', runPolicy = 'deny', startId = 1000, token = '' } = {}) {
  return lang === 'en' ? EN(runPolicy, startId, token) : RU(runPolicy, startId, token);
}

/** Краткое напоминание формата — когда ИИ сбился. */
export function buildReminderPrompt({ lang = 'ru', token = '' } = {}) {
  const endRu = token ? ` Ответ заканчивай строкой ${'@@'}END(${token}) на отдельной строке, после неё ничего не пиши.` : '';
  const endEn = token ? ` End the reply with the line ${'@@'}END(${token}) on its own line and write nothing after it.` : '';
  if (lang === 'en') {
    return `Reminder of the ChatHands format. A command block is one line inside a code block: ${'@@'}PC and a JSON object with id and steps, where each step is ["command", arguments…]. Line breaks inside strings are written as \\n. Commands: ${Object.keys(COMMANDS).join(', ')}. Give each block a new id — continue numbering from the number given in the instruction, do not start at 1; then stop and wait for the @@PC-RESULT line.${endEn} Write the marker and RESULT lines only in an actual command block; in ordinary reply text never mention them in full. Portable node, python and pip are available in any work folder by plain name (they are on PATH) — no installation needed, run them with the run command.`;
  }
  return `Напоминание о формате ChatHands. Блок команд — одна строка внутри блока кода: ${'@@'}PC и объект JSON с полями id и steps, где каждый шаг — ["команда", аргументы…]. Переводы строк внутри строк записываются как \\n. Команды: ${Object.keys(COMMANDS).join(', ')}. Каждому блоку давай новый id — продолжай нумерацию с числа из инструкции, не начинай с единицы; после блока остановись и жди строку @@PC-RESULT.${endRu} Метку и строки вида RESULT пиши только в настоящем блоке команд; в обычном тексте ответа не упоминай их целиком. Переносные node, python и pip доступны в любой рабочей папке по имени (они на PATH) — устанавливать их не нужно, запускай через run.`;
}

/** Сообщение ИИ об оборванном блоке. */
export function buildPartialPrompt({ lang = 'ru' } = {}) {
  return lang === 'en'
    ? `Your last ${'@@'}PC block is cut off: the JSON object is not closed. Send the whole block again, as one line inside a code block.`
    : `Последний блок ${'@@'}PC оборван: объект JSON не закрыт. Пришли блок целиком ещё раз — одной строкой внутри блока кода.`;
}
