# 30 OpenMotion 评论进入 Agent 的实际链路

> 迁入说明（2026-12-02）：本文保留原研究日期和固定源码基线。文中的 TimeHelm 需求、纯管理 super agent、多 Agent 及日历结论属于原项目背景，不作为本项目要求。当前范围以[单 Agent Harness 产品说明](../../product.md)为准。

基于 OpenMotion 作者仓库提交 `3a01f8d23bb32b92a50a29dd6aeb0536a760e2b9` 与其中的 `openmotion-dsh@0.1.0` 集成，分析日期 2026-11-22。依据固定源码和测试断言推断交互。本轮未启动 Studio、改写评论或运行测试。 [组件与 Host 装配](28-OpenMotion集成与批注.md)

Studio 的评论交接采用剪贴板。**保存评论**将结构化记录写入 OpenMotion，**Copy for Agent**重新读取选定记录并复制提示词，**用户粘贴并发送**才进入 Harness 会话。Studio 的右栏 iframe 允许 clipboard-write，所查组件通过 `navigator.clipboard.writeText` 完成交接。剪贴板拒绝时显示可手动选取的只读文本。没有在这条代码路径中看到向 Harness composer 写草稿或发送消息的调用。 [复制动作](https://github.com/nexu-io/openmotion/blob/3a01f8d23bb32b92a50a29dd6aeb0536a760e2b9/studio/src/motion/ReviewCommentsPanel.tsx#L166) · [文本回退和按钮](https://github.com/nexu-io/openmotion/blob/3a01f8d23bb32b92a50a29dd6aeb0536a760e2b9/studio/src/motion/ReviewCommentsPanel.tsx#L281) · [右栏承载](https://github.com/nexu-io/openmotion/blob/3a01f8d23bb32b92a50a29dd6aeb0536a760e2b9/integrations/dsh/plugin/src/editing.tsx#L11)

```mermaid
sequenceDiagram
 participant U as 用户
 participant S as Studio 评论面板
 participant P as OpenMotion 项目服务
 participant H as Harness 对话
 participant A as 工作 Agent
 U->>S: 冻结预览并添加批注
 S->>P: 保存评论和源版本
 U->>S: 复制未解决或选定评论
 S->>P: 刷新版本与记录
 S-->>U: 剪贴板或可选取文本
 U->>H: 粘贴并发送
 H->>A: 读取用户消息
 A->>P: 经 MCP 重读证据并修改成果
 U->>S: 刷新项目并复核
```

## 创建、修改与同步

| 环节 | 源码确认 |
| --- | --- |
| 打开入口 | `ReviewCommentsAction` 激活 `comments` 面板。评论可从列表进入，也可在播放器内创建，面板按 `projectId` 重新挂载。 [入口](https://github.com/nexu-io/openmotion/blob/3a01f8d23bb32b92a50a29dd6aeb0536a760e2b9/studio/src/motion/ReviewCommentsAction.tsx#L7) · [按项目绑定](https://github.com/nexu-io/openmotion/blob/3a01f8d23bb32b92a50a29dd6aeb0536a760e2b9/studio/src/motion/ReviewCommentsPanel.tsx#L26) · [测试](https://github.com/nexu-io/openmotion/blob/3a01f8d23bb32b92a50a29dd6aeb0536a760e2b9/studio/src/motion/ReviewCommentsPanel.test.tsx#L115) |
| 冻结预览 | `begin` 暂停播放，等待待保存的 DOM 编辑，刷新项目及评论，重新确认构图，再捕获当前时间、连接中的元素及源 revision。绘制需要可读的构图尺寸。播放器随后移动也不会改变已捕获的锚点。 [创建](https://github.com/nexu-io/openmotion/blob/3a01f8d23bb32b92a50a29dd6aeb0536a760e2b9/studio/src/motion/ReviewCommentsPanel.tsx#L125) · [冻结时间测试](https://github.com/nexu-io/openmotion/blob/3a01f8d23bb32b92a50a29dd6aeb0536a760e2b9/studio/src/motion/ReviewCommentsPanel.test.tsx#L213) |
| 锚点内容 | 项目锚点指向入口构图，帧锚点附构图内时间，元素锚点还带 handle、源文件、DOM 或 Hyperframes ID、selector、匹配序号、截断的文本摘录与矩形。绘制几何保存在相对构图的坐标系。 [锚点](https://github.com/nexu-io/openmotion/blob/3a01f8d23bb32b92a50a29dd6aeb0536a760e2b9/studio/src/motion/reviewCommentsClient.ts#L11) · [共享 schema](https://github.com/nexu-io/openmotion/blob/3a01f8d23bb32b92a50a29dd6aeb0536a760e2b9/shared/review-comments.ts#L32) |
| 提交与冲突 | `save` 发送冻结锚点、评论正文、requestId 和 `expectedRevision`。服务检查 revision、相对路径和评论数量，在锁内原子提交记录及幂等回执。版本冲突保留文字，明确要求重新捕获。 [提交分支](https://github.com/nexu-io/openmotion/blob/3a01f8d23bb32b92a50a29dd6aeb0536a760e2b9/studio/src/motion/ReviewCommentsPanel.tsx#L148) · [原子写入](https://github.com/nexu-io/openmotion/blob/3a01f8d23bb32b92a50a29dd6aeb0536a760e2b9/review-comments.ts#L42) · [冲突测试](https://github.com/nexu-io/openmotion/blob/3a01f8d23bb32b92a50a29dd6aeb0536a760e2b9/studio/src/motion/ReviewCommentsPanel.test.tsx#L186) |
| 列表与编辑 | 面板默认可复制所有未解决评论，也允许按 ID 复选。评论卡展示定位、完成、重开和删除。已查卡的操作没有正文编辑入口，服务层与 MCP 的 `update` 接受 text。 [按钮](https://github.com/nexu-io/openmotion/blob/3a01f8d23bb32b92a50a29dd6aeb0536a760e2b9/studio/src/motion/ReviewCommentsPanel.tsx#L277) · [卡片动作](https://github.com/nexu-io/openmotion/blob/3a01f8d23bb32b92a50a29dd6aeb0536a760e2b9/studio/src/motion/ReviewCommentCard.tsx#L20) · [更新实现](https://github.com/nexu-io/openmotion/blob/3a01f8d23bb32b92a50a29dd6aeb0536a760e2b9/review-comments.ts#L69) |
| 同步 | 激活的审阅视图每 5 秒刷新，页面聚焦或重新可见也可触发。切换或卸载取消旧读，序号检查避免迟到的轮询覆盖新写入。评论已变化或被删除时，写入失败分支主动刷新列表。 [hook](https://github.com/nexu-io/openmotion/blob/3a01f8d23bb32b92a50a29dd6aeb0536a760e2b9/studio/src/motion/useReviewComments.ts#L6) |

Studio 的 `requestComments` 经 `motionApi` 调用 `/phase1/call`，传入 `openmotion_manage_project` 和按项目限定的参数。项目工具的 `manageProject` 将 `action: comments` 分派给共享 `reviewComments`。因此 Studio 刷新的评论和 Agent 处理后的状态可汇合到相同项目存储。工作区目录、项目 ID 和版本需一致。 [Studio 请求](https://github.com/nexu-io/openmotion/blob/3a01f8d23bb32b92a50a29dd6aeb0536a760e2b9/studio/src/motion/reviewCommentsClient.ts#L6) · [项目工具分派](https://github.com/nexu-io/openmotion/blob/3a01f8d23bb32b92a50a29dd6aeb0536a760e2b9/project-management.ts#L19) · [持久化](https://github.com/nexu-io/openmotion/blob/3a01f8d23bb32b92a50a29dd6aeb0536a760e2b9/review-comments.ts#L42)

## 交给 Agent 的内容与版本判断

`copy` 等待未完成的编辑保存，重新获取最新项目状态，再从当前评论列表按已选 ID 或未解决状态取记录。提交动作传给 `reviewCommentsPrompt` 的数据包括项目 ID、数据目录、预览 URL、复制时的项目版本和评论。记录可含评论 ID、修订、原文字、状态、来源版本、构图时间和图形矢量。共享提示词引导 Agent 对照工作区，再按文件路径、构图时间和元素线索重新读取源代码。它明确区分复制时版本、单条评论的捕获版本与修改前最新版本。历史 HTML 或截图需要另外保存。 [复制前重读](https://github.com/nexu-io/openmotion/blob/3a01f8d23bb32b92a50a29dd6aeb0536a760e2b9/studio/src/motion/ReviewCommentsPanel.tsx#L166) · [反馈内容](https://github.com/nexu-io/openmotion/blob/3a01f8d23bb32b92a50a29dd6aeb0536a760e2b9/shared/review-comments.ts#L84) · [最新记录测试](https://github.com/nexu-io/openmotion/blob/3a01f8d23bb32b92a50a29dd6aeb0536a760e2b9/studio/src/motion/ReviewCommentsPanel.test.tsx#L257)

若 Agent 处理并调用评论更新，Studio 后续刷新可展示该记录为已解决。这个标记只表达评论状态。人工亲测、新版成果与独立检查分别需要自己的证据。复制动作本身不改变评论状态，也不表示用户已发送或某个工作 Agent 已收到。 [复制动作](https://github.com/nexu-io/openmotion/blob/3a01f8d23bb32b92a50a29dd6aeb0536a760e2b9/studio/src/motion/ReviewCommentsPanel.tsx#L166) · [状态操作](https://github.com/nexu-io/openmotion/blob/3a01f8d23bb32b92a50a29dd6aeb0536a760e2b9/studio/src/motion/ReviewCommentsPanel.tsx#L279) · [工具反馈说明](https://github.com/nexu-io/openmotion/blob/3a01f8d23bb32b92a50a29dd6aeb0536a760e2b9/shared/review-comments.ts#L108)

## 重开、焦点与失效

点击评论重新定位时，`locate` 先刷新并按 ID 读最新记录。如果有帧时间，会暂停、必要时切换到存储的构图，再等待预览并 seek；若是元素，还需在预览中找到目标才更新实际选择。整片评论无帧时间，会清理现有定位。旧版绘制标记直接提示查看保存的上下文。基于 selector 的 handle 如版本已经变化也拒绝定位，其他候选仍要通过项目、构图、源文件和可用性检查。超时或元素已被移除时显示失效提示。 [定位检查](https://github.com/nexu-io/openmotion/blob/3a01f8d23bb32b92a50a29dd6aeb0536a760e2b9/studio/src/motion/ReviewCommentsPanel.tsx#L180) · [seek 和后续定位](https://github.com/nexu-io/openmotion/blob/3a01f8d23bb32b92a50a29dd6aeb0536a760e2b9/studio/src/motion/ReviewCommentsPanel.tsx#L209)

评论表单与绘制操作包含局部焦点切换，复制失败时可聚焦文本框并全选。项目改变时测试要求取消尚未完成的复制操作。右栏隐藏时 Studio 视图返回 null，评论列表本身可从服务重新读取。源码已足以确认项目选择与版本化评论可恢复，但播放器滚动、编辑选区和未提交批注跨右栏卸载的恢复没有由本链路建立。 [局部焦点](https://github.com/nexu-io/openmotion/blob/3a01f8d23bb32b92a50a29dd6aeb0536a760e2b9/studio/src/motion/ReviewCommentsPanel.tsx#L105) · [复制回退](https://github.com/nexu-io/openmotion/blob/3a01f8d23bb32b92a50a29dd6aeb0536a760e2b9/studio/src/motion/ReviewCommentsPanel.tsx#L281) · [跨项目测试](https://github.com/nexu-io/openmotion/blob/3a01f8d23bb32b92a50a29dd6aeb0536a760e2b9/studio/src/motion/ReviewCommentsPanel.test.tsx#L267) · [右栏显隐](https://github.com/nexu-io/openmotion/blob/3a01f8d23bb32b92a50a29dd6aeb0536a760e2b9/integrations/dsh/plugin/src/editing.tsx#L11)

## TimeHelm 改造边界

可以复用两个已存在的设计支点。Forge 在同一前端将冻结引用塞进当前会话草稿。OpenMotion 显示跨应用项目评论如何持久化，并提供复制交接。TimeHelm 应以自己授权的反馈服务把两端连起来：用户确认提交后生成稳定的 feedback 引用，经明确的目标工作会话加入草稿或提交。对话侧保留反馈引用与消息准入状态，成果侧保留锚点和版本。用户可直接打开旧证据，也可打开 Agent 产出的新版及检查结果。管理会话默认只需摘要、风险、状态与证据引用。 [TimeHelm 协议与失败表](17-批注反馈协议与改造边界.md)

OpenMotion 的评论交接链已追到具体用户动作及代码。本专题没有覆盖 OpenMotion 完整导出执行链和 Harness 固定版本下的运行兼容性。
