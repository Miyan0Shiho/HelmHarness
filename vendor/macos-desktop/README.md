# HelmHarness macOS desktop native helper（vendored）

独立 Swift 原生进程，负责 AX 观察、窗口截图、指针/键盘投递、held input 清理与
权限预检。它不链接或导入 HelmHarness Runtime、DSH Host/agent/LLM 内核。

来源、固定 SHA、逐文件适配与 MIT 许可见 `NOTICE.md`、`upstream.json`、
`LICENSE.cua-driver`。

## 结构

- `Sources/CuaNative/`：vendored 运行时源码（含 shared helper service 与 stdio
  diagnostic proxy）。品牌/路径/可执行名已改为 HelmHarness。
- `Package.swift`：Swift package，只保留可执行 target。
- `Info.plist`：bundle ID `com.helmharness.desktop-helper`，LSUIElement。
- `bin/darwin-<arch>/`：构建产物（不提交）。

## 构建

```bash
node scripts/desktop/build-helper.mjs
```

构建脚本会调用 `xcrun swift build`、组装 .app、`codesign --force --sign -`（或
`HELMHARNESS_DESKTOP_SIGN_IDENTITY`）并校验签名。helper 的权限归属由这个 .app
的 bundle 身份决定；首次授权需在系统设置中手动完成。

## 协议摘要

- 客户端计算 helper 可执行文件 SHA-256 作为 runtime key，启动
  `<helper> --ensure-shared --runtime-key ... --runtime-directory ...`。
- launcher 通过 LaunchServices 启动 .app 内的 helper service，并输出 ready 记录。
- 客户端连接 `<runtime-directory>/<key>.sock`，发送 protocol-1 hello，收到 ready
  后使用 JSON-lines `{id, method, params}` 请求；取消帧为
  `{type:"cancel", id}`。
- 单连接同一时刻处理一个操作；多个连接共享进程但各自持有 AX 身份与 app handle。
- 权限请求/打开系统设置的 host-only 操作保留在 helper 中，但 HelmHarness 客户端
  不暴露、不调用它们。
