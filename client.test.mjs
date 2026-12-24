import { test } from 'node:test'
import assert from 'node:assert/strict'

const CLIENT_URL = new URL('./client.js', import.meta.url).href

let definition
let loadId = 0
const initialWindow = { __ModuleLoader__: { load(value) { definition = value } } }
globalThis.window = initialWindow
await import(`${CLIENT_URL}?test=${++loadId}`)

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitFor(check, timeout = 2500) {
  const deadline = Date.now() + timeout
  while (!check()) {
    if (Date.now() > deadline) assert.fail('timed out waiting for condition')
    await sleep(20)
  }
}

function jsonResponse(payload, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() { return payload },
  }
}

function makeHarness(fetchHandler) {
  const listeners = new Map()
  const fetchCalls = []
  const animations = []
  let open = false
  let cleanup = null
  const ui = { sessionKey: 'session-test', buttons: [] }

  function createButton() {
    const svg = {
      style: {},
      animate(keyframes, options) {
      const record = { keyframes, options, cancelled: false, target: svg }
      record.animation = {
        finished: new Promise((resolve) => { record.resolve = resolve }),
        cancel() {
          if (record.cancelled) return
          record.cancelled = true
          record.resolve()
        },
      }
      animations.push(record)
      return record.animation
    },
  }
  const button = {
    tagName: 'BUTTON',
    isConnected: true,
    getAttribute(name) {
      if (name === 'aria-haspopup') return 'dialog'
      if (name === 'aria-label') return '上下文已用 35%'
      return null
    },
    querySelector(selector) {
      if (selector === 'svg[viewBox="0 0 14 14"]') return svg
      if (selector === 'svg') return svg
      return null
    },
    closest(selector) {
      return selector === 'button' ? this : null
    },
    click() {
      dispatch(this, 0)
    },
  }
    return { button, svg }
  }
  const initialButton = createButton()
  const button = initialButton.button
  const svg = initialButton.svg
  ui.buttons = [button]

  const window = {
    addEventListener(type, listener, capture) {
      if (type === 'click' && capture === true) listeners.set(type, listener)
    },
    removeEventListener(type, listener, capture) {
      if (type === 'click' && capture === true && listeners.get(type) === listener) listeners.delete(type)
    },
  }
  const documentStub = {
    querySelectorAll() {
      return ui.buttons.filter((candidate) => candidate.isConnected !== false)
    },
  }

  const ctx = {
    get(name) {
      if (name !== 'uiSession') return undefined
      return { adapter: { current: { getSnapshot: () => ({ key: ui.sessionKey }) } } }
    },
    effect(fn) {
      cleanup = fn()
      return cleanup
    },
  }

  function makeEvent(detail) {
    return {
      target: button,
      detail,
      prevented: false,
      stopped: false,
      immediateStops: 0,
      preventDefault() { this.prevented = true },
      stopPropagation() { this.stopped = true },
      stopImmediatePropagation() { this.immediateStops += 1 },
    }
  }

  // A React onClick on the button toggles the context breakdown panel.
  function dispatch(target, detail) {
    const event = makeEvent(detail)
    event.target = target
    const handler = listeners.get('click')
    if (handler !== undefined) handler(event)
    if (ui.buttons.includes(target) && !event.stopped && event.immediateStops === 0) open = !open
    return event
  }

  const oldWindow = globalThis.window
  const oldFetch = globalThis.fetch
  const oldDocument = globalThis.document
  globalThis.window = window
  globalThis.document = documentStub
  globalThis.fetch = async (url, init = {}) => {
    fetchCalls.push({ url, init, body: init.body ? JSON.parse(init.body) : null })
    if (fetchHandler !== undefined) return fetchHandler(url, init)
    return jsonResponse({ ok: true, queued: false, active: false, result: '已压缩' })
  }

  const mod = definition.factory(() => ({}))
  mod.apply(ctx)

  function switchSession(key) {
    for (const old of ui.buttons) old.isConnected = false
    ui.sessionKey = key
    const fresh = createButton()
    ui.buttons = [fresh.button]
    return fresh.button
  }

  return {
    button,
    svg,
    fetchCalls,
    animations,
    isOpen: () => open,
    dispatch,
    switchSession,
    cleanup() {
      cleanup?.()
      globalThis.window = oldWindow
      globalThis.fetch = oldFetch
      globalThis.document = oldDocument
    },
  }
}

test('single click opens the detail panel after the double-click window, without compacting', async () => {
  const env = makeHarness()
  try {
    const first = env.dispatch(env.button, 1)
    assert.equal(first.prevented, true)
    assert.equal(env.isOpen(), false)
    await sleep(200)
    assert.equal(env.isOpen(), false)
    await sleep(350)
    assert.equal(env.isOpen(), true)
    assert.equal(env.fetchCalls.length, 0)
    assert.equal(env.animations.length, 0)
  } finally {
    env.cleanup()
  }
})

test('double click spins continuously while compaction is in flight and stops when it resolves', async () => {
  let finishPost
  const postGate = new Promise((resolve) => { finishPost = resolve })
  const env = makeHarness(async (url, init) => {
    if (url === '/context-compact/api/compact' && init.method === 'POST') {
      await postGate
      return jsonResponse({ ok: true, queued: false, active: false, result: '已压缩' })
    }
    throw new Error(`unexpected fetch ${url}`)
  })
  try {
    env.dispatch(env.button, 1)
    const second = env.dispatch(env.button, 2)
    assert.equal(second.prevented, true)
    await sleep(800)
    assert.equal(env.isOpen(), false, 'no delayed single click may open the detail panel after the pair')
    assert.equal(env.fetchCalls.length, 1)
    assert.equal(env.fetchCalls[0].url, '/context-compact/api/compact')
    assert.deepEqual(env.fetchCalls[0].body, { sessionId: 'session-test' })
    assert.equal(env.animations.length, 1)
    assert.equal(env.animations[0].options.iterations, Infinity)
    assert.equal(env.animations[0].options.duration, 650)
    assert.equal(env.animations[0].cancelled, false, 'spinner is still running while compaction waits')

    finishPost()
    await sleep(30)
    assert.equal(env.animations[0].cancelled, true, 'spinner stops when the compaction result arrives')
  } finally {
    env.cleanup()
  }
})

