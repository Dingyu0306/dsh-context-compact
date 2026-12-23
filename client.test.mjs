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

function makeHarness() {
  const listeners = new Map()
  const fetchCalls = []
  const animations = []
  let open = false
  let cleanup = null

  const animation = {
    finished: Promise.resolve(),
    cancel() {},
  }
  const svg = {
    style: {},
    animate(keyframes, options) {
      animations.push({ keyframes, options })
      return animation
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

  const window = {
    addEventListener(type, listener, capture) {
      if (type === 'click' && capture === true) listeners.set(type, listener)
    },
    removeEventListener(type, listener, capture) {
      if (type === 'click' && capture === true && listeners.get(type) === listener) listeners.delete(type)
    },
  }

  const ctx = {
    get(name) {
      if (name !== 'uiSession') return undefined
      return { adapter: { current: { getSnapshot: () => ({ key: 'session-test' }) } } }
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
    if (target === button && !event.stopped && event.immediateStops === 0) open = !open
    return event
  }

  const oldWindow = globalThis.window
  const oldFetch = globalThis.fetch
  globalThis.window = window
  globalThis.fetch = async (url, init) => {
    fetchCalls.push({ url, init, body: JSON.parse(init.body) })
    return {
      status: 200,
      async json() { return { ok: true, queued: false, active: false, result: '已压缩' } },
    }
  }

  const mod = definition.factory(() => ({}))
  mod.apply(ctx)

  return {
    button,
    svg,
    fetchCalls,
    animations,
    isOpen: () => open,
    dispatch,
    cleanup() {
      cleanup?.()
      globalThis.window = oldWindow
      globalThis.fetch = oldFetch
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

test('double click cancels the pending single click, compacts, and spins the ring once', async () => {
  const env = makeHarness()
  try {
    env.dispatch(env.button, 1)
    const second = env.dispatch(env.button, 2)
    assert.equal(second.prevented, true)
    assert.equal(env.isOpen(), false, 'the first click must not open the detail panel')
    await sleep(600)
    assert.equal(env.isOpen(), false, 'no delayed click may reopen the panel after the pair')
    assert.equal(env.fetchCalls.length, 1)
    assert.equal(env.fetchCalls[0].url, '/context-compact/api/compact')
    assert.deepEqual(env.fetchCalls[0].body, { sessionId: 'session-test' })
    assert.equal(env.animations.length, 1)
    assert.equal(env.animations[0].options.duration, 650)
    assert.deepEqual(env.animations[0].keyframes, [
      { transform: 'rotate(0deg)' },
      { transform: 'rotate(360deg)' },
    ])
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
