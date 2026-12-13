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

const TIMEOUT_REASON =
  `Команда отклонена: \`timeout\` со сроком больше ${TIMEOUT_LIMIT_SECONDS} секунд. ` +
  'Долгий срок обрывает операцию на середине и оставляет систему в неизвестном состоянии, ' +
  'а код возврата при этом теряется. Поставь срок не больше ' +
  `${TIMEOUT_LIMIT_SECONDS} секунд или убери его совсем: systemctl и docker сами ждут ` +
  'завершения. Если команда действительно может зависнуть, запусти её в фоне ' +
  '(`run_in_background: true`) и забери вывод через `job_output`.'

const SLEEP_REASON =
  `Команда отклонена: пауза \`sleep\` в ней дольше ${SLEEP_LIMIT_SECONDS} секунд. ` +
  'Сон — не проверка: деление паузы на части не помогает, считается сумма всех ' +
  '`sleep` в команде. Проверь состояние командой (`ps`, `tail`, `docker ps`) или запусти ' +
  'работу в фоне (`run_in_background: true`) и забери вывод через `job_output`.'

const TOTAL_WAIT_REASON =
  `Команда отклонена: суммарное ожидание (\`sleep\` плюс сроки \`timeout\`) больше ` +
  `${TOTAL_WAIT_LIMIT_SECONDS} секунд. Каждый срок и каждая пауза по отдельности могут быть ` +
  'короткими, но вместе они держат шаг в простое. Убери `timeout` и `sleep`, проверь ' +
  'результат командой или запусти работу в фоне (`run_in_background: true`).'

/** Короткий опрос фоновой задачи: до 15 секунд — это проверка, а не ожидание. */
const QUICK_WAIT_MS = 15000

const JOB_WAIT_REASON =
  'Ожидание отклонено: `job_output` с `wait: true` дольше 15 секунд — это те же десять минут, ' +
  'только по частям. О завершении фоновой задачи DSH сообщает сам; вызови `job_output` без ' +
  'ожидания (`wait: false`), займись другой работой, и результат придёт следующим ходом. ' +
  'Быстрая проверка допустима: `wait: true` с `timeout_ms` не больше 15000.'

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
function commandVerdict(command) {
  if (typeof command !== 'string') return
  let totalTimeout = 0
  for (const match of command.matchAll(TIMEOUT_WORD)) {
    const seconds = timeoutSeconds(command.slice(match.index + match[0].length))
    if (seconds === undefined) continue
    if (seconds > TIMEOUT_LIMIT_SECONDS) return { kind: 'timeout', reason: TIMEOUT_REASON }
    totalTimeout += seconds
  }
  let totalSleep = 0
  for (const match of command.matchAll(SLEEP_WORD)) {
    totalSleep += sleepSeconds(command.slice(match.index + match[0].length))
  }
  if (totalSleep > SLEEP_LIMIT_SECONDS) return { kind: 'sleep', reason: SLEEP_REASON }
  if (totalTimeout + totalSleep > TOTAL_WAIT_LIMIT_SECONDS) return { kind: 'total', reason: TOTAL_WAIT_REASON }
}

/**
 * Проверяет текст команды и возвращает причину отказа.
 * @param {string} command командная строка из аргументов инструмента
 * @returns {string|undefined} причина отказа или undefined, когда команда чистая
 */
export function inspectCommand(command) {
  const verdict = commandVerdict(command)
  return verdict === undefined ? undefined : verdict.reason
}

/**
 * Проверяет аргументы чтения фоновой задачи: блокирующее ожидание — тот же
 * сон, только через инструмент.
 * @param {Record<string, unknown>} args аргументы вызова `job_output`
 * @returns {{kind: string, reason: string}|undefined} отказ или undefined
 */
function jobOutputVerdict(args) {
  if (args.wait !== true) return
  const timeout = typeof args.timeout_ms === 'number' ? args.timeout_ms : QUICK_WAIT_MS
  if (timeout > QUICK_WAIT_MS) return { kind: 'job_output', reason: JOB_WAIT_REASON }
}

