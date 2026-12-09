# scripts/desktop

本目录是 macOS 桌面 helper 的构建、只读冒烟与真实本机验证入口。

- `build-helper.mjs`：编译 `vendor/macos-desktop` 的 Swift helper，组装
  `HelmHarness Desktop Helper.app`，ad-hoc 签名并写 `current.json` 收据。
- `smoke.mjs`：只读探测 helper 的 capability/permission/app 列表，不请求权限。
- `build-fixture.mjs`：构建仅用于验证的真实窗口 fixture app。
- `verify-native.mjs`：启动自己的 fixture PID，按真实窗口编号选择可见窗口，
  观察 AX 与截图；`--act` 时验证按钮计数、键盘文字、回车、取消后的键盘和鼠标释放。
  每项动作从 AX 树或 fixture 收到的真实事件回读，不能只凭接口返回成功。
- `native-verify-lib.test.mjs`：窗口归属/可见性与截图签名的离线回归。

实机重跑：

```bash
node scripts/desktop/build-fixture.mjs
node scripts/desktop/verify-native.mjs --act
node --test --test-concurrency=1 scripts/desktop/native-verify-lib.test.mjs
```

默认不带 `--act` 只观察与截取自有窗口，不发送输入；运行时不重建或重签产品 helper，
避免改变它的 TCC 身份。可通过 `--helper <绝对可执行路径>` 指向主仓库已授权构建。
`--artifacts <目录>` 指定截图和 JSON 收据位置（默认 `output/desktop-native`）。收据保留
源提交、脚本/helper/fixture 的 SHA256、目标 PID、各项实际回读与退出码；缺权限退出2，
检查失败退出1；窗口/连接由本次进程清理。截图只覆盖 fixture 自身窗口。

构建要求：macOS 14+、Xcode Command Line Tools、Swift 6。签名身份默认 `-`
（ad-hoc）；发布构建可通过 `HELMHARNESS_DESKTOP_SIGN_IDENTITY` 指定已有证书，
本脚本不会创建或修改证书。Swift 编译默认 `-j 2`，可用
`HELMHARNESS_DESKTOP_SWIFT_JOBS` 调整；Node 测试建议
`node --test --test-concurrency=1 tests/desktop-helper-client.test.ts tests/desktop-tools.test.ts`.

生成物（`.fixture/`、`vendor/macos-desktop/bin/`、`vendor/macos-desktop/.build/`）
不进入版本库。
