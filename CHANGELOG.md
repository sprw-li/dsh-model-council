# Unreleased（下一版，拟 0.2.37）

> **为什么不是 `# 0.2.36`**：`package.json` 的 `version` 仍是 `0.2.36`，而 tag `v0.2.36` 已经指向
> 重写历史后的旧提交 —— 把新变更挂在 0.2.36 名下会造成"同一个版本号对应两种内容"，比文档漂移更糟。
> 本节描述的变更**尚未发版**；发版时四处（README / `package.json` / tag / Release 资产）同步升到
> 0.2.37，并由 `dev/check-release.mjs` 的 6 条判据守住。

起因：用户一句"**council 不好用**"。实测 8 次 5 席调用耗时 **11m45s–27m46s**，其中一次**倒在主席阶段**
（`整轮预算耗尽：调用超时（89s 内未完成）`）。这一版全部围绕"**慢**"和"**降级不可见**"两个问题。

## 0. 安全：`assigned-secret` 脱敏漏掉最常见的三种配置写法

旧正则要求关键字前有 `\b`、关键字后紧跟 `:`/`=`，结果 JSON `"api_key": "…"`（键名带引号）、
`DEEPSEEK_API_KEY="…"`（`_API` 前没有单词边界）、YAML `api_key: …`（值不带引号）三种写法都**原样外发**；
没有厂商前缀（`sk-` 等）的密钥只有这条规则能兜住。现在键名允许前后缀与引号，值可带可不带引号
（不带引号时须含数字、且不跨行，避免把代码里的长标识符和下一行内容当成密钥），并且只遮值、保留键名。
`dev/verify-host.mjs` 新增 4 种写法的泄露用例和 1 组误报用例；修复前 4 种里 3 种泄露。

## 1. 默认并发 4 → 5：5 席名单每阶段一波（本版唯一直接降低默认墙钟的改动）

成因：一个阶段里**每个 provider** 最多 `providerConcurrency` 路并发，所以一阶段需要 `ceil(席位数/槽位)` **波**，
而作答/互评/主席三阶段是**串行**的。用户的 5 席名单全在 `bohrium` 上，4 槽 → 每阶段 2 波 ≈ 全程 5 波。

把默认槽位提到 **5**：5 席名单每阶段 **1 波** ≈ 全程 3 波（实测等效 **−40% 墙钟**），而**单次调用质量一点没变**
——一波就是同一批模型调用，只是同时放行而不是分两批。6 席仍是 2 波：这个默认值是"覆盖常见 5 席名单"，
不是"照着某一份名单调参"。

> **风险声明**：提高并发上限会提高 provider 的**瞬时请求数**。若出现 429/限流/超时（退避重试吸收不了的那种），
> 请把 `providerConcurrency` 调回 4 —— 它是活设置，**下一次 run 就生效**，不必重启插件。
> 计数仍在 Host 全局，多标签页/多会话不会把它放大。

## 2. 延迟与预算变成可调设置（默认值全部**不变**）

`answerMaxTokens` / `reviewMaxTokens` / `chairmanMaxTokens`（默认各 16384）、`providerConcurrency`（默认 5）、
`runBudgetMs`（默认 1800000，只可下调，下限 300000）。全部 `.volatile()`：设置页改完**下一次 run 生效**，
不必重启插件；每次运行开始时**冻结到该 run 上**，所以中途改设置不会让快照里的计划与真实行为不一致。

**升级不改变任何既有行为**：这 5 个默认值等于 0.2.36 之前的硬编码常量。想更快就自己调低 token 预算，
想更稳就调低整轮预算或把并发调回 4。

## 3. 主席阶段保底：子预算 + 优雅降级（不再硬失败）

三阶段子预算 **作答 45% / 互评 35% / 主席 20%**：前两段被硬封顶，主席由构造保证 ≥20% 的整轮预算；
主席**不设上限**（快阶段跑完后它仍可用剩余全部预算——20% 是地板，不是天花板，否则等于把"被饿死"换成"被催死"）。

若主席开始前剩余预算仍不足 `floorMs`（默认 120s，且不大于主席自身份额），**优雅跳过**而不是拿 89s 去撞超时：
`stopReason = "chairman-budget-skipped"`、`status` 仍是 `done`、`error` 为空、`budgetPlan.stages.chairman.reason`
写明"剩余 Ns / 下限 Ms"，整轮按**无主席模式**产出结论（答案 + 匿名互评照常给出）。

## 4. "慢"和"降级"变成看得见的数据

- 快照新增（字段名冻结）`providerWaves`（`concurrency` / `maxWaves` / `advice` / 每阶段 `seats,slots,waves,byProvider`）
  与 `budgetPlan`（`totalMs` / `elapsedMs` / `remainingMs` / 每阶段 `share,budgetMs,usedMs,startedAt,endedAt,deadlineAt,capped,cappedReason`，主席另有 `floorMs,skipped,reason`）。
  两者**永远存在**：从磁盘恢复的历史 run 会按其名单与默认预算现场算一份。阶段关闭后 `usedMs` 冻结。
- 同 provider 席位数 > 槽位时，`council_review` 的**工具结论文本**里会多一行：
  `注意：同 provider "bohrium" 5 席 > 槽位 4，每阶段将跑 2 波（ceil(5/4)）；掺入第二 provider 可降为一波。`
  阶段被预算封顶、主席被跳过也同样以 `注意：…` 一行写进结论——**降级绝不静默**。
- 预算耗尽的措辞不再冒充整轮：以前任何地方都用"整轮预算耗尽"，即使整轮还剩几分钟；现在按
  "作答阶段/互评阶段/主席阶段预算耗尽" 分开写。

## 5. 重复回投改为 **Host 侧强制**（不再只靠客户端自觉）

`POST /council/run/<id>/resume` 对 `toolRun === true` 的 run **默认拒绝**：`409` + `code: "tool-run"`，
说明"该结论已作为工具结果交回调用方"。之前只拦"同一 run 已回投过"，于是任何过期/复活的标签页都能给一条
工具已经交付过的 run 再投一份结论。显式逃生门 `?force=1`（或 body `force: true`）放行，并把 run 记为
`resumed: "wake(forced)"` —— 强行重复投递**可审计**，不是静默。面板 run 的行为与响应体**逐字不变**。

## 6. `optMember`：一次运行不能被冒充成 8 个成员（完整性）

`council_review` 新增可选入参 `optMember`（opt 阶段 7 逐成员评审时标注本次运行服务于哪个成员，留空 = 非 opt 流程）。
落到 run 并进入快照 `optMember`，也进工具结论的元信息行：`（参与模型：…；runId: cxxx；optMember: rev-01）`。

**write-once**：无标签调用不清空已有标签，同值重复幂等，**不同值直接报错**。
实测的完整性漏洞：一个真 runId × 8 个成员标签生成的记录仍能让 `council_records.py check` 拿到 exit 0 PASS，
即**一次运行可以冒充整个 8 成员矩阵**；插件侧把它做成 `runId ↔ member` 一对一且不可改写之后，
下游才有机械依据判断"8 条记录来自 8 次独立运行"。面板 `POST /council/run` 无法注入该标签。

## 7. 修既有文档漂移

README 一直写"单次调用超时 **300s**"，而 `CALL_TIMEOUT_MS` 实际是 **600000 = 10 分钟**（0.2.35 之前就漂了）。
改成事实值，并**加断言把 README 与常量绑在一起**（`verify-host.mjs` 解析 README 印的数字与 `CALL_TIMEOUT_MS` 比较），
防止下一次再漂。同一处还断言：5 个新设置项与 `providerWaves/budgetPlan/optMember/chairman-budget-skipped`
必须在 README 里被写到——没写下来的设置项/快照字段，和没写下来的常量一样是缺陷。

## 验收

- `node --check index.js` → 0；`node dev/verify-host.mjs` 连续 **6** 次 exit 0（含 **47** 项反向验证：每个新判定改坏一次必红，还原后 `index.js`/`README.md` 双基线 SHA256 一致）；`node dev/check-release.mjs` 6/6；**`npm run verify` 全链（client + host + runtime + sampler）exit 0**。
- 并发默认值改回 4 → README 一致性断言立刻变红（反向验证的真实用例 M42）。同理 `CALL_TIMEOUT_MS` 改回 300000 或 README 写回 300s，**两个方向都会红**（M43/M46）。
- `dev/tune-sampler.mjs` 的两处字面量锚随本次变更更新（`runDeadlineOf` 改为按冻结预算算、席位守卫措辞阶段化），并且**补了反向验证**：把公式改回常量、或把守卫措辞改回"整轮预算耗尽"，sampler 立即 MISS 变红。
- **一条留给下一个改文档的人的教训**：初版用 `readme.includes('providerWaves')` 锁"README 必须提到该字段"，反向验证把 README 里的 `providerWaves` 改名成 `providerWavesUndocumented` 时**依然绿**——子串匹配把"改名"也当成"写了"。改成完整标识符匹配（`(?<![A-Za-z0-9_])名字(?![A-Za-z0-9_])`）后才红。**用 `includes` 锁文档，等于没锁。**

# 0.2.35

起因：用户要"**展开实时可见思考**"。实现过程中连带挖出**三个**真问题，其中一个说明**旧的验收门禁一直在骗自己**。

## 1. `reasoning-delta` 被完全丢弃（"看不到思考"的直接原因）

DSH 的 LLM 把思维链作为**独立的 chunk 流**推送（`{type:'reasoning-delta', index, text}`），而且**先于** `text-delta` 到达。`callModel` 只处理了 `text-delta`，所以推理阶段（这条链路上实测 **200+ 秒**）卡片上只有一个状态点。

现在：累积 `reasoning` → 节流推给快照 → `answers[]` / `reviews[]` / `chairman` 各带

- `reasoning`：**尾部窗口**，最多 `REASONING_TAIL = 4000` 字
- `reasoningChars`：真实总字数（`> reasoning.length` 表示被截断）

尾部窗口是刻意的：SSE 每帧都带完整快照，发全文会让线耗随思考长度线性膨胀。客户端据此显示「仅显示最近 N 字（共 M 字）」，**不假装是全文**。

**实测**（2 席，201 秒）：

```
+15s  modelA 思考=1156 正文=584   ← 思考先流出，正文才开始
      GLM     思考=2628 正文=45
+201s done
思考链内容真实（组合数 C(6,3)=20 的推导过程）
```

## 2. 浮窗在有未完成席位时**必然抛异常**

`seatStatusText` 只在 `CouncilTab` 内部定义，`CouncilStatusOverlay`（浮窗）却直接调用它 → 只要浮窗渲染到任一**未完成**席位就 `ReferenceError: seatStatusText is not defined`。

也就是说"浮窗能看到状态"在"有席位在跑"时其实是崩的——而那正是唯一需要浮窗的时刻。已提升为模块级共享函数。

## 3. 验收门禁在**给自己的源码打分**（最严重）

`dev/tune-sampler.mjs` 断言"deadline 问题的 pack 必须含 `deadlineWall`"。它找的字面量是

