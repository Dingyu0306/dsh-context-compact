/**
 * dsh-context-compact —— Host 半边。
 *
 * 客户端双击输入区的「上下文占用环 + 百分比」按钮，直接 POST /context-compact/api/compact {sessionId}；
 * 这里负责任务调度：
 *   - 空闲 → 直接执行 /compact（走 ctx.commands.execute(agent, '/compact', [], signal)，
 *     与手输 /compact 同一条路：记 command/run、command/done，对话里出命令卡片）；
 *   - 会话正在工作（agent.status === 'running'，或有未结束的 turn）→ 记成排队，等会话空闲后自动执行；
 *   - 已有压缩正在进行（agent.phase.kind === 'maintenance'，或本插件自己的压缩任务还在跑）→
 *     直接告诉客户端「正在压缩中」，不再重复执行。
 *
 * 注意：DSH 里压缩在 agent 的 maintenance 阶段执行，此时 agent.status 仍然是 'idle'，
 * 所以判忙必须同时看 phase.kind，否则会像上一版那样在压缩期间重复触发并得到 busy 失败卡片。
 *
 * 状态在 Host 进程内存里（刷新页面不丢；DSH 重启丢）。
 */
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
  } catch {
    /* 诊断文件写不了就算了 */
  }
}

function why(error) {
  return String(error?.message ?? error ?? 'unknown')
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function readJsonBody(req, limit = 64 * 1024) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw new Error('request body too large')
    chunks.push(chunk)
  }
  if (size === 0) return {}
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

function sendJson(res, status, payload) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(payload))
}

