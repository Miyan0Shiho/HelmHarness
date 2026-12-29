import { createRequire } from 'node:module';

// Check the actual server dependency and binding before building the UI.
// Avoid opening an existing data directory or running application migrations.
const require = createRequire(new URL('../apps/server/package.json', import.meta.url));
try {
  const Database = require('better-sqlite3');
  const db = new Database(':memory:');
  try {
    db.exec('CREATE TABLE probe(value INTEGER); INSERT INTO probe VALUES (1)');
    if (db.prepare('SELECT value FROM probe').pluck().get() !== 1) throw new Error('Unexpected SQLite result');
  } finally {
    db.close();
  }
  console.log('SQLite binding ready (' + process.platform + '-' + process.arch + ').');
} catch (error) {
  console.error('Cannot load or use the server SQLite binding on ' + process.platform + '-' + process.arch
    + ' with Node ' + process.version + '. See docs/development.md for supported binaries.');
  throw error;
}
