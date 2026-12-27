/**
 * stall-guard — отклоняет вызовы агента, которые ставят себе долгий срок
 * (`timeout N`), спят дольше пяти секунд или блокируются на ожидании
 * дольше нескольких секунд. Сумма сроков и пауз в одной команде считается
 * вместе: `sleep 1; timeout 30 cmd` — это тридцать одна секунда ожидания.
 *
 * Зачем: долгий `timeout` рвёт операцию на середине — остановка docker
 * бросается на полпути, следом идёт удаление файлов живого движка, и никто
 * не замечает, что предыдущий шаг не состоялся. А `sleep` в цикле тратит
 * время впустую вместо проверки результата.
 *
 * Гейт нужен потому, что правило в AGENTS.md модель выполняет не всегда:
 * отказ виден в том же шаге, где команда, и модель сразу переписывает вызов.
 * Пороги взяты из того же правила: пауза не дольше пяти секунд, срок не
 * дольше тридцати, сумма — не дольше тридцати.
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/** Имя Cordis-плагина. */
export const name = 'stall-guard'

/** Проверка стоит на конвейере инструментов. */
export const inject = ['tools']

/** Предел паузы `sleep`: дольше пяти секунд — простой, а не проверка. */
export const SLEEP_LIMIT_SECONDS = 5

/** Предел срока `timeout`: дольше тридцати секунд — риск оборвать операцию. */
export const TIMEOUT_LIMIT_SECONDS = 30

/** Предел суммарного ожидания: все `sleep` плюс все сроки `timeout`. */
export const TOTAL_WAIT_LIMIT_SECONDS = 30

/** Заголовок, который ставит только панель бейджа: без него роуты отвечают 403. */
const GUARD_HEADER = 'x-dsh-stall-guard'

/** Сколько отказов каждого вида случилось с момента старта. */
export const EMPTY_COUNTS = { timeout: 0, sleep: 0, total: 0, job_output: 0, wait_agent: 0 }

/** Версия плагина: панель показывает её, чтобы было видно, что загружено. */
const VERSION = (() => {
  try {
    return String(JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version || '')
  } catch (error) {
    return ''
  }
})()

/**
 * Слово `timeout` с обязательным пробелом и числом после него, в том числе
 * внутри кавычек у `ssh host '...'`. Строчное написание — намеренно:
 * `ConnectTimeout=5` и `TimeoutStopSec=` не ловятся, потому что там другая
 * буква и нет пробела перед числом.
 */