export function apply(ctx) {
  diag('apply')
  /** 等待空闲后自动压缩的会话。 */
  const pending = new Set()
  /** 本插件已发起、尚未结束的压缩：sessionId → Promise。 */
  const running = new Map()
  /** 正在等空闲的后台任务标记：sessionId → token。 */
  const queuedTasks = new Map()

  /** 取 Agent：live 优先，冷会话走 sessionController.resolveAgent（会恢复）；兼容 {agent} 包装。 */
  const agentOf = async (sessionId) => {
    const live = ctx.agents.get(sessionId)
    if (live !== undefined) return live
    const found = await ctx.sessionController.resolveAgent(sessionId)
    if (found === null || found === undefined) return undefined
    if (typeof found === 'object' && found.session === undefined && found.agent !== undefined) return found.agent
    if (typeof found === 'object' && found.error !== undefined && found.agent === undefined) throw found.error
    return found
  }

  const phaseOf = (agent) => {
    try {
      return agent?.phase?.kind
    } catch {
      return undefined
    }
  }

  /** 压缩维护阶段：此时 agent.status 是 'idle'，必须单独识别。 */
  const isCompacting = (agent) => phaseOf(agent) === 'maintenance'

  const isBusy = (agent) => {
    if (isCompacting(agent)) return true
    try {
      if (agent.status === 'running') return true
    } catch {
      /* ignore */
    }
    try {
      return ctx.agents.turnBoundaryOf(agent.session)?.openTurnStartSeq !== null
    } catch {
      return false
    }
  }

  /** 立即执行一次 /compact；同一会话并发时返回 active，不重复执行。 */
  const startCompact = (agent, sessionId, reason) => {
    if (running.has(sessionId)) return Promise.resolve({ ok: true, queued: false, active: true })
    const task = (async () => {
      try {
        const result = await ctx.commands.execute(agent, '/compact', [], new AbortController().signal)
        if (result === undefined || result === null) {
          diag(`${reason} compact command not found for ${sessionId}`)
          return { ok: false, error: '未找到 /compact 命令' }
        }
        const kind = result.result?.kind ?? null
        const text = result.result?.text ?? null
        diag(`${reason} compact done for ${sessionId} (${String(kind)}): ${String(text).slice(0, 300)}`)
        if (kind === 'error') return { ok: false, error: String(text ?? '压缩失败') }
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

  /** 等会话真正空闲后再压缩：先等 whenIdle，再等一小拍确认没有新 turn / 自动压缩接上。 */
  const runQueued = (sessionId, reason) => {
    if (queuedTasks.has(sessionId)) return
    if (!pending.has(sessionId)) return
    const token = {}
    queuedTasks.set(sessionId, token)
    void (async () => {
      try {
        while (pending.has(sessionId)) {
          const inflight = running.get(sessionId)
          if (inflight !== undefined) {
            await inflight
            continue
          }
          let agent
          try {
            agent = await agentOf(sessionId)
          } catch (error) {
            diag(`${reason} queued resolveAgent failed for ${sessionId}: ${why(error)}`)
            pending.delete(sessionId)
            return
          }
          if (agent === undefined || agent === null || agent.session === undefined) {
            diag(`${reason} queued no agent for ${sessionId}`)
            pending.delete(sessionId)
            return
          }
          if (isBusy(agent)) {
            try {
              const wait = typeof agent.whenIdle === 'function' ? agent.whenIdle() : delay(WHEN_IDLE_CAP_MS)
              await Promise.race([Promise.resolve(wait).catch(() => undefined), delay(WHEN_IDLE_CAP_MS)])
            } catch {
              /* whenIdle 异常时按下一轮重判 */
            }
            await delay(QUEUE_RECHECK_MS)
            continue
          }
          // 空闲了：再等一小拍，避开“上一轮刚结束、下一轮/自动压缩马上接上”的窗口。
          await delay(IDLE_SETTLE_MS)
          try {
            agent = await agentOf(sessionId)
          } catch {
            agent = undefined
          }
          if (agent === undefined || agent === null || agent.session === undefined) {
            pending.delete(sessionId)
            return
          }
          if (running.has(sessionId) || isBusy(agent)) continue
          pending.delete(sessionId)
          diag(`${reason} queued compact starting for ${sessionId}`)
          await startCompact(agent, sessionId, reason)
          return
        }
      } finally {
        if (queuedTasks.get(sessionId) === token) queuedTasks.delete(sessionId)
      }
    })()
  }

  /** 客户端入口：空闲立即压缩；工作中排队；压缩中返回 active。 */
  const requestCompact = async (sessionId, reason) => {
    let agent
    try {
      agent = await agentOf(sessionId)
    } catch (error) {
      diag(`${reason} resolveAgent failed for ${sessionId}: ${why(error)}`)
      return { ok: false, error: why(error) }
    }
    if (agent === undefined || agent === null || agent.session === undefined) {
      diag(`${reason} no agent for ${sessionId}`)
      return { ok: false, error: '找不到会话的 Agent' }
    }
    if (running.has(sessionId)) {
      diag(`${reason} already running for ${sessionId}`)
      return { ok: true, queued: false, active: true }
    }
    if (isCompacting(agent)) {
      diag(`${reason} compaction already active for ${sessionId}`)
      return { ok: true, queued: false, active: true }
    }
    if (pending.has(sessionId)) {
      diag(`${reason} already queued for ${sessionId}`)
      return { ok: true, queued: true }
    }
    if (isBusy(agent)) {
      pending.add(sessionId)
      diag(`${reason} busy → queued ${sessionId}`)
      runQueued(sessionId, reason)
      return { ok: true, queued: true }
    }
    diag(`${reason} idle → compact ${sessionId}`)
    return startCompact(agent, sessionId, reason)
  }

  /** What the client polling loop needs: queued, starting, or maintenance compaction still active. */
  const compactionStatus = (sessionId) => {
    const queued = pending.has(sessionId)
    const ownRunning = running.has(sessionId)
    let maintenance = false
    try {
      maintenance = isCompacting(ctx.agents.get(sessionId))
    } catch {
      /* no live agent: queued/running flags still answer */
    }
    return {
      ok: true,
      active: queued || ownRunning || maintenance,
      queued,
      running: ownRunning || maintenance,
    }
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
        try {
          body = await readJsonBody(req)
        } catch {
          return sendJson(res, 400, { ok: false, error: 'invalid JSON body' })
        }
        const sessionId = typeof body?.sessionId === 'string' ? body.sessionId : ''
        if (sessionId === '') return sendJson(res, 400, { ok: false, error: 'sessionId is required' })
        const result = await requestCompact(sessionId, 'dblclick')
        return sendJson(res, 200, result)
      }
      return sendJson(res, 404, { ok: false, error: 'not found' })
    } catch (error) {
      diag(`route error: ${why(error)}`)
      return sendJson(res, 500, { ok: false, error: why(error) })
    }
  }

  ctx.effect(
    () => {
      try {
        return ctx.webServer.register({ kind: 'prefix', path: API_PREFIX, handler: (req, res) => handle(req, res) })
      } catch (error) {
        diag(`register route failed: ${why(error)}`)
        return undefined
      }
    },
    'context-compact HTTP route',
  )
}