/**
 * Проверяет аргументы чтения фоновой задачи.
 * @param {Record<string, unknown>} args аргументы вызова `job_output`
 * @returns {string|undefined} причина отказа или undefined, когда вызов короткий
 */
export function inspectJobOutput(args) {
  const verdict = jobOutputVerdict(args)
  return verdict === undefined ? undefined : verdict.reason
}

const WAIT_AGENT_REASON =
  'Ожидание отклонено: `wait_agent` дольше 15 секунд. Уведомление о завершении работы ' +
  'приходит само, отдельным ходом; сидеть в ожидании незачем. Вернись к своему шагу, а ' +
  'если ждать действительно нечего — так и скажи вместо простоя.'

/**
 * Проверяет аргументы ожидания ответа другого агента.
 * @param {Record<string, unknown>} args аргументы вызова `wait_agent`
 * @returns {{kind: string, reason: string}|undefined} отказ или undefined
 */
function waitAgentVerdict(args) {
  const timeout = typeof args.timeout_ms === 'number' ? args.timeout_ms : QUICK_WAIT_MS
  if (timeout > QUICK_WAIT_MS) return { kind: 'wait_agent', reason: WAIT_AGENT_REASON }
}

/**
 * Проверяет аргументы ожидания ответа другого агента.
 * @param {Record<string, unknown>} args аргументы вызова `wait_agent`
 * @returns {string|undefined} причина отказа или undefined, когда ожидание короткое
 */
export function inspectWaitAgent(args) {
  const verdict = waitAgentVerdict(args)
  return verdict === undefined ? undefined : verdict.reason
}

/** Файл состояния: выбор из панели переживает перезапуск хоста. */
function defaultStateFile() {
  return join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'cache', 'stall-guard', 'state.json')
}

/**
 * Читает сохранённый выбор. undefined — выбора ещё не было, работает конфиг.
 * @param {string} file путь к файлу состояния
 * @returns {boolean|undefined} включена ли проверка
 */
function readSavedEnabled(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    return typeof parsed.enabled === 'boolean' ? parsed.enabled : undefined
  } catch (error) {
    return undefined
  }
}

/**
 * Сохраняет выбор. Ошибка записи не ломает проверку: состояние живёт в памяти.
 * @param {string} file путь к файлу состояния
 * @param {boolean} enabled новое состояние
 * @returns {boolean} записалось ли
 */
function writeSavedEnabled(file, enabled) {
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, JSON.stringify({ enabled: enabled, at: new Date().toISOString() }))
    return true
  } catch (error) {
    return false
  }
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
  const saved = readSavedEnabled(stateFile)
  /* Файл главнее конфига: в нём выбор пользователя, а конфиг — заводская настройка. */
  let enabled = saved === undefined ? cfg.enabled !== false : saved
  const counts = Object.assign({}, EMPTY_COUNTS)
  const since = Date.now()
  const thresholds = {
    sleepSeconds: SLEEP_LIMIT_SECONDS,
    timeoutSeconds: TIMEOUT_LIMIT_SECONDS,
    totalSeconds: TOTAL_WAIT_LIMIT_SECONDS,
    waitMs: QUICK_WAIT_MS,
  }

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
    }
  }

  function setEnabled(value) {
    enabled = value === true
    writeSavedEnabled(stateFile, enabled)
    log('проверка ' + (enabled ? 'включена' : 'выключена') + ' из панели')
    return snapshot()
  }

  ctx.tools.guard((exec) => {
    if (!enabled) return
    const args = exec.arguments
    if (!args || typeof args !== 'object') return
    let verdict
    if (exec.name === 'bash' || exec.name === 'pwsh') verdict = commandVerdict(args.command)
    else if (exec.name === 'job_output') verdict = jobOutputVerdict(args)
    else if (exec.name === 'wait_agent') verdict = waitAgentVerdict(args)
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
