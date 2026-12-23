/**
 * dsh-context-compact —— 客户端半边。
 *
 * 输入区那个「上下文占用环 + 百分比」按钮：
 *   单击先等 500ms 确认不是双击，再重放一次原生 click 展开上下文明细面板；
 *   500ms 内第二次点击会取消待重放的单击（所以详情面板不打开），
 *   同时 POST /context-compact/api/compact {sessionId} 直接触发压缩，
 *   并让上下文环转一圈作为可见反馈。
 *   不弹确认；反馈就是环转一圈、对话里的 /compact 命令卡片和环上百分比的变化。
 *
 * Host 判忙：空闲就直接 /compact；正在工作就排队，等这一轮结束自动 /compact；
 * 已经在压缩中则忽略重复触发（不会出现失败的命令卡片）。
 *
 * 刻意不依赖任何客户端服务注入（inject 为空）：只用 window 捕获阶段的 click 委托 +
 * 懒取会话号 + 同源 fetch。
 *
 * 第三方 dsh.client bundle 格式（__ModuleLoader__ 工厂），注册 id 必须等于 loader entry 名 = 包名。
 */
window.__ModuleLoader__.load({
  id: 'dsh-context-compact',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: 'Module' })

    const COMPACT_URL = '/context-compact/api/compact'
    const DOUBLE_CLICK_MS = 500
    const SPIN_MS = 650

    function svc(ctx, name) {
      if (ctx === undefined || ctx === null) return undefined
      try {
        if (typeof ctx.get === 'function') {
          const got = ctx.get(name)
          if (got !== undefined && got !== null) return got
        }
      } catch {
        /* ignore */
      }
      try {
        return ctx[name]
      } catch {
        return undefined
      }
    }

    function isContextTrigger(el) {
      if (!el || el.tagName !== 'BUTTON') return false
      if (el.getAttribute('aria-haspopup') !== 'dialog') return false
      const label = el.getAttribute('aria-label') || ''
      if (/上下文已用|Context used|Context usage|context\s+used/i.test(label)) return true
      // 兜底：上下文环是 14x14 的 svg，里面是一底一填两圈
      const svg = typeof el.querySelector === 'function' ? el.querySelector('svg[viewBox="0 0 14 14"]') : null
      return svg !== null && svg.querySelectorAll('circle').length === 2
    }

    function currentSessionId(ctx) {
      try {
        const uiSession = svc(ctx, 'uiSession')
        const key = uiSession?.adapter?.current?.getSnapshot?.()?.key
        if (typeof key === 'string' && key !== '') return key
      } catch {
        /* ignore */
      }
      try {
        const sessions = svc(ctx, 'sessions')
        const byId = sessions?.list?.getSnapshot?.()?.byId ?? {}
        const row = Object.values(byId).find((candidate) => (candidate.retainedBy?.mainView ?? 0) > 0)
        if (row !== undefined && typeof row.id === 'string') return row.id
      } catch {
        /* ignore */
      }
      return null
    }

    function apply(ctx) {
      console.info('[context-compact] client applied')

      const triggerCompact = (button) => {
        const sessionId = currentSessionId(ctx)
        if (sessionId === null) {
          console.warn('[context-compact] 取不到当前会话 id，未触发 /compact')
          return
        }
        fetch(COMPACT_URL, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId }),
        })
          .then(async (response) => {
            let payload = null
            try {
              payload = await response.json()
            } catch {
              payload = null
            }
            if (payload !== null && payload.ok === true) {
              const state = payload.queued === true ? '已排队，空闲后自动压缩' : payload.active === true ? '已有压缩在进行，忽略本次触发' : '已触发 /compact'
              console.info('[context-compact]', state, payload.result ?? '', sessionId)
            } else {
              console.warn('[context-compact] 触发失败', payload ?? 'HTTP ' + response.status)
            }
          })
          .catch((error) => {
            console.warn('[context-compact] 请求失败', error)
          })
      }

      const iconSpins = new WeakMap()
      const spinContextIcon = (button) => {
        const icon = button.querySelector('svg[viewBox="0 0 14 14"]') || button.querySelector('svg')
        if (icon === null || icon === undefined || typeof icon.animate !== 'function') return
        try {
          icon.style.transformOrigin = 'center'
          icon.style.transformBox = 'fill-box'
          const previous = iconSpins.get(icon)
          if (previous !== undefined) previous.cancel()
          const animation = icon.animate(
            [{ transform: 'rotate(0deg)' }, { transform: 'rotate(360deg)' }],
            { duration: SPIN_MS, easing: 'cubic-bezier(0.3, 0.7, 0.3, 1)', iterations: 1 },
          )
          iconSpins.set(icon, animation)
          const done = () => {
            if (iconSpins.get(icon) === animation) iconSpins.delete(icon)
          }
          animation.finished.then(done, done)
        } catch (error) {
          console.warn('[context-compact] 图标旋转动画失败', error)
        }
      }

      // 单击先压住，等过双击窗口再重放；这样双击不会被第一次 click 提前打开详情。
      let pendingClick = null
      let replaying = false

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
        const button = target !== null && target !== undefined && typeof target.closest === 'function' ? target.closest('button') : null
        if (!isContextTrigger(button)) {
          clearPendingClick()
          return
        }
        if (replaying) return
        if (event.detail === 0) {
          // 键盘 Enter/Space 或不是我们重放的脚本 click：保持原生行为，不配对成双击。
          clearPendingClick()
          return
        }
        if (pendingClick !== null && pendingClick.button === button) {
          clearPendingClick()
          event.preventDefault()
          event.stopPropagation()
          if (typeof event.stopImmediatePropagation === 'function') event.stopImmediatePropagation()
          spinContextIcon(button)
          triggerCompact(button)
          return
        }
        if (pendingClick !== null) {
          const pending = pendingClick
          pendingClick = null
          clearTimeout(pending.timer)
          replayClick(pending.button)
        }
        event.preventDefault()
        event.stopPropagation()
        if (typeof event.stopImmediatePropagation === 'function') event.stopImmediatePropagation()
        const timer = setTimeout(() => {
          if (pendingClick !== null && pendingClick.timer === timer) {
            pendingClick = null
            replayClick(button)
          }
        }, DOUBLE_CLICK_MS)
        pendingClick = { button, timer }
      }

      ctx.effect(
        () => {
          window.addEventListener('click', onClick, true)
          return () => window.removeEventListener('click', onClick, true)
        },
        'context-compact: double-click on context meter',
      )
    }

    exports.apply = apply
    exports.inject = []
    return module.exports
  },
})
