# 28 OpenMotion 集成、视频审阅与反馈

> 迁入说明（2026-12-02）：本文保留原研究日期和固定源码基线。文中的 TimeHelm 需求、纯管理 super agent、多 Agent 及日历结论属于原项目背景，不作为本项目要求。当前范围以[单 Agent Harness 产品说明](../../product.md)为准。

2026-11-22 静态研究。官方作者仓库为 [nexu-io/openmotion](https://github.com/nexu-io/openmotion)，固定 `3a01f8d23bb32b92a50a29dd6aeb0536a760e2b9`，为 GitHub 当时显示的 main 分支 DSH 集成目录最近一次修改提交。集成包 `openmotion-dsh` 为 `0.1.0`，Apache-2.0，文档目标为 DSH `0.2.2-rc.1`。这次通过 GitHub 阅读选定源码，未下载整个工作树或运行 Studio。TimeHelm 的 Harness 研究基线是另一提交和版本。 [提交](https://github.com/nexu-io/openmotion/commit/3a01f8d23bb32b92a50a29dd6aeb0536a760e2b9) · [包清单](https://github.com/nexu-io/openmotion/blob/3a01f8d23bb32b92a50a29dd6aeb0536a760e2b9/integrations/dsh/plugin/package.json#L2) · [集成说明](https://github.com/nexu-io/openmotion/blob/3a01f8d23bb32b92a50a29dd6aeb0536a760e2b9/integrations/dsh/README.md) · [Harness 基线](README.md)

## 开放的工作流

OpenMotion 用 Studio 编辑可预览、可导出的视频项目。DSH 集成提供一级 OpenMotion 工作台、原生推荐卡、右侧 Studio 和 MCP 工具。项目、模板、品牌和素材由工作台浏览。用户选项目后，右侧通过插件贡献的页签打开编辑器。Agent 通过 MCP 操作同一数据目录里的项目。作者的工具说明要求先读取项目与 revision，编辑后检查 lint、时间线，再按交付范围导出并核验指定 revision 对应的 MP4。运行正确、真实播放和视觉验收分别需要证据。 [集成说明](https://github.com/nexu-io/openmotion/blob/3a01f8d23bb32b92a50a29dd6aeb0536a760e2b9/integrations/dsh/README.md) · [MCP 启动与工作流说明](https://github.com/nexu-io/openmotion/blob/3a01f8d23bb32b92a50a29dd6aeb0536a760e2b9/mcp.ts#L119)

```mermaid
flowchart TD
  D["DSH OpenMotion 工作台"] --> T["右栏 Studio"]
  C["Agent 对话"] --> M["OpenMotion MCP"]
  T --> P["项目与版本"]
  M --> P
  T --> R["项目评论"]
  R --> M
  P --> V["预览与导出"]
```

## 安装、Host 与前端

| 环节 | 源码依据与行为 |
| --- | --- |
| 装配 | manifest 导出 Host 与 Client；Host 的 `apply` 依赖 `webServer`、`tools`，要求配置 `root` 与 `dataDirectory`，可传 Node 和模板来源。可选 Skills 和 Action Cards 由 Cordis 注入，服务就绪后注册卡片。 [清单](https://github.com/nexu-io/openmotion/blob/3a01f8d23bb32b92a50a29dd6aeb0536a760e2b9/integrations/dsh/plugin/package.json#L2) · [Host](https://github.com/nexu-io/openmotion/blob/3a01f8d23bb32b92a50a29dd6aeb0536a760e2b9/integrations/dsh/plugin/src/index.ts#L29) |
| 进程与数据 | 调用源码 checkout 下的 `preview.ts` 检查或启动 Studio，启动调用超时 120 秒。随后由 DSH MCP client 起同一 checkout 的 `mcp.ts` stdio 子进程，使用相同 `MOTION_DATA_DIR`，MCP 启动失败会拒绝激活，工具调用超时 180 秒。源代码 checkout 与已构建 Studio 是本地依赖。 [启动](https://github.com/nexu-io/openmotion/blob/3a01f8d23bb32b92a50a29dd6aeb0536a760e2b9/integrations/dsh/plugin/src/index.ts#L44) · [MCP](https://github.com/nexu-io/openmotion/blob/3a01f8d23bb32b92a50a29dd6aeb0536a760e2b9/integrations/dsh/plugin/src/index.ts#L52) |
| 服务状态 | `/openmotion-dsh/status` 包含本地 Studio 地址、应用根目录、项目数据目录、卡片能力和发现的工具名。只读数据代理仅转发项目与模板两类 GET。上游请求超时或失败可返回 503。 [状态](https://github.com/nexu-io/openmotion/blob/3a01f8d23bb32b92a50a29dd6aeb0536a760e2b9/integrations/dsh/plugin/src/index.ts#L86) · [代理](https://github.com/nexu-io/openmotion/blob/3a01f8d23bb32b92a50a29dd6aeb0536a760e2b9/integrations/dsh/plugin/src/index.ts#L122) |
| 原生入口 | Client `apply` 先取状态配置 Studio 地址。注册 `main`、`sidebar.panellist`、右侧 `openmotion-studio` 与会话 header 的 OpenMotion 动作。新 profile 没有选中会话时，项目打开流程等待空白 Session 挂载后才写入右侧。 [Client](https://github.com/nexu-io/openmotion/blob/3a01f8d23bb32b92a50a29dd6aeb0536a760e2b9/integrations/dsh/plugin/src/client.tsx#L400) · [注册](https://github.com/nexu-io/openmotion/blob/3a01f8d23bb32b92a50a29dd6aeb0536a760e2b9/integrations/dsh/plugin/src/client.tsx#L454) |
| 页面状态 | 以 localStorage 记录按会话的项目或模板页选择。右侧用原生页签的 navigation params 决定项目和模板页。Studio 地址只接收 HTTP loopback。视图在不可见时返回 null，iframe 内的选区、滚动、播放位置和未保存编辑如何恢复，取决于 Studio 自身。 [选择](https://github.com/nexu-io/openmotion/blob/3a01f8d23bb32b92a50a29dd6aeb0536a760e2b9/integrations/dsh/plugin/src/client.tsx#L492) · [本地地址](https://github.com/nexu-io/openmotion/blob/3a01f8d23bb32b92a50a29dd6aeb0536a760e2b9/integrations/dsh/plugin/src/studio.ts#L7) · [iframe](https://github.com/nexu-io/openmotion/blob/3a01f8d23bb32b92a50a29dd6aeb0536a760e2b9/integrations/dsh/plugin/src/editing.tsx#L11) |
| 界面分工 | Harness 提供对话、输入框、右栏尺寸和页签外壳。Studio iframe 提供视频编辑。工作台的 Create with agent 由插件准备待发送草稿。模板卡片预览和模板选择的流程可用于会话引导。 [草稿入口](https://github.com/nexu-io/openmotion/blob/3a01f8d23bb32b92a50a29dd6aeb0536a760e2b9/integrations/dsh/plugin/src/client.tsx#L420) · [卡片](https://github.com/nexu-io/openmotion/blob/3a01f8d23bb32b92a50a29dd6aeb0536a760e2b9/integrations/dsh/plugin/src/templateRecommendationCards.ts) · [集成说明](https://github.com/nexu-io/openmotion/blob/3a01f8d23bb32b92a50a29dd6aeb0536a760e2b9/integrations/dsh/README.md) |

## 评论如何固定到视频成果

OpenMotion 的共享评论类型支持项目、帧或元素三种锚点。锚点携带 compositionPath，帧与元素评论另有时间，元素评论还可携带源文件与元素标识。绘制数据支持笔画、矩形、椭圆、箭头、文字。坐标归一化到构图宽高并以左上角为原点。共享提示词说明评论中的向量与文本摘录提供定位线索，历史 HTML、截图和实际像素证据需要另存。 [共享类型和提示词](https://github.com/nexu-io/openmotion/blob/3a01f8d23bb32b92a50a29dd6aeb0536a760e2b9/shared/review-comments.ts#L3)

`reviewComments` 在跨进程锁内按项目读写 `review-comments/<projectId>.json`。创建时检查 `expectedRevision` 和路径存在，保存锚点及 `sourceRevision`。编辑、解决、重开和删除按 `expectedCommentRevision` 检查并发。每个写操作保存 `requestId` 和规范化请求哈希，同一 ID 重放或冲突可以区分，回执和记录在一次原子替换中提交。过期项目版本的创建被拒绝，需重新捕获。已有评论的重新定位仍需对照当前成果。 [校验](https://github.com/nexu-io/openmotion/blob/3a01f8d23bb32b92a50a29dd6aeb0536a760e2b9/review-comments.ts#L11) · [存储与冲突](https://github.com/nexu-io/openmotion/blob/3a01f8d23bb32b92a50a29dd6aeb0536a760e2b9/review-comments.ts#L42)

`reviewCommentsPrompt` 将项目身份、版本、评论记录与定位说明组织为交给 Agent 的文本。它引导 Agent 核对数据目录及项目身份，通过 OpenMotion MCP 重新读项目和文件，再按需要修改成果。评论完成可以通过 `openmotion_manage_project` 写回状态。此处确认的是共享提示词生成与服务操作，当前证据尚未确认 Studio 的具体发送按钮、自动投递到 Harness composer 的事件桥、重新打开后的滚动和选区恢复。 [反馈与处理指引](https://github.com/nexu-io/openmotion/blob/3a01f8d23bb32b92a50a29dd6aeb0536a760e2b9/shared/review-comments.ts#L84)

## TimeHelm 复用判断

| 需求 | 判断与依赖 |
| --- | --- |
| 视频项目工作台与 Studio | 配置或扩展。可沿用 Harness 右栏 slots，按需接入 OpenMotion，依赖匹配的源码 checkout、Node、Studio 构建及本地 MCP 环境。固定组合仍需验证。 |
| 版本化批注 | 借鉴项目 revision、锚点、评论 revision、幂等回执和原子记录。TimeHelm 自建跨成果类型的存储与授权，并将批注对应到工作 Agent 与验收轮次。 |
| 通用网页和文件批注 | TimeHelm 自建。视频锚点适用于受控构图。通用网页与文件需要独立定位、失效提示与证据快照。 |
| 版本及许可成本 | 运行兼容成本中高，尤其要验证上游 slots 和 Desktop Host 配置。分发时核对 Apache-2.0、Remix Icon 附带许可及运行链其他依赖。 [构建与分发](https://github.com/nexu-io/openmotion/blob/3a01f8d23bb32b92a50a29dd6aeb0536a760e2b9/integrations/dsh/README.md) |

最小验证覆盖几个实行为先后发生的动作。打开工作台项目、从会话头重开、在右侧切页签再恢复、录入帧与元素评论、保留成果版本后让 Agent 读取反馈并更新、回到旧评论查看失效状态。另检查并行编辑冲突与卸载时 MCP、Studio 的独立生命周期。 [与通用批注方案的关系](17-批注反馈协议与改造边界.md)
