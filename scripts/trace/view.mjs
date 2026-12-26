#!/usr/bin/env node
/** Compile a checked export to self-contained offline HTML. No server, CDN or remote UI assets. */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { asLines, portableFormat, readExport, referencedEvidence, sha, verify } from './format.mjs';
import { diagnose } from './diagnose.mjs';
import { chooseFile, mount } from './viewer-client.mjs';
import { toolGuidance } from './local-guidance.mjs';
import { localTables } from './local-tables.mjs';
import { wholeReadBody } from './local-read-receipt.mjs';
import { localSourceEvidence, localEvidenceReuse } from './local-source-evidence.mjs';
import { localReceiptAudit } from './local-receipt-audit.mjs';
import { localSummaryClaims } from './local-summary-claims.mjs';
import { localWriteChecks } from './local-write-checks.mjs';
import { textToolSignal } from './local-text-tools.mjs';
import { localReadCounts } from './local-read-counts.mjs';
import { localCitations } from './local-citations.mjs';
import { localInputHistory, inputHistoryRange } from './local-input-history.mjs';
import { localReadDestinations, readDestinationRange } from './local-read-destinations.mjs';
import { localSplits } from './local-splits.mjs';
import { localSplitTrail } from './local-split-trail.mjs';
import { localRevisions } from './local-revisions.mjs';
import { historicalReasoning, identifierLeads, literalPath, localMatches } from './local-search.mjs';

// Physical slicing is a publishing boundary. A partial HTML must not contain
// later events, unused evidence, final state, global totals or names of sources.
export function snapshot(bundle, limit) {
  verify(bundle);
  const full = bundle.manifest.through;
  const through = limit ?? full;
  if (!Number.isSafeInteger(through) || through < 0 || through > full) throw new Error('INVALID_CURSOR');
  return frameWindow(bundle, through);
}

// Call only on a verified snapshot. A private volume must never claim session-wide accounting.
export function frameWindow(bundle, through, after = 0) {
  const full = bundle.manifest.through;
  const restricted = through < full || after > 0;
  // Only the lower boundary is safe to keep in a physical prefix.
  const start = after || bundle.manifest.range?.after;
  const rows = bundle.events.filter(r => r.traceSeq > after && r.traceSeq <= through);
  return { through, restricted, data: {
    // A single sentinel keeps the analyser in prefix mode without disclosing the future waterline.
    manifest: { through: restricted ? through + 1 : full, scope: bundle.manifest.scope,
      ...(Number.isSafeInteger(start) && start > 0 ? { range: { after: start } } : {}) },
    overview: restricted ? {} : bundle.overview,
    events: rows, evidence: referencedEvidence(rows, bundle.evidence),
  } };
}

function unpackPacket() {
  const encoded = document.getElementById('packet').textContent;
  let bytes;
  if (typeof Uint8Array.fromBase64 === 'function') bytes = Uint8Array.fromBase64(encoded);
  else {
    const binary = atob(encoded);
    bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  }
  return JSON.parse(new TextDecoder().decode(bytes));
}

