#!/usr/bin/env node
/** Offline recovery. Uses a chosen portable diagnostic export, never the app, database, environment or network. */
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, renameSync, rmdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { privateDirectory, readGrant } from './local-files.mjs';
import { attemptIndex, privateBook } from './local-book.mjs';
import { readExport } from './format.mjs';
import { readArchive } from './unpack.mjs';
import { snapshot } from './view.mjs';

export async function rebuildRecording(input, folder, { includePartial = false } = {}) {
  if (typeof includePartial !== 'boolean' || !input || !folder) throw Error('INVALID_RECORDING_OPTIONS');
  const directory = privateDirectory(folder);
  const grant = readGrant(directory);
  const index = attemptIndex(grant, includePartial);
  let archive, single;
  if (/\.jsonl\.gz$/i.test(input)) {
    // Validate the entire ordered archive and detect repeated attempts before
    // reading any private text. A callback before the seal is not a verified archive.
    archive = await readArchive(input, (_entry, _bytes, part) => index.observe(part));
    if (archive.mismatches.length) throw Error('ARCHIVE_METER_MISMATCH');
  } else {
    single = readExport(input).bundle;
    index.observe(single);
  }
  const staging = mkdtempSync(join(directory, '.building-'));
  const output = join(directory, 'rebuilt-' + randomUUID());
  try {
    const book = privateBook({ grant, index, directory, target: staging, includePartial });
    if (archive) {
      let offset = 0;
      const checked = await readArchive(input, async (entry, _bytes, part) => {
        if (entry.sha256 !== archive.parts[offset++]?.sha256) throw Error('ARCHIVE_CHANGED');
        await book.publish(snapshot(part), part.manifest.range.next !== null, part.manifest.size);
      });
      if (checked.sourceHash !== archive.sourceHash) throw Error('ARCHIVE_CHANGED');
    } else {
      await book.publish(snapshot(single), false, single.manifest.size);
    }
    if (!book.summary.matched) throw Error('NO_RECORDED_ATTEMPTS');
    renameSync(staging, output);
    return { ...book.summary, output: join(output, 'private.html') };
  } catch (err) {
    // Only remove generated files in our own new directory. Preserve every original companion.
    try {
      for (const name of readdirSync(staging)) {
        if (/^private(?:-\d+)?\.html$/.test(name)) unlinkSync(join(staging, name));
      }
      rmdirSync(staging);
    } catch { /* keep the original validation or IO error */ }
    throw err;
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const args = process.argv.slice(2);
  const help = 'node scripts/trace/local-rebuild.mjs <trace.json | trace.jsonl | trace.jsonl.gz> <private-review-directory> [--include-partial]';
  if (args.length === 1 && ['--help', '-h'].includes(args[0])) console.log(help);
  else if (args.length !== 2 && !(args.length === 3 && args[2] === '--include-partial')) {
    console.error(help);
    process.exitCode = 1;
  } else {
    try {
      const result = await rebuildRecording(args[0], args[1], { includePartial: args[2] === '--include-partial' });
      console.log('仅限本机阅读，含原文，请勿分享。');
      if (result.gaps && args.length === 2) {
        console.log('默认不展示中断片段。若要另行核对，可在刚才的命令末尾加 --include-partial。只有与诊断匹配的已保存片段能恢复。');
      } else if (result.prefixes) {
        console.log('可核对的中断片段仍计入缺口，不附输入，不能据此确认完整答复或费用。');
      }
      console.log(JSON.stringify(result));
    } catch (e) {
      // Filesystem and JSON parser errors can include paths and snippets of private content.
      const code = ['UNBOUND_RECORDING', 'NO_RECORDED_ATTEMPTS', 'RECORDING_SCOPE_MISMATCH', 'ARCHIVE_CHANGED',
        'ARCHIVE_METER_MISMATCH', 'PUBLIC_DIRECTORY', 'INVALID_LOCAL_RECORDING'].includes(e.message)
        ? e.message : 'INVALID_EXPORT_OR_IO';
      console.error('本机重建未完成。' + code);
      process.exitCode = 1;
    }
  }
}