const TIMEOUT_WORD = /(?:^|[\s;&|('"[\]])(timeout)(?=\s)/g

/** Слово `sleep` с числом после него, в том числе после `;` или `&&`. */
const SLEEP_WORD = /(?:^|[\s;&|('"[\]])(sleep)(?=\s)/g

/** Срок вида `5`, `0.5`, `5s`, `2m`, `1h`. */
const DURATION = /^(\d+(?:\.\d+)?)([smhd]?)$/i

const UNIT_SECONDS = { '': 1, s: 1, m: 60, h: 3600, d: 86400 }

/** Ключи `timeout`, у которых значение идёт отдельным словом. */
const TIMEOUT_OPTION_TAKES_VALUE = /^(?:-k|--kill-after|-s|--signal)$/

/** Короткий опрос фоновой задачи по умолчанию: 15 секунд — проверка, а не ожидание. */
const QUICK_WAIT_MS = 15000

/**
 * Заводские пределы. Их можно изменить из панели бейджа и сохранить в файле
 * состояния; экспортированы, чтобы тесты и внешние проверки видели defaults.
 */
export const DEFAULT_THRESHOLDS = Object.freeze({
  sleepSeconds: SLEEP_LIMIT_SECONDS,
  timeoutSeconds: TIMEOUT_LIMIT_SECONDS,
  totalSeconds: TOTAL_WAIT_LIMIT_SECONDS,
  waitMs: QUICK_WAIT_MS,
})

/** Допустимые границы для каждого предела: защищают от нуля и абсурдных значений. */
export const THRESHOLD_LIMITS = Object.freeze({
  sleepSeconds: Object.freeze({ min: 1, max: 3600 }),
  timeoutSeconds: Object.freeze({ min: 1, max: 3600 }),
  totalSeconds: Object.freeze({ min: 1, max: 7200 }),
  waitMs: Object.freeze({ min: 1000, max: 600000 }),
})

function timeoutReason(seconds) {
  return `Команда отклонена: \`timeout\` со сроком больше ${seconds} секунд. ` +
    'Долгий срок обрывает операцию на середине и оставляет систему в неизвестном состоянии, ' +
    'а код возврата при этом теряется. Поставь срок не больше ' +
    `${seconds} секунд или убери его совсем: systemctl и docker сами ждут ` +
    'завершения. Если команда действительно может зависнуть, запусти её в фоне ' +
    '(`run_in_background: true`) и забери вывод через `job_output`.'
}

function sleepReason(seconds) {
  return `Команда отклонена: пауза \`sleep\` в ней дольше ${seconds} секунд. ` +
    'Сон — не проверка: деление паузы на части не помогает, считается сумма всех ' +
    '`sleep` в команде. Проверь состояние командой (`ps`, `tail`, `docker ps`) или запусти ' +
    'работу в фоне (`run_in_background: true`) и забери вывод через `job_output`.'
}

function totalWaitReason(seconds) {
  return `Команда отклонена: суммарное ожидание (\`sleep\` плюс сроки \`timeout\`) больше ` +
    `${seconds} секунд. Каждый срок и каждая пауза по отдельности могут быть ` +
    'короткими, но вместе они держат шаг в простое. Убери `timeout` и `sleep`, проверь ' +
    'результат командой или запусти работу в фоне (`run_in_background: true`).'
}

function jobWaitReason(ms) {
  return 'Ожидание отклонено: `job_output` с `wait: true` дольше ' + ms + ' мс — это те же ' +
    'десять минут, только по частям. О завершении фоновой задачи DSH сообщает сам; вызови ' +
    '`job_output` без ожидания (`wait: false`), займись другой работой, и результат придёт ' +
    'следующим ходом. Быстрая проверка допустима: `wait: true` с `timeout_ms` не больше ' +
    ms + '.'
}

/**
 * Разбирает один срок в секундах.
 * @param {string} token слово из команды, возможно с точкой с запятой на конце
 * @returns {number|undefined} секунды или undefined, когда это не срок
 */
export function parseDuration(token) {
  const clean = token.replace(/[;&|)"'`]+$/, '')
  const match = DURATION.exec(clean)
  if (match === null) return
  return Number(match[1]) * UNIT_SECONDS[match[2].toLowerCase()]
}

/**
 * Срок у `timeout`, стоящий после слова: `timeout 5 cmd`,
 * `timeout -k 2 5 cmd`, `timeout --kill-after=2 5 cmd`.
 * @param {string} rest текст команды сразу после слова `timeout`
 * @returns {number|undefined} секунды или undefined, когда срока нет
 */
function timeoutSeconds(rest) {
  const tokens = rest.split(/\s+/).filter(Boolean)
  let index = 0
  while (index < tokens.length && tokens[index].startsWith('-')) {
    index += TIMEOUT_OPTION_TAKES_VALUE.test(tokens[index]) ? 2 : 1
  }
  const token = tokens[index]
  return token === undefined ? undefined : parseDuration(token)
}

/**
 * Сумма сроков у `sleep`: GNU sleep принимает несколько чисел подряд.
 * @param {string} rest текст команды сразу после слова `sleep`
 * @returns {number} секунды ожидания, 0 когда срока нет
 */
function sleepSeconds(rest) {
  let total = 0
  for (const token of rest.split(/\s+/)) {
    if (!token) continue
    const value = parseDuration(token)
    if (value === undefined) break
    total += value
  }
  return total
}

/**
 * Проверяет текст команды и возвращает вид отказа вместе с причиной.
 * Паузы `sleep` складываются по всей команде: `sleep 3; sleep 3` — это шесть
 * секунд простоя, и деление паузы на части обходом не считается. Сроки
 * `timeout` тоже складываются и прибавляются к паузам: суммарное ожидание
 * ограничено отдельным порогом.
 * @param {string} command командная строка из аргументов инструмента
 * @returns {{kind: string, reason: string}|undefined} отказ или undefined
 */
function commandVerdict(command, thresholds = DEFAULT_THRESHOLDS) {
  if (typeof command !== 'string') return
  let totalTimeout = 0
  for (const match of command.matchAll(TIMEOUT_WORD)) {
    const seconds = timeoutSeconds(command.slice(match.index + match[0].length))
    if (seconds === undefined) continue
    if (seconds > thresholds.timeoutSeconds) return { kind: 'timeout', reason: timeoutReason(thresholds.timeoutSeconds) }
    totalTimeout += seconds
  }
  let totalSleep = 0
  for (const match of command.matchAll(SLEEP_WORD)) {
    totalSleep += sleepSeconds(command.slice(match.index + match[0].length))
  }
  if (totalSleep > thresholds.sleepSeconds) return { kind: 'sleep', reason: sleepReason(thresholds.sleepSeconds) }
  if (totalTimeout + totalSleep > thresholds.totalSeconds) return { kind: 'total', reason: totalWaitReason(thresholds.totalSeconds) }
}

/**
 * Проверяет текст команды и возвращает причину отказа.
 * @param {string} command командная строка из аргументов инструмента
 * @returns {string|undefined} причина отказа или undefined, когда команда чистая
 */
export function inspectCommand(command, thresholds) {
  const verdict = commandVerdict(command, thresholds)
  return verdict === undefined ? undefined : verdict.reason
}

/**
 * Проверяет аргументы чтения фоновой задачи: блокирующее ожидание — тот же
 * сон, только через инструмент.
 * @param {Record<string, unknown>} args аргументы вызова `job_output`
 * @returns {{kind: string, reason: string}|undefined} отказ или undefined
 */
function jobOutputVerdict(args, thresholds = DEFAULT_THRESHOLDS) {
  if (args.wait !== true) return
  const timeout = typeof args.timeout_ms === 'number' ? args.timeout_ms : thresholds.waitMs
  if (timeout > thresholds.waitMs) return { kind: 'job_output', reason: jobWaitReason(thresholds.waitMs) }
}

/**
 * Проверяет аргументы чтения фоновой задачи.
 * @param {Record<string, unknown>} args аргументы вызова `job_output`
 * @returns {string|undefined} причина отказа или undefined, когда вызов короткий
 */
export function inspectJobOutput(args, thresholds) {
  const verdict = jobOutputVerdict(args, thresholds)
  return verdict === undefined ? undefined : verdict.reason
}

function waitAgentReason(ms) {
  return 'Ожидание отклонено: `wait_agent` дольше ' + ms + ' мс. Уведомление о завершении работы ' +
    'приходит само, отдельным ходом; сидеть в ожидании незачем. Вернись к своему шагу, а ' +
    'если ждать действительно нечего — так и скажи вместо простоя.'
}

/**
 * Проверяет аргументы ожидания ответа другого агента.
 * @param {Record<string, unknown>} args аргументы вызова `wait_agent`
 * @returns {{kind: string, reason: string}|undefined} отказ или undefined
 */
function waitAgentVerdict(args, thresholds = DEFAULT_THRESHOLDS) {
  const timeout = typeof args.timeout_ms === 'number' ? args.timeout_ms : thresholds.waitMs
  if (timeout > thresholds.waitMs) return { kind: 'wait_agent', reason: waitAgentReason(thresholds.waitMs) }
}

/**
 * Проверяет аргументы ожидания ответа другого агента.
 * @param {Record<string, unknown>} args аргументы вызова `wait_agent`
 * @returns {string|undefined} причина отказа или undefined, когда ожидание короткое
 */
export function inspectWaitAgent(args, thresholds) {
  const verdict = waitAgentVerdict(args, thresholds)
  return verdict === undefined ? undefined : verdict.reason
}

/** Файл состояния: выбор из панели переживает перезапуск хоста. */
function defaultStateFile() {
  return join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'cache', 'stall-guard', 'state.json')
}

/** Проверяет, что значение предела — целое число в допустимых границах. */
function isThresholdValue(key, value) {
  const limits = THRESHOLD_LIMITS[key]
  return !!limits && Number.isInteger(value) && value >= limits.min && value <= limits.max
}

/**
 * Читает сохранённое состояние. undefined — выбора ещё не было, работает
 * заводская настройка или конфиг профиля.
 * @param {string} file путь к файлу состояния
 * @returns {{enabled?: boolean, thresholds?: Record<string, number>}} сохранённое
 */
function readSavedState(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    const out = {}
    if (parsed && typeof parsed.enabled === 'boolean') out.enabled = parsed.enabled
    if (parsed && parsed.thresholds && typeof parsed.thresholds === 'object') {
      const thresholds = {}
      for (const key of Object.keys(DEFAULT_THRESHOLDS)) {
        if (isThresholdValue(key, parsed.thresholds[key])) thresholds[key] = parsed.thresholds[key]
      }
      if (Object.keys(thresholds).length > 0) out.thresholds = thresholds
    }
    return out
  } catch (error) {
    return {}
  }
}

/**
 * Сохраняет выбор и пределы. Ошибка записи не ломает проверку: состояние
 * живёт в памяти.
 * @param {string} file путь к файлу состояния
 * @param {boolean} enabled новое состояние
 * @param {Record<string, number>} thresholds текущие пределы
 * @returns {boolean} записалось ли
 */
function writeSavedState(file, enabled, thresholds) {
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify({ enabled: enabled, thresholds: thresholds, at: new Date().toISOString() }))
    return true
  } catch (error) {
    return false
  }
}

/**
 * Разбирает обновление пределов из тела POST: либо `{ thresholds: {...} }`,
 * либо плоский объект. Принимает частичное обновление, но отвергает мусор.
 * @param {unknown} body тело запроса
 * @returns {{update?: Record<string, number>, error?: string}} разобранное
 */
function readThresholdsUpdate(body) {
  const source = body && typeof body === 'object' && body.thresholds && typeof body.thresholds === 'object' && !Array.isArray(body.thresholds)
    ? body.thresholds
    : body
  if (!source || typeof source !== 'object' || Array.isArray(source)) return { error: 'thresholds must be an object' }
  const update = {}
  for (const key of Object.keys(DEFAULT_THRESHOLDS)) {
    if (!Object.prototype.hasOwnProperty.call(source, key)) continue
    if (!isThresholdValue(key, source[key])) return { error: 'invalid threshold: ' + key }
    update[key] = source[key]
  }
  if (Object.keys(update).length === 0) return { error: 'no thresholds' }
  return { update: update }
}

/** Запрос пришёл со страницы самого хоста: чужой сайт не подделает Origin. */
function sameOrigin(req) {
  const headers = (req && req.headers) || {}
  const origin = headers.origin
  if (origin === undefined) return true
  try {
    return new URL(origin).host === String(headers.host || '')
  } catch (error) {
    return false
  }
}

/**
 * Читает маленькое JSON-тело POST-запроса.
 * @param {import('node:http').IncomingMessage} req запрос
 * @param {number} limit предел тела в байтах
 * @returns {Promise<Record<string, unknown>>} разобранное тело
 */
function readJsonBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0
    let body = ''
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) {
        reject(new Error('body too large'))
        try { req.destroy() } catch (error) { /* уже закрыт */ }
        return
      }
      body += chunk
    })
    req.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {})
      } catch (error) {
        reject(new Error('invalid json'))
      }
    })
    req.on('error', reject)
  })
}

