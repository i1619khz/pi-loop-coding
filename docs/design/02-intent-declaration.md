# 设计原则 02:意图声明(intent field)——过程透明度的结构化解

> 状态:已确认方向,移植路径已验证(2026-12,讨论记录)
> 来源:用户从 oh-my-pi 最新版观察到该功能并要求研究其实现。
> 本文含 oh-my-pi 源码解剖(实证)与 pi 移植方案。

## 要解决的问题

模型"闷头干活"的反馈真空:一干就是十分钟,用户不知道 AI 在干嘛。
尤其多数模型思维链是英文,中文用户看着难受——即使 TUI 里有过程输出,
可读性也接近零。

关键洞察:**问题不是模型不输出,是输出的语言与形态不是给用户看的。**

## oh-my-pi 的实现解剖(源码实证)

位置:`packages/wire/src/index.ts`、`packages/agent/src/agent-loop.ts`、
`packages/agent/src/types.ts`、`packages/coding-agent/src/prompts/system/system-prompt.md`

### 机制五层

1. **schema 层强制**:`INTENT_FIELD = "i"` 被自动注入几乎每个工具的参数
   schema,置于 properties 第一位,require 模式下入 required 列表。
   默认 description 极简:`concise intent`。
   **不是提示词请求,是结构槽位——不填过不了 schema 校验。**

2. **分级豁免**:每个工具可声明 `intent: "require" | "optional" | "omit" | fn`。
   yield/resolve/todo 等意图不言自明的工具豁免;函数模式可从流式参数
   动态推导意图。

3. **prompt 层轻量引导**(system-prompt.md,仅一句):
   `capitalized 2–6-word present-participle intent`。
   例:`"Reading model role settings"`。
   spotlight 实验版升级为 `Brief label: detail` 格式,例:
   `"Checking retry timing: Find where http.py computes the delay and
   whether it honors Retry-After."`——标签给人看,细节给下游机器用。

4. **渲染层消费**:`i` 在执行前剥离,不进真正的工具参数;经
   `tool_execution_start` 事件的 intent 字段到 UI,作为 tool 卡片标题、
   后台 job 列表标题。用户看到的不再是 `bash` 而是
   `"Waits until the indexer on build-01 stops"`。

5. **可配置**:`PI_INTENT_DESC` / `PI_INTENT_PROMPT` 环境变量覆盖。

### 设计精妙处

- schema 槽位保证结构性必然,不依赖模型自觉;
- 短标签格式约定(2-6 词)控制了成本(每次调用仅多几个 token);
- `i` 是纯元数据,与工具执行逻辑完全隔离;
- 豁免分级避免给自描述的工具(如 todo)强加冗余。

## pi-loop-coding 的移植方案(已验证可行)

pi 扩展不能改内置工具 schema,但文档与示例(built-in-tool-renderer.ts)
确认:可用 `createReadToolDefinition()` 等工厂取得内置完整定义后
**同名重注册**——执行委托原版,渲染自动继承,schema 自由扩展。

```
对 read/bash/edit/write(/grep/find/ls):
  definition = createXToolDefinition(cwd)      // 含原 execute/schema/渲染
  parameters = Type.Object({ i: Type.String(...), ...原 schema properties })
                                             // i 放第一位,required,minLength
  execute: 剥离 i → 记录 → 委托原 execute
  renderCall: 自定义——首行突出显示 i(用户语言),其余继承
  promptSnippet/promptGuidelines: 随 definition 原样保留(覆盖不继承,需显式带)
```

注意点:

- `i` 加 `minLength`(防空串蒙混,oh-my-pi 没做,我们补上);
- 覆盖内置工具时 promptSnippet/promptGuidelines **不会自动继承**,
  必须显式从原 definition 带出(pi 文档明文警告)。

## 我们的三项改进(对 oh-my-pi 的超越点)

### 1. 母语化(核心动机)

oh-my-pi 默认引导语是英文格式。我们的 `i` description 与引导语
**按用户语言动态生成**:中文用户看到"正在读取认证中间件,确认
token 刷新逻辑"而不是 "Reading auth middleware"。
这是该功能对中文用户价值的质变点,也是用户提出本功能的原始动机。

### 2. 漂移检测的免费信号源

每次调用模型都必须声明"我以为我在干嘛"——这是**零成本的意图采样**。
与 ledger 当前 in_progress 步骤对照:声明意图与步骤无关的次数累积,
就是漂移预警信号。MVP 用启发式(关键词/文件范围重叠度),后续可接
classifier 模型(pi 支持决策模型,见 models.md)。
oh-my-pi 把这个信号只用于展示,我们把同一个信号喂给流程控制——
一次声明,两处消费。

### 3. 格式采用 spotlight 的 label: detail 结构

`标签:细节`。标签(2-6 词)渲染给用户;细节(要取什么、已知道什么)
留在事件流里,既是更精确的漂移检测输入,也是事后审计材料。
例:`读取认证中间件:确认 refresh token 过期后的重试路径`。

## 豁免清单(初拟,可调)

- 豁免:loop 自身的状态工具(status/transition 语义自明)、问答类工具
- 必填:read/bash/edit/write/grep/find/ls 及一切文件/命令操作类工具

## 开放问题

1. 语言检测:从用户输入自动判断,还是 `loop.json` 显式配置?(倾向后者为主、
   前者为辅,避免检测错造成的荒诞感)
2. `i` 质量差(敷衍、复制粘贴式)怎么办:MVP 不 enforcement,
   只在漂移检测里把低质量意图视为噪声;是否值得加格式校验(长度上限、
   禁用纯标点)待实测再定。
3. 渲染样式:标签放 tool 卡片标题行还是独立一行,需 TUI 实机调优。