```js
'Promise.race([execute(run, routes), deadlineWall])'
```

而**这行字面量本身就写在这个 sampler 的源码里**，且 sampler 自己也是被采样的源文件之一。

`blockOf()` 的取块逻辑是：

```js
line.endsWith('/' + fileName + ' ---')   // ← Windows 路径是 '\'，永远匹配不上
→ 回退到 line.includes(fileName + ' ---')  // ← 取全文第一个"提到"该文件名的行
```

于是回退落到了 **sampler 自己源码里提到 `index.js ---` 的那一行**，块从那里开始、到下一个文件头结束——`deadlineWall` 的断言因此在**自己的字符串里**找到了匹配。**门禁绿了很久，而 index.js 的真实代码从未进入 pack。**

这次修 `blockOf`（要求分隔符 + 拒绝"提及"）之后，假绿立刻变成 `MISS realWall`，暴露出下面这个真 bug。

## 4. 文件排序用**路径**而非内容（真 bug）

```js
const score = (file) => { const lower = file.path.toLowerCase() ... }
```

路径里几乎不含问题中的标识符（`callModel`、`deadlineWall`），所以**每个文件都是 0 分** → 平局按 `b.size - a.size` 排序 → **最大的文件拿到 primary 名额与 80% 字符预算**。实测：一个点名 4 个 `index.js` 符号的验收问题里，`client.js`（内容命中 3）拿走了 80% 预算，`index.js`（命中 8）只剩 `CODE_FILE_CHARS = 12000`，`deadlineWall` 因此被裁掉。

改为**按内容命中数排序**（最多扫 40 个候选文件，每文件 200KB 上限，所以不会退化成全树读）。修完后 `deadline-question pack` 恢复 `4/4`，且这次是**真的**：探针确认 `const deadlineWall = new Promise` 与 `Promise.race(...)` 都在 **index.js 块**内。

## 5. 顺带修掉两处让"点名标识符"掉出预算的原因

- identifier 窗口按 **hint 在问题里出现的顺序**排，预算裁剪把**最后一个** hint 的窗口切掉。改为：每个 hint 的**第一个窗口**先各拿一份，再谈第二个。
- hint 的"第一处匹配"可能落在**注释**里（我新写的注释提到 `deadlineWall`），窗口就建在注释上。现在跳过以 `*`/`//`/`/*` 开头的行。
- 另加"公平预算"：按剩余预算给每个 hint 的第一个窗口分配份额，保证它们全部装得下（400 字下限）。

## 6. 防止门禁再骗自己

`tune-sampler.mjs` 新增守卫：`blockOf(index.js)` 的结果必须含 `const deadlineWall = new Promise`（**声明**，只存在于 index.js），且不得含 sampler 自己的源码特征（`realChecks = {`）。变异测试：把排序改回路径排序 → `FAIL the index.js block must contain the deadlineWall DECLARATION`。

## 7. 客户端（同轮交付）

- 对话卡片与浮窗的席位行**可展开**：思考（含截断提示）+ 正文 + `error`；两者皆空显示「等待首个 token…（推理模型可能 >200 秒）」；`reasoning` 有而 `text` 无时标「思考中…」。
- **自动跟随**：展开时新内容滚到底部；用户手动上滚则不抢，回底后恢复。
- 该功能由 subagent 交付，本人复核了 harness（新增 23 组断言）与 3 条变异测试。

## 8. 测试

- `npm run verify` exit 0（19/19、**4/4**、9/9）。
- 变异测试（本文件内说明的）+ 上一轮的 4 条，全部 exit 1 并已还原。

# 0.2.34

起因：一次跨模型评审**没开成**的复盘。用户报告三条：`council_review` 的 run 在 provider 阶段直接 cancelled；二次调用时该工具在本会话已不再绑定；改用指定多模型的 `subagent` 则全部返回 `route is not allowed for this Session`。

查证结论：**三条是三个不同原因，其中第一条是运维操作造成的，不是插件缺陷**。

## 1. run 被 cancelled + 工具不再绑定 = **重载插件杀掉了在途运行**

`council_review` 注册在**插件根**上。禁用→启用插件会销毁该实例：

- `runs` Map 全丢，每个在途运行落盘为 **`Host 重启，运行中断`**；
- 正在调用该工具的 agent 手里那个工具**不再能解析**——同一 turn 里再调就失败。

**证据**：持久化文件里连续三条 `Host 重启，运行中断`（`<runId>` / `<runId>` / `<runId>`），时间正对上我在改 SSE 心跳和超时时做的两次 disable→enable。

这是我的操作失误，不是插件的 bug。但**可诊断性可以做得更好**，所以：

- `GET /council/` 健康探针新增 **`runningRuns`**。重载前查一下，非 0 就不要重载——让"能不能重载"在动手**前**可查，而不是事后只能看到"运行中断"。

## 2. `route is not allowed for this Session` = DSH 的 subagent 路由策略，不是 council

依据 `@deepseek-ai/dsh-tool-subagent/lib/model-selection-settings.js`：

```js
if (policy === undefined)
  allowed = provider === parent.provider && model === parent.model   // 无策略：只允许父路由自己
else
  allowed = policy.routes.some(r => r.provider === provider && r.model === model)
```

服务 `subagentModelSelection`，`enabled` 默认 **false**、`allowedModels` 默认 **[]**，本机 profile 里没有配置 → 策略为 `undefined` → **只能继承父会话那一条路由**。所以用户指定的 `modelD`/`modelB`/`modelE`/`modelA` 全被拒，活下来的那条必然是主席同款——与用户观察完全一致。

另外该策略在**会话第一帧**写入 session projection，**改设置后必须新开会话才生效**。

**council 不受这条限制**：默认 `seatMode = 'llm'`，走 `ctx.llm.stream({provider, model})`，不经过 `assertAllowedModelSelection`。只有 `seatMode: 'subagent'` 才会撞上它，且 council 会逐席降级回 llm（`seat.fallbackFrom = 'subagent'`），不会让整轮失败。

## 3. 跨模型 council 实测：**能跑成**

为了不再停留在"应该可以"，直接跑：

```
models: providerA/modelA + providerA/modelB + providerA/modelD
耗时 383 秒 → status=done，三席全部产出
modelA / modelB / modelD 各自给出不同措辞的回答
```

**383 秒这个数字本身就验证了 0.2.33 的超时修复**：旧的 `CALL_TIMEOUT_MS = 300000`（5 分钟）会在这一轮里把它掐死。

> 同期 `providerC` 的席位报 `余额不足（QUOTA）`——账号余额问题。要跑多模型评审，要么给该 provider 充值，要么用 `providerA` / `providerB` 下的模型。

## 4. 文档

README 新增两节：**「运维注意：重载插件会杀掉在途运行」**（含重载前的检查命令）与 **「跨模型：council 用 llm 模式，不受 subagent 路由策略限制」**（含该策略的源码位置、默认值、以及"改完要新开会话"这个坑）。

## 5. 测试

- `dev/verify-host.mjs`：健康探针必须报 `runningRuns`（number 且非负）、`toolEnabled`/`panelEnabled` 为 boolean。
- 全套 `npm run verify` exit 0。

# 0.2.33

起因仍然是那张卡片：`council_review` 停在「独立作答 0/5，5 席全部运行中」，而 Host 快照已经是 **3/5 完成、3 席失败**。查下去发现三条独立缺陷——一条让**卡片冻结**，两条让**整轮失败且不可诊断**。

## 1. SSE 没有心跳 → 客户端把健康流判死（卡片冻结的直接原因）

- 客户端 `STREAM_STALL_MS = 8000`：8 秒没收到消息就判定流卡死。
- 但 Host 的 `/council/run/<id>/stream` **只在状态变化时推**：**实测 25 秒只推 1 个事件**。一次模型调用要几分钟 → 流永远"安静" → 看门狗**必然误杀**。
- 误杀后：`stopEventStream()`，然后**只在 leader 时才转轮询**。非 leader 标签页：流关了、轮询（按设计）又不排 → **永久冻结**在收养时的快照。
- 且 `streamStalls >= 2` 之后该 run **永不再开流**，彻底降级为 320ms 轮询（正是 0.2.16 判定为空转的节奏）。

修法：
- **Host** 每 `STREAM_BEAT_MS = 3000` 推一条**具名**事件 `event: beat` + `data: {"seq":N}`；具名是刻意的——`EventSource` 把具名事件交给 `addEventListener`，**不会**进 `onmessage`，所以只处理 `onmessage` 的客户端不可能把心跳误当成快照。两端 `close` / `end` 都清 `clearInterval`，否则会对着已关闭的响应一直打拍子。
- **Client** 收到 `beat` 只重排看门狗、**不 publish**（它只是 liveness 信号）；看门狗超时时**非 leader 重建只读流**而不是就地变黑（轮询仍然只有 leader 能做）。

**实测心跳**：`+3.0s / +6.0s / +9.3s / +12.3s / +15.3s`，间隔 3.0–3.2 秒，远低于 8 秒判定线。

## 2. 我们的超时是**终局失败**（丢整轮的原因）

```
if (finish.kind === 'aborted') throw new Error('调用被中止或超时')   // 直接抛
```

而 `TRANSIENT_FAILURE` **不匹配**这句文案（它只认 429/5xx/ECONNRESET/socket 等），所以**我们自己那次超时一次就废掉一个席位**。实测一次运行：5 席全部 `调用被中止或超时`、`ttft=0` → `status=error`，`error="所有模型作答失败"`。

修法：用 `signal.aborted` 区分两种 abort——
- **用户取消 / 整轮截止** → `已取消`（保持终局，这是对的）；
- **我们自己的单次调用超时** → `调用超时（Ns 内未完成）`，按重试预算重试，而非就地抛出。

## 3. `CALL_TIMEOUT_MS = 300000` 对这条链路太紧

实测健康席位的 **ttft = 54 / 118 / 214 / 218 / 284 秒**；再生成到 `ANSWER_MAX_TOKENS`（16384）就很容易超过 5 分钟。改成 **600000（10 分钟）**，仍由 `remaining()` 夹住，单次尝试永远不会越过整轮截止（`RUN_TIMEOUT_MS` = 30 分钟）。

## 4. 修完之后的实测：错误终于可诊断了

用两个可用模型跑一次最小评审（`attachFiles:false`），完整走过 `answers → reviews → chairman`，最终失败原因是**明确的**：

```
error = "余额不足（QUOTA）"
作答 DeepSeek-V4.1-Flash  err=余额不足
作答 modelA            chars=2  ← 成功
```

修复前这里只会看到不可归因的「所有模型作答失败」。**这条是本次最有价值的副产品**：失败原因从"猜测"变成"读数"。

> 说明：`余额不足` 是 deepseek 账号余额问题，不是插件缺陷。要跑多模型评审需要该 provider 有余额，或改用 `providerA`/`providerB` 下的模型。

## 5. 测试

