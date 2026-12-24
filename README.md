# dsh-context-compact

双击输入区的「上下文占用环 + 百分比」按钮（平时点一下会开上下文明细的那个），直接触发 `/compact`；不弹确认窗，像加速球一样顺手。

## 一些实现上的小巧思

- 单击先等 500ms 确认不是双击，再重放一次原生 click 展开上下文明细面板。500ms 内的第二次点击会取消待重放的单击，所以双击不会打开详情面板；同时 `POST /context-compact/api/compact {sessionId}` 直接触发压缩。
- 上下文环的反馈：空闲触发后持续转圈，压缩结束（前端拿到 `/compact` 结果或轮询 `status` 确认结束）才停；如果会话正忙只能排队（转不动），就抖一下（最大 28°，原 14° 的两倍）再停。此外还有对话里的 `/compact` 命令卡片和环上百分比变化。
- 转圈挂在「哪个会话还在压缩」这个状态上，不绑死点击时那个按钮节点：压缩期间切到别的会话，别处的环不转；切回仍在压缩的会话，它会找到重建后的上下文环并恢复转圈，压缩结束才停。
- 空闲时：直接执行 `/compact`（和手输 `/compact` 同一条路：`ctx.commands.execute`，会记 `command/run` / `command/done`，对话里出现命令卡片）。
- 会话正在工作时（`agent.status === 'running'`，或有未结束的 turn）：不打断当前工作，记成排队；等这一轮真正空闲后自动执行 `/compact`，届时对话里出现命令卡片。
- 已有压缩在进行时（`agent.phase.kind === 'maintenance'`，或本插件的压缩请求还没结束）：忽略重复触发，不再产生 busy 失败卡片。**注意**：DSH 在压缩的维护阶段 `agent.status` 仍然是 `'idle'`，所以判忙必须看 `agent.phase.kind`，只看 `status` 会在压缩期间重复触发并得到失败卡片。
- 客户端是纯逻辑（不依赖 React / primitives / slots / document，`inject` 为空），只用 window 捕获阶段的 `click` 事件委托 + 懒取会话号 + 同源 `fetch`。会话号先取 `uiSession.adapter.current` 的 key，兜底取 `sessions.list` 里 `retainedBy.mainView > 0` 的会话。
- 识别按钮：`button[aria-haspopup="dialog"]` 且 `aria-label` 匹配「上下文已用 / Context used / Context usage」，或兜底认 14×14 双圈 svg（不依赖 CSS 类名）。
- HTTP 接口：`POST /context-compact/api/compact {sessionId}`，返回 `{ok, queued, active, result|error}`；`GET /context-compact/api/status?sessionId=` 返回 `{ok, active, queued, running}` 供持续转圈时轮询结束。状态在 Host 进程内存里（刷新页面不丢，DSH 重启丢）。
- 改完 Host / 客户端文件都需要重载插件（`plugin_manager set_plugin include:<row>` 关→开），客户端模块还需要 **Ctrl+F5** 刷新页面。
- 诊断日志：默认写到 `$DSH_HOME/context-compact.log`（没有 `DSH_HOME` 时 `~/.dsh/context-compact.log`），可用环境变量 `DSH_CONTEXT_COMPACT_DIAG` 覆盖；浏览器 console 里搜 `[context-compact]`。

## 测试

客户端点击/转圈逻辑与 Host status 路由：`npm test`。

当前版本要求 DSH `^0.4.0-alpha.1`（0.3 用户使用 0.1.0）。

## 许可

本仓库以 **MITNC-1.0**（MIT + NO CLAUDE License）提供，全文见 [LICENSE](LICENSE)。这是一个 source-available 的自定义许可，不是 OSI 开源许可证。
