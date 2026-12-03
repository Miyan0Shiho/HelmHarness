# 22 插件、Skills 与 MCP 装配

> 迁入说明（2026-12-02）：本文保留原研究日期和固定源码基线。文中的 TimeHelm 需求、纯管理 super agent、多 Agent 及日历结论属于原项目背景，不作为本项目要求。当前范围以[单 Agent Harness 产品说明](../../product.md)为准。

基线：官方 Harness `4b399c39a6d1479cd84ca591b4d7c88e24d38a96`，分析日期 2026-11-22。仅静态源码和同版说明，未安装外部插件或连接服务器。特定 Forge、CUA 和搜索插件另见[插件研究](06-插件研究.md)。

## Profile、bundle 和插件

Profile 是应用模式的配置与安装边界；bundle 以声明的 patch 文件顺序贡献组合层，再与 profile/user patch 组合。Desktop Host 使用自己的 `desktop` profile；Web、headless、ACP、SDK 等可组合不同能力。bundle 读取或兼容性检查失败时可被跳过并报告，profile 与用户 patch 本身出错则可能阻止启动；因此目录或依赖存在不意味着某次运行已成功激活该功能。[profile 装配](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/boot/app-boot/src/profile.ts#L671) · [profile 规则](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/boot/app-boot/README.zh.md#L47)。

入口根据 `engines.dsh` 或 DSH peer 范围检查包与运行时版本，并可在 profile 的 `compatibility.json` 对精确包版本与运行时版本记录豁免；该检查不是执行恶意插件的沙箱。按 ID 的用户 patch 替换匹配的整个配置，不做深度合并；覆盖时需保留仍需的配置字段。[兼容预检](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/boot/app-boot/src/compatibility-preflight.ts#L180) · [版本与覆盖](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/boot/app-boot/README.zh.md#L54)。`--dump-config` 展示配置组合，不等于插件都已经成功运行；读取 schema 可能导入模块，检查第三方包时应区分静态清单和代码执行。

## Skill 的发现、加载和上下文

`ctx.skills` 合并多提供方：本地目录、插件数据或远端来源可贡献候选；最近作用域优先，层内按 rank 和顺序裁决同名项。目录按 cwd、scope 链和 revision 缓存，正文每次加载重新向提供方请求；可变来源须主动失效。提供方故障可留下可用结果，同时标记发现不完整。[注册表](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/skill/skill/README.zh.md#L74) · [收集与加载](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/skill/skill/README.zh.md#L92)。

`tool-skill` 在符合条件的 pre-step 生成带名称和受限描述的持久目录；目录或完整性变化时追加替代目录。模型通过 `skill` 加载完整正文，用户可用 `/name` 显式注入用户可调用的 skill。`excludedSkills` 按名称排除相应的目录、加载与用户调用。工具被隐藏或同名遮蔽时，该精确工具所属目录不会继续有效。[实现](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/skill/tool-skill/src/index.ts#L190) · [目录生命周期](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/skill/tool-skill/README.zh.md#L84)。

目录摘要不等于完整规则；正文长度没有通用上限，加载后会留在工具历史直到压缩。**TimeHelm 建议：**管理 Agent 和执行 Agent 应分别配置可见 skill、完整上下文预算和可调用来源；不要将工作者所用的所有指令和过程自动加入管理会话。仅过滤目录不等于隔离文件系统、MCP 或插件本身的权限。[限制](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/skill/tool-skill/README.zh.md#L257)。

## MCP：发现、执行、重连

每台服务器形成命名空间 `mcp__<serverName>__<tool>`，默认没有启用服务器；stdio 或远端服务的工具发现、schema 注册、调用和结果桥接由 MCP client 管理。工具列表更新串行替换；发现失败时保留上一组工具，断线时最后已知工具仍可能显示但调用失败，达到默认重连预算后撤销。取消或超时可能发生在服务器已收到请求之后，不能把该结果当成远端没有副作用。[配置与行为](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/mcp/mcp-client/README.zh.md#L62) · [执行与错误](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/mcp/mcp-client/README.zh.md#L181)。

`toolLoading: on-demand` 先暴露加载器与工具摘要，Agent 选择后才把完整工具定义注册到其自身作用域；恢复、fork 或子 Agent 起初没有该调用者的已加载集合。**重要：**这些后加载工具不受调用方自己的 `tools.restrict` 掩码过滤；官方说明建议用执行 guard 按名称拒绝。仅隐藏已知 schema、依靠父作用域的静态白名单或限制 `run_code` 的展示名都不足以证明管理角色不能执行这些能力。[按需加载](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/mcp/mcp-client/README.zh.md#L106) · [限制](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/mcp/mcp-client/README.zh.md#L265) · [角色边界](19-管理与执行Agent边界.md)。

凭据模板需显式启用；缺少值时可进入等待凭据状态。OAuth 是单独的显式授权流程；部分服务端地址或权限变化需要重新授权。stdio 子进程环境先清洗常见密钥名和 `DSH_*`，再合并显式配置；这不等于限制服务器进程访问同一用户可读文件或消除服务器的全部权限。[模板](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/mcp/mcp-client/README.zh.md#L111) · [环境处理](https://github.com/deepseek-ai/deepseek-harness/blob/4b399c39a6d1479cd84ca591b4d7c88e24d38a96/packages/mcp/mcp-client/README.zh.md#L185)。

## TimeHelm 改造与验证

建议把可安装插件、工作者可用工具、管理者可调用能力、用户授权的外部账号和工作区访问分开建模。每次装配或热重载后，核对实际生效的插件树、角色工具集合及执行 guard；失效的 MCP 连接应明确呈现，避免把旧工具列表当成可用保证。工作者的 skill 正文、服务器指令和工具结果应记录其来源和版本；管理会话只获得任务所需的摘要与证据引用。具体权限策略和插件治理由 TimeHelm 实现，上游版本检查和命名空间不能替代隔离。