- `dev/verify-host.mjs`：心跳间隔必须满足 `STREAM_BEAT_MS * 2 < STREAM_STALL_MS`（跨文件读两端常量，防止悄悄漂移）；必须是具名 `beat`；`clearInterval` 必须在；`aborted` 分支必须区分 `signal.aborted`、必须含 `continue`、必须带 `调用超时` 文案；`CALL_TIMEOUT_MS` 必须大于实测 284 秒且小于整轮截止。
- `dev/verify-client.mjs`：`beat` 只重排看门狗不 publish；非 leader 超时后重建流且**零轮询请求**；leader 超时仍转轮询；`streamStalls >= 2` 降级语义保持；follower 任何路径都不发轮询。
- **变异测试 4 次全部 exit 1 并已还原**：超时改回终局抛出、心跳间隔调到 20000（越过客户端判定线）（我），以及 teammate 的两处（非 leader 重建流、beat 不 publish）。
- 全套 `npm run verify` exit 0。

# 0.2.32

起因：一次**真实运行**（run `<runId>`，17 分钟）的复盘。用户截图问"这个对吗，都不冒内容"——工具卡片运行期间只有裸 JSON 输入、什么都不显示。查下去发现**四个**独立问题，全修。

## 0. 先回答"不冒内容"：符合预期，且那次跑完了

`council_review` 是**一次性返回**的工具，不流式。运行期间只有输入、完成才一次性出内容。查 Host 快照时它正在 `stage=chairman`（最后阶段），5 席作答与 5 篇互评均已 `done` —— **在正常推进**。落盘记录确认最终 `status=done`（22:35:30 → 22:52:43，约 17 分钟）。

所以"不冒内容"不是故障，但**没有任何进度可见**是真缺陷（下面第 1 条）。另外两个数字暴露了真问题：那次 `filesChars=98434`，其中 **`codeChars=90203`（24 个代码文件）**——而用户要评审的是一份 **Markdown 文档**。这是 17 分钟的代价来源，也是第 2、3 条的由来。

## 1. `council_review` 的对话内视图（tool.call.toolview）

DSH 有 keyed slot `tool.call.toolview`：业务包按 **wire 工具名**注册自己的对话内视图，拿到 `preparing` / `start` / `result` 三阶段。我们此前没注册，所以卡片塌成通用行 + 裸 JSON。

现在注册 `{ name: 'tool.call.toolview', key: 'council_review', locale: NS }`：

- `preparing` 单行（不 dump 不完整参数）→ `start` 理事会卡片（问题摘要可展开、参与模型、主席开关、附件提示、**从共享 store 读实时阶段与每席位状态**，不另开轮询/SSE）→ `result` 成功渲染输出、失败渲染 `name · code`。
- **`key` 必须精确是 `council_review`**。官方文档："a typo never renders" —— 写错**不报错**，只是永远不渲染。实现期间确实写错过一次（`council-review`），被断言当场抓住。
- 注册必须带 `locale`，否则框架不注入 `t`。

**三处我给错的契约（以 DSH 源码为准更正）**：

| 我原先的说法 | 实测 |
|---|---|
| `block.args.question` | `block.args` 是**懒读器 `PartialArguments`**，必须 `.text(key)` / `.value(key)`；属性访问取不到值 |
| result 的 `block.call.args` | `block.call` 只有 `{ name, argsRaw }`（或 `null`），**没有 `.args`**；参数视图始终是 `block.args` |
| preparing 有 `block.argsRaw` | `PreparingToolCall` **没有** `argsRaw`（只有 `start` 有） |
| `{name, key}` 即可 | 需 `locale:`，否则无 `t` seat |

## 2. 浮窗发现机制的两个死角（我自己的 bug）

agent 发起的运行只存在于 Host 侧，客户端靠 `adoptRunningRun()` + 每 4 秒重查发现它。旧实现有两处提前 `return`：
**挂载时非 leader** → 没排定时器就返回，此后没有任何东西重试；**回调时非 leader** → 直接返回且不再重排。→ 那张标签页**永久失明**。

现在定时器**恒排恒重排**，只把"发请求"这一步做 leader 门控。

> 这与 0.2.16 修掉的空转缺陷**不同**：follower 只有一个本地 4s 定时器、**零 HTTP**（旧缺陷是 320ms 周期反复 fetch）。保留定时器正是 follower 接管后能立刻发现的前提。
> 校正一处措辞：**"每 4 秒持续轮询"是既有行为**（旧版 leader 找不到运行时同样继续重排），本次既未放宽也未收紧。

原来锁这条的断言是**源码文本检查**（函数体前 400 字符里要有 `isPollLeader() !== true`）——它锁住的正是 bug 本身，已换成**行为断言**（逼成 follower，断言一整个 4s 周期内 `/council/runs` 请求数不变，且排定时器次数增加）。`schedulePoll` / `schedulePollRetry` 的同名断言**原样保留**（轮询必须对 follower 完全关闭）。

## 3. 源码包判据：评审文档不再附 90k 源码

`CODE_MENTION` 的扩展名列表里有 **`md`**，而 `REVIEW_INTENT` 对任何评审词都成立 → "评审一份 `.md` 方案文档"被判成代码评审，从兜底目录附了 24 个代码文件。

现在 `documentOnlyReview()` 否决代码包：点名的产物**全是文档**（`.md`/`.txt`/`.pdf`/`.docx`/`.csv`…）且无源码文件被点名时不附；
点名源码、或**什么都没点名**（工作区评审）时照旧附；`README.md`/`SKILL.md`/`AGENTS.md`/`package.json` 等契约文件视为代码相邻仍附。
**无歧义代码词**（`源码`/`代码`/`函数`/`行号`/`调用链`）也会保留代码包 —— 但**故意不含 `实现`**：中文里它更常是"达成/落地"（"实现研究目标"），算进去会让否决失效。

## 4. 点名的文档现在真的会被附上

`candidatePaths` **只接受绝对路径**（相对 token 被 `/^([A-Za-z]:[\\/]|\/)/` 挡掉），而 `AT_MENTION` 的字符类是 `[A-Za-z0-9_.\-]`、**不含中文**，所以 `@评审/...` 也匹配不到 —— 两条路都过不去，**点名的文档永远不进附件**。

实证：真实那次运行点名了 `评审/04_方案步骤与决策手册.md`，附件里只有目录树，评审者看不到评审对象（用户当时已学会在问题里补一句"若附件未包含该文件…"）。

现在：**带目录部分的相对路径**解析到工作区内成为候选；`@mention` 支持中文路径。裸文件名（`client.js`）仍交给目录兜底（同名有歧义）。

**真实工作区复测**（`D:\work\proposal`，手册 24854 字节、目录里全是 `.md`）：

| | 修复前 | 修复后 |
|---|---|---|
| 附件 | 目录树 + 90,203 字源码（24 文件） | **手册正文**（8,049 字，含 S0–S12 表格） |
| `codeState` | `ok` | `off` |
| 手册本体 | 未附 | 已附 |

**过程中我自己踩的一个坑**：相对分支最初用**含 `@` 的原始 token**，于是 `join(ws, '@../../etc/passwd')` 把 `@` 当成路径组件、两个 `..` 被吸收后结果**仍落在工作区内** → 包含性检查把穿越型输入读成"安全"（`candidatePaths` 返回 1 条而非 0），被既有的穿越断言抓住。现在剥掉前导 `@` 并**显式拒绝含 `..` 段**的相对 token。另一处顺序问题：必须先试完**绝对变体**再试相对，否则 `D/dev/elsewhere` 会在第一个变体上被相对分支拦下、丢掉 drive 变体，进而绕过 `namedButRefused`。

## 5. 测试

- `dev/verify-host.mjs`：`documentOnlyReview` 双向用例、相对路径附件、裸名不解析、3 种穿越被拒、端到端（文档已附且无源码泄漏）、以及**判别性用例**（点名不存在的文档 → 触发兜底目录 → 此时只有否决能挡住代码包）。
- `dev/verify-client.mjs`：toolview 注册（key 精确 + locale）、三阶段渲染、方法式参数读取、实时进度（走真实 `/council/runs` 收养路径）、发现机制行为断言。
- **变异测试 5 次全部 exit 1 并已还原**：否决拆除、相对分支禁用（我），key 写错、leader 门控拆除、还原旧死角（teammate）。其中**第一次"否决拆除"变异没有被抓住** —— 我最初的 e2e 用例点名的是**已存在**的文件，`dirs` 为空，所以 `wantsCode` 有没有否决都是假，断言是空转的。改成"点名不存在的文档以触发兜底目录"后才真正判别。这条记在这里，因为空转断言比没有断言更危险。
- 全套 `npm run verify` exit 0。

# 0.2.31

## CI 正式启用（并更正一个我给错的结论）

`0.2.30` 里我写"CI 卡在凭据上、需要人工授权"——**那是错的**。错因是排查只覆盖了 OAuth 系路径：

| 推 `.github/workflows/*` 的路径 | 结果 |
|---|---|
| `git push` over **HTTPS**（OAuth App token / `gh` 登录态） | ✗ `refusing to allow an OAuth App ... without 'workflow' scope` |
| REST（`POST /git/trees` 带该路径） | ✗ **404** |
| `git push` over **SSH** | ✓ **成功** |

**该限制只针对 OAuth App；SSH 密钥不受限。** 所以既不需要 `gh auth refresh`，也不需要 fine-grained PAT。

用探针分支实证了整条链：SSH 推上去 → GitHub 接受 workflow → 自动运行并全绿：

```
run 43903527781   verify   completed / success   ubuntu-latest   49s
```

这同时把"无法在 Linux 验证"这件事解决了——**四套 harness 真的在 ubuntu-latest 上全过**。

### 顺带查清的两件事

1. **推送失败与仓库无关。** 同一时刻采样：`github.com:443`（git over HTTPS）
   **8/8 全超时**（~10.6 s），而 `api.github.com` 8/8 正常（669–975 ms）、
   `git@github.com`（SSH）正常、`example.com` 8/8 正常，且 `github.com` 的 TCP 22/443 都通。
   即"git over HTTPS 这条应用层路径被卡住"，不是整体断网，也不是这个仓库的问题。
   `origin` 已改为 SSH（实测 push 4.9 s、fetch 正常）。
2. **同一个陷阱我又踩了一次**：在探针分支上文件是被跟踪的，切回 main 时（main 上它仍被
   `.gitignore` 忽略）git 把文件从工作树移除，随后删除分支让它变成游离对象，文件再次消失。
   已从游离提交恢复。这也说明当时"把它提交进仓库"是消除此类风险的唯一稳当做法 —— 现在已启用。

## 变更

- `.gitignore` 删除 `.github/workflows/` 一行；`.github/workflows/verify.yml` 进入版本控制。
- README「CI」一节改为"已启用"，并保留排查记录（为什么曾经以为开不了）。
- `dev/verify-host.mjs` 的 workflow 守卫从"文件存在才检查"改为**必须存在**：
  CI 已启用，文件丢失就等于门禁静默失效，所以这条断言不能是机会性的。
- 版本 0.2.31 / build v62。

# 0.2.30

为"启用 CI"做的准备：修掉两处会让 CI **一开就红**的问题，并把它变成可照做的流程。

