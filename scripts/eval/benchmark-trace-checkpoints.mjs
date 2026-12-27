#!/usr/bin/env node
/** Offline experiment. Only the generated inventory's diagnostic database can
 * acquire a second connection. Do not use this as a production checkpoint policy. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';

const script = fileURLToPath(import.meta.url);
const openDriver = () => createRequire(new URL('../../apps/server/package.json', import.meta.url))('better-sqlite3');
const save = (name,data) => writeFileSync(name, JSON.stringify(data,null,2) + '\n', { flag:'wx', mode:0o600 });
const read = name => JSON.parse(readFileSync(name));
const digest = data => createHash('sha256').update(data).digest('hex');
const controls = ['baseline','paced','returned'];

function inventoryPath(path) {
  const actual = realpathSync(path);
  const parts = relative(realpathSync(tmpdir()),actual).split(sep);
  assert.equal(parts.length,3);
  assert.match(parts[0],/^helm-eval-[a-zA-Z0-9]{6}$/);
  assert.equal(parts[1],'data');
  assert.equal(parts[2],'diagnostics.sqlite');
  return actual;
}

// Keep the original 4 MiB automatic checkpoint. Try a PASSIVE checkpoint
// when 1,460 new 2 KiB frames are pending. A busy connection is never retried.
function assist({ path, buffer }) {
  const signal = new Int32Array(buffer);
  const Driver = openDriver();
  const db = new Driver(inventoryPath(path), {fileMustExist:true, timeout:0});
  db.pragma('trusted_schema=OFF');
  db.pragma('synchronous=NORMAL');
  db.pragma('secure_delete=ON');
  db.pragma('journal_size_limit=4194304');
  db.prepare('SELECT count(*) FROM capacity').get();
  parentPort.on('message', message => {
    if (message === 'close') {
      db.close();
      Atomics.store(signal,1,1);
      Atomics.notify(signal,1);
      parentPort.close();
      return;
    }
    const begin = performance.now();
    try {
      const [{log, checkpointed, busy}] = db.pragma('wal_checkpoint(NOOP)');
      if (busy) Atomics.add(signal,3,1);
      else if (log - checkpointed >= 1460) {
        const [check] = db.pragma('wal_checkpoint(PASSIVE)');
        Atomics.add(signal,2,1);
        if (check.busy) Atomics.add(signal,3,1);
        Atomics.add(signal,4,Math.round(1000 * (performance.now() - begin)));
      }
    } catch {
      Atomics.add(signal,5,1);
    } finally {
      Atomics.add(signal,6,1);
      Atomics.store(signal,0,0);
    }
  });
}

function summary(times) {
  const sorted = times.slice().sort((a,b) => a-b);
  const n = sorted.length;
  assert.ok(n);
  return {n, total:sorted.reduce((a,b) => a+b,0), high:sorted.filter(t => t > 30).length,
    p99:sorted[Math.floor(0.99*n)], max:sorted.at(-1)};
}

async function trial(out, sheets, mode) {
  const proto = openDriver().prototype;
  const {transaction,close} = proto;
  const active = new Map(), workers = [], commits = [], returns = [];
  function attach(db) {
    const path = inventoryPath(db.name);
    assert.equal(db.pragma('page_size',{simple:true}),2048);
    assert.equal(db.pragma('wal_autocheckpoint',{simple:true}),2048);
    if (mode === 'baseline') return null;
    const buffer = new SharedArrayBuffer(7 * Int32Array.BYTES_PER_ELEMENT);
    return {worker:new Worker(new URL(import.meta.url), {workerData:{tag:'inventory-checkpoint',path,buffer},execArgv:[]}),
      signal:new Int32Array(buffer)};
  }
  try {
    proto.transaction = function(fn) {
      const tx = transaction.call(this,fn), db = this;
      if (typeof db.name !== 'string' || basename(db.name) !== 'diagnostics.sqlite') return tx;
      return new Proxy(tx, { apply(target,self,args) {
        const batch = args[0];
        if (!Array.isArray(batch) || !batch[0]?.row) return Reflect.apply(target,self,args);
        if (!active.has(db)) active.set(db,attach(db));
        const t = performance.now();
        const output = Reflect.apply(target,self,args);
        const ms = performance.now()-t;
        const returned = batch.at(-1).row.kind === 'tool.returned';
        commits.push(ms);
        if (returned) returns.push(ms);
        const helper = active.get(db);
        if (helper && (mode === 'paced' ? commits.length % 12 === 0 : returned)
            && !Atomics.exchange(helper.signal,0,1)) helper.worker.postMessage('probe');
        return output;
      } });
    };
    proto.close = function(...args) {
      const helper = active.get(this);
      active.delete(this);
      if (helper) {
        const {worker,signal} = helper;
        worker.postMessage('close');
        Atomics.wait(signal,1,0,10000);
        assert.equal(Atomics.load(signal,1),1,'Checkpoint worker did not close');
        const [, , checkpoints, busy, micros, errors, probes] = signal;
        workers.push({probes, checkpoints, busy, micros, errors});
      }
      return close.apply(this,args);
    };
    process.argv = [...process.argv.slice(0,2),'--out='+out,'--measure=metadata','--sheets='+sheets];
    globalThis.fetch = async () => { throw Error('Network disabled'); };
    await import('./audit-endurance.ts');
    assert.equal(active.size,0);
    assert.equal(workers.length,mode === 'baseline' ? 0 : sheets > 1 ? 2 : 1);
  } finally {
    proto.transaction = transaction;
    proto.close = close;
    for (const helper of active.values()) if (helper) await helper.worker.terminate();
  }
  const data = read(join(out,'result.json')), last = data.slices.at(-1);
  assert.equal(last.retainedCalls,sheets*24);
  assert.equal(last.retainedTokens,data.fixtureUnits);
  assert.equal(data.slices.length,sheets);
  assert.equal(returns.length,sheets*23);
  for (const s of data.slices) assert.ok(!s.gaps.length && !s.dropped && !s.removed);
  const traffic = readFileSync(join(out,'traffic.json'));
  save(join(out,'checkpoints.json'), {mode,workers,commits:summary(commits),returns:summary(returns),
    ms:data.slices.reduce((n,s)=>n+s.runMs,0),
    workload:{lock:data.lockDigest, calls:data.calls, rows:last.rows, shape:digest(traffic),
      reports:digest(JSON.stringify(data.slices.map(s=>s.report))), tokens:data.fixtureUnits, commits:commits.length}});
}

function median(values) {
  const a = values.slice().sort((x,y)=>x-y);
  const m = Math.floor(a.length/2);
  return (a[m]+a[a.length-1-m])/2;
}

export function checkpointComparison(samples, mode) {
  assert.ok(samples.length && controls.slice(1).includes(mode));
  const {workload} = samples[0].baseline;
  for (const sample of samples) {
    for (const key of ['baseline',mode]) {
      const entry = sample[key];
      assert.equal(entry.mode,key);
      assert.deepEqual(entry.workload,workload,'Different workload or retained results');
      for (const worker of entry.workers) assert.equal(worker.errors,0,'Checkpoint observer failed');
    }
  }
  function compare(pick) {
    const a = samples.map(s=>pick(s.baseline)), b = samples.map(s=>pick(s[mode]));
    const ratios = b.map((t,i)=>100*(t/a[i]-1));
    assert.ok(a.every(t=>t>0) && ratios.every(Number.isFinite));
    return {baseline:median(a), assisted:median(b), pairedPct:median(ratios),
      minPct:Math.min(...ratios), maxPct:Math.max(...ratios),
      faster:ratios.filter(x=>x<0).length};
  }
  const tail = pick => samples.reduce(([a,b],s)=>[a+pick(s.baseline),b+pick(s[mode])],[0,0]);
  return {workload, submitMs:compare(x=>x.ms), commitMs:compare(x=>x.commits.total),
    commitP99Ms:compare(x=>x.commits.p99), returnMs:compare(x=>x.returns.total),
    returnP99Ms:compare(x=>x.returns.p99), commitsOver30Ms:tail(x=>x.commits.high),
    returnsOver30Ms:tail(x=>x.returns.high)};
}

function run(out,sheets,mode,pairs) {
  mkdirSync(dirname(out),{recursive:true,mode:0o700});
  mkdirSync(out,{mode:0o700});
  const samples = [], started = new Date().toISOString();
  for (let i=0; i<pairs; i++) {
    const order = [0,3].includes(i%4) ? ['baseline',mode] : [mode,'baseline'];
    const sample = {order};
    for (const key of order) {
      const path = join(out,(i+1)+'-'+key);
      const child = spawnSync(process.execPath,[script,'--out='+path,'--trial='+key,'--sheets='+sheets],
        {stdio:['ignore','ignore','inherit']});
      if (child.error) throw child.error;
      assert.equal(child.status,0,'Checkpoint trial failed');
      sample[key] = read(join(path,'checkpoints.json'));
      console.log(JSON.stringify({pair:i+1,mode:key,ms:sample[key].ms}));
    }
    samples.push(sample);
  }
  const comparison = checkpointComparison(samples,mode);
  save(join(out,'comparison.json'),{source:'offline',node:process.version,platform:process.platform,
    started,sheets,mode,pairs,comparison,samples});
  console.log(JSON.stringify(comparison));
}

if (!isMainThread && workerData?.tag === 'inventory-checkpoint') assist(workerData);
else if (isMainThread && process.argv[1] && resolve(process.argv[1]) === script) {
  const args = process.argv.slice(2);
  assert.ok(args.every(s=>/^--(?:out=.+|sheets=\d+|pairs=\d+|mode=(?:returned|paced)|trial=(?:baseline|paced|returned))$/.test(s)));
  assert.equal(new Set(args.map(s=>s.split('=')[0])).size,args.length);
  const get = key => args.find(s=>s.startsWith('--'+key+'='))?.slice(key.length+3);
  const out = resolve(get('out') ?? join('output','checkpoints-'+randomUUID()));
  const sheets = Number(get('sheets') ?? 26), pairs = Number(get('pairs') ?? 4);
  assert.ok(Number.isSafeInteger(sheets) && sheets > 0 && sheets <= 26);
  assert.ok(Number.isSafeInteger(pairs) && pairs > 0 && pairs <= 20);
  if (get('trial')) {
    assert.ok(!get('pairs') && !get('mode') && get('out'));
    await trial(out,sheets,get('trial'));
  } else run(out,sheets,get('mode') ?? 'returned',pairs);
}
