/**
 * stall-guard — отклоняет вызовы агента, которые ставят себе долгий срок
 * (`timeout N`), спят дольше минуты или блокируются на ожидании
 * дольше нескольких секунд.
 *
 * Зачем: долгий `timeout` рвёт операцию на середине — остановка docker
 * бросается на полпути, следом идёт удаление файлов живого движка, и никто
 * не замечает, что предыдущий шаг не состоялся. А `sleep` в цикле тратит
 * время впустую вместо проверки результата.
 *
 * Гейт нужен потому, что правило в AGENTS.md модель выполняет не всегда:
 * отказ виден в том же шаге, где команда, и модель сразу переписывает вызов.
 * Пауза до минуты пропускается: на ней держится обычная последовательность
 * команд, и запрет на неё стоил бы лишних шагов модели и лишних запросов.
 */

/** Имя Cordis-плагина. */
export const name = 'stall-guard'

/** Проверка стоит на конвейере инструментов. */
export const inject = ['tools']

/** Сколько секунд срока и паузы ещё считаются проверкой, а не простоем. */
export const WAIT_LIMIT_SECONDS = 60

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
  `Команда отклонена: \`timeout\` со сроком больше ${WAIT_LIMIT_SECONDS} секунд. ` +
  'Долгий срок обрывает операцию на середине и оставляет систему в неизвестном состоянии, ' +
  'а код возврата при этом теряется. Поставь срок не больше ' +
  `${WAIT_LIMIT_SECONDS} секунд или убери его совсем: systemctl и docker сами ждут ` +
  'завершения. Если команда действительно может зависнуть, запусти её в фоне ' +
  '(`run_in_background: true`) и забери вывод через `job_output`.'

const SLEEP_REASON =
  `Команда отклонена: суммарная пауза \`sleep\` в ней дольше ${WAIT_LIMIT_SECONDS} секунд. ` +
  'Ожидание циклом запрещено, и деление паузы на части не помогает: считается сумма всех ' +
  '`sleep` в команде. Запусти работу в фоне (`run_in_background: true`) и проверь результат ' +
  `через \`job_output\`, либо используй блокирующую команду вместо цикла со сном. Пауза до ` +
  `${WAIT_LIMIT_SECONDS} секунд разрешена.`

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
 * Проверяет текст команды и возвращает причину отказа.
 * Паузы `sleep` складываются по всей команде: `sleep 5; sleep 5` — это десять
 * секунд простоя, и деление паузы на части обходом не считается.
 * @param {string} command командная строка из аргументов инструмента
 * @returns {string|undefined} причина отказа или undefined, когда команда чистая
 */
export function inspectCommand(command) {
  if (typeof command !== 'string') return
  let totalSleep = 0
  for (const match of command.matchAll(TIMEOUT_WORD)) {
    const seconds = timeoutSeconds(command.slice(match.index + match[0].length))
    if (seconds !== undefined && seconds > WAIT_LIMIT_SECONDS) return TIMEOUT_REASON
  }
  for (const match of command.matchAll(SLEEP_WORD)) {
    totalSleep += sleepSeconds(command.slice(match.index + match[0].length))
  }
  if (totalSleep > WAIT_LIMIT_SECONDS) return SLEEP_REASON
}

/**
 * Проверяет аргументы чтения фоновой задачи: блокирующее ожидание — тот же
 * сон, только через инструмент.
 * @param {Record<string, unknown>} args аргументы вызова `job_output`
 * @returns {string|undefined} причина отказа или undefined, когда вызов короткий
 */
export function inspectJobOutput(args) {
  if (args.wait !== true) return
  const timeout = typeof args.timeout_ms === 'number' ? args.timeout_ms : QUICK_WAIT_MS
  if (timeout > QUICK_WAIT_MS) return JOB_WAIT_REASON
}

const WAIT_AGENT_REASON =
  'Ожидание отклонено: `wait_agent` дольше 15 секунд. Уведомление о завершении работы ' +
  'приходит само, отдельным ходом; сидеть в ожидании незачем. Вернись к своему шагу, а ' +
  'если ждать действительно нечего — так и скажи вместо простоя.'

/**
 * Проверяет аргументы ожидания ответа другого агента.
 * @param {Record<string, unknown>} args аргументы вызова `wait_agent`
 * @returns {string|undefined} причина отказа или undefined, когда ожидание короткое
 */
export function inspectWaitAgent(args) {
  const timeout = typeof args.timeout_ms === 'number' ? args.timeout_ms : QUICK_WAIT_MS
  if (timeout > QUICK_WAIT_MS) return WAIT_AGENT_REASON
}

/**
 * Регистрирует монотонный гейт: отказ нельзя отменить другим слушателем.
 * @param {import('@deepseek-ai/cordis').Context} ctx контекст плагина
 */
export function apply(ctx) {
  ctx.tools.guard((exec) => {
    const args = exec.arguments
    if (!args || typeof args !== 'object') return
    if (exec.name === 'bash' || exec.name === 'pwsh') {
      return inspectCommand(args.command)
    }
    if (exec.name === 'job_output') return inspectJobOutput(args)
    if (exec.name === 'wait_agent') return inspectWaitAgent(args)
  })
}
