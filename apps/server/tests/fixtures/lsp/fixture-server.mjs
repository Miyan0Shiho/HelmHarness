import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

let buffer = Buffer.alloc(0);
const documents = new Map();
const cancelFile = process.env.LSP_FIXTURE_CANCEL_FILE;
const externalFile = process.env.LSP_FIXTURE_EXTERNAL_FILE;
const protectedFile = process.env.LSP_FIXTURE_PROTECTED_FILE;

function send(message) {
  const body = Buffer.from(JSON.stringify(message), 'utf8');
  process.stdout.write('Content-Length: ' + body.length + '\r\n\r\n');
  process.stdout.write(body);
}

function respond(id, result) { send({ jsonrpc: '2.0', id, result }); }
function fail(id, code, message) { send({ jsonrpc: '2.0', id, error: { code, message } }); }

function range(line = 0, character = 0) {
  return { start: { line, character }, end: { line, character: character + 1 } };
}

function hoverOrHang(id, params) {
  const uri = params?.textDocument?.uri;
  const text = documents.get(uri) ?? '';
  if (text.includes('HANG')) return;
  respond(id, { contents: { kind: 'markdown', value: 'fixture hover' }, range: range() });
}

function definitionOrCrash(id, params) {
  const uri = params?.textDocument?.uri;
  const text = documents.get(uri) ?? '';
  if (text.includes('CRASH')) { process.exit(7); }
  if (text.includes('EXTERNAL') && typeof externalFile === 'string') {
    respond(id, [{ uri: pathToFileURL(externalFile).href, range: range() }]);
    return;
  }
  if (text.includes('PROTECTED') && typeof protectedFile === 'string') {
    respond(id, [{ uri: pathToFileURL(protectedFile).href, range: range() }]);
    return;
  }
  respond(id, [{ uri, range: range() }]);
}

function dispatch(message) {
  if (message.method === 'initialize') {
    respond(message.id, {
      capabilities: {
        textDocumentSync: 1,
        definitionProvider: true,
        referencesProvider: true,
        hoverProvider: true,
        implementationProvider: false,
      },
    });
    return;
  }
  if (message.method === 'shutdown') { respond(message.id, null); return; }
  if (message.method === 'exit') { process.exit(0); }
  if (message.method === 'textDocument/didOpen') {
    documents.set(message.params.textDocument.uri, message.params.textDocument.text);
    return;
  }
  if (message.method === 'textDocument/didChange') {
    documents.set(message.params.textDocument.uri, message.params.contentChanges[0].text);
    return;
  }
  if (message.method === 'textDocument/didClose') {
    documents.delete(message.params.textDocument.uri);
    return;
  }
  if (message.method === 'textDocument/hover') { hoverOrHang(message.id, message.params); return; }
  if (message.method === 'textDocument/definition') { definitionOrCrash(message.id, message.params); return; }
  if (message.method === 'textDocument/references') { respond(message.id, []); return; }
  if (message.method === '$/cancelRequest') {
    if (typeof cancelFile === 'string') appendFileSync(cancelFile, String(message.params.id) + '\n');
    return;
  }
  if (typeof message.id === 'number') fail(message.id, -32601, 'Unhandled method ' + message.method);
}

process.stdin.on('data', chunk => {
  buffer = Buffer.concat([buffer, chunk]);
  for (;;) {
    const headerEnd = buffer.indexOf('\r\n\r\n');
    if (headerEnd === -1) return;
    const header = buffer.subarray(0, headerEnd).toString('ascii');
    const match = /Content-Length: (\d+)/i.exec(header);
    if (match === null) { process.exit(2); }
    const length = Number(match[1]);
    const bodyStart = headerEnd + 4;
    if (buffer.length < bodyStart + length) return;
    const body = buffer.subarray(bodyStart, bodyStart + length).toString('utf8');
    buffer = buffer.subarray(bodyStart + length);
    dispatch(JSON.parse(body));
  }
});

process.stdin.resume();

// Keep the fixture file URL import used so module parsing is exercised.
pathToFileURL(import.meta.url);