function hash(text) { return createHash('sha256').update(text).digest('base64'); }
function source(file) { return readFileSync(new URL(file, import.meta.url), 'utf8').replaceAll('\r\n', '\n'); }
const chooser = `<section id="chooser">
  <div class="reader-logo"><svg viewBox="0 0 32 32" aria-hidden="true" width="32" height="32"><rect width="32" height="32" rx="8" fill="#007468"/><path d="M7 10h8l3 3h7M7 16h18M7 22h8l3-3h7" fill="none" stroke="white" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"/></svg><b>HelmHarness</b><span>离线查看器</span></div>
  <h1>打开一次运行的记录</h1>
  <p>从工作台「运行观测」导出会话或单轮记录。这里可以从一次文件变更追到工具审批、模型请求和当时可见的依据。</p>
  <div id="drop">
    <svg viewBox="0 0 68 52" aria-hidden="true" width="64" height="50"><g fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M4 42V10h20l7 7h29v10" /><path d="M6 44l6-21h52l-6 21Z" fill="#d8eeea"/><path d="M23 30h22m-24 7h15"/></g></svg>
    <strong>拖入一份日志，或从本机选择</strong>
    <small>JSON / JSONL　·　至多 84 MiB</small>
    <input type="file" id="choose" accept=".json,.jsonl" hidden>
    <button id="browse" type="button">选择日志文件</button>
    <label><input type="checkbox" id="from-start" checked> 从首条事件逐步查看</label>
    <div id="load-status" role="status" aria-live="polite"></div>
  </div>
  <p class="reader-note">数据只在本页处理，不会上传、请求模型或执行工具。打开后先看记录范围。完整性校验能发现文件改动，不能证明来源可信。</p>
</section>`;
export function page(frame) {
  const engine = source('./diagnose.mjs').replace(/^export function (diagnose|confirmedLocalStops)\(/gm, 'function $1(');
  if (/^\s*(import|export)\s/m.test(engine)) throw new Error('ANALYSER_NOT_STANDALONE');
  const picker = frame == null;
  const js = ('"use strict";\n' + engine + '\n' + (frame?.local ? localMatches.toString() + '\n' + literalPath.toString() + '\n' + identifierLeads.toString() + '\n' + historicalReasoning.toString() + '\n' + wholeReadBody.toString() + '\n' + localRevisions.toString() + '\n' + localTables.toString() + '\n' + localCitations.toString() + '\n' + localSplits.toString() + '\n' + localSplitTrail.toString() + '\n' + localInputHistory.toString() + '\n' + inputHistoryRange.toString() + '\n' + localReadDestinations.toString() + '\n' + readDestinationRange.toString() + '\n' + localReadCounts.toString() + '\n' + localSummaryClaims.toString() + '\n' + localSourceEvidence.toString() + '\n' + localEvidenceReuse.toString() + '\n' + localWriteChecks.toString() + '\n' + textToolSignal.toString() + '\n' + localReceiptAudit.toString() + '\n' + toolGuidance.toString() + '\n' : '') + mount.toString() + '\n' + (picker
    ? portableFormat.toString() + '\n' + chooseFile.toString() + '\nchooseFile(mount,diagnose,portableFormat());\n'
    : unpackPacket.toString() + '\nmount(unpackPacket(),diagnose,typeof localMatches === "function" ? localMatches : null,typeof literalPath === "function" ? literalPath : null,typeof identifierLeads === "function" ? identifierLeads : null,typeof historicalReasoning === "function" ? historicalReasoning : null,typeof localRevisions === "function" ? localRevisions : null,typeof localTables === "function" ? {tables:localTables,citations:localCitations,splits:localSplits,trail:localSplitTrail,guidance:toolGuidance,history:localInputHistory,range:inputHistoryRange,destinations:localReadDestinations,readRange:readDestinationRange,readCounts:localReadCounts,claims:localSummaryClaims,audit:localReceiptAudit,evidence:localSourceEvidence,reuse:localEvidenceReuse,writes:localWriteChecks,textToolSignal} : null);\n'
  )).replaceAll('\r\n', '\n');
  const css = source('./viewer.css');
  if (/<\/script/i.test(js) || /<\/style/i.test(css)) throw new Error('INVALID_LOCAL_UI_SOURCE');
  const encoded = picker ? '' : Buffer.from(JSON.stringify(frame)).toString('base64');
  return `<!doctype html>
<html lang="zh-CN"><head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'sha256-${hash(js)}'; style-src 'sha256-${hash(css)}'; form-action 'none'; base-uri 'none'; connect-src 'none'; object-src 'none'; worker-src 'none'; frame-src 'none'">
<meta name="referrer" content="no-referrer">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>HelmHarness · 运行复盘</title>
<style>${css}</style></head>
<body>
${picker ? chooser : ''}
<div id="reader"${picker ? ' hidden' : ''}>
<header><div class="brand"><svg viewBox="0 0 32 32" aria-hidden="true" width="29" height="29"><rect width="32" height="32" rx="8" fill="currentColor"/><path d="M7 10h8l3 3h7M7 16h18M7 22h8l3-3h7" fill="none" stroke="white" stroke-width="2.3" stroke-linecap="round" stroke-linejoin="round"/></svg>
<b>HelmHarness</b><span class="divider"></span><span>运行复盘</span></div>
<div class="toplinks"><span class="local">本地只读</span>${picker ? '<button id="new-file">换文件</button>' : ''}<button id="overview">全程概览</button><button id="scope">来源与限制</button></div></header>
<main>
${frame?.local ? '<aside class="private-banner">仅限本机阅读　·　此页含模型原文、工具参数及另行授权的输入。请勿转发。</aside>' : ''}
${frame?.recording ? '<details id="recording" class="expand"><summary id="coverage"></summary><div id="volumes"></div><div id="recorded"></div></details>' : ''}
<div class="heading"><div><h1 tabindex="-1" id="headline">读取证据</h1><p id="subhead"></p></div>
<div class="mode"><button id="report" title="只含当前已揭示部分的分析，可能包含获准标记">保存分析</button><button id="walk">逐步揭示</button><button id="full">全部记录</button></div></div>
<div id="stats"></div>
<div id="scrub">
  <div class="row"><button id="prev" aria-label="上一条">←</button><button id="next" aria-label="下一条">→</button>
    <button id="nextq">到下次请求</button><span id="cursor"></span></div>
  <input type="range" id="slider" step="1" min="0" aria-label="已揭示事件数">
  <form id="jump"><input id="where" placeholder="Q8 或 #195" aria-label="跳转到请求或事件" maxlength="22"><button>定位</button></form>
</div>
<p id="boundary"></p>
${frame?.local ? `<details id="follow" class="expand">
  <summary>追踪原文中的一个词　·　输入、推理、正文和工具</summary>
  <form id="locate" autocomplete="off">
    <input id="literal" type="search" maxlength="256" aria-label="原文关键词" placeholder="输入编号、路径或原句" required autocomplete="off" spellcheck="false">
    <button>逐次查找</button><button type="reset">清除</button><button type="button" id="scan-ids">查找输入中未见的编号</button><button type="button" id="scan-history">查找历史推理保留的旧编号</button><button type="button" id="scan-revisions">比较文件的两次写入</button><button type="button" id="scan-materials">核对表格、引用和摘要切口</button><button type="button" id="scan-deliveries">核对交付和读回</button>
  </form>
  <p>区分大小写。仅检索已揭示的消息文本、工具定义、参数及模型返回。短语按字面、不重叠计数。每字段至多摘两处，每栏至多十二处。旧消息和回执可能重复携带同一个词。未录与未命中分开显示。</p>
  <div id="id-leads" role="status"></div><div id="local-count" role="status"></div><div id="local-path"></div><div id="local-rows"></div>
</details>` : ''}
<section class="board">
 <nav id="tabs" aria-label="复盘角度"></nav>
 <aside><div class="filter"><input id="find" type="search" placeholder="筛选已揭示的记录" aria-label="筛选已揭示记录"><span id="matches"></span></div>
 <div id="list" aria-label="记录列表"></div></aside>
 <article id="focus" tabindex="-1"></article>
</section>
<details class="memo"><summary>复盘笔记 <small>只保留在当前页面内存中</small></summary>
  <p>写下此时能证明的结论、证据号和仍缺的事实。继续揭示后可再核对。关闭页面前请下载笔记。</p>
  <textarea id="note" aria-label="复盘笔记" placeholder="当前证据支持哪些结论？怎样证伪？"></textarea>
  <div class="row"><button id="remember">记下当前判断</button><button id="save">下载笔记</button><span id="saved"></span></div>
  <div id="notes"></div>
</details>
<footer>HH TRACE / 01　·　正文和参数均视为不可信数据。复盘不会重放工具或发起模型请求。</footer>
</main>
<dialog id="help"><button id="close">关闭</button><h2>来源与限制</h2><div id="limitations"></div></dialog>
</div>
<noscript>请在本地浏览器中启用 JavaScript 以读取记录。</noscript>
<script id="packet" type="application/octet-stream">${encoded}</script>
<script>${js}</script></body></html>`;
}

export function build(input, dest, cursor) {
  const { bundle, sourceHash } = readExport(input);
  const frame = snapshot(bundle, cursor);
  const result = diagnose(frame.data, frame.through);
  const html = page(frame);
  const output = resolve(dest);
  mkdirSync(output, { mode: 0o700 });
  const files = {};
  const write = (file, text) => {
    writeFileSync(join(output, file), text, { flag: 'wx', mode: 0o600 });
    files[file] = sha(text);
  };
  write('index.html', html);
  write('report.json', JSON.stringify(result, null, 2) + '\n');
  if (!frame.restricted) write('events.jsonl', asLines(bundle));
  // A blind reviewer should not be able to identify the full answer by looking up a known hash.
  const identity = frame.restricted ? { prefixHash: sha(JSON.stringify(frame)) } : { sourceHash };
  write('files.json', JSON.stringify({ ...identity, through: frame.through, restricted: frame.restricted, files }, null, 2) + '\n');
  return { rows: frame.data.events.length, restricted: frame.restricted, through: frame.through, files };
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [input, output, cursor] = process.argv.slice(2);
  if (input === '--reader' && output && process.argv.length === 4) {
    writeFileSync(output, page(null), { flag: 'wx', mode: 0o600 });
    console.log('Offline reader created');
  } else {
    if (!input || !output || process.argv.length > 5 || cursor != null && !/^\d{1,16}$/.test(cursor)) {
      throw new Error('Usage: node scripts/trace/view.mjs INPUT NEW_DIRECTORY [through] | --reader NEW_FILE.html');
    }
    console.log(JSON.stringify(build(input, output, cursor == null ? undefined : Number(cursor))));
  }
}