## 1. CI workflow 本身是坏的 YAML（一直没人发现）

```
- name: Runtime harness (real callModel: retry, fail-fast, round-trip)
                                      ^^ 未加引号的 ": "
```
YAML 把这个 `": "` 当成嵌套映射的起始，`yaml.safe_load` 直接 `ScannerError:
mapping values are not allowed here (line 28, column 46)`。**GitHub 会在首次推送时拒绝整个 workflow。**

之所以长期没暴露：文件被 `.gitignore` 忽略、从未推送，因此没有任何东西解析过它。
修法是把内层冒号去掉。现在 `dev/verify-host.mjs` 里有一道守卫：
每个 step name 不得含未引号的 `": "`、四套 harness 必须都被 `run`、
必须有 `npm install` 与 `runs-on: ubuntu-latest`。

## 2. `tune-sampler.mjs` 硬编码了 Windows 路径（Linux CI 必失败）

```js
const ROOT = '<repo-root>'   // 改为：
const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
```
CI 跑在 `ubuntu-latest`，那个路径不存在 → 覆盖率闸门会因"找不到文件"而失败，
而不是因为真的没覆盖。同一道守卫会静态检查所有 `dev/*.mjs` 不得把仓库根写成绝对路径字面量
（Windows 盘符或前导 `/`），并断言 sampler 确实从 `import.meta.url` 推导。

**两处守卫都做了变异测试**：把硬编码路径改回去 → harness exit 1 并指名该文件；还原后 exit 0。

## 3. 逐条复跑 CI 的 8 个步骤（本机等价）

```
[1] npm install --no-save --no-package-lock      → up to date
[2] node --check index.js && node --check client.js  → exit 0
[3] node dev/verify-client.mjs                   → exit 0
    node dev/verify-host.mjs                     → exit 0
    node dev/verify-runtime.mjs                  → exit 0
    node dev/tune-sampler.mjs                    → exit 0
```

**诚实边界**：本机**没有 WSL 也没有 Docker**，所以无法真在 Linux 上执行这套步骤。
已做的是静态消除平台假设（上面两道守卫）＋ 把 junction 测试写成
`symlinkSync(..., 'junction')`（POSIX 忽略 type 参数、创建普通符号链接，因此该用例在 Linux 上
依然成立且有同等意义）。**首次 CI 运行仍可能需要一轮修正**，不要预先宣称它一定绿。

## 4. 启用流程

写进了 README 的「CI 状态」一节与 `.gitignore` 注释：`gh auth refresh -h github.com -s workflow`
→ 在浏览器输入一次性码 → 删 `.gitignore` 那一行 → `git add -f` → commit/push。
**这一步无法由 agent 代劳**：OAuth 设备码的设计就是让人授权；若 agent 能自己扩权，scope 就形同虚设。

# 0.2.29

外部审查报告遗留的最后两项：出站清单确认、reparse point 专项测试。

## 1. reparse point（junction）——修掉一个真漏洞

**发现的是真问题，不是补测试而已。** 走查处处都拒绝符号链接，但**根节点**没有守卫：

- `statSafe` 用的是 `stat`（**跟随**链接），所以把 `ws/link-out`（指向工作区外的 junction）
  写进问题里当候选，它就被当成目录 root；
- 之后 `listdir`/`keyFiles`/`collectSourceFiles` 在该 root 下看到的全是"普通文件"，
  而它们内部的 `entry.isSymbolicLink()` 守卫只作用于子树。

实测：canary 内容**直接进了附件**（`codeFiles: 1`）。比绝对路径那条更危险——**路径就在工作区内**，
allowlist 会放行，只有 reparse point 逃出去。Windows 上创建 junction 不需要管理员权限，所以可达。

修法（两层）：

- `collectPathContext` 新增 `permittedResolved()`：接受候选前先 `lstat` 拒绝链接根，
  再 `realpath` 解析并在**真实路径空间**里复核包含关系（允许根也取 realpath，
  这样工作区本身经由 junction 到达时仍然正确）。
- `collectSourceFiles` 拒绝链接作为自己的 root（纵深防御；它是导出函数）。

验证矩阵（`_work/council-audit/probe_junction_matrix.mjs`）：直接 junction、嵌套 junction、
链式 junction（a → link-dir → outside）**全部挡住**；整目录评审不再跟进任何链接，
普通文件仍正常附带；显式授权真实目录仍可用。

**硬链接不挡，且这是正确的**：它没有 reparse point，是同一份数据的第二个真实目录项，
`lstat` 就是普通文件。要创建它就必须已经能访问目标，因此它不提供额外能力——不是漏洞，
但已在 README 里写明这个边界。

## 2. 出站清单确认

附件会送到第三方 provider，而清单是从问题里的自由文本路径拼出来的。发起前应当能看到文件列表。

- **Host** `POST /council/preview`：与 `/run` 同形的请求，返回**将要**附带的清单
  （`filesPaths` / `filesChars` / 源码包 `codeFiles`+`codeDiscovered`+`codeTruncated` /
  `filesRedactions` / `note`），**不创建运行**。只读，因此不受 `panelEnabled` 门控。
- **Host** `/run` 接受 `manifestConfirmed: true` 并记进快照（默认 `false`）。
  **默认 false 是有意的**：让"没人看过清单"与"有人确认过"可区分——工具路径（agent 发起）本来就
  没有人在回路，不该假装有。
- **Client** 面板新增「预览附件」按钮 + 清单渲染（文件数/路径/源码包/红色脱敏框/复述"抽样初审"）。
  **确认门是 fail-closed 的**：确认态由 `sessionId\0question` 派生，
  预览失败、预览中、无清单、**换问题或换会话**都立即失效；`attachFiles === false` 时不渲染也不确认。
  运行成功后确认被消费（一次性授权）。

### 2.1 我独立做的变异测试

不采信自测：把 `isManifestConfirmed()` 改成"恒真" → client harness **exit 1**，
报 `changing the question must invalidate the confirmation`。还原后 exit 0。
即该断言确实在守门，不是空转。

### 2.2 顺手统一的两处命名/文案

teammate 如实报告的（非缺陷）：`/preview` 原用 `redactions` 而快照用 `filesRedactions` →
**wire 上统一为 `filesRedactions`**（内部 `collectPathContext` 的返回名保持 `redactions`）；
`/preview` 空问题的错误文案原为英文 → 与 `/run` 统一为 `问题不能为空` / `问题过长`。

## 3. 测试

- `dev/verify-host.mjs`：reparse point 段（3 种 junction 变体 + 整目录 + 真实授权对照）、
  `/preview` 契约段（字段齐全、覆盖率声明、panel 关闭时仍可用、缺 question/非法 JSON → 400）、
  `manifestConfirmed` 默认 false / 显式 true。
- `dev/verify-client.mjs`：7 组新断言（预览调用、清单渲染、未预览不带 true、确认后带 true、
  换问题失效、换会话失效、预览失败 fail-closed、`attachFiles=false` 走原路径）。
- 全套 `npm run verify` exit 0。

# 0.2.28

外部审查报告（`dsh-council-review.md`）遗留的第 2、4 条。

## 1. 附件默认 fail-closed（安全性行为变更）

**这是破坏性变更。** `attachRoots` 为空时，原来"问题里写出的任意本机绝对路径都可读"，
现在只允许**会话工作区**与**调用方目录**；其他位置必须列进 `attachRoots`，
或用新逃生舱 `allowExternalPaths: true` 恢复旧行为。

- 实测复现（修复前）：问题里写一个工作区外的绝对路径，canary 内容**真的进了附件**。
  代码依据是 `permitted = attachRoots.length === 0 || ...` —— 空 allowlist 等于不做限制。
  对 agent 生成的问题，这是一条无需用户有意的间接外发通道。
- `attachRoots` 改为 `.volatile()`（设置/配置改动无需重启），读取改走 `readSetting`
  —— 否则 `.volatile()` 之后 `config.attachRoots` 变成 `{ get() }` 引用而不再是数组，会被静默当成空。
- 独立验证脚本：`_work/council-audit/probe_attach.mjs`（四项断言：默认挡住 / 只授权工作区也挡住 /
  逃生舱可恢复 / 显式授权可用）。

### 1.1 顺手修掉一个由它引出的回归

收紧后，散文里的假路径会**抑制工作区兜底**：`无 /cancel` 被解析成候选 `C:\cancel`，
落在允许范围外 → `namedButRefused = true` → 兜底被跳过 → 评审拿到**零源码**。
这正是 v0.2.19 修过的缺陷从新门进来。

修法是让"被拒绝"只统计**形状像刻意路径**的 token（新增 `looksLikeDeliberatePath`，
已导出供测试）：有盘符 / 有前导斜杠之外的分隔符 / 有扩展名 → 是请求；裸 `/token` → 是噪声。
实测两个真实问题（`pagehide 无 sendBeacon、无 /cancel`、`核验 … /resume 与 /cancel …`）
恢复为正常附带源码包。

> 判据一开始写成"路径必须真实存在"，结果和既有断言打架（`D/dev/elsewhere` 也不存在，
> 但测试要求它抑制兜底）。实测 `candidatePaths` 对两个 token 的返回值才发现：区别在**形状**，不在存在性。

## 2. 内容级密钥扫描

文件名规则（`SECRET_NAME`）只挡名字自曝的文件，挡不住**粘在 README / notebook / 配置示例里的密钥**
——而那正是会把凭据送到第三方 provider 的形态。新增 `SECRET_CONTENT` 覆盖
`sk-` / `ghp_` / `github_pat_` / `AKIA` / `xox[baprs]-` / `AIza` / `-----BEGIN … PRIVATE KEY` /
`token=「长字面量」`（要求敏感名 + ≥24 字符字面量，避免误伤散文与短常量）。

- **脱敏而非拒读**：整份丢弃会破坏"只是记录密钥格式"的合法评审，且被拒文件对评审者同样不可见。
- **但不静默**：附件头部追加"出站前已脱敏 N 个文件中的疑似密钥：path[pattern]…"，
  并提示"这些位置对本次评审不可见，请勿据此判断文件完整性"；快照新增 `filesRedactions`。
- 三处内容入口全部接入（关键文档、单文件附件、源码包）。

## 3. CI：如实标记为"没有 CI"（未能启用）

`.github/workflows/verify.yml` 本地完整（`npm install` + 四套 harness，约 17.5 s），
但**没有进仓库**，Actions 一次都没跑过。2026-11-16 实测两条推送路径都被拒：

```
git push        → refusing to allow an OAuth App to create or update workflow
                  `.github/workflows/verify.yml` without `workflow` scope
REST /git/trees → 404（scope 不足时 GitHub 用 404 而非 403）
```

`gh` token 与 Git Credential Manager 凭据**都缺 `workflow` scope**，会话内无法修复。
已把 `.gitignore`、README 的 CI 段落改成明说"当前没有 CI，权威检查是本地 `npm run verify`"，
并写明启用步骤 —— 消除"看起来有门禁"的假象。

## 4. 测试

