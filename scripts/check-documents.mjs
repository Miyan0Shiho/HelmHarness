import { pathToFileURL } from 'node:url';
import { runDocWorker } from '../apps/server/src/files/worker.ts';
import { documentRequirements } from '../apps/server/src/files/requirements.ts';

// Match the worker's startup settings. Never print an executable path,
// exception message or raw worker output, which can contain private data.
const context = {
  mode: 'dependency_probe',
  pythonSelection: process.env.HELMHARNESS_PYTHON === undefined ? 'auto' : 'HELMHARNESS_PYTHON',
  pythonIsolated: process.platform === 'win32',
};

function failure(code) {
  switch (code) {
    case 'MISSING_DEPENDENCY':
      return { code, message: '无法启动文档处理进程。请确认 Python 3 可用，HELMHARNESS_PYTHON 应指向工作区外可信解释器的绝对路径。' };
    case 'WORKER_TIMEOUT':
      return { code, message: '文档依赖探测超时。请检查系统负载和 Python 模块启动耗时，稍后重试。' };
    case 'CANCELLED':
      return { code, message: '文档依赖探测已取消。' };
    default:
      return { code: 'WORKER_FAILED', message: '文档处理进程未返回有效的探测结果。请检查解释器和工作进程是否能正常运行。' };
  }
}

export async function probeDocuments(run = runDocWorker) {
  try {
    const caps = await run({ op: 'probe' });
    if (typeof caps?.python !== 'string' || !/^\d+\.\d+\.\d+(?:(?:a|b|rc)\d+)?\+?$/u.test(caps.python)) {
      return { ...context, ready: false, error: failure('WORKER_FAILED') };
    }
    const result = documentRequirements(caps);
    // A worker with an incomplete or incompatible schema has not proved any
    // dependency is absent. Only an explicit false counts as a negative probe.
    if (result.missing.some(name => caps.commands[name] !== false && caps.pythonPackages[name] !== false)) {
      return { ...context, ready: false, error: failure('WORKER_FAILED') };
    }
    const missingModules = result.missing.some(name => Object.hasOwn(caps.pythonPackages, name));
    return {
      ...context, python: caps.python, ...result,
      ...(missingModules ? {
        hint: '请确认当前解释器能导入所需模块。可在启动前用 HELMHARNESS_PYTHON 指定其他可信解释器。'
          + (context.pythonIsolated ? 'Windows 隔离模式不加载用户级 site-packages。' : ''),
      } : {}),
    };
  } catch (error) {
    return { ...context, ready: false, error: failure(error?.code) };
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const report = await probeDocuments();
  const output = JSON.stringify(report, null, 2);
  if (report.error) console.error(output);
  else console.log(output);
  if (!report.ready) process.exitCode = 1;
}
