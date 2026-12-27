# Windows 平台与文件工具复核

本记录对应 2026-12-27 UTC 的 `codex/audit-platform` 独立工作树。基线为 `e29cf95`，运行环境为 Windows、Node.js 24.24.0、pnpm 11.25.0。依赖按仓库锁文件离线安装。验证使用合成文件、测试进程和受控 Provider，没有发起在线模型请求。此前的[Windows 工作区验证](v0.6.0-windows-validation.md)保留其原始结论，集成进度见[工作状态](current.md)。

## 全量检查

| 被测提交 | 文档工作器 | Server 通过 / 失败 / 跳过 | Server 用时 |
| --- | --- | --- | --- |
| `e29cf95` | 宿主默认环境 | 381 / 70 / 7 | 449.0 秒 |
| `3d993c5` | 指定 CPython 3.12.16 | 466 / 2 / 7 | 978.1 秒 |
| `4b9feba` | 同一解释器 | 488 / 2 / 7 | 703.3 秒 |

三次 `pnpm check` 均执行了 265 项 runtime 测试，随后因 Server 失败退出。不能据此宣布整仓通过。第二、三次在启动前设置了 `HELMHARNESS_PYTHON`，指向已安装文档包且位于项目外的可信解释器。失败数量变化包含环境差异，不能把减少的 68 项全部归为代码修正。测试数量也随新增回归项而变化。

两项 M3 正向验收仍要求真实依赖。第一项在 DOCX 修改痕迹、表格内容和真实 PDF 预览通过后，因缺少 Office 渲染得到的 PNG 失败。第二项探测不到 `soffice`、`tesseract`、`pandoc`、`pdflatex` 与 `pymupdf`。缺依赖、输入损坏和路径越界的断言已拆成独立用例，避免前置依赖失败遮住后续负例。保留了 Office、OCR、Pandoc、LaTeX 和跨重启交付的原有成功要求。本机尚未完整验证这条链路，也未验证 macOS 和 Linux。

## 命令、终端与桌面

- Windows 没有实现受限执行所需的系统沙箱。受保护的服务会话和显式策略仍在启动前拒绝命令。正向验证使用已有的无保护路径兼容入口或可信 Hook。执行策略与宿主要求见[进程执行边界](../../apps/server/src/execution/README.md)。
- `c674fed` 使用 Git for Windows 与宿主直装的 CPython 建立 Job Object。验证覆盖管道、交互式 PTY、窗口调整、取消、超时、正常退出和子进程回收。Job Object 只管理进程生命周期。Windows 上不能把批准命令等同于获得文件或网络隔离能力。
- Hook 输出按字节设限。超过 128 KiB 时丢弃整份决策，允许阻断的同步事件拒绝继续。受控试验在修正前观察到长输出的前缀允许覆盖后续拒绝，修正后对应文件保持原样。
- `a7cc9d2` 给完整及分块到达的桌面协议帧施加相同的 UTF-8 字节上限。测试把上限设成 256 字节，检查超限后排队请求也不会继续发出。Windows 仅在指定测试助手的场景使用命名管道，未开放真实桌面控制。

## Windows 私有权限

新服务目录、配置临时文件、任务日志和新上传文件使用 Windows DACL。会话主库及 `files.sqlite` 的数据库、WAL 和共享内存文件在初次读库后、写入用户内容前逐项复核。已有用户目录的权限保持原样，其他辅助文件仍需可信的宿主目录。权限检查不能收回其他程序此前已打开的句柄。

`aea422d` 使用 Node Worker 与 PowerShell 子进程的匿名标准流复用核验程序。服务端仍对每次操作重新检查所有者、权限条目和文件身份。单个请求的响应需匹配专属标识。核验器 3 秒空闲退出，内部 12 秒超时，调用方最多等待 15 秒，失败后不会自动重放文件操作。`958359e` 的两个 Windows 用例覆盖响应错配、真实超时后的重新启动、空闲退出和 Node 所有者立即退出。

