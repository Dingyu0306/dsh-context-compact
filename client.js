/** dsh-context-compact 客户端 */
window.__ModuleLoader__.load({
  id: 'dsh-context-compact',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const COMPACT_URL = '/context-compact/api/compact'
    const STATUS_URL = '/context-compact/api/status'
    const DOUBLE_CLICK_MS = 500
    const SPIN_MS = 650
    const SPIN_POLL_MS = 400
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

    function svc(ctx, name) {
      try {
        const got = typeof ctx?.get === 'function' ? ctx.get(name) : undefined
        if (got !== undefined && got !== null) return got
      } catch {}
      try {
        return ctx?.[name]
      } catch {
        return undefined
      }
    }

    function isContextTrigger(el) {
      if (el?.tagName !== 'BUTTON' || el.getAttribute('aria-haspopup') !== 'dialog') return false
      if (/上下文已用|Context used|Context usage|context\s+used/i.test(el.getAttribute('aria-label') || '')) return true
      const svg = typeof el.querySelector === 'function' ? el.querySelector('svg[viewBox="0 0 14 14"]') : null
      return svg?.querySelectorAll('circle').length === 2
    }

    function currentSessionId(ctx) {
      try {
        const key = svc(ctx, 'uiSession')?.adapter?.current?.getSnapshot?.()?.key
        if (typeof key === 'string' && key !== '') return key
      } catch {}
      try {
        const byId = svc(ctx, 'sessions')?.list?.getSnapshot?.()?.byId ?? {}
        const row = Object.values(byId).find((candidate) => (candidate.retainedBy?.mainView ?? 0) > 0)
        if (typeof row?.id === 'string') return row.id
      } catch {}
      return null
    }

    function apply(ctx) {
      console.info('[context-compact] client applied')

      const isCompactionStillActive = async (sessionId) => {
        try {
          const response = await fetch(`${STATUS_URL}?sessionId=${encodeURIComponent(sessionId)}`, { cache: 'no-store' })
          if (!response.ok) return false
          const payload = await response.json()
          return payload?.ok === true && payload.active === true
        } catch (error) {
          console.warn('[context-compact] 状态查询失败', error)
          return false
        }
      }

      const iconSpins = new WeakMap()
      const animateIcon = (button, keyframes, options) => {
        const icon = button.querySelector('svg[viewBox="0 0 14 14"]') || button.querySelector('svg')
        if (typeof icon?.animate !== 'function') return null
        try {
          Object.assign(icon.style, { transformOrigin: 'center', transformBox: 'fill-box' })
          iconSpins.get(icon)?.cancel()
          const animation = icon.animate(keyframes, options)
          iconSpins.set(icon, animation)
          const done = () => iconSpins.get(icon) === animation && iconSpins.delete(icon)
          animation.finished.then(done, done)
          return animation
        } catch (error) {
          console.warn('[context-compact] 图标旋转动画失败', error)
          return null
        }
      }

      const startSpin = (button) => animateIcon(button, [
        { transform: 'rotate(0deg)' }, { transform: 'rotate(360deg)' },
      ], { duration: SPIN_MS, easing: 'linear', iterations: Infinity })
      const stopSpin = (spin) => spin?.cancel()
      const stuckTick = (button) => animateIcon(button, [
        { transform: 'rotate(0deg)' }, { transform: 'rotate(14deg)' },
        { transform: 'rotate(2deg)' }, { transform: 'rotate(0deg)' },
      ], { duration: 420, easing: 'ease-out', iterations: 1 })

      const activeTriggers = new WeakSet()
      const triggerCompact = async (button) => {
        if (activeTriggers.has(button)) return
        const sessionId = currentSessionId(ctx)
        if (sessionId === null) {
          console.warn('[context-compact] 取不到当前会话 id，未触发 /compact')
          return
        }
        activeTriggers.add(button)
        let spin = startSpin(button)
        try {
          const response = await fetch(COMPACT_URL, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId }),
          })
          const payload = await response.json().catch(() => null)
          if (payload?.ok === true) {
            const state = payload.queued === true ? '已排队，空闲后自动压缩' : payload.active === true ? '已有压缩在进行，忽略本次触发' : '已触发 /compact'
            console.info('[context-compact]', state, payload.result ?? '', sessionId)
            if (payload.queued === true) {
              stopSpin(spin)
              spin = null
              stuckTick(button)
              return
            }
            if (payload.active === true) {
              while (await isCompactionStillActive(sessionId)) await wait(SPIN_POLL_MS)
            }
          } else {
            console.warn('[context-compact] 触发失败', payload ?? 'HTTP ' + response.status)
          }
        } catch (error) {
          console.warn('[context-compact] 请求失败', error)
        } finally {
          stopSpin(spin)
          activeTriggers.delete(button)
        }
      }

      let pendingClick = null
      let replaying = false

      const swallow = (event) => {
        event.preventDefault()
        event.stopPropagation()
        if (typeof event.stopImmediatePropagation === 'function') event.stopImmediatePropagation()
      }
      const replayClick = (button) => {
        if (button?.isConnected === false) return
        replaying = true
        try {
          button.click()
        } finally {
          replaying = false
        }
      }
      const clearPendingClick = () => {
        if (pendingClick === null) return
        clearTimeout(pendingClick.timer)
        pendingClick = null
      }

      const onClick = (event) => {
        const target = event.target
        const button = target !== null && target !== undefined && typeof target.closest === 'function'
          ? target.closest('button')
          : null
        if (!isContextTrigger(button)) {
          clearPendingClick()
          return
        }
        if (replaying) return
        if (event.detail === 0) {
          clearPendingClick()
          return
        }
        if (pendingClick !== null && pendingClick.button === button) {
          clearPendingClick()
          swallow(event)
          triggerCompact(button)
          return
        }
        if (pendingClick !== null) {
          const pending = pendingClick
          pendingClick = null
          clearTimeout(pending.timer)
          replayClick(pending.button)
        }
        swallow(event)
        const timer = setTimeout(() => {
          if (pendingClick !== null && pendingClick.timer === timer) {
            pendingClick = null
            replayClick(button)
          }
        }, DOUBLE_CLICK_MS)
        pendingClick = { button, timer }
      }

      ctx.effect(() => {
        window.addEventListener('click', onClick, true)
        return () => window.removeEventListener('click', onClick, true)
      }, 'context-compact: double-click on context meter')
    }

    exports.apply = apply
    exports.inject = []
    return module.exports
  },
})
