import { test } from 'node:test'
import assert from 'node:assert/strict'
import { apply } from './index.js'

function makeHarness() {
  let handler = null
  const agent = { status: 'idle', phase: { kind: 'normal' }, session: { id: 'session-test' } }
  const ctx = {
    effect(fn) { return fn() },
    webServer: {
      register(route) {
        handler = route.handler
        return () => {}
      },
    },
    agents: {
      get(id) { return id === 'session-test' ? agent : undefined },
      turnBoundaryOf() { return { openTurnStartSeq: null } },
    },
    sessionController: { async resolveAgent() { return { agent } } },
    commands: { async execute() { return { result: { kind: 'success', text: 'ok' } } } },
  }
  apply(ctx)
  return { agent, handler }
}

function request(handler, path, method = 'GET') {
  let response
  const res = {
    writeHead(status) { response = { status } },
    end(body) { response.body = JSON.parse(body); response.text = body },
  }
  return Promise.resolve(handler({ url: path, method }, res)).then(() => response)
}

test('status endpoint reports live maintenance state and defaults to inactive', async () => {
  const env = makeHarness()
  const idle = await request(env.handler, '/context-compact/api/status?sessionId=session-test')
  assert.equal(idle.status, 200)
  assert.deepEqual(idle.body, { ok: true, active: false, queued: false, running: false })

  env.agent.phase = { kind: 'maintenance' }
  const active = await request(env.handler, '/context-compact/api/status?sessionId=session-test')
  assert.deepEqual(active.body, { ok: true, active: true, queued: false, running: true })
})

test('status endpoint validates method and sessionId', async () => {
  const env = makeHarness()
  const noSession = await request(env.handler, '/context-compact/api/status')
  assert.equal(noSession.status, 400)
  const wrongMethod = await request(env.handler, '/context-compact/api/status?sessionId=session-test', 'POST')
  assert.equal(wrongMethod.status, 405)
})
