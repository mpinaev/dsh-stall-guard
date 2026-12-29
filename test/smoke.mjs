// Smoke-тест dsh-stall-guard: без сети, без модели, без живого хоста.
//
// Проверяет разбор команд и ожиданий, поведение гейта (включён/выключен),
// счётчики отказов, роуты панели (заголовок, Origin, методы) и сохранение
// выбора между запусками. Ничего не запускает и не меняет за пределами
// временного каталога, который создаёт сам.

import { strict as assert } from 'node:assert'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  DEFAULT_THRESHOLDS,
  SLEEP_LIMIT_SECONDS,
  TIMEOUT_LIMIT_SECONDS,
  TOTAL_WAIT_LIMIT_SECONDS,
  apply,
  inspectCommand,
  inspectJobOutput,
  inspectWaitAgent,
  parseDuration,
} from '../index.js'

let passed = 0
let failed = 0

function ok(name, fn) {
  try {
    if (typeof fn === 'function') fn()
    else assert.ok(fn, 'expected a truthy value')
    passed += 1
    console.log('  ok   ' + name)
  } catch (error) {
    failed += 1
    console.log('  FAIL ' + name + '  → ' + (error && error.message ? error.message : error))
  }
}

function eq(name, actual, expected) {
  ok(name, function () { assert.deepEqual(actual, expected) })
}

const root = new URL('..', import.meta.url)

/** Заглушка Cordis-контекста: гейт и веб-сервер запоминаются, сервисы не поднимаются. */
function makeHarness(withWeb) {
  const state = { guard: null, routes: [], logs: [] }
  const ctx = {
    tools: {
      guard: function (fn) { state.guard = fn },
    },
    effect: function (fn) { return fn() },
    get: function (name) {
      if (name === 'webServer' && withWeb) return fakeWebServer(state)
      return undefined
    },
  }
  return { ctx: ctx, state: state }
}

/** Ловит строки старта плагина, которые он пишет в stdout. */
function captureLog(fn) {
  const lines = []
  const original = console.log
  console.log = function (line) {
    if (typeof line === 'string' && line.indexOf('[stall-guard]') === 0) {
      lines.push(line.slice('[stall-guard] '.length))
      return
    }
    return original.apply(console, arguments)
  }
  try {
    fn()
  } finally {
    console.log = original
  }
  return lines
}

function fakeWebServer(state) {
  return {
    register: function (route) {
      state.routes.push(route)
      return function dispose() {}
    },
  }
}

/** Запрос к обработчику роутов с телом и заголовками, как у настоящего сервера. */
function call(handler, request) {
  const req = new EventEmitter()
  const input = request || {}
  req.method = input.method || 'GET'
  req.url = input.url || '/stall-guard/api/state'
  req.headers = Object.assign({ 'x-dsh-stall-guard': '1' }, input.headers || {})
  const res = {
    statusCode: 200,
    headers: {},
    setHeader: function (key, value) { this.headers[key] = value },
    end: function (text) {
      res.body = text ? JSON.parse(text) : null
      res.done = true
    },
  }
  const result = new Promise(function (resolve) {
    res.resolve = resolve
  })
  handler(req, res)
  /* Слушатели тела прикрепляются синхронно внутри обработчика, поэтому
     события шлём следующим микрошагом. */
  queueMicrotask(function () {
    if (input.body !== undefined) req.emit('data', Buffer.from(typeof input.body === 'string' ? input.body : JSON.stringify(input.body)))
    req.emit('end')
    queueMicrotask(function () { res.resolve({ status: res.statusCode, body: res.body, headers: res.headers }) })
  })
  return result
}

