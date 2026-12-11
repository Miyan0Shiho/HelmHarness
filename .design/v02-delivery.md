# v0.2 界面交付

界面范围是现有 DSH 中的浏览器右栏、MCP 设置、持续目标详情、桌面控制与工具图片。保持对话主体、原生设置导航与 Modal；本表汇总当前交付，早期各模块证据中的“待主整合/待独立审查”保留为当时状态。

| 项 | 证据（路径或数值） |
|---|---|
| 艺术指导 | [浏览器](browser-panel/art-direction.md)、[MCP](mcp-settings/art-direction.md)、[目标](goal-controls.md)、[桌面](desktop-controls/art-direction.md)；[阅读尺度修正](ui-readability/art-direction.md)。 |
| taste 与 language | taste 把主要重量交给真实页面、当前控制者和目标文本，技术标识降为辅助；language 把控制权与续行状态转为可见文字、明确接管/归还和待确认/重读操作，不仅用色点表达。 |
| 风格与参考 | 已看实际DSH壳、原生设置/Modal和同仓截图，延续主题token、短工具条和细分隔；没有外部图片或未看过的视觉参考。放弃独立卡片工作台/常驻桌面状态条，按需详情保留聊天空间；浏览器保留适应概览并补100%阅读。 |
| 结构与构图依据 | MCP的配置/信任/连接留在设置；页面画面占右栏主体，导航在上、控制者在下；目标/桌面从header进详情，主状态与主要动作先于连接/权限/诊断；图片先于长元信息。 |
| 首页起点（首页类任务） | 非首页任务。当前会话和输入仍为起点，进入扩展后先看到工作对象、状态与下一动作，关闭返回原对话。 |
| 三维（涉及时） | 未涉及。 |
| 字体与字号 | 目标标题18px/1.45；桌面主状态20px/1.35；桌面正文14px/1.65、目标正文13px/1.55；控件12–14px；辅助12px/1.5；诊断/代码11–12px/1.4–1.5。沿用中文系统UI和DSH字体，不用负字距压缩中文。 |
| 色彩职责 | DSH底/正文/边界token；蓝用于Agent，琥珀用于人类接管/待确认，红用于失败，绿用于完成/就绪；色彩只占状态轨/小标签/按钮，均同时有文字。 |
| 动效 | 控制轨状态变化→140ms颜色过渡→画面/底栏位置保持→新状态可打断，减少动态关闭；目标运行→1.8s呼吸→状态词保持→暂停/减少动态停止；启动→1.2s不定进度→操作区保持→失败/完成停止；图片帧、尺度、MCP/桌面状态即时更新，没有图片淡入或坐标过渡。 |
| 反默认清单 | 没有卡片套卡片、装饰数字、全站fadeUp、光晕/粒子；保留原生Modal/按钮承担进入、离开与一致操作。A指出微字和仅颜色表达后，实际修正阅读尺度与状态词，没有以表面微调代替。 |
| 第一轮审查 | 未参与制作的`/root/design_review_a`；验证树`output/review-a/report.md`和`desktop-addendum/report.md`。采纳4项实质问题；键盘入口、MCP命名等疑点经操作排除，不为凑数修改。 |
| 轮间修改 | [浏览器修前](ui-readability/before-browser-390.png)→[100%](ui-readability/final-20261209/browser-100-390.png)；[目标修前](ui-readability/before-goal-paused.png)→[可见状态](ui-readability/final-20261209/goal-entry-state-2-390.png)。桌面修前证据在A补审，修后[中性入口](desktop-controls/state-fix-20261210/09-multi-session-neutral.png)、[未知/重读](desktop-controls/state-fix-20261210/10-unknown-release-390-dark.png)。 |
| 第二轮审查 | 另一位`/root/final_ui_review_b`，验证树`output/review-b/report.md`；6段实际操作、4格式图片、未知态header补查通过，4项A问题闭合，无剩余交付阻断。目标诊断字段偏多是后续编辑机会。 |
| 性能 | Node26/headless Chrome/本地fixture单次观察：浏览器首帧1212ms、接管332ms、点击到帧155ms、单帧51908B；目标详情55.4ms、后台5秒0读取；桌面待确认188/217ms、最大long task138ms、关闭后0读取。详见阅读修正、桌面状态报告；未据此声明稳定SLA、CPU或连续帧率。 |
| 真实操作 | B实际目标恢复/409重试/预算刷新，桌面跨会话/未知结果/键盘恢复，MCP信任/失效/失败恢复，390浏览器移动/准确点击/中文回读/SSE恢复；真实read_image四格式decode/reload。生产共享浏览器/原生桌面、代码/研究/目标压缩路径另见[最终验收](../scripts/verification/v02-acceptance.md)。 |
| 未定与未验证项 | 未做Safari/Firefox、触屏、读屏、原生IME候选窗、主题选择持久化和全量CPU/连续帧率测量；不承诺这些平台与性能指标。明暗为实际DSH主题属性及环境模拟，B的REST fixture不冒充原生输入或生产driver。 |

原始A/B报告与trace在同级隔离树 `.worktrees/HelmHarness/v02-verification/output/` 保留，包含失败尝试、源码/脚本/bundle摘要。B没有参与制作，主没有将作者自查或构建通过替代独立审查。真实模型与Search/Fetch供应商验收不在本次UI证据中。
