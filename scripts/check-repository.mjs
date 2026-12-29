import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { documentPythonCommand } from '../apps/server/src/files/worker.ts';

// Use the same trusted Python selection as the document worker. In
// particular python3.exe on Windows may be a Microsoft Store placeholder.
const python = documentPythonCommand();
const script = fileURLToPath(new URL('./check_repository.py', import.meta.url));
const result = spawnSync(python.file, [...python.args, script], { stdio: 'inherit', windowsHide: true });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
