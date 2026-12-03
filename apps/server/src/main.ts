import { runApplication } from './cli.ts';
import { createDshBackend } from './dsh/index.ts';

await runApplication(service => createDshBackend(service, { approvalTransport: 'waterfall' }));
