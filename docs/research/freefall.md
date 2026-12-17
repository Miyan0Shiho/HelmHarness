# Freefall 如何看屏幕、操作 Mac、判断任务完成

2026-12-16 · 改造前源码分析。研究对象是 HelmHarness 的 `install_latest_skydive` 工作树，根目录下的 `vendor/freefall`。以下 Python 路径相对 `src/freefall`，Swift 路径相对 `app/Sources`。

**最影响接入的结论**是调用方需要分别知道动作是否送达、界面是否变化、用户目标是否达成。现有组件能提供前两类证据，但任务状态会把“等待用户回答”和“目标已完成”合并。本地判定器还会对完全不同的画面给出相同的完成分数。第六节给出两个可复现的反例。

## 一、先确认正在研究哪一份代码

工作树的 HelmHarness 基线为 `fc2b4ad`。Freefall 目录和注册脚本仍未被 Git 跟踪，单靠检出该提交无法还原现场。`upstream.json` 记录的 [上游基线](https://github.com/walidboulanouar/freefall/tree/49a36d7b450b8f146618f6f240d7ba27dfef876b) 为 MIT 许可。这里以本机文件为准，未逐文件核对上游差异，也未证明正在运行的二进制与磁盘源码一致。

本地清单记录了稳定签名、中文文字入口、DeepSeek 推理参数和 MCP 扩展。可以直接看到 `FreefallApp/PopoverView.swift:146` 的中文输入框、`AppState.swift:140` 的切换模式重连、Python 模型适配与观察数据。音频、Live 和语音设置代码仍在，界面精简不代表相关模块已移除。配置文件选择了 `deepseek:deepseek-flash`、`low`、`local`，单次请求可以覆盖部分选择。

## 二、同一个桌面有两种指挥方式

以“在编辑器里保存当前文档”为例。谁来判断下一步要点哪里，决定了谁拥有任务上下文、谁要验证结果。

```text
HelmHarness / 其他 MCP 客户端
  │ stdio → freefall mcp → 本机 Unix socket
  ▼
Python Hub → Session.call ← WebSocket → Swift 菜单栏应用
  │                                      │
  ├─ observe → JPEG、序号、尺寸、可用时的 AX 表  ← ScreenCaptureKit
  ├─ act → raw → 逐条派发                 │
  └─ run_task → start → plan → Brain.run  │
                      ↓                   │
              SafetyGate → WireSink ───→ ClientSession → Executor
                      ↑                   │                 ↓
                  动作回执与后续画面 ←──────┘            AX / CGEvent
```

| 问题 | 外层 Agent 用 observe + act | 外层 Agent 用 run_task |
| --- | --- | --- |
| 谁找保存按钮 | 外层读取截图或元素表，给出具体命令 | Freefall 内部规划器读取画面并生成命令，部分请求可走快捷路径 |
| 调用何时返回 | 当前批次结束，得到逐行文字记录 | 普通规划任务启动后返回任务描述，后续轮询 task_status |
| 调用方需要做什么 | 检查拒绝、跳过和错误，再观察新状态 | 核对任务状态、备注和最终证据，处理中断、追问 |
| 主要代价 | 多次 MCP 往返，外层承担画面上下文 | 多了一层任务决策，外层难以从摘要恢复内部过程 |

入口在 `mcp/__init__.py:80,136–194`。另外五个工具分别用于列任务、交给指针模型定位、向判定器提问、停止和切模式。point 将指令包装为 act 的一行，依赖指针后端及单应用捕获。decide 使用配置的判定器，能力取决于后端。

`server/__init__.py:97` 只在恰好一个应用会话时定向转发。多会话报错，零会话或 socket 不可用时桥接器可建立本地 Session。后者初始只提供 dry-run，但 observe 仍能启动本地采集。**能返回截图不足以证明已接通有输入权限的 App。** 排查时先核对 mode、目标应用及当前会话，再调查模型。

## 三、从屏幕到点击，中间有哪些坐标和时间

1. **采集。** Swift 的 `FreefallClient/Capture.swift:113,197,348` 用 ScreenCaptureKit 采集显示器或指定应用，保留区域几何。Python 的 `capture/ring.py` 用有界帧队列保存近期画面，默认容量 8。序号用于标识观测，变化标记和时间用于等待动作反馈。心跳可以复用图像，序号增加本身不能证明保存成功。
2. **定位。** AX 是 macOS 辅助功能接口。它可以提供按钮角色、名称、位置等结构化信息。元素编号依赖对应元素表。Session 创建 Brain 时仅在连接客户端且有目标应用时传入元素库，整屏模式不能假设可用。观察接口使用 `elements.py:224` 的最新尺寸匹配表，并未要求表与 JPEG 序号完全相等。
3. **换算。** DeepSeek 适配器声明 norm1000，`commands.py:568` 将网格坐标按宽高分别换算成图像像素。MCP 的 act 直接使用 JPEG 像素。假设截图是 1280 × 800，网格中心 (500, 500) 是像素 (640, 400)。把 (500, 500) 原样传给 act 会落在左下方。Swift 的 `FreefallCore/Mapping.swift:54` 再按截图像素中心映射到系统点坐标，横向为 `区域原点 + (x + 0.5) × 区域点宽 / 截图宽`。副屏和裁剪窗口都要算原点。
4. **时效。** `server/dispatch.py:55,228` 对满足条件的旧坐标检查显示器、尺寸及目标附近像素。元素命令由 Swift 重新读取引用和快照。区别在于，前者检查“这个位置是否改变”，后者能检查“这个控件是否仍然适用”。

这里还有更早的一段时间差。外层在第 41 帧看到保存按钮，调用 act 前弹出了对话框。act 只携带 lines，`SessionBrain.raw:534` 会取执行时最新帧并据此一次性解析整批命令。假如用的是第 45 帧，执行器根本不知道调用者看过第 41 帧。后续仍有客户端检查，但无法从请求还原原始依据。批次中前面的点击改变界面后，后面的命令也不会自动重新规划。建议在会改变界面的动作后重新观察，并给协议增加可选的观察序号、会话标识和元素表版本。过期时返回要求重新观察的明确结果。

## 四、模型还没说完，为什么已经点了第一下

`brain/loop.py:1228–1477` 将规划器输出视为逐行命令流。完整一行即可解析，风险评估可以提前启动，单个派发协程按队列顺序执行，最终决定还需考虑前面动作留下的按键、焦点和确认状态。这样，第一下点击可以与模型生成下一行重叠。现有 `tests/test_brain.py` 用延迟假模型检验了这一点。

代价是后半段文本可能还基于旧图，网络重试也可能重复已经执行的行。`brain/stream_guard.py` 对带偏移和尝试编号的 Delta 重排、去重、核对重试前缀，前缀分歧就停止本轮。普通字符串没有这些元数据，会原样通过。这个机制不能保证跨 MCP 请求只执行一次。回执丢失时应先重新观察，再决定是否重试。

`_replan_watch` 监测异常变化，`_settle` 等待界面反馈，`_after_repeat` 处理反复尝试。声明 done 后还有目标应用检查、末次动作无可见变化检查和 step_done 判断，实际条件随模式及本轮动作而异。Guide 可以以说明或标注结束。画面变化只能证明出现了变化，打开“另存为”面板同样会令画面变化。

本地 DeepSeek 适配见 `providers/deepseek.py:33`。离线构造请求确认 low 开启 thinking，传入的 256 token 上限被提升为 2048，图像作为 image_url 内容块传递。2048 是请求上限的下限，不代表每次消耗量。此次没有调用模型服务，不能据此评价识图精度、计费或延迟。

## 五、动作最终由谁执行，停止又如何生效

| 模式 | 执行含义 |
| --- | --- |
| dry-run | 模拟执行，可验证解析和事件计划 |
| guide | 讲解或标注，不向目标应用注入操作 |
| background | 对支持的动作优先尝试 AX 聚焦、按下按钮或编辑字段，必要时向目标 PID 投递事件 |
| drive | 使用真实系统输入，要求 App 明确授权，MCP 切换模式不能自行授予同意 |

阅读顺序为 `safety/gate.py:586,764,864` → `server/dispatch.py:90,228` → `FreefallClient/ClientSession.swift:990,1072` → `Executor.swift:182,272,337` → `EventPoster.swift:79`。规则检查、风险判断和用户确认共同决定是否派发。WireSink 带上命令编号、帧号和模式，通过 WebSocket 等待对应回执。Swift 检查目标、解析元素或映射坐标，再执行动作。应用是否暴露可用 AX 控件直接影响后台路径，向进程投递事件也不能保证应用已处理。

`raw` 先校验整个批次，随后逐条执行，遇到中断或硬拒绝可提前结束。已经执行的动作不会回滚。返回的 confirmed 列表也能包含 denied、skipped、error 等记录。调用方如果只检查列表非空，会误读结果。

`server/session.py:1330` 取消活动作业并设置恢复所需的新帧时间。`ClientSession.swift:1146` 在用户接管时停止队列、释放输入并返回未执行命令的信息。两端分别处理计划和本机输入。外层 MCP 请求超时、内部任务停止、系统输入释放是三个需要分别核对的事件。

## 六、两个受控反例

### 反例一：没有执行过保存，也可以得到 done

使用仓库的 FakeProvider 和 DryRunBackend，要求保存文档，模型只输出一行 `done "Saved"`。替换输入 JPEG，与真实桌面无关。

| 输入 | step_done | needs_replan | 投递事件 | Brain 结果 |
| --- | ---: | ---: | ---: | --- |
| 纯白 | 0.5 | 0.1 | 0 | done，verified_p 为 0.5 |
| 纯黑 | 0.5 | 0.1 | 0 | done，verified_p 为 0.5 |

`decide/local.py` 接收 images 但不读取图像。它按文本规则估计风险，按词语重合选择选项。step_done 走默认分支 0.5。对照 `brain/loop.py:99–104,1549,1817,1882`：

- 普通完成检查仅在低于 0.5 时拒绝，所以 0.5 恰好通过。
- 提前结束要求至少 0.8，固定 0.5 达不到。
- 异常变化触发的 needs_replan 要求至少 0.6，固定 0.1 达不到。其他中断和重试机制仍存在。

这解释了同一设置为何既可能接受缺乏依据的完成声明，又无法通过上述判定提前结束。单纯提高阈值会让本地判定器持续失败。更合适的处理是让它明确返回“无法判断”，将可验证的应用状态或独立视觉判断交给具备相应能力的模块。

### 反例二：模型在追问，任务查询却显示 done

让模拟 Brain 返回 `asked` 和问题 “Which folder?”，经过真实 Session.plan 和 task_status，得到 `state=done`，问题仅保存在 notes。原因是 `server/session.py:1019–1045` 对 asked 和 done 都写备注，然后调用 `tasks/__init__.py:86` 的 done。describe 只对 stopped 单独映射。Session 默认创建内存 TaskStore，不能依据磁盘上存在 SQLite 文件就假定这些任务可跨重连恢复。

因此，“任务结束”“还需用户回答”“保存已验证”应在外部协议中能分别表达。对保存操作，建议把用户选定路径、编辑器修改标志、目标文件内容或可观察的应用状态作为验收依据。证据不足就保留未验证状态。

## 七、对 HelmHarness 改造的影响

注册脚本 `scripts/desktop/setup-freefall-mcp.ts` 写的是标准 MCP stdio 配置。研究工作树的数据目录中可见 freefall 注册记录且 trusted 为真，这不证明其他数据目录、实际客户端连接或某一次调用已经获准。原生桌面入口的 `apps/server/src/desktop/coordinator.ts` 按 runId 协调输入。没有从注册脚本和 Freefall 调用链看到共用该租约的证据。

建议保留 Swift 采集、映射、AX、用户接管和 Python 顺序派发，先让 HelmHarness 负责目标与最终验收，默认逐步使用 observe / act。保留 run_task 用于边界清楚的子任务。实施前按下面的场景建立对照。

| 顺序 | 要验证的改动 | 验收场景 |
| --- | --- | --- |
| 1 | 拆开运行状态与结果证据，保留 asked、未验证和失败原因 | 空白画面声明保存、弹出另存为、等待选择目录、真正写入测试文档，四者可区分 |
| 2 | 动作绑定原始观察，返回结构化逐条回执 | 同尺寸窗口切换、旧元素编号、批次中途拒绝、已投递但回执丢失，均能判断下一步 |
| 3 | 统一原生桌面与 MCP 的接管和取消 | 两个 run 竞争、用户接管、MCP 断开、App 重连时，验证旧任务不会继续输入 |
| 4 | 比较两条规划路径的质量和代价 | 对相同的临时文档任务记录真实完成证据、首个动作耗时、总耗时、请求数和错误恢复 |

这些是改造建议。本次未改动执行逻辑，也没有证明两条入口已发生并发冲突。

## 八、复查方法

在研究工作树的 `vendor/freefall` 目录运行。Python 3.12，临时 HOME，禁用字节码与 pytest 缓存。测试环境需允许 asyncio 创建本地测试 socket。14 个测试文件共 484 项通过，耗时 17.60 秒。未做真实用户桌面操作、Swift 构建验收、线上模型调用或端到端延迟测试。

```bash
HOME=$(mktemp -d) .venv/bin/python -B -m pytest -p no:cacheprovider -q -o addopts='' tests/test_{brain,commands,frame_receive,frame_wait_budget,local_decider,mcp_decide_label,replan_ax,stream_repeats,stop_before_send,task_queries,gate_floor,gate_fast_path,session_timeout,providers}.py
```

核对本地源码时，按顺序检查 SHA-256 前 12 位。brain/loop.py 为 6b0f84f1b9a6，decide/local.py 为 10b3b6b937d5，server/dispatch.py 为 1113e86ad896，server/session.py 为 8db31922125a。

以下独立脚本复现两个反例和离线请求构造。

```bash
HOME=$(mktemp -d) .venv/bin/python -B - <<'PY'
import asyncio,sys,io
sys.path.insert(0,'tests')
from test_brain import make
from PIL import Image
from freefall.decide.local import LocalDecider
from freefall.decide.base import step_done,needs_replan
from freefall.providers.deepseek import DeepSeekProvider
async def experiment():
 for color in ['white','black']:
  b,_,backend,d=make('done "Saved"\n',LocalDecider())
  f=b.ring.newest()
  buf=io.BytesIO()
  Image.new("RGB",(f.width,f.height),color).save(buf,'JPEG')
  f.jpeg=buf.getvalue()
  a=await d.decide([step_done(),needs_replan()],images=[f],text="Save the document")
  r=await b.run("Save the document")
  print(color,[i.probability for i in a],r.status,r.verified_p,len(backend.posted))
 p=DeepSeekProvider('deepseek-flash',None,'https://example.invalid','low').payload([], [f],256)
 print(p['thinking'],p['reasoning_effort'],p['max_tokens'],[i['type'] for i in p['messages'][-1]['content']])
asyncio.run(experiment())
from types import SimpleNamespace
from unittest.mock import AsyncMock
from freefall.brain import RunResult
from freefall.config import Config
from freefall.server.session import Session
async def check():
 s=Session(Config())
 s.emit=AsyncMock()
 t=s.tasks.add('continue',activate=True)
 s.current=t.id
 b=SimpleNamespace(run=AsyncMock(return_value=RunResult("asked",summary="Which folder?",turns=1)),cfg=SimpleNamespace(guide=False),said=[])
 await s.plan(b,t)
 print(await s.call("task_status",id=t.id))
 await s.close()
asyncio.run(check())
PY
```
