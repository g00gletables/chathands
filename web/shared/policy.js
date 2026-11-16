// Правила подтверждений: какие действия выполняются без вопроса в каждом режиме.
// Решение принимает панель; хост независимо от неё проверяет пути и запуск программ.
import { extensionOf } from './paths.js';

/**
 * Виды действий:
 *   look   — просмотр списка файлов и сведений о них;
 *   read   — чтение содержимого;
 *   write  — создание и изменение файлов и папок внутри рабочей папки;
 *   delete — удаление и замена (прежняя версия уходит в корзину);
 *   open   — открыть документ программой по умолчанию. Это уже не действие «в папке»:
 *            содержимое файла получает посторонняя программа, поэтому без вопроса оно
 *            не выполняется ни в одном режиме;
 *   exec   — запуск программы;
 *   url    — открыть ссылку (или страницу .html) в браузере: данные могут уйти наружу.
 */
export const RISKS = Object.freeze(['look', 'read', 'write', 'delete', 'open', 'exec', 'url']);

export const PRESETS = Object.freeze({
  manual: { title: 'Ручной', hint: 'Каждый блок команд ждёт вашего нажатия «Выполнить».' },
  semi: { title: 'Полуавто', hint: 'Просмотр и чтение — сразу. Изменения, удаление и запуск — после подтверждения.' },
  auto: { title: 'Авто в папке', hint: 'Чтение и изменения в рабочей папке — сразу. Открытие файлов, ссылки и файлы с секретами — с подтверждением.' },
});

const AUTO_ALLOWED = Object.freeze({
  manual: new Set(),
  semi: new Set(['look', 'read']),
  auto: new Set(['look', 'read', 'write', 'delete', 'exec']),
});

const SECRET_DIRS = new Set(['.git', '.ssh', '.aws', '.gnupg', '.kube', '.docker', '.azure']);
const SECRET_NAMES = [
  /^\.env(\..*)?$/, /^\.npmrc$/, /^\.pypirc$/, /^\.netrc$/, /^_netrc$/, /^\.git-credentials$/, /^\.htpasswd$/,
  /^id_(rsa|dsa|ecdsa|ed25519)(\..*)?$/, /^credentials(\..*)?$/, /^secrets?(\..*)?$/, /^wallet\.dat$/,
  /\.(pem|key|pfx|p12|kdbx|keystore|jks|ppk|ovpn)$/, /^(passwords?|пароли?)(\..*)?$/,
];

/** Путь похож на место, где хранят пароли и ключи. */
export function isSensitivePath(rel) {
  const parts = String(rel).replaceAll('\\', '/').toLowerCase().split('/').filter(Boolean);
  return parts.some((part) => SECRET_DIRS.has(part) || SECRET_NAMES.some((re) => re.test(part)));
}

const EXEC_TYPES = new Set(('exe com bat cmd ps1 psm1 psd1 vbs vbe js jse wsf wsh msi msp scr pif lnk url reg hta cpl jar py pyw sh ahk dll '
  + 'sys inf msc scf appx msix application gadget').split(' '));

/** Файл такого типа Windows выполняет, а не открывает. */
export function isExecType(rel) {
  return EXEC_TYPES.has(extensionOf(rel));
}

// xml здесь потому, что браузер исполняет сценарии и в XML-документе с разметкой XHTML.
const WEB_PAGE_TYPES = new Set(['html', 'htm', 'xhtml', 'xht', 'shtml', 'xml', 'svg', 'mht', 'mhtml']);

/** Файл такого типа откроется в браузере, и его сценарии смогут обратиться к сети. */
export function isWebPageType(rel) {
  return WEB_PAGE_TYPES.has(extensionOf(rel));
}

/** В этом режиме каждый блок ждёт нажатия «Выполнить». */
export function needsBlockApproval(preset) {
  return preset !== 'semi' && preset !== 'auto';
}

/**
 * Решение о действии.
 * @param {string} preset manual | semi | auto
 * @param {{risk:string, secret?:boolean, origin?:'step'|'js', hostAsks?:boolean, elevated?:boolean}} action
 *   origin: step — шаг блока, который пользователь видит в списке; js — действие кода шага js.
 *   hostAsks — хост покажет окно Windows перед запуском программы (runPolicy === 'ask').
 *             В этом случае панель спрашивает ПЕРВОЙ: пользователь видит команду и контекст в карточке,
 *             и только после его согласия хост показывает своё модальное окно (второе подтверждение,
 *             требуемое разделом Б-7 TZ: окно Windows страница подделать или нажать не может).
 *   elevated — ChatHands запущен с правами администратора: каждый запуск — только после
 *             отдельного согласия в панели, даже с полным доверием (оно снимает лишь окно Windows).
 * @param {{block?:boolean, all?:boolean}} [grants]
 *   block — пользователь нажал «Выполнить» на этом блоке; all — ответил «разрешить всё в этом блоке».
 * @returns {'allow'|'ask'}
 */
export function decide(preset, action, grants = {}) {
  const mode = Object.hasOwn(AUTO_ALLOWED, preset) ? preset : 'manual';
  const risk = RISKS.includes(action.risk) ? action.risk : 'exec';
  const fromJs = action.origin === 'js';
  // Секреты: всё, кроме просмотра списка, спрашивается всегда.
  if (action.secret && risk !== 'look') return 'ask';
  // Права администратора: запуск — только после отдельного согласия в панели, даже с
  // полным доверием и даже если блок уже одобрен: пользователь должен видеть, что именно
  // ИИ выполняет с повышенными правами. Полное доверие при этом снимает лишь окно Windows.
  if (action.elevated && risk === 'exec') return 'ask';
  // Ссылка наружу: только если пользователь одобрил блок, где она видна отдельным шагом.
  if (risk === 'url') return grants.block && !fromJs ? 'allow' : 'ask';
  if (grants.all) return 'allow';
  if (grants.block) {
    // Нажатие «Выполнить» покрывает шаги, которые были видны в списке. Действия кода js —
    // только просмотр, чтение и изменение.
    if (!fromJs || risk === 'look' || risk === 'read' || risk === 'write') return 'allow';
  }
  // Запуск программы с состоянием хоста «с подтверждением»: панель спрашивает первой,
  // чтобы пользователь мог посмотреть команду и контекст в карточке. Хост покажет своё
  // окно Windows уже после согласия панели — это второе, независимое подтверждение.
  if (risk === 'exec' && action.hostAsks) return 'ask';
  return AUTO_ALLOWED[mode].has(risk) ? 'allow' : 'ask';
}