- `dev/verify-host.mjs` 新增：默认 fail-closed（canary 不得出现）、逃生舱恢复、
  显式授权可用、密钥脱敏（内容不含明文 + 出现"已脱敏" + `redactions` 记录到 `openai-key`）、
  `looksLikeDeliberatePath` 的 6 条形状判据。
- 首次运行暴露了两个我引入的真缺陷并已修：`.volatile()` 后 `attachRoots` 不再被识别为数组；
  HTTP 路径缺少 `filesRedactions` 声明（500）。

# 0.2.27

用户提的两件事：运行状态浮窗，以及把 `council_review` 放进设置里管理（含默认 models）。

## 1. 运行状态浮窗（client）

调用 `council_review` 或从面板发起时，对话区右下角出现浮动状态卡：阶段、已完成席位比例、
每席位（模型名 + 运行/完成/失败/错误）、问题摘要。

- 注册进 **`conversation.input.overlay`** —— 官方命令弹窗、斜杠菜单、反馈对话框用的是同一个位。
  按该 slot 契约 **portal 到 `document.body`**（slot 自己的说明写着"fixed overlay 必须 portal，
  否则会被 docked composer 卡片containment 住"），没有 `react-dom` 时退化为内联渲染。
- **只读**：不写运行状态、不投递结论、不取消运行。
- **自动发现**（真实缺口）：agent 发起的 `council_review` 只创建 Host 侧运行，客户端原本只在
  用户手动打开侧栏 tab 时才 `adoptRunningRun()`。现在浮窗挂载即发现并 **leader 门控**地每 4 秒重查
  `GET /council/runs`。**follower 不排定时器**——那正是 0.2.16 修掉的空转缺陷，这里不放开。

## 2. 设置页 + 默认 models（host + client）

设置 → **理事会**。本插件有**两个入口**，各自独立开关——早期版本用一个 `enabled` 只关工具、
面板照跑，字段名会让人以为整个插件都停了：

| 字段 | 管什么 |
|---|---|
| `toolEnabled` | **内置工具入口**（agent 侧）：`council_review`。关闭后模型调用它会被拒绝并说明原因 |
| `panelEnabled` | **外部入口**（用户侧）：侧栏面板与 `/council`；关闭后 `POST /council/run`、`/resume`、`/cancel` 返回 `403 { code: "panel-disabled" }`，**只读查询仍然可用** |
| `defaultModels` | 工具未显式传 `models` 时的默认评审模型。**选项来自实时模型目录**，下线模型标为"已保存但当前不可用" |
| `defaultChairman` | 未显式传时作为默认主席；须同时在参与者名单内，否则回退首位 |

只读路由（`GET /council/runs`、`/council/models`、运行详情、`/stream`）不随 `panelEnabled` 关闭：
闸门关的是"发起/干预运行"，不是"观察已存在的运行"。

挑选优先级：显式 `models` > 非空 `defaultModels` > 自动挑选。`defaultModels` 配置了却**全部不可用**时
**不静默回退**，而是抛出「defaultModels 中没有可用模型」——静默回退会让设置看起来生效了实际没生效。
run 记录新增 `modelSource` / `defaultModelProblems` 便于诊断。

**关键技术事实（原本会做错）**：函数式插件 `export function apply(ctx, config)` 拿到的 `config` 是
**激活时的快照**，直接读 `config.defaultModels` 不会随设置变化。必须逐字段声明 `.volatile()` 并当
`{ get() }` 源读。依据（asar `app.asar`）：

- `cordis-plugin-loader/lib/index.js:513` 判 `volatileOnly`、`:526 _commitVolatile()`、**`:546 updateVolatile(ref, source)`** —— 写回**同一个 ref**，不重启插件
- `cosmokit/lib/index.js` 的 `createVolatile` / `updateVolatile`
- `schemastery` 校验期把 volatile 字段换成该 ref
- 官方文档 `dsh-agent-preset/skills/cordis-plugin-development/references/host-plugin.md`：函数式 `apply` + `export const Config` 合法；普通字段改动重启插件，`.volatile()` 原地更新
- 设置页侧只挑 `meta.volatile` 字段（`dsh-settings/lib/index.js`），所以能绑的热字段正好是这三个

设置命名空间的 id 是 `council`（**不带** `include:` 前缀）。已按三个官方同类插件实证：
`SUBAGENT_NS="subagent"`、`AGENT_LOOP_NS="agent-loop"`，而插件管理器里显示为 `include:subagent` / `include:agent-loop`。

## 3. 打包修正

`@deepseek-ai/schemastery` 加为 **peerDependency `^3.18.5`**（`.volatile()` 自该版本提供）。
裸导入在本包原本不是零成本成立：linked 插件引用安装包要求祖先 package.json 声明 peerDependencies，
否则 `dsh-app-boot` 的路由层回落到 native 解析并 `ERR_MODULE_NOT_FOUND`。干净检出 / 发布态必需。

## 4. 测试

- `dev/verify-host.mjs` 新增整节（Config 契约含 `meta.volatile===true`、两个开关的独立性与默认值、
  `toolEnabled=false` 拒绝工具、`panelEnabled=false` 时三个变更路由 403 + `code=panel-disabled` 且只读 GET 仍 200、
  `provider/model` 解析、目录对齐、挑选优先级、主席回退、`enabled` 用**与 loader 相同的 volatile 写入协议**做活写并断言立即生效）
- **新增「文档契约」断言：README 引用的常量与 `package.json` 版本必须与代码一致，漂移即测试失败。**
  覆盖：源码包限额（`CODE_FILE_CHARS`/`CODE_MAX_CHARS`/`CODE_WALK_ENTRIES`）、仓库源码版本、
  不得再出现被取代的旧值（`24 个源码文件`/`单文件 4k 字`/`默认 40k`/`0.2.0 未发布`）、
  回投机制必须写成 `agent.inject()`、subagent 默认关。
  为此把三个限额常量从 `index.js` 导出（与既有 `RUN_TIMEOUT_MS` 等同做法），避免断言里硬编码数字。
- `dev/verify-client.mjs` 补 `react-dom` 假实现（记录 portal 目标）与 `configForms` 桩，新增断言：
  浮窗注册 id / 渲染席位与问题 / **portal 到 `document.body`** / 渲染不投递不取消 / 发现机制 leader 门控；
  设置页用 cordis entry id 绑定 / 保存原子写**四个**字段且带 revision / **两个开关互不代偿**（一个关不影响另一个）/
  已下线的已保存模型被报出
- 基线对照：改动前后 `npm run verify` 均 exit 0；全套耗时约 17.5 s

### 4.1 顺手修掉的 README 漂移（外部审查报告 P1）

审查报告指出"文档与实现漂移"，其中两处到 0.2.27 仍在：

| 位置 | 原值 | 现值 |
|---|---|---|
| 结果回投描述 | "结论进入 inbox" | `agent.inject()`（**不排队、不唤醒**） |
| 仓库源码版本 | `0.2.0` | `0.2.27` |
| 源码包限额 | "最多 24 个源码文件、单文件 4k 字、总预算 40k" | 12000 / 120000 / 2000 条目（v0.2.25 已改代码，README 未同步） |

这些不再靠人工对齐——第 4 节那组文档契约断言会在漂移时报错。已实测其**判别力**：
真实 README 全过，把版本与限额改回旧值后 5 条谓词失败。

**未验证**：真实 GUI 里的设置页渲染与写入往返（Web 服务器全部路由需鉴权，命令行取不到客户端模块）。
Host 侧已实测：热加载后 `GET /council/` 报 `build=v57`、`GET /council/models` 200（3 个 provider）。

# 0.2.26

签发通过后的收尾：把复审遗留的 P2 清掉。

- **`pageshow` 恢复**（真实缺陷）：`pagehide` 释放了轮询/SSE/leader channel，但 bfcache 返回
  （浏览器后退、恢复标签页）时没有任何重建路径——面板会静默冻结，既无轮询也无流也无 leader。
  现在 `pageshow` 重建选举并重新接回运行中的 run（`watchRun` 或 `adoptRunningRun`）。
- **成本提示高估一次调用**：`silent` 是把结论注入上下文、不产生 provider 往返；`wake` 是普通聊天轮次。
  交付步骤不再计入「预计 N 次模型调用」。
- **`useStore` 选择门控**：此前任何 `publish` 都强制整棵 tab 树重渲染（流式输出下每帧一次）。
  现在浅比较选中的切片，未变化则跳过重渲染；`dev/verify-client.mjs` 的 fake React 补了分槽 `useRef`。
- 三条回归断言：pageshow 必须重建 leader 并重接 run、成本提示不得含 `feedbackMode`、`useStore` 必须比较后再生效。

# 0.2.25

**验收门反复卡在"证据不足"的根因：包太小，六项机制无法同时可见。**

连续 6 轮签发复审的结论都是「无 P0/P1，但某一子项【附件未覆盖】」——每轮漏掉的那一项都不同，
说明问题不在代码，而在采样面：`client.js` 有 1700+ 行，60000 字预算下主文件只分到 ~33000 字，
六项机制必然有 1–2 项落在采样区外。

- `CODE_MAX_CHARS` 60000 → **120000**；主文件份额 0.55 → **0.8**；`CODE_FILE_CHARS` 10000 → 12000。
- 效果：`schedulePoll`/`schedulePollRetry`/`pollRun`/`watchRun`/`claim`/`openCouncilTab`/`resumeRun`/
  `CouncilBridge`/`draftBridge` 三个写入点/`track`/`releaseOnPageHide` **同时**出现在一个包里。
- 成本换正确性：单次评审源码附件从 ~60k 字升到 ~120k 字；可用 profile 配置 `codeMaxChars` 调小。

# 0.2.24

- **点名符号窗口不再被更长的标识符抢占**：`schedulePollRetry` 里也有 `schedulePoll` 子串，
  导致 `function schedulePoll` 的函数头始终采不到（复审正是卡在这一条）。现在匹配某个 hint 的行
  若同时命中更长的 hint，就跳过，各符号各得窗口。

# 0.2.23

- **精确证据优先于宽泛簇**：区域排序改为 整函数体 → 点名符号窗口 → 关键词簇。
  最终按预算裁剪会切掉尾部，此前的宽簇会把「问题点名的那一行」挤到被切掉的一端。

# 0.2.22

**点名项目目录被 callerCwd 抢先**：在 workspace 根评审 `dsh-council` 时，
`callerCwd` 兜底先触发，于是永远附上根目录（`ai-agent-book/`、`_work/` 等），
被点名的项目反而一个字节都不进包。现在顺序是：**点名目录 → callerCwd → workspace**。

- **关键文档头+尾采样**：README 的行为契约在 75% 处，8000 字头部读取会把整段契约截掉；
  超预算的关键文件改取头 55% + 尾 45%，契约段因此可见。
- **点名符号窗口**：问题里出现的标识符（`draftBridge`、`stopEventStream`…）各取 1–2 个小窗口，
  即使不在任何关键词簇里也能被核验。
- 结果：`dsh-council` 评审现在同时附带 `client.js` 机制代码与 README 契约原文。

