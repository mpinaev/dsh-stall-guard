// dsh-stall-guard client bundle (ModuleLoader format).
//
// Бейдж в шапке сессии показывает, включена ли проверка, и сколько вызовов
// она отклонила с момента старта. Клик открывает панель: переключатель
// проверки, счётчики по видам отказа, текущие пределы, версия плагина и
// переключатель языка (EN → 中文 → RU). Язык запоминается в localStorage.
//
// Хост-роуты закрыты служебным заголовком `x-dsh-stall-guard: 1`: без него
// они отвечают 403. Клиент ничего не разбирает и ничего не решает — он только
// показывает состояние и просит хост включить или выключить проверку.
//
// Состояние живёт на хосте: выключение из панели действует и на агента, и
// переживает перезапуск (файл `<DSH_HOME>/cache/stall-guard/state.json`).

window.__ModuleLoader__.load({ id: '@mpinaev/dsh-stall-guard', factory: (require) => {
  var module = { exports: {} }
  var exports = module.exports
  var React = require('react')
  var h = React.createElement

  /** Служебный заголовок панели: без него хост отвечает 403. */
  var GUARD_HEADER = 'x-dsh-stall-guard'

  var LANG_KEY = 'dsh-stall-guard.lang'
  var LANGS = ['en', 'zh', 'ru']
  var LANG_NAME = { en: 'English', zh: '中文', ru: 'Русский' }
  var LANG_CODE = { en: 'EN', zh: '中文', ru: 'RU' }

  var ON_COLOR = '#57C07C'
  var OFF_COLOR = 'var(--dsw-alias-label-secondary, #9ca3af)'
  var MUTED = 'var(--dsw-alias-label-secondary, #9ca3af)'
  var TEXT = 'var(--dsw-alias-label-primary, #e5e7eb)'
  var SEPARATOR = 'var(--dsw-alias-separator, #374151)'
  var PANEL_BG = 'var(--dsw-alias-bg-layer-1, #1f2430)'

  /** Порядок строк счётчиков в панели: от частого отказа к редкому. */
  var KINDS = ['timeout', 'sleep', 'total', 'job_output', 'wait_agent']

  var MESSAGES = {
    en: {
      panelTitle: 'Stall guard',
      state: 'State',
      on: 'on',
      off: 'off',
      turnOn: 'Turn the guard on',
      turnOff: 'Turn the guard off',
      offHint: 'The guard is off: tool calls pass without checks.',
      countsTitle: 'Rejections since start',
      kinds: { timeout: 'long deadline', sleep: 'long pause', total: 'total wait', job_output: 'job wait', wait_agent: 'agent wait' },
      limits: 'Limits',
      sleepLabel: 'Sleep pause, s',
      timeoutLabel: 'Timeout deadline, s',
      totalLabel: 'Total wait, s',
      waitLabel: 'Job/agent wait, ms',
      save: 'Save',
      saved: 'Settings saved',
      defaults: 'Defaults',
      defaultsDone: 'Defaults restored',
      invalid: 'Check the numbers',
      reset: 'Reset counters',
      resetDone: 'Counters reset',
      failed: 'The host did not answer',
      busy: '…',
      version: 'Version',
      dash: '—',
      noData: 'The host has not answered yet',
      langTip: function (cur, next) { return 'Language: ' + cur + ' → ' + next },
      tipOn: function (n) { return 'The guard is on; rejections: ' + n + '. Click to open the panel.' },
      tipOff: 'The guard is off: tool calls pass without checks. Click to open the panel.',
    },
    zh: {
      panelTitle: '等待守卫',
      state: '状态',
      on: '开启',
      off: '关闭',
      turnOn: '开启检查',
      turnOff: '关闭检查',
      offHint: '检查已关闭：调用不再受限。',
      countsTitle: '启动以来的拒绝次数',
      kinds: { timeout: '超长时限', sleep: '超长暂停', total: '总等待', job_output: '任务等待', wait_agent: '代理等待' },
      limits: '上限',
      sleepLabel: 'sleep 暂停，秒',
      timeoutLabel: 'timeout 时限，秒',
      totalLabel: '总等待，秒',
      waitLabel: '任务/代理等待，毫秒',
      save: '保存',
      saved: '设置已保存',
      defaults: '默认值',
      defaultsDone: '已恢复默认值',
      invalid: '请检查数字',
      reset: '重置计数',
      resetDone: '计数已重置',
      failed: '宿主未响应',
      busy: '…',
      version: '版本',
      dash: '—',
      noData: '宿主尚未响应',
      langTip: function (cur, next) { return '语言：' + cur + ' → ' + next },
      tipOn: function (n) { return '检查已开启，拒绝次数：' + n + '。点击打开面板。' },
      tipOff: '检查已关闭：调用不再受限。点击打开面板。',
    },
    ru: {
      panelTitle: 'Сторож ожиданий',
      state: 'Состояние',
      on: 'включён',
      off: 'выключен',
      turnOn: 'Включить проверку',
      turnOff: 'Выключить проверку',
      offHint: 'Проверка выключена: вызовы проходят без ограничений.',
      countsTitle: 'Отказы с момента старта',
      kinds: { timeout: 'долгий срок', sleep: 'долгая пауза', total: 'суммарное ожидание', job_output: 'ожидание задачи', wait_agent: 'ожидание агента' },
      limits: 'Пределы',
      sleepLabel: 'Пауза sleep, с',
      timeoutLabel: 'Срок timeout, с',
      totalLabel: 'Суммарное ожидание, с',
      waitLabel: 'Ожидание задачи/агента, мс',
      save: 'Сохранить',
      saved: 'Настройки сохранены',
      defaults: 'По умолчанию',
      defaultsDone: 'Заводские значения',
      invalid: 'Проверьте числа',
      reset: 'Сбросить счётчики',
      resetDone: 'Счётчики сброшены',
      failed: 'Хост не ответил',
      busy: '…',
      version: 'Версия',
      dash: '—',
      noData: 'Хост ещё не ответил',
      langTip: function (cur, next) { return 'Язык: ' + cur + ' → ' + next },
      tipOn: function (n) { return 'Проверка включена; отказов: ' + n + '. Нажмите, чтобы открыть панель.' },
      tipOff: 'Проверка выключена: вызовы проходят без проверки. Нажмите, чтобы открыть панель.',
    },
  }

  /* ── Язык ──────────────────────────────────────────────────────────────── */
  var langListeners = []

  function readLang() {
    try {
      var saved = window.localStorage.getItem(LANG_KEY)
      if (LANGS.indexOf(saved) !== -1) return saved
    } catch (error) { /* localStorage недоступен — берём язык по умолчанию */ }
    return 'en'
  }

  var currentLang = readLang()

  function setLang(lang) {
    if (LANGS.indexOf(lang) === -1) return
    currentLang = lang
    try { window.localStorage.setItem(LANG_KEY, lang) } catch (error) { /* не критично */ }
    for (var i = 0; i < langListeners.length; i++) langListeners[i](lang)
  }

  function useLang() {
    var s = React.useState(currentLang)
    React.useEffect(function () {
      var fn = function (value) { s[1](value) }
      langListeners.push(fn)
      return function () {
        var index = langListeners.indexOf(fn)
        if (index !== -1) langListeners.splice(index, 1)
      }
    }, [])
    return s[0]
  }

  function nextLang() {
    return LANGS[(LANGS.indexOf(currentLang) + 1) % LANGS.length]
  }

  /* ── Хост ──────────────────────────────────────────────────────────────── */
  function headers() {
    var out = { 'content-type': 'application/json' }
    out[GUARD_HEADER] = '1'
    return out
  }

  function fetchState() {
    return fetch('/stall-guard/api/state', { headers: headers() })
      .then(function (r) { return r.ok ? r.json() : null })
      .catch(function () { return null })
  }

  function postJson(path, body) {
    return fetch('/stall-guard/api/' + path, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify(body || {}),
    }).then(function (r) { return r.ok ? r.json() : null }).catch(function () { return null })
  }

  /** Мелкая кнопка панели: сброс, язык. */
  function smallButtonStyle() {
    return {
      display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
      minWidth: '22px', height: '20px', padding: '0 5px', cursor: 'pointer',
      /* Мелкая кнопка темы: --dsw-radius-sm (8px). */
      borderRadius: 'var(--dsw-radius-sm, 8px)',
      border: '1px solid ' + SEPARATOR, background: 'transparent',
      color: MUTED, fontSize: '11px', lineHeight: '14px',
    }
  }

  /** Одна строка «подпись — значение» в панели. */
  function row(label, value, color) {
    return h('div', { style: { display: 'flex', justifyContent: 'space-between', gap: '12px', padding: '1px 0' } },
      h('span', { style: { color: MUTED } }, label),
      h('span', { style: color ? { color: color } : null }, value))
  }

  function Guard() {
    var lang = useLang()
    var M = MESSAGES[lang]
    var s = React.useState(null)
    var data = s[0]
    var setData = s[1]
    var o = React.useState(false)
    var open = o[0]
    var setOpen = o[1]
    var b = React.useState(false)
    var busy = b[0]
    var setBusy = b[1]
    var n = React.useState('')
    var note = n[0]
    var setNote = n[1]
    var d = React.useState(null)
    var draft = d[0]
    var setDraft = d[1]

    var load = React.useCallback(function () {
      fetchState().then(function (payload) {
        if (payload && payload.ok) setData(payload)
      })
    }, [])

    React.useEffect(function () {
      load()
      var timer = setInterval(function () { load(false) }, 5000)
      return function () { clearInterval(timer) }
    }, [load])

    var on = !data || data.enabled === true
    var rejected = data && typeof data.rejected === 'number' ? data.rejected : 0
    var color = on ? ON_COLOR : OFF_COLOR
    var label = on ? (M.on + (rejected > 0 ? ' · ' + rejected : '')) : M.off
    var title = !data ? M.noData : (on ? M.tipOn(rejected) : M.tipOff)

    function toggle() {
      if (busy) return
      setBusy(true)
      postJson('enabled', { enabled: !(data && data.enabled === true) }).then(function (payload) {
        setBusy(false)
        if (payload && payload.ok) setData(payload)
        else setNote(M.failed)
      })
    }

    function reset() {
      postJson('reset', {}).then(function (payload) {
        if (!payload || !payload.ok) { setNote(M.failed); return }
        setData(payload)
        setNote(M.resetDone)
        setTimeout(function () { setNote('') }, 4000)
      })
    }

    function valueOf(key) {
      if (draft && Object.prototype.hasOwnProperty.call(draft, key)) return draft[key]
      var t = (data && data.thresholds) || {}
      return t[key] === undefined ? '' : String(t[key])
    }

    function changeThreshold(key, value) {
      var next = Object.assign({}, draft || {})
      next[key] = value
      setDraft(next)
      setNote('')
    }

    function saveValues(values, doneText) {
      if (busy) return
      setBusy(true)
      postJson('thresholds', { thresholds: values }).then(function (payload) {
        setBusy(false)
        if (!payload || !payload.ok) { setNote(M.failed); return }
        setData(payload)
        setDraft(null)
        setNote(doneText)
        setTimeout(function () { setNote('') }, 4000)
      })
    }

    function saveThresholds() {
      var keys = ['sleepSeconds', 'timeoutSeconds', 'totalSeconds', 'waitMs']
      var values = {}
      for (var i = 0; i < keys.length; i++) {
        var raw = valueOf(keys[i])
        var num = Number(raw)
        if (raw === '' || !isFinite(num) || Math.floor(num) !== num || num <= 0) {
          setNote(M.invalid)
          return
        }
        values[keys[i]] = num
      }
      saveValues(values, M.saved)
    }

    function resetThresholds() {
      var defaults = data && data.defaults
      if (!defaults) { setNote(M.failed); return }
      saveValues({
        sleepSeconds: defaults.sleepSeconds,
        timeoutSeconds: defaults.timeoutSeconds,
        totalSeconds: defaults.totalSeconds,
        waitMs: defaults.waitMs,
      }, M.defaultsDone)
    }

    function fieldRow(label, key) {
      return h('label', {
        style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', padding: '1px 0', color: MUTED },
      },
        h('span', null, label),
        h('input', {
          type: 'number',
          value: valueOf(key),
          min: 1,
          step: key === 'waitMs' ? 1000 : 1,
          onChange: function (event) { changeThreshold(key, event.target.value) },
          style: {
            width: '82px', padding: '2px 5px', boxSizing: 'border-box',
            borderRadius: 'var(--dsw-radius-sm, 8px)',
            border: '1px solid ' + SEPARATOR, background: 'transparent',
            color: TEXT, fontSize: '11px', lineHeight: '16px',
          },
        }))
    }

    var counts = (data && data.counts) || {}
    var countRows = []
    for (var i = 0; i < KINDS.length; i++) {
      var kind = KINDS[i]
      countRows.push(row(M.kinds[kind], String(counts[kind] || 0)))
    }

    var panel = null
    if (open) {
      var panelStyle = {
        position: 'absolute', zIndex: 40, minWidth: '250px',
        top: '26px', right: 0,
        background: PANEL_BG, color: TEXT,
        /* Всплывающая карточка темы: --dsw-radius-lg (16px). */
        border: '1px solid ' + SEPARATOR, borderRadius: 'var(--dsw-radius-lg, 16px)',
        padding: '10px 12px', fontSize: '12px', boxShadow: '0 8px 24px rgba(0,0,0,.35)',
      }
      panel = h('div', { style: panelStyle },
        h('div', { style: { fontWeight: 600, marginBottom: '6px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '10px' } },
          h('span', null, M.panelTitle),
          h('span', { style: { display: 'inline-flex', gap: '6px', alignItems: 'center' } },
            h('button', {
              type: 'button',
              title: M.reset,
              onClick: function (event) { event.stopPropagation(); reset() },
              style: smallButtonStyle(),
            }, '⟳'),
            h('button', {
              type: 'button',
              title: M.langTip(LANG_NAME[lang], LANG_NAME[nextLang()]),
              onClick: function (event) { event.stopPropagation(); setLang(nextLang()) },
              style: smallButtonStyle(),
            }, LANG_CODE[lang]))),
        row(M.state, on ? M.on : M.off, color),
        h('button', {
          type: 'button',
          onClick: function (event) { event.stopPropagation(); toggle() },
          disabled: busy,
          style: {
            width: '100%', margin: '4px 0 8px', padding: '4px 8px',
            /* Кнопка темы обычного размера: --dsw-radius-md (12px). */
            borderRadius: 'var(--dsw-radius-md, 12px)',
            cursor: busy ? 'default' : 'pointer', border: '1px solid ' + color,
            background: 'transparent', color: color, fontSize: '12px', lineHeight: '16px',
          },
        }, busy ? M.busy : (on ? M.turnOff : M.turnOn)),
        !on ? h('div', { style: { color: MUTED, marginBottom: '6px' } }, M.offHint) : null,
        h('div', { style: { fontWeight: 600, margin: '6px 0 4px' } }, M.countsTitle),
        countRows,
        h('div', { style: { fontWeight: 600, margin: '8px 0 4px' } }, M.limits),
        fieldRow(M.sleepLabel, 'sleepSeconds'),
        fieldRow(M.timeoutLabel, 'timeoutSeconds'),
        fieldRow(M.totalLabel, 'totalSeconds'),
        fieldRow(M.waitLabel, 'waitMs'),
        h('div', { style: { display: 'flex', gap: '6px', marginTop: '6px' } },
          h('button', {
            type: 'button',
            onClick: function (event) { event.stopPropagation(); saveThresholds() },
            disabled: busy,
            style: Object.assign(smallButtonStyle(), { height: '24px', padding: '0 8px' }),
          }, busy ? M.busy : M.save),
          h('button', {
            type: 'button',
            onClick: function (event) { event.stopPropagation(); resetThresholds() },
            disabled: busy,
            style: Object.assign(smallButtonStyle(), { height: '24px', padding: '0 8px' }),
          }, M.defaults)),
        h('div', { style: { marginTop: '6px', color: MUTED } },
          M.version + ' ' + ((data && data.version) || M.dash)),
        note ? h('div', { style: { marginTop: '4px', color: ON_COLOR } }, note) : null)
    }

    var chip = h('button', {
      type: 'button',
      /* Класс бейджа: тема может задать им своё скругление. Лунная тема
         ровняет бейджи в те же near-straight 5px, что и чипы в композере. */
      className: 'st-badge',
      title: title,
      onClick: function () {
        if (open) { setDraft(null); setNote('') }
        setOpen(!open)
      },
      style: {
        display: 'inline-flex', alignItems: 'center', gap: '4px',
        /* Пилюля: тема рисует пилюли полным скруглением, токена для него нет. */
        padding: '2px 8px', borderRadius: '999px', cursor: 'pointer',
        border: '1px solid ' + color, background: 'transparent',
        color: color, fontSize: '11px', lineHeight: '16px', whiteSpace: 'nowrap',
      },
    }, h('span', { style: { fontSize: '11px' } }, '⛨'), h('span', null, label))

    return h('span', { style: { position: 'relative', display: 'inline-flex' } }, chip, panel)
  }

  var inject = ['slots']

  function apply(ctx) {
    ctx.slots.inject('conversation.session.header.utilities', function () {
      return ctx.slots.register(
        { name: 'conversation.session.header.utilities', id: 'stall-guard', order: 31 },
        function () { return h(Guard, null) },
      )
    })
  }

  exports.apply = apply
  exports.inject = inject
  return module.exports
} })
