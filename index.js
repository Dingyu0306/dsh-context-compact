/** dsh-context-compact Host：空闲直接 /compact，工作中排队，压缩中返回 active。
 * DSH 在 maintenance 阶段 agent.status 仍为 idle，判忙必须同时看 phase.kind。 */
import { appendFileSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
export const name = 'context-compact'
export const inject = ['webServer', 'agents', 'sessionController', 'commands']
const API_PREFIX = '/context-compact/api'
const DIAG_FILE = process.env.DSH_CONTEXT_COMPACT_DIAG
  || join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'context-compact.log')
const QUEUE_RECHECK_MS = 250
const IDLE_SETTLE_MS = 300
const WHEN_IDLE_CAP_MS = 30_000

function diag(text) {
  try {
    mkdirSync(dirname(DIAG_FILE), { recursive: true })
    appendFileSync(DIAG_FILE, `[${new Date().toISOString()}] ${String(text).slice(0, 1500)}\n`)
  } catch {}
}
const why = (error) => String(error?.message ?? error ?? 'unknown')
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function readJsonBody(req, limit = 64 * 1024) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw new Error('request body too large')
    chunks.push(chunk)
  }
  return size === 0 ? {} : JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

function sendJson(res, status, payload) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(payload))
}

export function apply(ctx) {
  diag('apply')
  const pending = new Set()
  const running = new Map()
  const queueWorkers = new Set()

  const agentOf = async (sessionId) => {
    const live = ctx.agents.get(sessionId)
    if (live !== undefined) return live
    const found = await ctx.sessionController.resolveAgent(sessionId)
    if (found === null || found === undefined) return undefined
    if (typeof found === 'object' && found.session === undefined && found.agent !== undefined) return found.agent
    if (typeof found === 'object' && found.error !== undefined && found.agent === undefined) throw found.error
    return found
  }
  const isCompacting = (agent) => {
    try { return agent?.phase?.kind === 'maintenance' } catch { return false }
  }
  const isBusy = (agent) => {
    if (isCompacting(agent)) return true
    try { if (agent.status === 'running') return true } catch {}
    try { return ctx.agents.turnBoundaryOf(agent.session)?.openTurnStartSeq !== null } catch { return false }
  }
  const hasSession = (agent) => agent !== undefined && agent !== null && agent.session !== undefined

  const startCompact = (agent, sessionId, reason) => {
    if (running.has(sessionId)) return Promise.resolve({ ok: true, queued: false, active: true })
    const task = (async () => {
      try {
        const result = await ctx.commands.execute(agent, '/compact', [], new AbortController().signal)
        if (result === undefined || result === null) {
          diag(`${reason} compact command not found for ${sessionId}`)
          return { ok: false, error: '未找到 /compact 命令' }
        }
        const text = result.result?.text ?? null
        diag(`${reason} compact done for ${sessionId} (${String(result.result?.kind ?? null)}): ${String(text).slice(0, 300)}`)
        if (result.result?.kind === 'error') return { ok: false, error: String(text ?? '压缩失败') }
        return { ok: true, queued: false, result: text }
      } catch (error) {
        diag(`${reason} compact failed for ${sessionId}: ${why(error)}`)
        return { ok: false, error: why(error) }
      }
    })()
    running.set(sessionId, task)
    const release = () => {
      if (running.get(sessionId) === task) running.delete(sessionId)
    }
    task.then(release, release)
    return task
  }

  const waitBusy = async (agent) => {
    try {
      const idle = typeof agent.whenIdle === 'function' ? agent.whenIdle() : delay(WHEN_IDLE_CAP_MS)
      await Promise.race([Promise.resolve(idle).catch(() => undefined), delay(WHEN_IDLE_CAP_MS)])
    } catch {}
    await delay(QUEUE_RECHECK_MS)
  }

  const runQueued = (sessionId, reason) => {
    if (queueWorkers.has(sessionId) || !pending.has(sessionId)) return
    queueWorkers.add(sessionId)
    void (async () => {
      try {
        while (pending.has(sessionId)) {
          const inflight = running.get(sessionId)
          if (inflight !== undefined) { await inflight; continue }
          let agent
          try { agent = await agentOf(sessionId) } catch (error) {
            diag(`${reason} queued resolveAgent failed for ${sessionId}: ${why(error)}`)
            break
          }
          if (!hasSession(agent)) { diag(`${reason} queued no agent for ${sessionId}`); break }
          if (isBusy(agent)) { await waitBusy(agent); continue }
          await delay(IDLE_SETTLE_MS)
          try { agent = await agentOf(sessionId) } catch { agent = undefined }
          if (!hasSession(agent)) break
          if (running.has(sessionId) || isBusy(agent)) continue
          pending.delete(sessionId)
          diag(`${reason} queued compact starting for ${sessionId}`)
          await startCompact(agent, sessionId, reason)
          break
        }
      } finally {
        pending.delete(sessionId)
        queueWorkers.delete(sessionId)
      }
    })()
  }

  const requestCompact = async (sessionId, reason) => {
    let agent
    try { agent = await agentOf(sessionId) } catch (error) {
      diag(`${reason} resolveAgent failed for ${sessionId}: ${why(error)}`)
      return { ok: false, error: why(error) }
    }
    if (!hasSession(agent)) {
      diag(`${reason} no agent for ${sessionId}`)
      return { ok: false, error: '找不到会话的 Agent' }
    }
    if (running.has(sessionId) || isCompacting(agent)) {
      diag(`${reason} ${running.has(sessionId) ? 'already running' : 'compaction already active'} for ${sessionId}`)
      return { ok: true, queued: false, active: true }
    }
    if (pending.has(sessionId)) { diag(`${reason} already queued for ${sessionId}`); return { ok: true, queued: true } }
    if (isBusy(agent)) {
      pending.add(sessionId)
      diag(`${reason} busy → queued ${sessionId}`)
      runQueued(sessionId, reason)
      return { ok: true, queued: true }
    }
    diag(`${reason} idle → compact ${sessionId}`)
    return startCompact(agent, sessionId, reason)
  }

  const compactionStatus = (sessionId) => {
    const queued = pending.has(sessionId)
    const ownRunning = running.has(sessionId)
    let maintenance = false
    try { maintenance = isCompacting(ctx.agents.get(sessionId)) } catch {}
    const active = queued || ownRunning || maintenance
    return { ok: true, active, queued, running: ownRunning || maintenance }
  }

  const handle = async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://dsh.internal')
    try {
      if (url.pathname === `${API_PREFIX}/status`) {
        if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: 'method not allowed' })
        const sessionId = url.searchParams.get('sessionId') ?? ''
        if (sessionId === '') return sendJson(res, 400, { ok: false, error: 'sessionId is required' })
        return sendJson(res, 200, compactionStatus(sessionId))
      }
      if (url.pathname === `${API_PREFIX}/compact`) {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' })
        let body
        try { body = await readJsonBody(req) } catch {
          return sendJson(res, 400, { ok: false, error: 'invalid JSON body' })
        }
        const sessionId = typeof body?.sessionId === 'string' ? body.sessionId : ''
        if (sessionId === '') return sendJson(res, 400, { ok: false, error: 'sessionId is required' })
        return sendJson(res, 200, await requestCompact(sessionId, 'dblclick'))
      }
      return sendJson(res, 404, { ok: false, error: 'not found' })
    } catch (error) {
      diag(`route error: ${why(error)}`)
      return sendJson(res, 500, { ok: false, error: why(error) })
    }
  }

  ctx.effect(() => {
    try {
      return ctx.webServer.register({ kind: 'prefix', path: API_PREFIX, handler: (req, res) => handle(req, res) })
    } catch (error) {
      diag(`register route failed: ${why(error)}`)
      return undefined
    }
  }, 'context-compact HTTP route')
}