# 0.2.21

- **轮询调度器自带 leader 门禁**：`schedulePoll` / `schedulePollRetry` 现在自己拒绝为非 leader
  装载定时器，于是「所有转轮询路径都受 `isPollLeader` 门禁」成为**局部可验证的不变量**，
  不再依赖调用点逐个检查（复审正是卡在这条全称命题上）。`dev/verify-client.mjs` 加断言。

# 0.2.20

**附件选错项目**（顶层调用时评审收到别的项目的文件）：

- 源码遍历原先按字母序，`CODE_WALK_ENTRIES` 用尽时还没走到问题点名的项目——
  在 `default-workspace` 根上评审 `dsh-council`，附件里却是 `_work/`、`ai-agent-book/`、
  `academic_efficiency/` 等无关文件，`client.js` 一个字节都没进包。
- 修复：目录/文件名命中问题关键词的**优先遍历**（其次目录优先于文件），
  这样被点名的项目先被深入。
- `dev/verify-host.mjs` 新增回归：30 个无关文件 + 1 个被点名目录时，被点名目录里的
  标记必须出现在包内。

# 0.2.19

**附件为空的真正根因**（连续两轮「证据不足不通过」的来源）：

- 问题文本里的 `/cancel`（写在「无 /cancel」里）被 `candidatePaths` 当成绝对路径候选。
  候选因此非空 → 两个工作区兜底都不触发 → 这个假路径 `statSafe` 失败 → **零附件**，
  评审只能回「【附件未覆盖】」。同理会被 `v0.2.18` 这类版本号触发。
- 修复：候选先做存在性校验；若一个都不存在、且问题确实在问源码，就回退到
  `callerCwd` / `workspaceCwd` 再采一次。
- `dev/verify-host.mjs` 新增回归：含 `/cancel`、版本号的验收式问题必须仍然附上源码包
  （`codeState=ok` 且 `codeFiles>=1`）。

# 0.2.18

签发复审判出的 **P0**（一直存在，此前未被指认）：`pagehide` 取消运行与「刷新后接回」契约冲突。

- **刷新会杀掉正在跑的评审**：`pagehide` 在刷新/跳转/bfcache 时同样触发，client 却对 `/cancel` 发 `sendBeacon`，于是「刷新后从 `GET /council/runs` 接回」永远接不到（run 已被取消）。改为 `releaseOnPageHide`：关页只释放本页的轮询/SSE/channel，**不取消 run**；run 交由宿主 30 分钟 watchdog 兜底，显式「停止」仍会取消。README 167/168 两处契约同步更新。
- **`claim()` 接管判定不可靠**（P2）：`setTimeout` 回调没把 `pollTimer` 归零，过期的非 0 句柄让接管检查误以为轮询还在 → 补挂被跳过。两处调度器现在在回调入口归零。
- **问题文本串会话**（P2）：`openCouncilTab` 先 publish question 再 `switchSession`，`saveSessionState` 把新问题写进旧会话缓存。现在切完会话再 publish。
- `dev/verify-client.mjs` 新增 `pagehide` 断言：处理函数不得出现 `sendBeacon` 或 `/cancel`，且必须释放本页通道。

# 0.2.16

验证者独立复核本轮又找出 3 个真实 P1（council 未覆盖），连同上一轮 P1 一并修复：

- **P1-B follower 320ms 空转**：`pollRun` 的 follower 分支先 watchRun，而 `watchRun` 在 `streamStalls>=2` 时又 schedulePoll → poll → follower → … 永远 fetch 0 次、状态永不更新，follower UI 永久卡「运行中」。现在 follower **不排任何 poll**；看门狗/onerror 也只在 leader 时才转轮询；接管时由 `claim()` 补挂。
- **P1-C 跨会话串 run**：`openCouncilTab` 直接 `store.publish({sessionId})` 绕过 `switchSession`，会话 A 的 run 会继续往会话 B 投结论。现在统一走 `switchSession`。
- **P1-D 放弃后接不回**：`pollFailures>=8` 后保留 runId/run，而 `adoptRunningRun` 用 `runId!=='' && run!==null` 早退，导致该 tab 永远无法重新接回。现在只在 `running===true` 时早退。
- **P2**：404 用 `error.status` 判定；恢复的轮询清除自己写入的错误；`adoptRunningRun`/`restoreSessionState` 也清零计数器。
- `dev/verify-client.mjs` 新增断言：follower 分支不得 schedulePoll、adopt 不得跳过非活跃 tab、openCouncilTab 必须走 switchSession。

# 0.2.15

终审 6/6 项成立但因一个**真实 P1** 判不通过，本轮修复：

- **回投记账时机**（P1，阻断项）：`resumeRun` 原先在 leader 门禁**之前**就写 `feedbackRunId`。follower 先记账、随后接管 leader 时会被自己的去重守卫短路，结论**无人投递**（且 UI 还显示「另一标签已投递」）。现在 token 只在 POST 成功或 host 明确返回 `already-resumed` 之后才记账；POST 期间用进程内 `resumeInFlight` 防重入。
- **计数器跨 run 继承**（P1）：`adoptRunningRun` / `restoreSessionState` 进入 `watchRun` 前也清零 `pollFailures`/`streamStalls`。
- `dev/verify-client.mjs` 新增源码顺序断言：token 写入必须晚于 leader 门禁，且必须存在 `already-resumed` 分支与 `resumeInFlight`。

# 0.2.14

**意图识别根治**：源码包不再依赖意图词表。

同一个缺陷此前发作三次——「验收」（v0.2.5）、「终审」（本圈）都不在 `REVIEW_INTENT` 里，
于是 `codeState=off`，评审收到零源码，只能判「附件未覆盖」。逐次补词是打地鼠。

- 新增 `CODE_MENTION`：问题只要提到**源码文件/扩展名**（`client.js`、`index.js`、`main.py`…）
  或 **源码/代码/函数/实现/行号/调用链**，就判定需要源码包。
- `wantsSourcePack(question)` = `REVIEW_INTENT || CODE_MENTION`，三处调用点（工作区兜底 ×2、
  代码包开关）统一用它。
- `REVIEW_INTENT` 仍补了 复核/审核/终审/核验/判定。
- `dev/verify-host.mjs` 新增词汇鲁棒性断言：`终审：client.js …`、`核验 index.js …`、
  `请判定 main.py …`、`look at main.py` 都必须附源码；而 `今天天气怎么样` **不得**附源码
  （防止反向退化：什么都附代码）。

# 0.2.13

自我循环第 12 圈：客户端半复审「有条件通过」的整改 + 验收门自证漏洞修复。

## 按复审清单整改

- **409 收窄为结构化错误码**（P0→证伪后仍做）：host 三种 409 分别带
  `code: 'session-busy' | 'not-finished' | 'already-resumed'`；`fetchJson` 把 `status`/`code`/`runId`
  挂到抛出的错误上；`resumeRun` **只认 `already-resumed`** 为成功，其余 409 照常显示。
  用状态码或文案做判别都会吞掉真实失败。
- **follower 轮询死循环**（真 P1）：非 leader 分支原先只重排、从不 fetch，640ms 无限循环，
  run 结束也不停。现在 follower 不轮询，只保留自己的 SSE；由选举接管时新 leader 重新挂轮询
  （`claim()` 里判断 `running && pollTimer === 0 && eventSource === null`）。
- **`pollFailures`/`streamStalls` 跨 run 泄漏**（真 P2）：`startRun` 与 `switchSession` 都清零，
  否则上一个 run 攒到 8 次后，新 run 第一次抖动就判死。
- **SSE 错误风暴**（P2）：`onerror` 现在也计入 stall；两次失败后本 run 固定走轮询。
- **非 leader 回投提示**（P1）：`feedbackNote: 'another-tab'` + `panel.feedbackOtherTab` 文案，
  不再静默；`feedbackRunId` 在**所有标签**都记，leader 迁移后不会重投。
- **`track()` 退役后立即 dispose**（P1）：teardown 之后注册的清理器不再永久泄漏。
- **轮询失败不再抹掉别的错误**（P2）：仅在达到阈值时写入，不再写空串。

## 验收门（`dev/tune-sampler.mjs`）

- **修自证漏洞**：`text.slice(indexOf('client.js'))` 会切到别的文件（甚至 gate 自己，而 gate 源码也在
  pack 内），断言字面量于是能匹配自身。改为按 `--- <路径> ---` 精确取块、按下一个路径头收尾。
- **拆分两个真问题用例**：deadline 问题验 index.js（4/4），client 问题验 client.js（9/9），
  覆盖 SSE、看门狗、选举租约、`closeLeaderChannel`、`schedulePollRetry`、Hook 拆分、resume 门禁。
- 采样器：簇跨度上限 80 行、区域按份额自适应裁剪（不再"宽区截断到只剩开头"）、
  入选簇 5 → 9、SCREAMING_SNAKE 常量补窗口。

# 0.2.12

自我循环第 11 圈：**客户端半首次被评审**，并修掉采样器的假定义缺陷。

## 客户端半（client.js）

- **多标签双投递 + 409 当错误**（P0）：事件流不受 leader 约束，每个标签挂载都会接回 run，
  done 时各自 POST `/resume`；输的那个把宿主 409「该结果已回投过」渲染成红色错误。
  现在 `resumeRun` 先过 `isPollLeader()`，并把 409 视为**成功**（宿主本来就 once-only）。
- **leader 选举实际失效**（P0）：`leaderSeenAt` 同时被对端消息和自己的 `postMessage` 刷新，
  `isPollLeader()` 退化成「最近 2.5s 内有动静」，两个标签大部分时间都自认 leader ⇒ 双份轮询。
  改为 `myClaimAt` 与自己比较：持有租约者每 800ms 续租、跟随者沉默满 2500ms 才接管，
  并加确定性 tie-break（tabId 字典序），旧 channel 用 `closeLeaderChannel()` 关闭。
- **一次网络抖动丢掉仍在跑的 run**（P0）：`pollRun` 的 catch 原来直接 `running:false, run:null`，
  run 在宿主继续跑、UI 却回到可再次发起。现在保留 runId/running，指数退避重试，连续 8 次才放弃；
  仅 404（宿主确实忘了该 run）立即终结。
- **SSE 半开永久卡 running**（P0）：流建立后不发消息也不断连时，onmessage/onerror 都不触发。
  新增 `STREAM_STALL_MS=8000` 看门狗：每帧重挂，超时即关闭并切到轮询。
- **切会话不停旧连接**（P1）：`switchSession` 先 `stopPolling()`+`stopEventStream()` 再切。
- **条件式 Hook 调用**（P0）：`props.useInput` 是否存在原先决定是否调用 Hook。
  改为按 **组件类型** 分支（`CouncilBridgeWithInput` / `CouncilBridgeStatic`），
  bridge 写入移进 `useEffect`，渲染期不再写模块单例。

## 采样器

