import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

const MAIN_PAGE = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>HelmHarness Browser Fixture</title>
  <style>
    body { font: 16px/1.5 -apple-system, system-ui, sans-serif; margin: 32px; color: #17202a; }
    h1 { font-size: 24px; margin: 0 0 16px; }
    button, input { font: inherit; padding: 8px 12px; margin-right: 8px; }
    #counter { font-size: 28px; font-weight: 700; color: #0b6e4f; margin: 8px 0 16px; }
    a { display: block; margin-top: 12px; color: #1d4ed8; }
    #echo { color: #6b21a8; font-weight: 600; }
  </style>
</head>
<body>
  <h1 id="heading">Browser Fixture</h1>
  <p>Agent and human share this page and its cookie jar.</p>
  <div id="counter">0</div>
  <button id="inc" type="button">Increment</button>
  <label for="name">Name</label>
  <input id="name" autocomplete="off">
  <p id="echo">name=</p>
  <a id="popup" href="/popup.html" target="_blank">Open popup tab</a>
  <a id="download" href="/download.txt" download>Download fixture</a>
  <a id="iframe-link" href="/iframe-host.html">Open iframe DENY test</a>
  <script>
    let count = 0;
    const counter = document.getElementById('counter');
    document.getElementById('inc').addEventListener('click', () => {
      count += 1;
      counter.textContent = String(count);
    });
    const input = document.getElementById('name');
    const echo = document.getElementById('echo');
    input.addEventListener('input', () => { echo.textContent = 'name=' + input.value; });
    document.cookie = 'fixture_session=alpha-1; path=/; SameSite=Lax';
  </script>
</body>
</html>`;

const POPUP_PAGE = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Fixture Popup</title></head>
<body>
  <h1>Popup surface</h1>
  <p id="popup-text">same context, second tab</p>
  <script>document.cookie = 'popup_seen=1; path=/; SameSite=Lax';</script>
</body>
</html>`;

const FRAMED_PAGE = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Framed Refusal</title></head>
<body><h1>This page refuses framing.</h1><p id="framed-text">X-Frame-Options DENY is active.</p></body>
</html>`;

const IFRAME_HOST_PAGE = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Iframe Host</title></head>
<body>
  <h1>Iframe host</h1>
  <p id="host-text">The next frame is expected to be blocked.</p>
  <iframe id="deny" src="/framed.html" width="480" height="200"></iframe>
</body>
</html>`;

const SCROLL_PAGE = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Scroll Fixture</title>
<style>
  body { margin: 0; font: 16px/1.5 -apple-system, sans-serif; }
  section { height: 700px; padding: 32px; box-sizing: border-box; }
  #one { background: #e0f2fe; }
  #two { background: #dcfce7; }
  #three { background: #fef3c7; }
  #bottom { background: #ede9fe; height: 400px; }
</style></head>
<body>
  <section id="one"><h1>Scroll fixture</h1><p>Section one.</p></section>
  <section id="two"><h2>Section two</h2></section>
  <section id="three"><h2>Section three</h2></section>
  <section id="bottom"><h2 id="scroll-marker">Bottom marker</h2></section>
</body>
</html>`;

const FRAME_EMBED_PAGE = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Cooperative Frame Host</title></head>
<body>
  <h1>Cooperative frame host</h1>
  <p id="embed-text">Same-origin fixture embedded below.</p>
  <iframe id="cooperative" src="/" width="480" height="320"></iframe>
</body>
</html>`;

const SLOW_PAGE = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Slow Fixture</title></head>
<body>
  <h1>Slow fixture</h1>
  <p id="slow-text">Waiting for a delayed node.</p>
  <script>
    setTimeout(() => {
      const node = document.createElement('div');
      node.id = 'delayed';
      node.textContent = 'delayed node arrived';
      document.body.appendChild(node);
    }, 1500);
  </script>
</body>
</html>`;

export interface FixtureServer {
  readonly origin: string;
  close(): Promise<void>;
}

export async function startFixtureServer(): Promise<FixtureServer> {
  const server = createServer((request, response) => {
    const url = request.url ?? '/';
    const path = url.split('?')[0] ?? '/';
    const common = {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
    };
    if (path === '/' || path === '/index.html') {
      response.writeHead(200, common);
      response.end(MAIN_PAGE);
      return;
    }
    if (path === '/popup.html') {
      response.writeHead(200, common);
      response.end(POPUP_PAGE);
      return;
    }
    if (path === '/framed.html') {
      response.writeHead(200, { ...common, 'x-frame-options': 'DENY' });
      response.end(FRAMED_PAGE);
      return;
    }
    if (path === '/iframe-host.html') {
      response.writeHead(200, common);
      response.end(IFRAME_HOST_PAGE);
      return;
    }
    if (path === '/scroll.html') {
      response.writeHead(200, common);
      response.end(SCROLL_PAGE);
      return;
    }
    if (path === '/download.txt') {
      response.writeHead(200, {
        'content-type': 'text/plain; charset=utf-8',
        'content-disposition': 'attachment; filename="fixture-download.txt"',
        'cache-control': 'no-store',
      });
      response.end('download fixture body' + String.fromCharCode(10));
      return;
    }
    if (path === '/frame-embed.html') {
      response.writeHead(200, common);
      response.end(FRAME_EMBED_PAGE);
      return;
    }
    if (path === '/favicon.ico') {
      response.writeHead(204, { 'cache-control': 'no-store' });
      response.end();
      return;
    }
    if (path === '/slow.html') {
      response.writeHead(200, common);
      response.end(SLOW_PAGE);
      return;
    }
    response.writeHead(404, common);
    response.end('<!doctype html><title>Not found</title><p>not found</p>');
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address() as AddressInfo;
  return {
    origin: 'http://127.0.0.1:' + String(address.port),
    async close() {
      await new Promise<void>((resolve, reject) => {
        server.close(error => (error === undefined ? resolve() : reject(error)));
      });
    },
  };
}