async function main() {
  const manifest = JSON.parse(readFileSync(new URL('package.json', root), 'utf8'))
  const clientSource = readFileSync(new URL('client.js', root), 'utf8')

  console.log('manifest')
  eq('name', manifest.name, '@mpinaev/dsh-stall-guard')
  eq('version', manifest.version, '0.3.1')
  eq('host entry', manifest.exports['.'], './index.js')
  eq('client entry', manifest.exports['./client'], './client.js')
  eq('bundle patch declared', manifest.dsh.bundle.patch, './cordis.patch.yml')
  ok('patch file is packed', manifest.files.indexOf('cordis.patch.yml') !== -1)
  eq('client platform', manifest.dsh.client.platform, 'web')
  ok('client file is packed', manifest.files.indexOf('client.js') !== -1)
  ok('badge carries the theme badge class', clientSource.indexOf("className: 'st-badge'") !== -1)
  ok('client has the settings fields', ['sleepLabel:', 'timeoutLabel:', 'totalLabel:', 'waitLabel:', 'save:'].every(function (key) { return clientSource.indexOf(key) !== -1 }))
  ok('dsh range covers 0.3 and 0.4', /0\.3\.0-rc\.1/.test(manifest.engines.dsh) && /0\.4\.0-rc\.1/.test(manifest.engines.dsh))
  eq('test script declared', manifest.scripts.test, 'node test/smoke.mjs && node test/smoke-client.mjs')

  console.log('parseDuration')
  eq('seconds', parseDuration('5'), 5)
  eq('minutes', parseDuration('2m'), 120)
  eq('fraction', parseDuration('0.5s'), 0.5)
  eq('trailing separator', parseDuration('1h;'), 3600)
  eq('not a duration', parseDuration('docker'), undefined)

  console.log('command rules')
  eq('plain command passes', inspectCommand('docker ps -a'), undefined)
  eq('limit itself passes', inspectCommand('timeout 30 docker ps'), undefined)
  ok('long deadline rejected', /timeout/.test(inspectCommand('timeout 31 docker ps')))
  eq('short pause passes', inspectCommand('sleep 5'), undefined)
  ok('long pause rejected', /sleep/.test(inspectCommand('sleep 6')))
  ok('pause parts are summed', /sleep/.test(inspectCommand('sleep 3; sleep 3')))
  ok('deadlines and pauses are summed', /суммарное/.test(inspectCommand('timeout 20 a; timeout 15 b')))
  eq('option value is skipped', inspectCommand('timeout -k 2 30 cmd'), undefined)
  eq('long kill-after is a deadline two', inspectCommand('timeout --kill-after=2 30 cmd'), undefined)
  eq('systemd spelling passes', inspectCommand('TimeoutStopSec=30'), undefined)
  eq('ssh ConnectTimeout passes', inspectCommand('ssh -o ConnectTimeout=5 host'), undefined)
  ok('quoted deadline still rejected (documented limit)', /timeout/.test(inspectCommand('grep "timeout 90" log')))
  eq('non-string passes', inspectCommand(undefined), undefined)

  console.log('wait rules')
  ok('long job wait rejected', /job_output/.test(inspectJobOutput({ wait: true, timeout_ms: 15001 })))
  eq('job wait at limit passes', inspectJobOutput({ wait: true, timeout_ms: 15000 }), undefined)
  eq('non-blocking job read passes', inspectJobOutput({ wait: false, timeout_ms: 600000 }), undefined)
  eq('default job wait passes', inspectJobOutput({ wait: true }), undefined)
  ok('long agent wait rejected', /wait_agent/.test(inspectWaitAgent({ timeout_ms: 20000 })))
  eq('agent wait at limit passes', inspectWaitAgent({ timeout_ms: 15000 }), undefined)
  eq('default agent wait passes', inspectWaitAgent({}), undefined)

  console.log('thresholds')
  eq('sleep threshold', SLEEP_LIMIT_SECONDS, 5)
  eq('timeout threshold', TIMEOUT_LIMIT_SECONDS, 30)
  eq('total threshold', TOTAL_WAIT_LIMIT_SECONDS, 30)
  eq('default threshold object', DEFAULT_THRESHOLDS, { sleepSeconds: 5, timeoutSeconds: 30, totalSeconds: 30, waitMs: 15000 })
  ok('custom sleep limit applies', /sleep/.test(inspectCommand('sleep 4', Object.assign({}, DEFAULT_THRESHOLDS, { sleepSeconds: 3 }))))
  eq('custom sleep limit itself passes', inspectCommand('sleep 3', Object.assign({}, DEFAULT_THRESHOLDS, { sleepSeconds: 3 })), undefined)
  ok('custom wait limit applies', /job_output/.test(inspectJobOutput({ wait: true, timeout_ms: 6000 }, Object.assign({}, DEFAULT_THRESHOLDS, { waitMs: 5000 }))))

  const dir = mkdtempSync(join(tmpdir(), 'stall-guard-test-'))
  const stateFile = join(dir, 'state.json')

  try {
    console.log('gate and counters')
    const h = makeHarness(true)
    const startup = captureLog(function () { apply(h.ctx, { stateFile: stateFile }) })
    eq('route mounted', h.state.routes.length, 1)
    eq('route path', h.state.routes[0].path, '/stall-guard')
    ok('startup line names the plugin', startup.some(function (line) { return line.indexOf('ready: проверка включена') === 0 }))
    eq('clean call passes', h.state.guard({ name: 'bash', arguments: { command: 'docker ps -a' } }), undefined)
    ok('long pause blocked', /sleep/.test(h.state.guard({ name: 'bash', arguments: { command: 'sleep 9' } })))
    ok('long deadline blocked', /timeout/.test(h.state.guard({ name: 'bash', arguments: { command: 'timeout 99 x' } })))
    ok('job wait blocked', /job_output/.test(h.state.guard({ name: 'job_output', arguments: { wait: true, timeout_ms: 90000 } })))
    ok('agent wait blocked', /wait_agent/.test(h.state.guard({ name: 'wait_agent', arguments: { timeout_ms: 90000 } })))

    const handler = h.state.routes[0].handler
    let answer = await call(handler, { method: 'GET' })
    eq('state answers 200', answer.status, 200)
    eq('rejected count', answer.body.rejected, 4)
    eq('sleep counter', answer.body.counts.sleep, 1)
    eq('timeout counter', answer.body.counts.timeout, 1)
    eq('job counter', answer.body.counts.job_output, 1)
    eq('agent counter', answer.body.counts.wait_agent, 1)
    eq('quiet kinds stay zero', answer.body.counts.total, 0)
    eq('enabled by default', answer.body.enabled, true)
    eq('version exposed', answer.body.version, manifest.version)
    ok('no state path in payload', answer.body.stateFile === undefined)

    console.log('panel routes')
    answer = await call(handler, { method: 'GET', headers: { 'x-dsh-stall-guard': '' } })
    eq('missing header is 403', answer.status, 403)
    answer = await call(handler, { method: 'GET', headers: { origin: 'https://evil.example', host: '127.0.0.1:3080' } })
    eq('cross-origin is 403', answer.status, 403)
    answer = await call(handler, { method: 'GET', url: '/stall-guard/api/enabled' })
    eq('GET on enabled is 405', answer.status, 405)
    answer = await call(handler, { method: 'POST', url: '/stall-guard/api/enabled', body: { enabled: 'yes' } })
    eq('non-boolean is 400', answer.status, 400)
    answer = await call(handler, { method: 'POST', url: '/stall-guard/api/enabled', body: 'not json' })
    eq('broken json is 400', answer.status, 400)
    answer = await call(handler, { method: 'GET', url: '/stall-guard/api/nope' })
    eq('unknown route is 404', answer.status, 404)

    console.log('toggle')
    answer = await call(handler, { method: 'POST', url: '/stall-guard/api/enabled', body: { enabled: false } })
    eq('off accepted', answer.body.enabled, false)
    eq('guard off lets a pause through', h.state.guard({ name: 'bash', arguments: { command: 'sleep 9' } }), undefined)
    answer = await call(handler, { method: 'GET' })
    eq('counters frozen while off', answer.body.rejected, 4)
    answer = await call(handler, { method: 'POST', url: '/stall-guard/api/enabled', body: { enabled: true } })
    ok('on blocks again', /sleep/.test(h.state.guard({ name: 'bash', arguments: { command: 'sleep 9' } })))

    console.log('reset')
    answer = await call(handler, { method: 'POST', url: '/stall-guard/api/reset', body: {} })
    eq('reset clears total', answer.body.rejected, 0)
    eq('reset clears kinds', answer.body.counts.sleep, 0)

    console.log('thresholds route')
    const customThresholds = { sleepSeconds: 3, timeoutSeconds: 20, totalSeconds: 20, waitMs: 5000 }
    answer = await call(handler, { method: 'GET', url: '/stall-guard/api/thresholds' })
    eq('GET on thresholds is 405', answer.status, 405)
    answer = await call(handler, { method: 'POST', url: '/stall-guard/api/thresholds', body: { thresholds: { sleepSeconds: 0 } } })
    eq('zero threshold is 400', answer.status, 400)
    answer = await call(handler, { method: 'POST', url: '/stall-guard/api/thresholds', body: 'not json' })
    eq('broken thresholds json is 400', answer.status, 400)
    answer = await call(handler, { method: 'POST', url: '/stall-guard/api/thresholds', body: { thresholds: customThresholds } })
    eq('thresholds accepted', answer.status, 200)
    eq('thresholds updated', answer.body.thresholds, customThresholds)
    ok('custom threshold blocks sleep 4', /sleep/.test(h.state.guard({ name: 'bash', arguments: { command: 'sleep 4' } })))
    eq('custom threshold passes sleep 3', h.state.guard({ name: 'bash', arguments: { command: 'sleep 3' } }), undefined)

    console.log('persistence')
    answer = await call(handler, { method: 'POST', url: '/stall-guard/api/enabled', body: { enabled: false } })
    const saved = JSON.parse(readFileSync(stateFile, 'utf8'))
    eq('choice written to file', saved.enabled, false)
    eq('thresholds written to file', saved.thresholds, customThresholds)
    const second = makeHarness(true)
    captureLog(function () { apply(second.ctx, { stateFile: stateFile }) })
    const secondState = await call(second.state.routes[0].handler, { method: 'GET' })
    eq('thresholds survive restart', secondState.body.thresholds, customThresholds)
    eq('choice survives restart', second.state.guard({ name: 'bash', arguments: { command: 'sleep 9' } }), undefined)
    const third = makeHarness()
    const thirdStart = captureLog(function () { apply(third.ctx, { stateFile: join(dir, 'fresh.json'), enabled: false }) })
    ok('startup line reports the off state', thirdStart.some(function (line) { return line.indexOf('ready: проверка выключена') === 0 }))
    eq('config can start it off', third.state.guard({ name: 'bash', arguments: { command: 'timeout 99 x' } }), undefined)
    const fourth = makeHarness()
    captureLog(function () { apply(fourth.ctx, { stateFile: join(dir, 'fresh.json') }) })
    ok('a file-less start keeps the default on', /timeout/.test(fourth.state.guard({ name: 'bash', arguments: { command: 'timeout 99 x' } })))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }

  console.log('')
  console.log(passed + ' passed, ' + failed + ' failed')
  if (failed > 0) process.exit(1)
}

main().catch(function (error) {
  console.error(error)
  process.exit(1)
})