本机一次合成测量中，旧版每次启动进程，5 次单文件创建耗时中位数为 1082 毫秒。复用后连续创建 30 个文件，首次 748 毫秒，随后 29 次中位数约 5 毫秒。两批测试期间还有其他任务在运行，结果仅反映本机的短时连续写入。冷启动仍是同步开销。

## 文件、附件与制品

- `c2322ad` 对历史引用重新应用当前工作区及保护路径，核验普通文件、单一链接与已打开的句柄。将已登记图片和 PDF 改为指向工作区外的测试链接后，下载、预览和图片附件均拒绝，受控 Provider 调用次数为零。
- `96a8710` 在 `files.sqlite` 新增受管目录的设备与文件标识。清理会话时只处理属于该会话的上传副本和预览文件，保留工作区源文件与生成物。目录改向、同名替换、未知文件或跨会话记录会阻止危险删除并留下记录供重试。旧目录只有路径证据，按登记文件名核对。服务层的删除顺序和重试调度由集成分支另行验证。
- `1e6fa42` 限制文档工作器的返回值为 8 MiB。CSV、文本及 XLSX 只保留请求窗口中的行，数值统计仍覆盖完整列。XLSX 显式和隐式单元格地址在扩展稀疏行前检查格网边界。
- `f4a6ecc` 将生成、编辑和编译先写入私有临时目录，再校验结果、原目标和文件身份，以 64 KiB 分块复制并原子替换。并发保存、输出截断、取消、输出被替换成链接或工具失败时，原文件不应被覆盖。PDF 编译拒绝覆盖源文档。
- `4b9feba` 保留管理器内部的绝对路径。HTTP 列表及新增响应不再返回 `storedPath` 和 `filePath`，预览路径改为会话内 URL。模型工具回执指向工作区相对路径，成功回执只保留编译警告数量。已核对 Web 现有字段用途，未在此分支执行浏览器端到端验收。
- `f458892` 将整批校验放在写入前，登记使用一次 SQLite 事务。对照试验中，第二项损坏时，原先第一项已经登记并留下副本，修改后两项都未保留。强制在第二项插入时触发 SQLite 错误，确认先前的上传保留，失败批次的登记和新副本全部回滚。清理会复核文件身份和状态。工作区引用在等待期间发生变化，或服务已关闭时，待处理的批次不能提交。
- 同一批回归覆盖非法 Base64、标准及 URL 安全字母表、无填充格式、带参数的 data URL 和超长中文文件名。文件名按 UTF-8 字节数截断，保留常规扩展名，以便损坏的长文件名 PDF 仍接受格式检查。

文件系统改名与 SQLite 事务无法合成一次跨资源提交。进程被强制中断时仍可能留下未登记的副本或构建目录。没有足够归属证据的文件不能自动删除。Node 的路径校验与最终改名之间仍有短暂竞争窗口，外部渲染器按路径读取输入也不能当作文件沙箱。

## 后台任务

`0eede33` 在管道第一次请求 EOF 时就阻止后续输入。对照试验中，两次并发请求原本都成功，子进程收到了 `firstlate`。修正后第二次请求被拒绝，子进程只收到 `first`。原先第二次关闭请求返回时还有两个任务及日志目录，现在它等待同一轮回收，返回时任务数为零。单独替换一个日志、改写另一个日志并加入陌生文件后，原来的递归清理会将它们删除，新实现只移除未变的受管日志，保留其余内容。

任务结束会释放进程引用和日志句柄。已完整落盘的日志释放内存尾部，按需核验文件再读取。超出磁盘配额的日志仍为每个任务保留最近最多 128 KiB。配额约束磁盘用量，不能限制整个会话的内存总量。历史任务记录保留至关闭，日志不提供跨服务重启的恢复。