/**
 * Регистрирует монотонный гейт и, когда в сборке есть веб-хост, роуты бейджа.
 * Гейт монотонный: отказ нельзя отменить другим слушателем.
 * @param {import('@deepseek-ai/cordis').Context} ctx контекст плагина
 * @param {Record<string, unknown>} config конфиг из патча профиля
 */
export function apply(ctx, config = {}) {
  const cfg = config && typeof config === 'object' ? config : {}
  const stateFile = typeof cfg.stateFile === 'string' && cfg.stateFile ? cfg.stateFile : defaultStateFile()
  const saved = readSavedState(stateFile)
  /* Файл главнее конфига: в нём выбор пользователя, а конфиг — заводская настройка. */
  let enabled = cfg.enabled !== false
  if (saved.enabled !== undefined) enabled = saved.enabled
  const counts = Object.assign({}, EMPTY_COUNTS)
  const since = Date.now()
  const thresholds = Object.assign({}, DEFAULT_THRESHOLDS)
  if (cfg.thresholds && typeof cfg.thresholds === 'object') {
    for (const key of Object.keys(DEFAULT_THRESHOLDS)) {
      if (isThresholdValue(key, cfg.thresholds[key])) thresholds[key] = cfg.thresholds[key]
    }
  }
  if (saved.thresholds) Object.assign(thresholds, saved.thresholds)

  function log(text) {
    /* Строку старта пишем в stdout: экспортёры лога подключаются позже первых
       плагинов, и сообщение через ctx.logger на этом месте теряется. */
    try { console.log('[stall-guard] ' + text) } catch (error) { /* лог — не обязанность */ }
  }

  function rejectedTotal() {
    return counts.timeout + counts.sleep + counts.total + counts.job_output + counts.wait_agent
  }

  /** Состояние для бейджа: только числа и булевы значения, без путей наружу. */
  function snapshot() {
    return {
      ok: true,
      enabled: enabled,
      version: VERSION,
      since: since,
      rejected: rejectedTotal(),
      counts: Object.assign({}, counts),
      thresholds: Object.assign({}, thresholds),
      defaults: Object.assign({}, DEFAULT_THRESHOLDS),
    }
  }

  function setEnabled(value) {
    enabled = value === true
    writeSavedState(stateFile, enabled, thresholds)
    log('проверка ' + (enabled ? 'включена' : 'выключена') + ' из панели')
    return snapshot()
  }

  function setThresholds(update) {
    Object.assign(thresholds, update)
    writeSavedState(stateFile, enabled, thresholds)
    log('пределы: sleep ' + thresholds.sleepSeconds + ' с, timeout ' + thresholds.timeoutSeconds +
      ' с, всего ' + thresholds.totalSeconds + ' с, ожидание ' + thresholds.waitMs + ' мс')
    return snapshot()
  }

  ctx.tools.guard((exec) => {
    if (!enabled) return
    const args = exec.arguments
    if (!args || typeof args !== 'object') return
    let verdict
    if (exec.name === 'bash' || exec.name === 'pwsh') verdict = commandVerdict(args.command, thresholds)
    else if (exec.name === 'job_output') verdict = jobOutputVerdict(args, thresholds)
    else if (exec.name === 'wait_agent') verdict = waitAgentVerdict(args, thresholds)
    if (verdict === undefined) return
    counts[verdict.kind] += 1
    return verdict.reason
  })

  function send(res, payload, status) {
    if (!res) return
    res.statusCode = status || 200
    res.setHeader('content-type', 'application/json')
    res.setHeader('cache-control', 'no-store')
    res.end(JSON.stringify(payload))
  }

  /* Роуты меняют состояние проверки, поэтому закрыты служебным заголовком
     (его ставит только панель) и проверкой Origin, как у остальных плагинов. */
  function handler(req, res) {
    const headers = (req && req.headers) || {}
    const method = String((req && req.method) || 'GET').toUpperCase()
    const url = String((req && req.url) || '')
    if (String(headers[GUARD_HEADER] || '') !== '1') return send(res, { ok: false, error: 'missing plugin header' }, 403)
    if (!sameOrigin(req)) return send(res, { ok: false, error: 'cross-origin request rejected' }, 403)
    if (url.indexOf('/api/state') !== -1) {
      if (method !== 'GET') return send(res, { ok: false, error: 'GET required' }, 405)
      return send(res, snapshot())
    }
    if (url.indexOf('/api/enabled') !== -1) {
      if (method !== 'POST') return send(res, { ok: false, error: 'POST required' }, 405)
      readJsonBody(req, 1024).then(function (body) {
        if (!body || typeof body.enabled !== 'boolean') return send(res, { ok: false, error: 'enabled must be a boolean' }, 400)
        send(res, setEnabled(body.enabled))
      }, function (error) {
        send(res, { ok: false, error: String((error && error.message) || error) }, 400)
      })
      return
    }
    if (url.indexOf('/api/thresholds') !== -1) {
      if (method !== 'POST') return send(res, { ok: false, error: 'POST required' }, 405)
      readJsonBody(req, 2048).then(function (body) {
        const parsed = readThresholdsUpdate(body)
        if (parsed.error) return send(res, { ok: false, error: parsed.error }, 400)
        send(res, setThresholds(parsed.update))
      }, function (error) {
        send(res, { ok: false, error: String((error && error.message) || error) }, 400)
      })
      return
    }
    if (url.indexOf('/api/reset') !== -1) {
      if (method !== 'POST') return send(res, { ok: false, error: 'POST required' }, 405)
      for (const key of Object.keys(counts)) counts[key] = 0
      return send(res, snapshot())
    }
    send(res, { ok: false, error: 'unknown endpoint' }, 404)
  }

  function mount(server, scope) {
    if (!server || typeof server.register !== 'function') return
    const register = function () {
      return server.register({ kind: 'prefix', path: '/stall-guard', handler })
    }
    if (scope && typeof scope.effect === 'function') scope.effect(register, 'stall-guard: http routes')
    else register()
  }

  /* Веб-хост не обязателен: в headless-сборке гейт работает без бейджа. */
  let server
  try {
    server = typeof ctx.get === 'function' ? ctx.get('webServer') : undefined
  } catch (error) {
    server = undefined
  }
  if (server) mount(server, ctx)
  else if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], function (scope) {
      try {
        mount(typeof scope.get === 'function' ? scope.get('webServer') : scope.webServer, scope)
      } catch (error) { /* без веб-хоста панели нет */ }
    })
  }

  log('ready: проверка ' + (enabled ? 'включена' : 'выключена') + ', состояние ' + stateFile)
}
