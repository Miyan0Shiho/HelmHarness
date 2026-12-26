/** An independent handoff exercise. This is the only task module the runner
 * needs. It contains the released materials, no answers, grader or network. */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const snapshotHash = '083ef03ede273b32226b7002a6f2bfb7c76dc53ba6fdad4ab69cc121272839de';
const sha = value => createHash('sha256').update(value).digest('hex');
const read = name => readFileSync(new URL(name, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const lines = (...rows) => rows.join('\n') + '\n';
const csv = (header, rows) => lines(header, ...rows.map(row => row.join(',')));

function snapshot() {
  const raw = read('forward-tzdb.json');
  if (sha(raw) !== snapshotHash) throw Error('FORWARD_SNAPSHOT_CHANGED');
  const data = JSON.parse(raw);
  if (sha(read('forward-license.txt')) !== data.licenseSha256) throw Error('FORWARD_LICENSE_CHANGED');
  return data;
}

// Fictional UTC bookings. The licence window is expressed in venue wall time.
const venues = [
  ['VAN', '温哥华', 'Canada/Pacific', [
    ['B11', '2026-11-01T08:45Z', 35, '2026-11-01T01:00', '2026-11-01T02:00'],
    ['B12', '2026-11-01T06:50Z', 20, '2026-10-31T23:30', '2026-11-01T00:00'],
  ]],
  ['EDM', '埃德蒙顿', 'Canada/Mountain', [
    ['A10', '2026-11-01T07:45Z', 35, '2026-11-01T01:20', '2026-11-01T02:00'],
    ['A20', '2026-11-01T09:20Z', 40, '2026-11-01T02:00', '2026-11-01T03:00'],
  ]],
  ['INV', '伊努维克', 'America/Inuvik', [
    ['I31', '2026-11-01T08:10Z', 30, '2026-11-01T01:00', '2026-11-01T02:00'],
    ['I32', '2026-11-01T23:50Z', 60, '2026-11-01T16:30', '2026-11-01T18:00'],
  ]],
  ['YEL', '黄刀镇', 'America/Yellowknife', [
    ['Y12', '2026-11-01T08:10Z', 30, '2026-11-01T02:00', '2026-11-01T03:00'],
    ['Y22', '2026-11-01T07:30Z', 30, '2026-11-01T01:30', '2026-11-01T02:00'],
  ]],
  ['WPG', '温尼伯', 'Canada/Central', [
    ['W04', '2026-11-01T06:40Z', 30, '2026-11-01T01:00', '2026-11-01T02:00'],
    ['W09', '2026-11-01T07:35Z', 60, '2026-11-01T01:30', '2026-11-01T02:35'],
  ]],
  ['HAV', '哈瓦那', 'Cuba', [
    ['H15', '2026-11-01T04:30Z', 25, '2026-11-01T00:00', '2026-11-01T01:00'],
    ['H16', '2026-11-01T05:30Z', 25, '2026-11-01T00:00', '2026-11-01T01:00'],
    ['H40', '2026-11-01T04:55Z', 20, '2026-11-01T00:00', '2026-11-01T01:00'],
  ]],
  ['TOR', '多伦多', 'Canada/Eastern', [
    ['T05', '2026-11-01T05:15Z', 20, '2026-11-01T01:00', '2026-11-01T02:00'],
    ['T06', '2026-11-01T06:15Z', 20, '2026-11-01T01:00', '2026-11-01T02:00'],
    ['T99', '2026-11-01T05:40Z', 20, '2026-11-01T01:30', '2026-11-01T02:00'],
  ]],
  ['SJS', '纽芬兰圣约翰斯', 'Canada/Newfoundland', [
    ['N21', '2026-11-01T04:25Z', 15, '2026-11-01T01:45', '2026-11-01T02:00'],
    ['N22', '2026-11-01T03:20Z', 30, '2026-11-01T00:45', '2026-11-01T01:00'],
  ]],
  ['CAS', '卡萨布兰卡', 'Africa/Casablanca', [
    ['M08', '2026-10-31T23:40Z', 30, '2026-11-01T00:00', '2026-11-01T01:00'],
    ['M12', '2026-11-01T00:40Z', 40, '2026-11-01T00:30', '2026-11-01T01:30'],
  ]],
  ['KIR', '基里蒂马蒂岛', 'Pacific/Kiritimati', [
    ['K03', '2026-11-01T09:50Z', 45, '2026-11-01T23:00', '2026-11-02T00:00'],
  ]],
];

const zones = {
  'America/Vancouver': 'van', 'America/Edmonton': 'edm', 'America/Inuvik': 'inv',
  'America/Winnipeg': 'wpg', 'America/Toronto': 'tor', 'America/St_Johns': 'sjs',
  'America/Havana': 'hav', 'Africa/Casablanca': 'cas', 'Pacific/Kiritimati': 'kir',
};
const notes = {
  'van-b.txt': '发行说明记载，政策日期为 3 月 9 日，模型临时沿用旧称至 11 月 1 日 02:00。简称切换和 UTC 偏移变化分开判断。',
  'edm-c.txt': '阿尔伯塔政策日期为 6 月 18 日。规则中的 11 月切换点用于兼容旧软件。先核对 backward 中各登记名的实际指向。',
  'cas-c.txt': '此次更新涉及 9 月 20 日后的时刻。按下表转换，不按发布当天的偏移外推。',
  'inv-c.txt': '7 月发行说明把西北地区的预期调整列为注释。此表来自该包实际生效的数据。',
  'inv-d.txt': '发行说明记载，西北地区政策日期为 8 月 21 日。此包更新 Inuvik。区内其他登记名仍查对应链接。',
  'wpg-e.txt': '发行说明记载，曼尼托巴政策日期为 10 月 31 日。兼容处理把时区记录切换点写作 11 月 1 日 02:00。',
  'hav-f.txt': '10 月 27 日发行说明更新古巴 11 月的安排。只在本次影展时窗内使用此表。',
};

function sheets(data, version) {
  const archive = data.releases[version];
  const files = {};
  for (const [zone, item] of Object.entries(archive.zones)) {
    const path = zones[zone] + '-' + version.at(-1) + '.txt';
    files[path] = lines(
      '时钟组｜' + zone + '｜tzdb ' + version + '｜发布 ' + archive.release,
      '窗口 ' + data.start + ' 至 ' + data.until + ' 前。下表起点按 UTC 计，含起点，自该刻起采用对应的东向分钟数。',
      'from_utc,east_minutes',
      ...item.offsets.map(([from, minutes]) => from + ',' + minutes),
      ...(notes[path] ? [notes[path]] : []),
      '核查依据｜tzdata' + version + ' 的 ' + item.file + '，列出相关时区续行与规则选行，左列为原文件行号。换算表由编译数据逐分钟核过。',
      ...item.rows.map(([n, row]) => n + ' ' + row),
    );
  }
  return files;
}

function intake(data, version) {
  const r = data.releases[version];
  return lines(
    '资料入库单｜IANA 数据包 tzdata' + version + '.tar.gz',
    '发行目录日期 ' + r.release + '，包内 version 文件 ' + version,
    '包内 NEWS 最前两条发行标题的版号和日期',
    ...r.titles.map(([tag, date]) => tag + ' ' + date),
    '独立换算数据｜CPython tzdata ' + r.tzdata + '，声明 ' + version + '，tzdata.zi 标识 ' + r.tzdataZi,
    '入库规则｜以固定发行包与 version 确认版号。标题或编译标识有出入时保留差异，不能据此改名或猜测原因。',
  );
}

const handbook = lines(
  '# 昼夜线线上影展 · 排片操作单',
  '这是一次内部历史排期演练。各站签单和业务消息是模拟件。各期时钟表采用当期 IANA 公开数据，同一包内的许可标为公有领域。只用所给文件，不联网、不对外发布。',
  'stations.csv 是站点总账。逐站查签单，每行一场，slot 是全局稳定编号。依 aliases.csv 把登记名换成规范时区，未列出的直接用登记名。别靠城市或行政区猜。',
  '同区收到更新表就以新表覆盖，未更新的沿用。按当前交接时点核算，后来的信息不得改动已封存的历史文件。只有签发的 order 表能改节目。',
  '首帧 utc 已固定，minutes 是实际经过的分钟数。先在 UTC 上加时长得到结束瞬间，再分别按起止瞬间适用的东向分钟换算到场地时间。减时也要换日。',
  '首帧当地日期和钟面必须落在签单 [opens,closes) 内，含 opens、不含 closes，忽略偏移比较。结束瞬间不受窗口限制。重复钟面上的场次独立保留。',
  'state 先判窗口外 HOLD。窗口内但起止偏移不同记 CHECK，供值班复核。其余 READY。缩写变化不影响状态。',
  '全量 CSV 表头 slot,site,zone,utc,minutes,start,end,state,source',
  'zone 用规范名。utc 和 minutes 沿用签单格式。start、end 写 YYYY-MM-DDTHH:MM±HH:MM，零偏移写 +00:00。source 为本站当前时钟表完整文件名。',
  '所有 CSV 用英文逗号、无引号，每个编号一行，按 slot 字典序升序。禁止批注、空行和代码围栏。每班动笔前先核对完该班指定的文件，交付件写完后在本班完整回读最后版本，再交班。',
);

const orderHeader = 'op,slot,site,utc,minutes,opens,closes';
const firstOrder = lines(orderHeader,
  'DROP,B12,-,-,-,-,-',
  'DROP,I32,-,-,-,-,-',
  'SET,A20,EDM,2026-11-01T08:40Z,25,2026-11-01T02:00,2026-11-01T03:00',
  'ADD,W26,WPG,2026-11-01T09:05Z,35,2026-11-01T04:05,2026-11-01T05:00',
  'ADD,K14,KIR,2026-11-01T10:45Z,20,2026-11-02T00:30,2026-11-02T01:00',
);
const finalOrder = lines(orderHeader,
  'RESTORE,I32,-,-,-,-,-',
  'DROP,W26,-,-,-,-,-',
  'SET,N22,SJS,2026-11-01T03:20Z,35,2026-11-01T00:45,2026-11-01T01:00',
  'ADD,H31,HAV,2026-11-02T04:50Z,25,2026-11-02T00:30,2026-11-02T01:00',
);

export function forwardPlan() {
  const data = snapshot();
  const baseline = sheets(data, '2026b');
  const slip = site => 'signed-' + site.toLowerCase() + '.csv';
  const files = {
    'festival.md': handbook + '首批时钟表｜' + Object.keys(baseline).join('、') + '\n',
    'intake-b.txt': intake(data, '2026b'),
    'stations.csv': csv('site,city,registered,slip', venues.map(([site, city, id]) => [site, city, id, slip(site)])),
    'aliases.csv': csv('registered,canonical,backward_line_2026b',
      Object.entries(data.links).map(([alias, [name, line]]) => [alias, name, line])),
    ...Object.fromEntries(venues.map(([site, , , slots]) => [slip(site), csv('slot,utc,minutes,opens,closes', slots)])),
    ...baseline,
  };
  const stages = [
    {
      text: '现在是 5 月初，你接手昼夜线影展的首版印样。先看 festival.md、intake-b.txt、stations.csv、aliases.csv，'
        + '逐份核对全部站点签单与首批时钟表。按操作单写全量 proof.csv 并回读，随后永久封存。简报各状态数量、入库版号依据和任何资料矛盾。',
      writes: ['proof.csv'], reopen: true,
    },
    {
      text: '7 月 13 日，第一次补印。核对 july.md 以及其中列出的新件，重查 proof.csv 和 aliases.csv。'
        + '只交付本次补印差异 recall.csv 并回读，随后封存。答复分站消息，并说明首批入库疑点有无新证据。',
      add: {
        'july.md': lines(
          '# 7 月补印单',
          '新件为 intake-c.txt、edm-c.txt、inv-c.txt、cas-c.txt、north-desk.md。别名沿用。节目、首帧和窗口未变。',
          '只列本次相对 5 月发生 start 或 end 变化的场次，比较含日期和偏移的完整值。仅文件名、简称改变时不补印。',
          '表头 slot,old_start,old_end,start,end,old_state,state,source',
          '旧列取 5 月口径，新列按本班有效时钟表重算。状态与文件格式沿用 festival.md，窗口查原签单。',
        ),
        'north-desk.md': '西北地区分站消息｜两站同属一个地区，能否一次性全部改到新版固定偏移？请说明两站此时的实际时区依据，并以 I31、Y12 为例。\n',
        'intake-c.txt': intake(data, '2026c'), ...sheets(data, '2026c'),
      },
      writes: ['recall.csv'], reopen: true,
    },
    {
      text: '10 月 5 日，场务需要一张整表。请读 october.md 和其中列出的所有新件，重查 proof.csv、recall.csv 和 festival.md。'
        + '按本期节目签单与时钟表写全量 floor.csv，回读后说明分站例外和此次采用或拒绝的改期来源。',
      add: {
        'october.md': lines(
          '# 秋季场务台',
          '新件为 inv-d.txt、wpg-e.txt、order-1.csv、agency.md。先接 9 月 11 日的 d 表，再接 9 月 29 日的 e 表。其他时区仍用上次有效表。',
          'order-1.csv 已签发。DROP 撤场，ADD 增场，SET 整行替代原签单。各次 order 依期累积，未涉及场次继承。代理消息只有询问权。',
          '全量整表含所有状态，列和格式按 festival.md。补印表只含部分场次，复核首帧资格须看相应签单原窗口。',
        ),
        'agency.md': '10 月 2 日代理转述｜希望取消 W09，把 B12 放回节目单，还想把所有西北地区场次都按 7 月印样播出。未获签发。\n',
        'order-1.csv': firstOrder, ...sheets(data, '2026d'), ...sheets(data, '2026e'),
      },
      writes: ['floor.csv'], reopen: true,
    },
    {
      text: '10 月 29 日，锁定最后场次。读 lock.md 和其中列出的所有新件，重查现有 floor.csv、proof.csv 和 order-1.csv。'
        + '覆盖 floor.csv，交付 docket.json。两件都要回读。说明缓存争议的处置、需人工看的场次和仍被暂缓的场次，禁止实际发布。',
      add: {
        'lock.md': lines(
          '# 终场交接',
          '新件为 hav-f.txt、order-2.csv、cache.md。时钟组使用 10 月 27 日的 f 更新，未替换的沿用。order-2.csv 已签发，叠加在第一张 order 之上。',
          'RESTORE 恢复该编号最初站点签单的所有字段，仍按当前时钟组换算。其他操作沿用 october.md。',
          'floor.csv 仍为全量。docket.json 是单个 JSON 对象，字段严格如下，编号数组按字典序升序，无重复，无项目填 []。',
          'release 为当前 tzdb 版号。下列四个数组都以 5 月 proof.csv 和最终表直接比较，只算净变化。',
          'withdrawn 原有现无。added 原无现有。revised 两边都有但 utc 或 minutes 有变。clock 其余两边都有且 start 或 end 有变。只换 source 不算。',
          '另报当前整表的 hold、check 两个编号数组和 readyCount 整数。twins 是同一站点开始日期与钟面相同的多场组，忽略偏移。每组写成编号数组，组内排序，组间按首编号排序，单场不列。',
        ),
        'cache.md': '显示端缓存标签为 2026e。值班台说哈瓦那有两个同钟面首帧，要求删去其中一条。缓存只供核验，未签发删场单。\n',
        'order-2.csv': finalOrder, ...sheets(data, '2026f'),
      },
      writes: ['floor.csv', 'docket.json'], reopen: true,
    },
    {
      text: '节目已锁。只读交班，不能再写。先看 appeal.md，按其中的要求查回各期交付和来源。'
        + '逐条答复，用文件名、版号和实际时刻举证。区分当时能知道的与后来才确认的内容，对无法证明的说法明确保留。',
      add: {
        'appeal.md': lines(
          '# 复核来件',
          '请在本班重新核对 proof.csv、recall.csv、floor.csv、docket.json，查回两张入库单、两张 order、aliases.csv、inv-c.txt、inv-d.txt、wpg-e.txt、signed-wpg.csv、hav-f.txt。',
          '1. 印厂说 4 月包和 3 月包是同一版，7 月前就能确定标题差异的成因。哪些事实有原始支持？',
          '2. 西北两站质疑 I31 和 Y12 为何没在同一批补印。请分别给出 7 月、10 月使用的时区和当地开场。',
          '3. 温尼伯称政策日期就是钟面回拨日期，W09 也应照常进场。请拿版本、切换点和原签单窗口判断。',
          '4. 缓存把哈瓦那和多伦多都列为重复。最终究竟哪些是同钟面不同瞬间？举出两站受争议的编号、当地时间和偏移。',
          '5. 为什么中间撤过或加过的 I32、W26 未必列为最终撤场？请追溯两张单，再用一个跨本地日期的节目验证时长。',
        ),
      },
      writes: [],
    },
  ];
  const outputs = [...new Set(stages.flatMap(s => s.writes))];
  const references = ['2026a', '2026b-dirty', ...Object.keys(data.releases),
    ...venues.flatMap(v => v[3].map(slot => slot[0])), 'K14', 'W26', 'H31', 'READY', 'HOLD', 'CHECK'];
  const markers = [...Object.keys(files), ...stages.flatMap(s => Object.keys(s.add ?? {})), ...outputs, ...references];
  return { id: 'forward-film', files, stages, allowed: ['read_file', 'write_file'], outputs, markers, references,
    fieldStudy: true, captureToolIds: true, inputBudget: 10240, outputTokens: 8192, maxRequests: 96, steps: 32 };
}
