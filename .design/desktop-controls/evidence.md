# 作者检查与交付证据

2026-12-07，隔离分支 `codex/v02-desktop-ui`。权限契约/服务端为 `4772e8f`，前端被测提交为 `53667f8dc4e403339e8a1ff924f1f5414d1dfc97`；前端源文件 SHA256 写入 `apps/web/test-results/desktop-controls/evidence.json`。本目录不保存个人桌面截图。

## 实际检查

Node26.14 下，生产 DSH shell + 生产 `DesktopControl`，本地 Playwright route fixture 替代原生 REST；未连接真实 Helper，未操作原生桌面、未读根 `.env`、未发产品模型/搜索/抓取/余额 API。

实际覆盖：关闭入口零桌面请求；打开只读 GET；显式权限检查及缺失指引、重新检查；接管/归还、正在处理时重复点击仅一次；释放按住输入；归还409后保留人类控制并重新读取再重试；隔离连接恢复；390px 无页面/内容横向溢出；Escape 回到入口；关闭与刷新后不轮询；切换会话；B→A→B 后迟到权限响应不回写；实际 DSH 暗色 token 与减少动态模式。

最终受控记录：首屏入口可见 1859.72ms；打开详情至状态可见 137.88ms；打开操作及250ms原生转场观测窗口的 CDP TaskDuration 增量116.55ms；本次 observer 最大 long task 55ms；记录70个资源请求、6,238,227传输字节。这里包含 DSH 壳和重新加载，不是新增控件独有负载，也不是通用性能保证。没有新增持续动画；关闭后的2.2秒窗口桌面请求增量0。

主测试日志：`/tmp/hh-desktop-ui-browser-53667f8.log`。证据 JSON、trace、截图在本工作树 `apps/web/test-results/desktop-controls/`；核心状态为 `02-agent.png`、`03-permissions-missing.png`、`04-human.png`、`05-return-error.png`、`06-quarantined.png`、`07-narrow.png`、`08-dark.png`。

作者实际查看了明/暗、权限缺失、390px截图：主体是当前控制者与主动作，下方权限行可读，长 Helper 路径默认折叠；390px 的详情、按钮与底部关闭均能呈现。接管后 header 明确显示“桌面已接管”，不只靠橙色提示。

## 发现与修正

- 初轮脚本把 Node26 的 PATH 只应用到构建命令，后续 `&& node` 使用系统 Node23；该次浏览器结果不作指定环境证据。脚本现显式断言 Node26，并以单一指定 Node 命令重跑通过。
- Node26 第一轮窄屏脚本在原生 sidebar 响应式收起动画中试图点击已经隐藏的会话行，超时。去掉这次多余导航，直接按当前真实“桌面”入口进入；重跑无横向溢出。
- 初轮截图在原生 Modal 转场中截取造成灰暗观感；最终截图关闭截图时动画，并在性能窗口实测原生转场后取图。

这些属于验收入口与截图时机修正，不冒充产品缺陷。失败日志 `/tmp/hh-desktop-ui-browser-node26.log` 与失败截图仍保留在生成物目录；最终成功 JSON 的源文件摘要用于核对。

## 未完成的独立范围

作者检查不能替代 Agent A/B。两位独立审查、轮间修改及最终组合工作台复验由主负责人安排，当前未声称已完成。原生 AX、真实截图、键鼠、取消后释放由主实机入口验证；本 UI fixture 不证明这些行为。没有做原生读屏器、触屏或完整无障碍符合性审计。