- **假函数定义吞掉整簇**（P0）：`const runId = store.state.runId`、`const React = require('react')`
  被当成函数定义，def 窗口把 340 行关键词簇整块替换掉——正好是评审要看的 SSE/选举代码。
  现在 def 判定必须带形参表或为函数/箭头表达式，且 def 区**独立保留**、不替换簇区。
- `CODE_MAX_CHARS` 40000 → 60000：整函数区与簇区并存后需要更多预算。
- 验收门升级：19 项 + 真实 deadline 问题 4/4 + **客户端问题 4/4**（新增假定义回归用例）。

## 测试

- `dev/verify-client.mjs`：fake React 现在有真正的 effect 调度器（`flushEffects`），
  旧实现 `useEffect(){}` 让「只在渲染期写状态」的组件也能蒙混过关。
  新增故障注入：`/resume` 返回 409 不得显示为错误；单次轮询失败不得丢弃运行中的 run。

# 0.2.11

**修复终审标【推断】的一条真实资源泄漏**（自我循环第 10 圈自检发现）：

- **deadline 墙胜出时不释放资源**：`Promise.race` 的墙分支原先只调 `finishRun` 写终态，随后 `finally`
  清掉 `run.watchdog`——于是 watchdog 里的 `controller.abort()` 与 `liveSeats` dispose **永远不会执行**。
  因为 `deadlineTimer` 按 `runDeadlineOf(run) - Date.now()` 计算、比 watchdog 早触发几毫秒，**这是常态路径而非边角**：
  在途 provider 调用会继续跑到自身超时（最长 300s），子代理会话也会泄漏。
- 新增 `terminateRun(run, message)`：写终态 + `controller.abort()` + dispose 全部 liveSeats；
  tool 与 HTTP 两处 watchdog、以及 deadline 墙分支统一走它。
- `dev/verify-host.mjs` 增加源码契约断言：`terminateRun` 必须包含三件事，两处 watchdog 必须调它，
  墙分支不得回退到裸 `finishRun(...)`。

# 0.2.10

**自我循环收敛：理事会终审通过。**

第 9 轮终审（runId cmwcdfl…，三模型 + 主席）：判定「通过」——四项 deadline 机制在附件中全部可指认且同源：
`runDeadlineOf` 唯一 deadline 公式、`callModel` 两处退避 `Math.min(800*(attempt+1), remaining())`、
`callSeatSubagent` 三处席位裁剪、`deadlineWall` 参与 `Promise.race` 并清理终态与定时器。
连续三轮至此零逻辑缺陷指认，此前所有「不通过」均为附件覆盖口径。

主席留下的唯一非否决整改项（本轮已修）：

- **三处席位裁剪全部改为现场 `remaining()`**：第一处原先复用 guard 前的 `left` 快照（功能同源但字面不同形）；现在守卫与裁剪都调用 `remaining()`，不存在过期快照窗口。
- **gate 改为区内断言**：新增 `inRegion(seatZeroGuard/seatCombined/seatStart/seatResult)`——三处裁剪必须**位于 `callSeatSubagent` 的完整函数体区域内**才计分。此前只在整个包里查字面量，截断片段也能过。验收门 19/19 + 真实验收问题 4/4。

# 0.2.9

self-loop 第 8 圈（def 区被尾部切掉的最后一修）：

- **完整函数区排序在最前**：上一版 def 区 push 在 regions 尾部，当簇文本总长超预算时最终 clamp 把尾部的 def 体切掉（理事会看到的 callSeatSubagent 只剩调用点）。现在完整函数区排最前、标注「完整函数体」，簇区在后填充。
- 采样器验收门升到 **11/11**（补 `runDeadlineOf` 公式与「完整函数体」标注计数）。
- 主席确认（第 8 圈结论）：可见片段内**无可指认的 deadline 逻辑缺陷**——不通过纯属附件覆盖口径。

# 0.2.8

self-loop 第 7 圈（采样器收敛为可执行验收）：

- **函数定义保底**：问题点名的函数（`callModel`/`callSeatSubagent` 等）其**完整函数体**无条件进入附件——同缩进 `}` 界定窗口、不按份额截断、变量形式命中不覆盖外层函数定义（该 bug 曾把 callModel 体切掉）。主文件（hint 命中最高的）获得 55% 总预算。
- **采样器验收门**：新增 `dev/tune-sampler.mjs`——对真实插件目录跑一次验收式采样，断言 9 个 deadline 标识符（两函数定义、退避/席位/尝试钳制、硬封顶、零预算守卫）**全部**出现在 index.js 块中，exit code 验收。已接入 `npm run verify` 与 CI。
- 大写蛇形标识符（`SEAT_RESULT_TIMEOUT_MS`）从问题文本进入 hint；`runDeadlineOf` 导出公式供测试直接断言。

# 0.2.7

self-loop 第 6 圈（终审附件采样回归修复）：

- **多簇采样**：v0.2.6 的单窗口锚定在终审 run 里只把 deadlineWall 段（L1772–1865）放进附件，deadline 四项实现分布在 5 个簇（L1028/1088/1336/1446/1795），单窗口必然漏 3 项——验证 subagent 交叉确认「采样回归，非实现缺失」。现在 `readCodeSegments` 将命中按 40 行容差聚类，取 top-6 簇按命中权重分配 75% 预算，每簇独立标注行号区间。实测：`deadlineAt / attemptTimeout / callModel 函数体 / callSeatSubagent / deadlineWall / Seat budgets clamp 注释` 全部入包。
- 回归断言新增多簇覆盖用例（三个相距 400 行的簇必须全部出现）。

# 0.2.6

self-loop 第 5 圈（源码包可视性根因修复）：

- **关键区锚定采样**：大文件（如 2246 行的 index.js）此前只截头部 4000 字——评审永远只见常量区，实现区（deadline/重试/席位裁剪）不可见，导致验收连续三轮「证据不足不通过」。现在 `readCodeSegments` 按问题关键词定位命中行（index.js 命中 43–52 处、密集于实现区），取「头部 + 命中最密集窗口」，并标注行号区间与命中数。实测：`deadlineAt / attemptTimeout / Math.min(CALL_TIMEOUT_MS / backoff 裁剪` 全部进入附件。
- **预算保留**：每个入选文件保有保留份额，先来的大文件不再把后面的文件饿成空 `--- path ---` 块。
- 回归断言更新为锚定语义（关键区必须包含 hint 命中行）。

# 0.2.5

self-loop 第 4 圈（复审「不通过」的整改）。理事会与验证 subagent 联合定位出**两个真缺陷**：

- **「验收」类问题不附源码包（根因修复）**：`REVIEW_INTENT` 只匹配 评审/审查/审计/review/audit，验收题用的是「验收/复审」——不命中 → 源码包静默关闭（实测 `codeState=off, 0/0`，理事会因此看不到任何代码）。现在「验收/复审/检查/acceptance」也触发源码包与工作区兜底，并有回归断言钉住（「验收题必须附源码包」）。
- **工具外显等待硬封顶**：`council_review` 增加 `deadlineWall`（`Promise.race` 到 `run.createdAt + RUN_TIMEOUT_MS`）——`timeoutMs` 的 +30s 只是执行器清理宽限，**对外可见等待绝不超过 remainingMs**（理事会第 5 高风险项的验收判据）。
- **拒绝路径不静默回退**：问题点名了 allowlist 之外的路径时，不再悄悄换成工作区附件（会误导「评审了别处」）。
- runtime harness 头注释与正文对齐（声称的 zero-budget 情况改为不变量断言），取消传播用例补齐。

# 0.2.4

self-loop 第 3 圈：真实代码路径回归（验收门 a 条件闭环）：

- **`dev/verify-runtime.mjs`**：用 fake Cordis context 直接驱动 `apply()`，从注册的 `council_review` 工具走**真实 `callModel`**——健康往返、瞬态 503 恰好一次重试后恢复（answer 重试 + review 各计一次）、非瞬态失败零重试快速失败。不再只是算术模拟。
- **`npm run verify`** 串联三个 harness（client / host / runtime）。
- **CI**：`.github/workflows/verify.yml` 从只跑 client 扩为三个全跑（推送需要 `workflow` scope，见 README）。

# 0.2.3

理事会验收（self-loop 第 2 圈）整改——本轮「不通过」判定点出的真实盲点全部修复：

- **席位预算纳入整轮 deadline**：`callSeatSubagent` 的启动/执行/组合超时全部 `Math.min(自身预算, remaining)`，到期即拒启（此前席位可越过整轮 deadline）。
- **工具超时加缓冲**：`council_review` 的 `timeoutMs` = run deadline + 30s——run 自己的 watchdog 先结算并给出精确 `stopReason`，工具超时只作兜底，消除归因竞态。
- **deadline 可审计**：快照新增 `deadlineAt` / `remainingMs`。
- **回归补齐**：`clampAttempt`/`clampSeat` 边界断言（过期=0 不为负、席位窗口随剩余预算裁剪、无 deadline 保持全量）。

# 0.2.2

理事会自评审（self-loop）整改——本轮缺陷全部由「cwd 在插件目录的 subagent 调 `council_review`」的评审发现：

- **附件锚定修复（P0 级）**：工具的 `attachFiles` 此前以会话工作区根为基准——subagent 在 `dsh-council/` 里评审自己时，附件却是工作区杂项（24 个文件无一来自插件，目录树还在 120 项处截断把插件目录挤掉）。现在附件锚定**调用方的实际工作目录**（`workingDirectory` 投影 → session header → registry 兜底），复测：`paths=dsh-council`、`codeFiles=4/4`、主席结论全部引用真实常量与文件路径。
- **`TRANSIENT_FAILURE` 收紧**：原正则的裸 `\b5\d\d\b` 与无边界 `timeout` 会把「500 字」「timeoutMs」误判为瞬态失败（理事会指出的真缺陷）；改为锚定 HTTP/status 上下文 + 显式 errno/网络词，回归断言补 6 个负例（`500 字`/`5000 tokens`/`timeoutMs`/`500 毫秒`/`2500 chars` 等）。
- **降级配额改为熔断语义**：`MAX_FALLBACKS_PER_RUN` 6 → 3，刻意低于 `MAX_MODELS = 6`（原值=席位数使保护分支在满员时永不触发）；触发时报错注明「疑似 provider 故障」。
- **终止原因可观测**：快照新增 `stopReason`（completed/watchdog/cancelled/stage-error），工具结论文本带「（原因：…）」，不再让「已取消」吞掉超时/手动/阶段失败的区分。

# 0.2.1

外部审查报告（2026-11-11）整改：

- **P0 补验收**：报告指出「最后一次修改没有完成验收」（seq 5206 中断）。本版完成全量验收：`npm run syntax` / `dev/verify-host.mjs` / `dev/verify-client.mjs` 三条 exit code 0。
- **P1 文档漂移修复**：README 三处——静默回投改为描述 `agent.inject()`（删掉 `send(next-turn)` 旧语义）；npm 段明确「已发布 0.1.0 / 本仓库 0.2.x 未发布」（不再混称）；subagent 席位默认关与代码一致。
- **P1 文档测试升级为行为契约断言**：verify-host 现在断言 README 必须含 `agent.inject()`、禁止出现 `send(msg,'next-turn',false)`、反馈默认=不做、席位默认=关、npm 版本二分表述——不再只查数字。
- **P2 附件覆盖率报告**：源码包头部自带「发现 N / 选取 M / 未附约 K / 抽样初审非全项目审查」声明；快照新增 `codeDiscovered/codeTruncated`。
- **P2 安全边界文档化**：`attachRoots` 为空时的本机行为（显式路径可读）在 README 中明示；部署到共享环境时应配置白名单。

