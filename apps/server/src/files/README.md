# 单个会话附件的删除与恢复

`DELETE /api/sessions/:id/files/:fileId` 只处理本会话的记录。`workspace_ref` 永远保留工作区原件。已经缺失的上传或粘贴文件可以移除失效记录。

`FilesStore.deleteFile` 先在 `files.sqlite` 取得写锁，检查删除恰好命中一行，再由 `deleteSessionFile` 校验托管目录、文件身份、长度和登记摘要。删除原名之前，在原目录创建随机的 `.helm-delete-*` 硬链接以保留原件和权限。删除失败回滚记录。提交失败时通过独占创建硬链接恢复原名，保留同名新文件。提交成功后再移除临时链接。

- 数据库繁忙或拒写时，先解除故障再重试。`FILE_DELETE_UNAVAILABLE` 表示无法创建保护链接，需核对文件系统的硬链接支持和目录权限。
- `FILE_CHANGED` 表示内容已变，先核对现存文件。`FILE_DELETE_ROLLBACK_FAILED` 表示无法安全放回原名，先保护现存文件和错误详情中 `backupName` 指向的同目录原件。
- `FILE_DELETE_CLEANUP_INCOMPLETE` 表示临时链接无法安全移除。`committed` 标明是否已删除记录。刷新附件列表并人工核验残留链接，整会话清理也会拒绝未知文件。

SQLite 和文件系统无法共同提交。进程被杀或断电可能留下上述临时链接，不能按前缀自动删除。路径校验与最终删除之间仍有外部进程抢占的窗口。

从仓库根目录运行 `node --test --test-concurrency=1 apps/server/tests/files-delete-one.test.ts apps/server/tests/files-delete.test.ts` 验证删除和故障重试。