将 `好` 分块写入后，原实现第一次读取会消费半个字符，显示 `�`。修正后，字符补全前暂不移动游标。临时对照程序固定种子 `0x4b9feba`，生成 500 组多语言输入，改变分块、磁盘上限和读取页长。29,084 次分页读取与流式解码结果一致。仓库中的回归测试另覆盖单字节分页、恰好截在字符中间的配额、尾部反复回绕、跨任务配额与日志替换。

另一次本机微测量以单字节连续追加 150,000 次，落盘上限 1 KiB，内存尾部 128 KiB，核对头部、尾部和未落盘字节数。新旧实现交替运行三轮，原实现耗时 7,179、7,463 和 10,243 毫秒，环形缓冲区版本为 49、41 和 78 毫秒。这个用例专门测量极小分块，不能据此预测完整命令的提速幅度。

## 复验

在仓库根目录，按[开发说明](../development.md)配置工具。需要用宿主文档包时，在同一 PowerShell 会话内将 `HELMHARNESS_PYTHON` 设置为已安装解释器的绝对路径。以下命令均不要求在线模型账户。

```powershell
pnpm install --offline --frozen-lockfile
pnpm check
pnpm typecheck
pnpm check:architecture
pnpm check:docs
node --test --test-concurrency=1 apps/server/tests/files-batch.test.ts apps/server/tests/files-content.test.ts apps/server/tests/files-delete.test.ts apps/server/tests/document-output.test.ts apps/server/tests/task-lifecycle.test.ts apps/server/tests/tools-process.test.ts apps/server/tests/pty-process.test.ts apps/server/tests/private-path-worker.test.ts apps/server/tests/phase4-v050.test.ts
```

`0eede33` 的九个测试文件由同一次 Node 测试命令串行运行，合计 49 项通过，0 项失败，1 项沿用原有 macOS 沙箱条件跳过。`pnpm typecheck`、`pnpm check:architecture` 和 `pnpm check:docs` 分别通过。未在后两次代码提交上重复全量检查，集成结果需以实际集成提交为准。

## 文档能力复核

`921ff83` 基于 `b4b7522` 与 `88b0a9e` 的本地合并版本 `7ab19a2`。同一 Windows 主机与 CPython 3.12.16 上，临时禁用 `pdftoppm` 后获取真实依赖探测结果。旧版只对 PDF 识别列出 `tesseract` 和 `pymupdf`，修正后同时列出 `pdftoppm`。回归会逐一核对每个缺失项影响的全部操作。依赖探测不验证字体、OCR 语言包或转换结果。

`document-roundtrip.test.ts` 的 DOCX 和 XLSX 正向验收必须实际生成并重新打开文件。缺少模块的行为另用受控负例验证。重开管理器后核对登记、下载字节数、SHA-256 及磁盘原件，再检查修改痕迹、单元格、公式和图表数量。独立 PDF 回归验证下载和 Poppler 生成的 PNG 页面在重开后仍可读取。

中文 PDF 的标题、正文、表格文字与 XML 特殊字符经 pypdf 6.21.4 从文件重新提取，未做字形或版式目视验收。没有 pypdf 时，该用例可使用完整验收要求的 PyMuPDF。另用本地 pdfplumber 0.11.9 检查同规格的合成 PDF，读回两行 `ColA / ColB` 与 `Row1 / 42`。这项独立核对只确认输入存在可提取的表格。产品的 PyMuPDF 表格提取和 Tesseract OCR 仍须通过 `files.test.ts` 中的真实断言。

`pnpm check:documents` 返回非零，仍缺前述五项依赖。以下五个测试文件合计 21 项通过、2 项 M3 正向验收失败，零跳过。Server 类型、架构和文档检查分别通过，未重跑整仓检查。

```powershell
pnpm check:documents
node --test --test-concurrency=1 apps/server/tests/document-roundtrip.test.ts apps/server/tests/document-worker.test.ts apps/server/tests/document-output.test.ts apps/server/tests/files.test.ts apps/server/tests/phase4-v050.test.ts
```
