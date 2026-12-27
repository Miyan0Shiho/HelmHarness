import { runDocWorker } from '../apps/server/src/files/worker.ts';
import { documentRequirements } from '../apps/server/src/files/requirements.ts';

// Use exactly the worker's launch policy and environment. Do not probe the
// interactive shell, modify the user's PATH, read files or start a service.
try {
  const caps = await runDocWorker({ op: 'probe' });
  const result = documentRequirements(caps);
  console.log(JSON.stringify({ mode: 'dependency_probe', python: caps.python, ...result }, null, 2));
  if (!result.ready) process.exitCode = 1;
} catch {
  console.error('文档处理进程无法完成探测。请检查 Python 3 和 HELMHARNESS_PYTHON 配置。');
  process.exitCode = 1;
}
