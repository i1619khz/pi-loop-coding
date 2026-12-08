# pi-loop-coding

一个 pi agent 扩展:用**固定流程约束**(而非固定动作)提升 AI 编码质量。

核心理念:机制不规定模型具体做什么,但规定某些产物必须在某些时刻
存在、显式、可见。少而硬的机制约束 > 多而软的提示词约束。

## 状态

✅ 可用阶段:goal/todo 全流程、分支模式、写入门禁、工作日志账本、commit 工具、界面渲染、说话检查均已落地。设计共识见 `docs/design/`,按编号阅读。

**机制清单**:

- loop 工具注册(16 action)、goal/todo 数据模型、分支感知状态重建;
- 写入门禁:没有 active goal 或 goal 没有步骤时,edit/write/commit 被拒绝(用户的 /loop-quick 例外);
- 意图声明:`i` 参数 schema 强制必填,模型自动以中文「动作:细节」格式填写;
- mutationSeq 证据失效:edit/write 的 tool_result(非 tool_call)递增;
- 补票检查:start_todo 之后没有实际动作,complete_todo 被拒绝;
- 开发目标由模型创建和关闭,只收机器和审查标准;验收清单可选,有东西要验时写成「动作 → 预期」;
- 需求对齐:create_goal 的 understood/notDoing 是可选字段,AI 自己判断需求是否模糊;模糊时用 ask_user_question 插件问用户,清楚就直接建;
- 验收目标由模型创建、用户逐条判定(/loop-pass · /loop-fail),全部通过后自动关闭,有打回项时保持开着;
- 验收项可取消:需求消失的项用 /loop-drop 作废,不算失败也不拦关门;
- 关门关卡:开发目标要新鲜的绿色证据,验收目标要每条都有结论;
- 周期性汇报:每 8 个动作没说话,拦一次工具调用要求先说一句进展;说了话就重置计数;/loop-gap 改间隔;
- 闸门计数:写闸和周期汇报各拦了多少次,get_status 里能看;
- 说话检查:agent_before_settle 扫到黑话就退回重说,同一处最多两次;
- 界面文字全中文:工具返回、错误信息、提示都是中文;工具描述保持英文跟 pi 一致;
- 界面:widget 宽终端两栏(左 goal 和步骤,右验收),窄终端单列;
- F5:空闲时按 F5 续上被打断的输出(隐藏消息,不污染对话);
- .loop-coding/todo/ 按日投影:开发目标和验收目标都写,验收块带判定和打回理由。

## 命令

| 命令                           | 作用                                    |
| ------------------------------ | --------------------------------------- |
| `/loop`                        | 看状态:目标、标准、步骤、验收、闸门计数 |
| `/loop-pass [编号\|范围\|all]` | 验收通过;不带参数弹勾选列表             |
| `/loop-fail [编号] <理由>`     | 验收打回,理由必填                       |
| `/loop-drop <编号\|all>`       | 取消验收项:需求消失了,不算失败          |
| `/loop-close`                  | 关闭验收目标                            |
| `/loop-quick`                  | 开关 quick 模式:小修小补不需要 goal     |
| `/loop-gap <数字>`             | 改周期性汇报间隔,默认 8                 |

## 运行

```bash
pi -e ./src/index.ts      # 在本仓库目录直接加载测试
# 或拷到 ~/.pi/agent/extensions/ 全局生效
```

## 设计文档索引

