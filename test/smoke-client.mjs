/**
 * dsh-stall-guard — проверка клиентского бандла без браузера и без React.
 * Подменяет window/document и модули, вызывает фабрику ModuleLoader,
 * регистрирует слот и рендерит компонент через заглушку React.
 */

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const code = readFileSync(join(HERE, '..', 'client.js'), 'utf8')

let failures = 0
function check(name, condition, detail) {
  if (condition) {
    console.log('  ок  ' + name)
    return
  }
  failures++
  console.log('  НЕТ ' + name + (detail ? ' — ' + detail : ''))
}

let captured = null
const storage = new Map()
global.window = {
  __ModuleLoader__: { load: (entry) => { captured = entry } },
  addEventListener() {},
  removeEventListener() {},
  innerWidth: 1400,
  innerHeight: 900,
  localStorage: {
    getItem: (key) => storage.has(key) ? storage.get(key) : null,
    setItem: (key, value) => storage.set(key, String(value)),
  },
}
global.document = {
  getElementById: () => null,
  createElement: () => ({ id: '', textContent: '', style: {} }),
  head: { appendChild() {} },
  addEventListener() {},
  removeEventListener() {},
  body: {},
}

function fakeCreateElement(type, props, ...children) {
  return { type, props: props || {}, children }
}

const fakeReact = {
  createElement: fakeCreateElement,
  Fragment: 'fragment',
  useState: (initial) => [initial, () => {}],
  useEffect: () => {},
  useRef: (initial) => ({ current: initial }),
  useCallback: (fn) => fn,
}

function fakeRequire(name) {
  if (name === 'react') return fakeReact
  throw new Error('неожиданный require: ' + name)
}

const build = new Function('window', 'document', 'require', 'fetch', code)
build(global.window, global.document, fakeRequire, () => Promise.reject(new Error('сеть в этой проверке не нужна')))

check('бандл зарегистрировался в ModuleLoader', !!captured)
if (!captured) process.exit(1)

const mod = captured.factory(fakeRequire)
check('экспортируются apply и inject', typeof mod.apply === 'function' && Array.isArray(mod.inject))

let registration = null
const ctx = {
  slots: {
    inject: (path, callback) => callback(),
    register: (options, component) => { registration = { options, component }; return () => {} },
  },
}
mod.apply(ctx)
check('слот conversation.session.header.utilities зарегистрирован',
  !!registration && registration.options.name === 'conversation.session.header.utilities' && registration.options.id === 'stall-guard')

let rendered = null
let renderError = null
try {
  const wrapper = registration.component({})
  rendered = wrapper.type(wrapper.props)
} catch (error) {
  renderError = error
}
check('первый рендер не падает', !renderError, renderError && renderError.message)
check('бейдж отрисован', !!rendered && rendered.type === 'span')
check('есть три языка и поля настроек', ['en: {', 'zh: {', 'ru: {', 'sleepLabel:', 'timeoutLabel:', 'totalLabel:', 'waitLabel:', 'save:'].every(function (key) { return code.indexOf(key) !== -1 }))

let stateCall = 0
const fakeOpenReact = Object.assign({}, fakeReact, {
  useState: (initial) => {
    stateCall += 1
    return [stateCall === 3 ? true : initial, () => {}]
  },
})
function fakeOpenRequire(name) {
  if (name === 'react') return fakeOpenReact
  throw new Error('неожиданный require: ' + name)
}
const modOpen = captured.factory(fakeOpenRequire)
let openRegistration = null
modOpen.apply({
  slots: {
    inject: (path, callback) => callback(),
    register: (options, component) => { openRegistration = { options, component }; return () => {} },
  },
})
let openError = null
let openRendered = null
try {
  const wrapper = openRegistration.component({})
  openRendered = wrapper.type(wrapper.props)
} catch (error) {
  openError = error
}
check('панель настроек открывается', !openError && !!openRendered && openRendered.type === 'span' && openRendered.children.length > 1, openError && openError.message)

if (failures > 0) {
  console.log('\nпровалено проверок: ' + failures)
  process.exit(1)
}
console.log('\nклиентский бандл в порядке')