test('an already-compacting session keeps spinning while status is active, then stops', async () => {
  let statusCalls = 0
  const env = makeHarness(async (url, init) => {
    if (url === '/context-compact/api/compact' && init.method === 'POST') {
      return jsonResponse({ ok: true, queued: false, active: true })
    }
    if (url.startsWith('/context-compact/api/status?sessionId=session-test')) {
      statusCalls += 1
      return jsonResponse({ ok: true, active: statusCalls < 2, queued: false, running: statusCalls < 2 })
    }
    throw new Error(`unexpected fetch ${url}`)
  })
  try {
    env.dispatch(env.button, 1)
    env.dispatch(env.button, 2)
    await sleep(60)
    assert.equal(env.animations[0].cancelled, false, 'still spinning while the status says active')
    await waitFor(() => statusCalls >= 1)
    assert.equal(env.animations[0].cancelled, false, 'still spinning after a status check says active')
    await waitFor(() => env.animations[0].cancelled === true)
    assert.ok(statusCalls >= 2)
    assert.equal(env.animations[0].cancelled, true, 'stops once status reports inactive')
  } finally {
    env.cleanup()
  }
})

test('switching away and back mid-compaction resumes the spin on the recreated context ring', async () => {
  let finishPost
  const postGate = new Promise((resolve) => { finishPost = resolve })
  const env = makeHarness(async (url, init) => {
    if (url === '/context-compact/api/compact' && init.method === 'POST') {
      await postGate
      return jsonResponse({ ok: true, queued: false, active: false, result: '已压缩' })
    }
    throw new Error(`unexpected fetch ${url}`)
  })
  try {
    env.dispatch(env.button, 1)
    env.dispatch(env.button, 2)
    await sleep(30)
    assert.equal(env.animations.length, 1)
    assert.equal(env.animations[0].target, env.svg)
    assert.equal(env.animations[0].cancelled, false)

    // 会话切换会重建上下文环：旧按钮离场，另一个会话拿到自己的新按钮。
    const other = env.switchSession('session-other')
    const otherSvg = other.querySelector('svg')
    await sleep(450)
    assert.equal(env.animations[0].cancelled, true, 'the old session button stops spinning')
    assert.equal(env.animations.filter((record) => record.target === otherSvg).length, 0, 'another session must not spin')

    // 切回仍在压缩的原会话：DOM 节点是新的，压缩状态还在，应恢复转圈。
    const back = env.switchSession('session-test')
    const backSvg = back.querySelector('svg')
    await waitFor(() => env.animations.some((record) => record.target === backSvg))
    const resumed = env.animations.find((record) => record.target === backSvg)
    assert.equal(resumed.options.iterations, Infinity)
    assert.equal(resumed.options.duration, 650)
    assert.equal(resumed.cancelled, false)

    finishPost()
    await waitFor(() => resumed.cancelled === true)
    assert.equal(resumed.cancelled, true, 'the resumed spinner stops when compaction ends')
  } finally {
    env.cleanup()
  }
})

test('busy means queued: the ring only twitches briefly and does not poll', async () => {
  const env = makeHarness(async (url, init) => {
    if (url === '/context-compact/api/compact' && init.method === 'POST') {
      return jsonResponse({ ok: true, queued: true })
    }
    throw new Error(`unexpected fetch ${url}`)
  })
  try {
    env.dispatch(env.button, 1)
    env.dispatch(env.button, 2)
    await sleep(40)
    assert.equal(env.fetchCalls.length, 1, 'queued mode must not query status or re-compact')
    assert.equal(env.animations.length, 2, 'continuous spin is replaced by a short stuck tick')
    assert.equal(env.animations[0].cancelled, true)
    assert.equal(env.animations[1].options.iterations, 1)
    assert.equal(env.animations[1].options.duration, 420)
    assert.notEqual(env.animations[1].keyframes[1].transform, 'rotate(360deg)')
    assert.equal(env.animations[1].keyframes[1].transform, 'rotate(28deg)', 'stuck tick amplitude is doubled from 14deg')
    assert.equal(env.animations[1].keyframes[2].transform, 'rotate(4deg)')
  } finally {
    env.cleanup()
  }
})

test('keyboard click still opens immediately and a click elsewhere cancels a waiting single click', async () => {
  const env = makeHarness()
  try {
    const key = env.dispatch(env.button, 0)
    assert.equal(key.prevented, false)
    assert.equal(env.isOpen(), true)
    assert.equal(env.fetchCalls.length, 0)

    // Close it again with another keyboard click, then queue a mouse click elsewhere.
    env.dispatch(env.button, 0)
    assert.equal(env.isOpen(), false)
    env.dispatch(env.button, 1)
    env.dispatch({ closest() { return null } }, 1)
    await sleep(600)
    assert.equal(env.isOpen(), false)
    assert.equal(env.fetchCalls.length, 0)
  } finally {
    env.cleanup()
  }
})