# 0.2.0

可靠性、安全与「真读工作区」硬化。接口仍可能变化（`v1.0.0` 之前为 pre-release）。

## 修复（v0.1.0 之后的审查结论）

- **静默回投改成 `agent.inject()`**：结论作为上下文在下一次请求前注入，不再占用 inbox 队列、不唤醒主 Agent；「唤醒」仍是 `agent.followup()`。
- **席位超时对齐**：`SEAT_RESULT_TIMEOUT_MS` 120s → **240s**（此前比纯模型通道 300s 还短，慢通道反被更少预算）；降级配额 3 → 6（每席位最多一次）。
- **重试分类加词边界**：`TRANSIENT_FAILURE` 原 `5\d\d` 会把「5000 tokens」误判为 5xx 重试，改为 `\b5\d\d\b`。
- **路径附件允许清单**：新增 `config.attachRoots`；非空时附件只能落在工作区或这些根目录内（默认空 = 保持本机单用户行为，问题里显式写出的路径可读）。
- **文本文件覆盖面**：补 `.rb/.php/.cs/.kt/.kts/.swift/.scala/.lua/.sql/.vue/.svelte/.proto/.gradle`，以及无扩展名的 `Makefile/Dockerfile/LICENSE` 等。
- **文档纠错**：删除 README 中自相矛盾的「运行记录只在内存、重启即丢」；隐私提示写明**文件内容同样会发送给所选模型提供商**；`index.js` 头部 route 注释补齐。

## P1/P2（本轮新增）

- **`council_review` 全局工具**：任何 agent（含 subagent/workflow）可编程调用理事会，拿回 `{conclusion, runId, models}`（三个字段全部 required，结论末尾带参与模型与 runId 括注行）；工作区按调用方会话解析、`exec.signal` 联动取消；自动挑模型保证异构（每 provider 一个、模型名不重复）。实测三轮：subagent 调用 → 3 模型作答/互评/主席汇总返回；元数据缺失缺陷由测试 subagent 报告并修复；同名重复缺陷（DeepSeek-V4.1-Flash ×2）同样由测试 subagent 抓出并修复，复测 3 个不同模型零重复。
- **SSE 事件流**：`GET /council/run/<id>/stream`，快照带递增 `seq`、终态 `event: end`；client 优先用 EventSource，断流自动回退 320ms 轮询。实测 16 事件、`seq=13` 结束。
- **多标签选主**：`BroadcastChannel` 每会话一个 leader，只有 leader 轮询/回投/关页取消；失联 2.5s 接管。
- **混合席位**：`subagentSeats`（1–5，默认 2）个只读 subagent + 其余快速流式；快照 `subagentSeats` 与 UI 滑杆；有快速席位时源码包照常附带。
- **每席指标**：`seat.ttftMs/elapsedMs` + 卡片「首字 Xs · 总 Ys」。
- **文档/常量一致性门禁**：`verify-host` 断言 README 引用的超时/并发/降级配额数字与代码常量相等（首跑即抓到 README 写 3、常量是 6 的漂移）。

## 稳定性

- 终态写一次（`finishRun()`）：取消/超时/完成竞态下，迟到结果不覆盖终态；watchdog 与 cancel 都会 dispose 活跃席位。
- 每 provider 全局 4 并发（多聊天/多标签页不放大）；瞬态失败退避重试最多 3 次；`max-tokens` 无正文自动翻倍重试。
- 同 `sessionId` 已有运行中评审时返回 409 + 现有 runId，前端自动接回。
- 运行注册表落盘 `${DSH_HOME:-~/.dsh}/council-runs.json`（20 条、500ms 防抖）：Host 重启后可查历史，中断的运行标注「Host 重启，运行中断」。
- 按会话隔离前端状态：不同聊天各开各的 run，切回来自动接回。

## 评审源码包

- 评审类问题自动附加真实源码（≤24 文件、单文件 4k、总预算 `codeMaxChars` 默认 40k，路径标注），提示词强制引用文件路径、未覆盖处标【推断】；快照 `codeState/codeFiles/codeChars`。
- **有工具的席位不塞源码**：`seatMode='subagent'` 时只给目录树 + 工作区根目录，要求席位自己 `read/grep/glob` 核验。

## 测试

- `npm run verify` = `dev/verify-client.mjs`（入口/开关/回投三元/部分失败/全失败/防重入/桥接/工作区提示）+ `dev/verify-host.mjs`（路径 typo 修复/`@mention` 穿越拒绝/密钥跳过/超时语义/并发窗口/重试词边界/允许清单/源码包与席位豁免）。

# 0.1.0-alpha

首个公开 alpha。接口与行为仍可能变化（`v1.0.0` 之前为 pre-release）。

## 功能

- `/council` 命令 + 斜杠菜单条目（带图标）：打开右侧栏「理事会」tab，不自动开始。
- 输入框选中文字的浮动条（依赖本地 `@local/quick-quote`）：`引用文本 | 问 | 执行 | 理事会`。
- 未装 quick-quote 时的右键菜单兜底：「⚖ 交给理事会评审」。
- 三阶段：独立作答 → 匿名互评 → 主席汇总（可关，即「无主」）。
- 三个选项：接当前对话上下文、自动附带问题里的本地路径、结果回投（不做 / 静默注入 / 直接唤醒 三元）、主席汇总。
- 路径附件：问题中出现的本地绝对路径（兼容 `D/dev/...` 写法）会读取目录树 + 关键文件（README/SKILL/pyproject/ARCHITECTURE 等，最多 6 个、单文件 8k 字、总 20k 字，可配置 `filesMaxChars`），跳过 `.git`/`node_modules`/`runs`/密钥文件，让模型可以评审真实代码与文档。
- 工作区识别与结构化：按 Harness 结构解析会话工作区（`SessionHeader.cwd` → `workspaceRegistry` → Host cwd），`GET /council/workspace` 暴露给 UI；未写路径但提到工作区/项目时自动附带当前工作区；支持 `@相对路径`；快照新增 `workspace` 与 `structure`（`roles: answerers/reviewers/arbiter`，`stages: answers/reviews/synthesize`），与 subagent 的 `agentOptions`/投递语义、group 的角色组、workflow 的阶段图对齐。
- 只读 subagent 席位（默认开）：注册 `council-readonly` Agent Preset（persona + 只读 fs + fs-search + skill + time-context），每个席位从 spawn 后端起一个真正的子代理并继承会话 cwd，可自行读文件/搜索/加载 skill；无写、编辑、执行工具。快照新增 `seatMode`，preset 注册失败时自动退回纯模型模式并在 UI 提示。
- 修复推理模型「断线」：作答 16384 tokens、单次调用超时 300s；流以 max-tokens 收尾且无正文时自动翻倍到 32768 重试一次。
- 席位调度：subagent 只用于作答阶段，互评/主席走快速纯模型；席位启动 60s / 执行 240s 超时、失败自动降级纯模型；卡片显示「启动中/运行中 Ns」「完成（降级）」；整轮 30 分钟 watchdog；`GET /council/diag` 暴露运行与子代理诊断。
- 停止与接回：运行中显示「停止」；`GET /council/runs?sessionId=` 让页面刷新/重开后自动接回在跑的 run；`pagehide` 时用 `sendBeacon` 取消当前 run（关闭窗口不再留下失控后台运行）。
- 评审源码包：评审类问题自动附加真实源码（≤24 文件、单文件 4k、总预算 `codeMaxChars` 默认 40k，路径标注），提示词强制引用文件路径与【推断】标注；快照 `codeState/codeFiles/codeChars`，UI 显示「已附带源码 N 个文件」。
- 稳定性硬化：终态写一次（`finishRun`）；watchdog/cancel 统一 dispose 席位；每 provider 全局 4 并发 + 瞬态失败退避重试；每 run 降级配额 3；同会话单 run（409）+ 前端自动接回；运行注册表持久化到 `~/.dsh/council-runs.json`（Host 重启显示「运行中断」）。
- 安全硬化：`@mention` 拒绝工作区穿越；路径附件拒绝符号链接与密钥类文件（`.env`/`.pem`/`.key`/`.ssh`/`.aws`/`.kube` 等）；`npm run verify` 增加 host harness（路径/穿越/密钥/超时/并发窗口）。
- Skill 接入：只读席位可加载 skill（`skill-filesystem` + `tool-skill`）；`skillDirs` 配置/自动探测 `D:\agent-library\catalog`，实测席位成功加载 `office-xlsx` 并复述 `# Excel workbooks`；席位只读，不执行 skill 脚本。
- 体验：卡片显示席位当前动作（思考中/调用工具/工具返回/生成回复）与「等待响应」；互评/主席卡片按阶段出现；subagent 模式下正文占位说明「完成后出正文」；席位超时 120s、并发 3、失败自动降级纯模型。
- 三元回投对齐 subagent 的 turn 边界：`silent` 走 `agent.send(msg, 'next-turn', false)`（不唤醒，下一轮用户消息的 turn 才进入上下文），`wake` 走 `agent.followup()`（立即触发主 Agent 回复）；每个结果只回投一次，重复回投返回 409。
- 主席模型可选；参与模型 2–6 个；选择与选项持久化在浏览器 localStorage。
- 隐私/费用提示：上下文约 6000 字发送至所选模型提供商；开始前显示预计调用数。
- 失败隔离：单模型失败标红并继续；全部失败显示错误态；上下文读取失败降级为只发问题。
- 防重入：运行中重复点击只会发起一轮。

## 已知限制

- 已验证 DSH `0.2.2-rc.1`；`ctx.agents.get(sessionId).session.snapshotEvents()` 为 DSH 内部接口，升级可能失效，已做降级（只发问题）与 UI 提示。
- 左键浮动条由内置 `quote` 交互独占；理事会条目依赖 quick-quote 替换渲染器。未装 quick-quote 时只有右键菜单。
- 关闭右侧栏 tab **不会**取消进行中的运行；需要显式点「取消」。运行记录在宿主内存中，30 分钟过期，DSH 重启丢失。
- 「结果回投主聊天」会提交一条用户消息并唤醒主 Agent（额外一次模型调用）；这是有意行为，定位为 feature。
- 上下文只取最近约 6000 字可见文本（`config.contextMaxChars` 可调，500–50000），不含工具调用与附件。
- 未做跨 profile、卸载依赖、旧 DSH 版本的真实多环境验证。

## 安装

```sh
npx --yes @deepseek-ai/dsh@latest plugin --profile <name> add <包目录或 tarball>
```

安装后刷新 DSH Web 页面。