| 文档                                                                        | 主题                                                            | 状态          |
| --------------------------------------------------------------------------- | --------------------------------------------------------------- | ------------- |
| [00-core-philosophy](docs/design/00-core-philosophy.md)                     | 总纲:固定约束不固定动作;能力可信应用不稳;显式化义务;漂移四机制  | ✅ 已确认     |
| [01-todo-step-ledger](docs/design/01-todo-step-ledger.md)                   | todo 的三重身份:参照系/意图声明/执行合同                        | ✅ 已确认     |
| [02-intent-declaration](docs/design/02-intent-declaration.md)               | 工具调用强制意图参数(oh-my-pi 解剖+移植方案);母语化;漂移信号源  | ✅ 已确认方向 |
| [03-todo-persistence](docs/design/03-todo-persistence.md)                   | .loop-coding/todo/ 按日持久化:投影非权威;跨会话 episodic memory | ✅ 已确认方向 |
| [04-goal-hierarchy](docs/design/04-goal-hierarchy.md)                       | goal 层级:任务卡激活态;单活跃;关闭靠对账;孤儿 todo 禁止         | ✅ 已确认方向 |
| [05-acceptance-criteria](docs/design/05-acceptance-criteria.md)             | 验收标准:验证方式标签强制(machine/review/human);冻结与修订协议  | ✅ 已确认方向 |
| [06-harvest-map](docs/design/06-harvest-map.md)                             | 抄写边界:抄机器,写政策                                          | ✅ 已定稿     |
| [07-e2e-findings](docs/design/07-e2e-findings.md)                           | 首轮端到端实测发现                                              | ✅ 已记录     |
| [08-development-vs-acceptance](docs/design/08-development-vs-acceptance.md) | 开发目标与验收目标:两个判断,两个关门人                          | ✅ 已确认     |

## 待讨论议题(按优先级)

1. ~~验收标准格式~~:✅ 已由 05 文档解决——三层标签 machine/review/human,
   无标签不合法,冻结+修订协议防漂移。
2. ~~todo 时序~~:✅ 已由 04 文档解决——起步先立草案 goal(侦察后激活),
   todo 在 plan 获批后分解,非首步也非裸奔。
3. **步骤粒度规范**:步骤太粗则漂移检测形同虚设,太细则精力耗在打卡上。
   倾向:按"一次验证能覆盖的最大范围"切分。
4. **状态机阶段权限矩阵**:各阶段放行/拦截哪些工具操作的具体表格。
5. **独立审查的实现形态**:pi 子进程(新鲜上下文,成本一次模型调用)
   vs 主上下文自审 vs 混合;reviewer 输出协议。
6. **熔断器参数**:失败签名重复几次、打回几次升级人工;auto/strict 分级。
7. ~~人工闸门默认严格度~~:✅ 已由 08 文档解决——开发目标模型关,验收目标用户逐条关。
8. **验证命令解析链**:`.pi/loop.json` → 自动探测的顺序与降级路径;
   无测试项目的验收怎么办。
9. **意图声明的语言检测与格式 enforcement**:见 02 文档末节开放问题。

## 技术前提(已从 pi 源码核实)

- pi 上游无内置 todo 系统,宿主 todo 状态对扩展不可见 → 插件自带 ledger。
- 扩展机制:`tool_call` 可拦截/修改/阻止工具调用;`before_agent_start`
  可通过 `systemPromptOptions.sections` 增量注入动态提示(缓存友好);
  `pi.exec` 可亲自执行验证命令;`agent_before_settle` 可阻止收工;
  `session_before_compact` 可定制压缩内容;`pi.appendEntry` 持久化状态;
  子进程 `pi --mode json --no-session --tools ...` 可起隔离审查 agent。

## 界面渲染

每次工具调用,界面上第一行是暗色的意图声明(`💭 工具名 · 做什么`),下面才是原来的内容。loop 和 commit 调用显示人话:「关闭目标」「跑验证」「提交:<信息第一行>」,不再是参数倾倒。完成步骤的结果也翻译成中文,包括 `branch mode` 的提示。渲染走 pi 的 `registerToolRenderer` 解析链,不动任何工具定义。

widget 在宽终端(100 列以上)分两栏:左边 goal 和步骤,右边验收清单;窄终端退回单列。每行按显示宽度截断,中文不会撑爆。

## commit 工具

提交代码不再需要手写消息:`commit` 工具只收结构化参数(type、scope、subject、bullets),格式由工具组装,scope 必须是项目里真实存在的文件或目录名。消息作为 argv 直接传给 git,不经过 shell、不写临时文件——多行、引号、井号、中文都坏不了。可选 `files` 指定提交范围,省略则提交全部改动。纪律:工具只在显式调用时动手,绝不自动提交。
