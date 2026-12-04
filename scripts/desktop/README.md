# scripts/desktop

本目录是 macOS 桌面 helper 的构建、只读冒烟与真实本机验证入口。

- `build-helper.mjs`：编译 `vendor/macos-desktop` 的 Swift helper，组装
  `HelmHarness Desktop Helper.app`，ad-hoc 签名并写 `current.json` 收据。
- `smoke.mjs`：只读探测 helper 的 capability/permission/app 列表，不请求权限。
- `build-fixture.mjs`：构建仅用于验证的真实窗口 fixture app。
- `verify-native.mjs`：启动 fixture，经真实 helper 观察窗口；权限允许时截图，
  `--act` 时只对 fixture 按钮执行动作。

构建要求：macOS 14+、Xcode Command Line Tools、Swift 6。签名身份默认 `-`
（ad-hoc）；发布构建可通过 `HELMHARNESS_DESKTOP_SIGN_IDENTITY` 指定已有证书，
本脚本不会创建或修改证书。Swift 编译默认 `-j 2`，可用
`HELMHARNESS_DESKTOP_SWIFT_JOBS` 调整；Node 测试建议
`node --test --test-concurrency=1 tests/desktop-helper-client.test.ts tests/desktop-tools.test.ts`.

生成物（`.fixture/`、`vendor/macos-desktop/bin/`、`vendor/macos-desktop/.build/`）
不进入版本库。
