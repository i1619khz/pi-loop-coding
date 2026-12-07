# 设计文档 06:抄写边界(harvest map)

> 状态:已定稿(2026-12)
> 原则:**抄机器,写政策。** 机器=渲染/持久化/生命周期等工程苦力;
> 政策=什么算完成、什么证据有效、什么算漂移——产品本身,全原创。
> 纪律:抄写文件头部标注来源+许可证+日期;上游修 bug 时可 diff 追溯。
> 许可证核验:pi 官方示例 MIT;rpiv-todo MIT;plannotator MIT/Apache(不抄)。

## 一、plan-mode 官方示例(MIT)→ 骨架底盘,整盘改造

来源:`D:/github/pi/packages/coding-agent/examples/extensions/plan-mode/`(404 行)

**抄(机器层)**:

1. **`pi.setActiveTools`/`pi.getActiveTools` 动态工具集切换**——比
   tool_call 拦截更干净的阶段门禁机制:阶段外工具直接从模型视野消失,
   连诱惑都不存在。保存 `toolsBeforeXxx` 快照再恢复的模式直接可用。
   (我们的设计:双保险——setActiveTools 为主,tool_call 拦截兜底,
   防止用户手动 `/tools` 改配置或 MCP 写工具绕过。)
2. **`pi.appendEntry("type", data)` 持久化** + 启动/分支切换时重建
   的标准三件套(session_start/session_tree/branch 重建函数)。
3. **before_agent_start 注入隐藏上下文**:`customType` + `display: false`
   标记注入消息——用户界面不刷屏,模型看得到。
4. **`context` 事件过滤陈旧注入**:阶段结束后把上一阶段的注入文本从
   上下文里滤掉,防止过期指令继续误导(比 omp 的补丁堆高一个维度:
   它只会加,plan-mode 会撤)。

**不抄(政策层,全是反面教材)**:

- `[DONE:n]` 自我申报完成制——零验证,正是我们立项要消灭的病;
- 无 goal 概念、无验收标准、无证据链;
- bash 白名单正则式判定过粗(我们的验证命令要亲自执行,不是放行)。

## 二、rpiv-todo(MIT)→ 持久化与渲染参考

来源:`D:/github/rpiv-mono/packages/rpiv-todo/`

**抄(机器层)**:

1. **双源回放 `replayFromBranch`(state/replay.ts,83 行,近乎原样)**:
   自定义 entry 优先、toolResult details 兜底;type-guard 校验快照,
   坏快照整个跳过保历史;拷贝重建防别名。这是分支感知状态重建的
   工业级写法,直接适配我们的 loop-state。
2. **为每次状态变更写 custom entry**(不止 toolResult)——通过
   `ctx.executeTool` 等旁路调用也不丢状态。
3. `view/format.ts` 的终端宽度截断/主题着色工具函数(适配后用)。

**不抄**:

- overlay 生命周期管理(STALE_OVERLAY、PREWARM、懒加载防御)——
  它为了一个永远在线的悬浮窗付出的复杂度,我们用 `ctx.ui.setWidget`
  可以达到八成效果、两成复杂度;MVP 用 widget,不够再升级;
- i18n 桥接(动态加载、命名空间)——我们直接按用户语言生成文本;
- 它的状态语义(扁平任务、无 goal、无验证关联)——政策层,全原创。

## 三、todo.ts 官方示例(MIT)

304 行教学代码,价值已被前两者覆盖;仅参考其 `/todos` 命令的
组件写法,不抄代码。

## 四、built-in-tool-renderer.ts 官方示例(MIT)

意图声明包装的解剖对象:`createXToolDefinition()` 工厂取内置定义后
同名重注册的模式。抄其结构,加上我们的 schema 扩展(i 字段)。
政策(引导语、母语化)原创。

## 五、明确不抄清单(负面清单守护)

| 对象                       | 原因                                                         |
| -------------------------- | ------------------------------------------------------------ |
| plannotator(80MB zip)      | 整盘搬入即成下一个 omp;仅作外部集成候选,MVP 用 ctx.ui.select |
| pi-lens / pi-simplify      | 用户自装,边界划清                                            |
| GSD                        | 提示词驱动路线,与我们哲学相反,仅作对照组                     |
| rpiv-todo overlay 生命周期 | 复杂度远超收益,widget 替代                                   |

## 六、预估

抄写可覆盖:状态持久化重建、工具集切换、上下文注入/撤回、渲染工具
函数、widget 进度展示——约占骨架工作量 30-40%。
纯原创:loop 状态机、证据链(verify 执行/mutationSeq/settle 关卡)、
验收标准标签体系、goal 生命周期、漂移四机制、意图声明政策层。
