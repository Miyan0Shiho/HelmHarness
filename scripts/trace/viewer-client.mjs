/** Compiled into the offline reader as a single function. No imports or dynamic evaluation. */
export function mount(frame, analyse) {
  'use strict';
  const $ = id => document.getElementById(id);
  const fmt = x => typeof x === 'number' ? x.toLocaleString('zh-CN', { maximumFractionDigits: 2 }) : '未知';
  const val = (s, fallback = '未知') => s == null || s === '' ? fallback : String(s);
  const bytes = n => n == null ? '未记录' : fmt(n) + ' B';
  const ms = n => n == null ? '未记录' : fmt(n) + ' ms';
  const short = s => s ? String(s).slice(0, 12) + '…' : '未知';
  const e = (tag, className, ...children) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    for (const child of children.flat()) if (child != null) node.append(child instanceof Node ? child : String(child));
    return node;
  };
  const el = (...items) => e('div', '', ...items);
  const row = (...items) => e('div', 'row', ...items);
  const p = (...items) => e('p', '', ...items);
  const pre = s => e('pre', 'excerpt', s);
  const h = s => e('h3', '', s);
  const tag = (s, tone = '') => e('span', 'tag ' + tone, s);
  const empty = s => e('div', 'empty', s);
  function btn(text, action, cls = '') {
    const n = e('button', cls, text);
    n.type = 'button';
    n.addEventListener('click', action);
    return n;
  }
  const details = (title, ...contents) => e('details', 'expand', e('summary', '', title), ...contents);
  function fields(pairs) {
    return e('dl', 'pairs', ...pairs.map(([k, v]) => el(e('dt', '', k), e('dd', '', v ?? '未知'))));
  }
  function box(title, ...items) { return e('section', 'block', h(title), ...items); }
  const raw = v => details('查看结构化字段', e('pre', 'raw', JSON.stringify(v, null, 2)));
  const terms = {
    completed: '已完成', failed: '失败', interrupted: '中断', cancelled: '已取消', running: '执行中', waiting_approval: '等待审批',
    answer: '主循环', summary: '压缩摘要', memory: '后台记忆', unknown: '证据不足', skipped: '已跳过',
    pending: '待收口', missing: '用量缺失', conflicting: '用量冲突', settled: '已核算', provisional: '暂报',
    notDispatched: '未派发', approved: '已批准', denied: '已拒绝', superseded: '被插话替代',
    entered: '已进入执行器', returned: '已返回', threw: '执行抛错', no_return: '未见返回', error: '出错',
    change_observed: '观测到变更', no_invocation: '未调用', no_change_recorded: '无变更记录',
    seen: '可见', absent: '确认未见', lost: '离开输入', restored: '重新可见',
    sdk: 'SDK 派发', forwarded: '经守卫转发', projection: '运行时投影', replay: '离线回放', guarded: '受控转发',
    stop: '正常结束', length: '到达输出上限', tool_calls: '工具提案', provider_protocol: '协议异常',
    missing_arguments: '工具参数缺失', incomplete_arguments: '参数 JSON 残缺', no_finish: '缺少结束原因',
    auto_budget: '预算触发', manual: '手动', mode: '权限模式', prefix: '压缩前缀', retained: '保留尾部',
    denial_conflict: '与拒签冲突', matching_change: '有对应变更', earlier: '更早历史',
    removed_before_summary: '进入摘要前被裁剪', denied_argument_only: '唯一出处为被拒提案',
    summary_new_tool_line: '摘要新增工具样式行', summary_transcript_syntax: '摘要仿写了对话记录',
    summary_conflicts_with_denial: '摘要成功提示与拒签冲突', summary_size_inconsistent: '压缩估算不符',
    provider_missing_arguments: '工具流没有参数', provider_incomplete_arguments: '工具参数残缺',
    output_limit: '输出达到上限', projected_overflow_blocked: '超预算输入已拦截', projected_overflow_sent: '超预算输入已发送',
    unconfirmed_execution: '执行结果未知', changed_before_throw: '抛错前已改动文件',
    longer_wait_than_execution: '执行后等待较长', usage_conflict: '用量不一致', missing_usage: '缺少用量',
    repeated_pre_hook: '前置 Hook 重复', repeated_permission: '权限检查重复', repeated_prepare: '重复准备',
    cursor_restricted: '只读至当前游标', position_limit: '重复位置超限', clipped_tags: '标记明细不全',
    expired: '详情过期', inherited: '继承历史', legacy: '旧会话', dropped: '存在丢行', corrupt: '记录损坏',
    journal_ahead: '业务记录领先', capped: '超出保留上限', not_started: '未开始', disabled: '停采',
    'model.requested': '构造请求', 'provider.attempted': '进入适配器', 'provider.finished': '适配器收口',
    'transport.dispatched': 'SDK 派发', 'transport.forwarded': '守卫转发', 'transport.headers': '收到响应头',
    'provider.progress': '流片段快照', first_content: '首次正文', first_tool: '首次工具片段', first_opaque: '首个非正文片段',
    interrupted_attempt: '中断时请求未收口', sample: '进度抽样',
    'usage.observed': '收到用量', 'tool.decision': '工具决策', 'tool.executing': '开始执行', 'tool.returned': '执行返回',
    'tool.effect': '文件与检查点', 'context.sources': '输入来源', 'context.budget': '预算评估',
    'context.compaction': '压缩计划', 'context.segment': '摘要分段', 'journal.link': '业务记录',
    'session.opened': '会话开始', 'session.resume': '重启恢复', 'request.duplicate': '重复提交', 'control.changed': '控制状态',
    forwarded_input_changed: '转发输入变化，原因未记录', forwarding_conflict: '转发声明与实测不符',
    sdk_message_count_changed: 'SDK 消息条数变化', instruction_render: '运行指令', request_instructions: '请求指令',
    summary_segment: '摘要分段', journal_position: '历史位置和版本一致', summary_slot: '仅知摘要位置',
    summary_envelope: '已安装摘要与封装版本一致', hook_tail: 'Hook 附加', unique_version: '唯一匹配版本',
    ambiguous: '多个匹配版本', same_observed: '可比字段相符', normalized: '空白格式转换',
    incomplete: '编码方式未记录', count_changed: '条数不同', workspace_normalized: '替换临时工作区路径',
    unchanged: '守卫确认原样转发', empty_to_null: '空串转 null', empty_encoding_unknown: '空正文的编码未知',
    role: '角色', content: '正文', proposals: '工具提案', call: '回执调用', parts: '内容块', shape: '格式',
    opaque_length: '不透明部分长度', user: '用户', assistant: '助手', tool: '工具', system: '系统',
    before: '执行前', after: '执行后', fits: '足够', compact: '需压缩', changed: '变化',
    runtime: '运行时', capture_gap: '采集缺口', ledger_inconsistent: '统计对账不符', detail_unavailable: '详情不可用',
    catalog_unavailable: '字典不可用', tag_outside_scope: '范围外标记', redefined_marker: '标记含义冲突',
    validate: '校验', pre_hook: '前置 Hook', policy: '策略', permission: '权限', prepare: '准备',
    approval: '审批', post_hook: '后置 Hook', delivery: '回执', hook: '扩展', granted: '已准许',
    allow: '放行', ask: '需审批', valid: '有效', ready: '就绪', processed: '已处理',
  };
  const tr = x => x == null ? '未知' : Object.hasOwn(terms, x) ? terms[x] : String(x);
  const tone = v => ['error', 'threw', 'failed', 'denied', 'interrupted', 'denial_conflict', 'lost', 'no_return'].includes(v)
    ? 'red' : ['completed', 'returned', 'approved', 'settled', 'seen', 'restored', 'matching_change'].includes(v)
      ? 'green' : ['unknown', 'pending', 'provisional', 'missing', 'conflicting'].includes(v) ? 'amber' : '';
  const flag = key => tag(tr(key), tone(key));
  const ids = ['q', 'a', 'm', 'x', 's'];
  const tabs = ['模型请求', '工具动作', '证据标记', '异常线索', '全部事件'];
  const { data, restricted } = frame;
  const all = data.events;
  const dict = new Map(data.evidence.map(d => [d.version, d]));
  const notes = [];
  let report, current, lookup, count, groups, selected, mode, pageStart, activeRows;
  const pageSize = 65;
  const doc = $('focus');
  const go = (tab, key) => {
    selected = { tab, key: String(key) };
    $('find').value = '';
    draw(true);
  };
  const link = s => s != null && lookup.has(s) ? btn('#' + s, () => go('s', s), 'link') : tag('未记录');
  const qLink = n => n != null && report.requests[n - 1] ? btn('Q' + n, () => go('q', n), 'link') : tag('未定位');
  const marker = label => btn(label, () => go('m', label), 'marker');
  const actionLink = a => btn('A' + (report.actions.indexOf(a) + 1) + '  ' + a.tool, () => go('a', report.actions.indexOf(a) + 1), 'link');
  const actionName = a => a.path.join(' / ') || a.tool;
  const detail = d => {
    if (!d || !['positions', 'reviewed', 'truncated'].includes(d.state)) return null;
    const item = dict.get(d.detail ?? d.version);
    return d.detail && d.version !== item?.contentVersion ? null : item;
  };
  function markers(labels, fallback = '没有可展示的匹配') {
    if (!labels.length) return p(fallback);
    const make = v => e('div', 'row tags', v.map(marker));
    return labels.length <= 15 ? make(labels) : el(make(labels.slice(0, 12)),
      details('再看 ' + (labels.length - 12) + ' 个标记', make(labels.slice(12))));
  }
  function referenced(v, title) {
    if (!v) return empty('没有描述符');
    const item = detail(v);
    const line = row(e('b', '', title), tag(short(v.version)), tag(bytes(v.bytes)));
    const body = item?.publicText == null ? null : pre(item.publicText);
    const positions = item?.tags?.length ? row(...item.tags.map(t => btn(t.label + ' · ' + t.start,
      () => go('m', t.label), 'marker'))) : null;
    return details(line, body, positions, item?.clipped ? p('位置数量已达上限，无法据此判断唯一来源。') : null,
      !body && !positions ? p('此处只有元数据，未附可读原文。') : null, raw(v));
  }
  const title = (over, name, ...badges) => el(e('div', 'over', over), row(e('h2', '', name), ...badges));
  const step = n => n == null ? '独立调用' : '第 ' + (n + 1) + ' 步';
  function buildLists() {
    const wrap = (key, label, title, hint, style, data, query = '') => ({
      key: String(key), label, title, hint, style, data,
      search: [label, title, hint, query].join(' ').toLowerCase(),
    });
    return {
      q: report.requests.map(q => {
        const a = q.tries.at(-1);
        const origin = a?.dispatches.at(-1)?.route === 'replay' ? '离线回放' : tr(q.origin);
        const status = a?.issue ? tr(a.issue) : a?.finish ? tr(a.finish) : tr(a?.state ?? 'pending');
        return wrap(q.q, 'Q' + q.q, tr(q.purpose) + ' · ' + step(q.step), origin + '  /  ' + status,
          a?.issue ? 'red' : q.purpose === 'summary' ? 'violet' : '', q,
          [q.purpose, q.tries.map(t => t.issue).join(' '), '#' + q.seq, ...q.visible].join(' '));
      }),
      a: report.actions.map((a, i) => wrap(i + 1, 'A' + (i + 1), actionName(a), a.tool + '  /  ' + tr(a.execution),
        tone(a.execution), a, [a.execution, a.approval, '#' + a.seq, ...a.proposed].join(' '))),
      m: report.markers.map(m => wrap(m.label, '↳', m.label, m.spans.map(t => tr(t.transition)).join(' → '),
        m.spans.some(t => t.transition === 'lost') ? 'amber' : '', m)),
      x: report.anomalies.map((x, i) => wrap(i + 1, '#' + x.seq, tr(x.code), x.code,
        /missing|conflict|capture|throw|overflow|unconfirmed/.test(x.code) ? 'red' : 'amber', x)),
      s: current.map(r => wrap(r.traceSeq, '#' + r.traceSeq, tr(r.kind), val(r.fields.type ?? r.fields.stage ?? r.fields.issue, r.kind),
        r.kind === 'capture.gap' || r.fields.issue ? 'red' : '', r,
        [r.kind, r.fields.tool, r.fields.status, r.fields.code, r.journalSeq ? 'J' + r.journalSeq : '', r.runId, r.eventId, r.modelCallId].join(' '))),
    };
  }
  function line(label, ...children) { return e('div', 'line', e('span', 'key', label), el(...children)); }
  function summaryView(s) {
    const blocks = [row(link(s.seq), tag(tr(s.trigger)), flag(s.result), s.terminal ? link(s.terminal) : null),
      fields([['压缩前缀', '[' + (s.prefix ?? []).join(', ') + ')'], ['保留尾部', '[' + (s.retained ?? []).join(', ') + ')'],
        ['分段', s.segments], ['替换检查点', s.replaced == null ? '未知' : s.replaced ? '是' : '否']])];
    if (s.size) blocks.push(line('投影估算', row(link(s.size.seq), fmt(s.size.before) + ' → ' + fmt(s.size.after) + ' Token',
      tag('系统消息 ' + fmt(s.size.system)), tag('保留 ' + fmt(s.size.suffix)))));
    for (const c of report.clips.filter(c => c.requests.some(n => s.requests.includes(n)))) {
      const removed = [...new Set(c.removed.map(z => z.label))];
      const heading = row(link(c.seq), e('b', '', c.path.join('/') || '工具结果'), '保留 ' +
        c.kept.map(([a, b]) => '[' + a + ', ' + b + ')').join(' ') + ' / ' + c.original, '来自', link(c.sourceSeq));
      blocks.push(el(heading, removed.length ? markers(removed) : p('未记录被切掉的已审标记。')));
    }
    for (const out of s.outputs) {
      if (!out.detected) continue;
      blocks.push(e('div', 'attention', row(link(out.seq), e('b', '', '摘要中出现仿工具记录'),
        tag(out.quoted ? '已加转述提示' : '没有转述提示', out.quoted ? 'green' : 'amber')),
        p('生成内容和原始执行记录分列。相同的回执文字不能锁定同一版文件。')));
      for (const item of out.claims.filter(t => t.form === 'call')) {
        blocks.push(row(tag(item.tool), flag(item.observation),
          item.inInput === false ? tag('原输入无此完整行', 'amber') : null,
          item.bytes != null ? tag(bytes(item.bytes)) : null));
        for (const l of item.links) blocks.push(line(tr(l.zone), row(link(l.proposal), flag(l.approval),
          link(l.resolved), l.entered ? row('执行', link(l.entered)) : '未见执行', l.changes.map(link))));
      }
      const original = lookup.get(out.seq)?.fields.generated;
      if (original) blocks.push(referenced(original, '原始摘要候选'));
    }
    return box('压缩与证据区间', ...blocks);
  }
  function boundaryView(d, name, transform) {
    if (!d) return null;
    const info = [row(link(d.before), '→', link(d.after), tag(tr(d.state), ['changed', 'count_changed'].includes(d.state) ? 'amber' : ''),
      d.toolsMatch === false ? tag('工具清单不同', 'amber') : null, transform ? tag(tr(transform)) : null)];
    if (d.state === 'count_changed') info.push(p('记录从 ' + d.from + ' 条变为 ' + d.to + ' 条，无法按位置直接比较。'));
    for (const t of d.changes) info.push(line('消息 ' + (t.index + 1), row(tag(tr(t.role)), t.parts.map(x => tag(tr(x))))));
    info.push(p('逐位置核对可比版本、角色、提案和长度。SDK 编码比较工具名称，转发再比较定义版本。标记相同不能证明内容完全相同。'));
    return details(name + ' · ' + tr(d.state) + (transform ? ' · ' + tr(transform) : ''), ...info);
  }
  function attemptView(a, i) {
    const v = a.usage;
    const s = a.stream;
    const info = [
      row(link(a.seq), flag(a.state), a.end ? link(a.end) : null, a.finish ? tag(tr(a.finish)) : null,
        a.issue ? tag(tr(a.issue), 'red') : null, a.error ? tag(tr(a.error)) : null),
      fields([['有效结束', a.terminal == null ? '待确认' : a.terminal ? '是' : '否'],
        ['输入 Token', fmt(v?.promptTokens)], ['输出 Token', fmt(v?.completionTokens)],
        ['其中推理计数', fmt(v?.reasoningTokens)], ['合计 Token', fmt(a.tokens)], ['输入缓存命中', fmt(v?.cachedPromptTokens)]]),
    ];
    if (a.reports.length) info.push(line('用量上报', row(a.reports.map(link), '同一次尝试只结算一次')));
    if (a.state !== 'settled' && a.state !== 'notDispatched') info.push(p('本次没有计入已核算合计。暂报的用量可能发生变化。'));
    for (const d of a.dispatches) {
      info.push(line('传输', row(link(d.seq), bytes(d.sdkBytes),
        d.forwarded ? row('→', link(d.forwarded), bytes(d.bytes)) : null, flag(d.route))),
        line('请求参数', row(tag(val(d.model)), tag(val(d.effort, '强度未知')), '输出上限 ' + fmt(d.maxOutput))),
        line('响应头', d.header ? row(link(d.header), 'HTTP ' + val(d.status)) : p('当前没有可核对的响应头。')));
      if (d.route === 'replay') info.push(p('这里的响应由本地样本提供。时延反映本机运行，Token 是随样本回放的计数。'));
      info.push(boundaryView(d.encoding, '投影到 SDK'), boundaryView(d.forwarding, 'SDK 到转发', d.transform));
      if (d.matchedMarkers === false) info.push(p('运行时投影与传输中的标记集合不同，请对照两条事件。'));
    }
    if (a.progress.length) info.push(details('已落盘的流进度 · ' + a.progress.length + ' 条',
      ...a.progress.map(p => row(link(p.seq), tag(tr(p.stage)), '第 ' + fmt(p.frames) + ' 帧', ms(p.ms)))));
    if (a.end == null && a.lastObservation != null)
      info.push(row(link(a.lastObservation), '以下为最后一次快照，结束和执行状态仍未确定。',
        a.observedFinish ? tag('当时已见 ' + a.observedFinish) : null));
    if (s.frames != null) info.push(fields([['响应头耗时', ms(s.headersMs)], ['首帧', ms(s.firstFrameMs)],
      ['首个正文', ms(s.firstContentMs)], ['首个非正文片段', ms(s.firstOpaqueMs)], ['首个工具片段', ms(s.firstToolMs)], ['末帧', ms(s.lastFrameMs)],
      ['总耗时', ms(a.durationMs)], ['帧数', fmt(s.frames)], ['正文字数', fmt(s.contentChars)], ['非正文字数', fmt(s.opaqueChars)]]));
    for (const slot of a.slots ?? []) info.push(line('工具槽 ' + slot.index, row(tag(val(slot.tool, '工具名未记录')),
      '参数 ' + fmt(slot.argumentChars) + ' 字符', slot.parts == null ? null : tag(fmt(slot.parts) + ' 段'),
      slot.offered == null ? null : tag(slot.offered ? '在工具清单内' : '未提供该工具'))));
    if (a.slotsTruncated) info.push(p('仅保留部分工具槽。'));
    const content = lookup.get(a.end)?.fields.output?.content;
    if (content?.chars) info.push(referenced(content, '对外回复'));
    return box('尝试 ' + (i + 1), ...info);
  }
  function requestView(q) {
    const run = report.runs.find(r => r.run === q.run);
    const related = report.actions.filter(a => a.run === q.run && a.step === q.step && a.seq > q.seq &&
      q.purpose === 'answer' && (!report.requests[q.q] || a.seq < report.requests[q.q].seq));
    const budget = report.budgets.filter(b => b.q === q.q);
    const source = report.instructions.findLast(s => s.run === q.run && s.step === q.step && s.seq < q.seq);
    const messages = lookup.get(q.wire ?? q.seq)?.fields.messages ?? [];
    const detailsOfMessages = [];
    for (const [i, m] of messages.entries()) {
      if (m.content) detailsOfMessages.push(referenced(m.content, (i + 1) + ' · ' + m.role));
      for (const c of m.calls ?? []) detailsOfMessages.push(referenced(c.arguments, (i + 1) + ' · ' + c.tool + ' 参数'));
      for (const b of m.parts ?? []) if (b.text) detailsOfMessages.push(referenced(b.text, (i + 1) + ' · 文本块'));
    }
    const replay = q.tries.some(t => t.dispatches.some(d => d.route === 'replay'));
    return [
      title('Q' + q.q + '  /  ' + step(q.step), tr(q.purpose), flag(q.origin), replay ? flag('replay') : null),
      row('构造', link(q.seq), q.wire ? row('传输', link(q.wire)) : null, run ? row('所属运行', link(run.start)) : null,
        q.segment == null ? null : tag('分段索引 ' + q.segment)),
      ...q.tries.map(attemptView),
      !q.tries.length ? empty('目前只看到投影，没有看到适配器尝试。') : null,
      related.length ? box('接下来的工具提案', row(related.map(actionLink))) : null,
      ...report.summaries.filter(s => s.requests.includes(q.q)).map(summaryView),
      budget.length ? box('输入预算 · 本地估算', ...budget.map(b => el(
        row(link(b.seq), tag(tr(b.stage)), tag(tr(b.action)), '预计 ' + fmt(b.projected) + ' / 可用 ' + fmt(b.available)),
        fields([['窗口', fmt(b.window)], ['预留输出', fmt(b.output)], ['剩余', fmt(b.headroom)],
          ['记忆', fmt(b.memory)], ['后置输入', fmt(b.tail)], ['不透明部分', fmt(b.opaque)]])))) : null,
      source ? box('指令来源', row(link(source.seq), ...source.parts.filter(v => v.tokens || v.truncated).map(v =>
        tag(v.kind + ' · ' + fmt(v.tokens) + (v.truncated ? ' · 有截断' : ''))))) : null,
      box('当前输入 · ' + messages.length + ' 条消息',
        markers(q.visible, report.reviewed ? '本次未匹配标记。' : '未授权标记，无法判定具体内容。'),
        q.unavailable.length ? details('有 ' + q.unavailable.length + ' 个标记无法判定', markers(q.unavailable)) : null,
        p('这里只显示已审标记与已授权摘录。标记出现不能证明模型采纳了它。'),
        details('逐条追溯投影来源', ...q.inputs.map(m =>
          line('消息 ' + (m.position + 1), row(tag(tr(m.role)), tr(m.kind), m.source ? link(m.source) : null,
            m.journal ? tag('J' + m.journal) : null, m.envelope ? row('系统消息', link(m.envelope)) : null,
            m.budget ? row('预算', link(m.budget)) : null))),
          p('历史位置匹配要求消息角色、正文、调用和内容块版本一致。唯一版本仅为候选。私有推理未参与版本比较。')),
        details('按记录顺序看描述符与摘录', ...detailsOfMessages)),
      raw(q),
    ];
  }
  function actionView(a) {
    const proposal = lookup.get(a.seq)?.fields.calls?.find(c => c.call === a.call);
    const q = report.requests.findLast(q => q.purpose === 'answer' && q.run === a.run && q.step === a.step && q.seq < a.seq);
    const state = a.changes.length ? tag('已记录变化', 'green') : flag(a.disk);
    const written = a.changes.map(c => {
      const out = lookup.get(c.seq)?.fields.observed;
      return el(row(link(c.seq), tag(short(c.before)), '→', tag(short(c.after)), tag(bytes(c.bytes)),
        c.match == null ? null : tag(c.match ? '与拟写版本相同' : '和拟写版本不同', c.match ? 'green' : 'red')),
        out ? referenced(out, '观测到的文件') : null);
    });
    const repeated = report.repeats.find(t => t.seq === a.observedAt);
    const rawContent = lookup.get(a.returned)?.fields.rawResult;
    const receipt = lookup.get(a.observedAt)?.fields.content;
    return [
      title('A' + (report.actions.indexOf(a) + 1) + '  /  ' + step(a.step), actionName(a), flag(a.execution), state),
      row(q ? qLink(q.q) : null, link(a.seq), tag(a.tool), tag('J' + val(a.journal))),
      box('提案与决策', proposal ? referenced(proposal.arguments, '原始参数') : null,
        ...a.decisions.map(d => line(tr(d.stage), row(link(d.seq), flag(d.outcome), d.changed ? tag('参数有变动', 'amber') : null,
          d.source ? tag(tr(d.source)) : null, d.mode ? tag(tr(d.mode)) : null))),
        a.prompted ? line('人工审批', row(link(a.prompted), flag(a.approval ?? 'pending'), a.resolved ? link(a.resolved) : null,
          ms(a.approvalWaitMs))) : null),
      box('实际执行与副作用', row(a.entered ? row('执行器', link(a.entered)) : '尚未观察到执行器入口',
        a.returned ? row('返回', link(a.returned)) : null),
        a.capture.length ? row(...a.capture.map(c => row(tag(c.stage), link(c.seq)))) : null,
        ...written, a.disk === 'unknown' ? p('截至当前证据，无法确定实际副作用。') : null,
        fields([['执行耗时', ms(a.elapsedMs)], ['后处理', ms(a.postProcessMs)], ['就绪至入账', ms(a.readyToJournalMs)]])),
      box('工具回执', row(a.observedAt ? link(a.observedAt) : tag('待确认'), a.receipt ? tag(tr(a.receipt)) : null,
        a.error == null ? null : tag(a.error ? '错误回执' : '正常回执', a.error ? 'red' : 'green')),
        rawContent ? referenced(rawContent, '原始结果') : null, receipt ? referenced(receipt, '交付结果') : null,
        a.rawEqualsReceipt == null ? null : p(a.rawEqualsReceipt ? '原始结果和交付版本一致。' : '工具返回和实际交付的版本不同。'),
        a.nextReceiptQ ? line('原样再现', row(qLink(a.nextReceiptQ), flag(a.nextReceiptBoundary))) :
          p('当前未找到调用 ID 与回执版本均一致的后续输入。'),
        repeated ? line('重复读取', row(link(repeated.previous), '同路径同版本', bytes(repeated.bytes),
          repeated.afterCompression ? tag('其间发生了压缩') : null)) : null),
      raw(a),
    ];
  }
  function markerView(m) {
    const sources = report.actions.filter(a => a.responseTags.includes(m.label) || a.proposed.includes(m.label) ||
      a.changes.some(c => c.markers.includes(m.label)));
    const snippets = report.clips.filter(c => c.removed.some(t => t.label === m.label));
    const only = report.argumentOnly.filter(t => t.label === m.label);
    return [
      title('可见性  /  ' + m.spans.length + ' 个区间', m.label),
      p('以每次请求中最后观测到的输入为准。有转发记录时优先取转发内容，只有投影时仅说明运行时构造过。位置从 0 开始，按 UTF-16 计。'),
      box('按请求看变化', ...m.spans.map(s => e('div', 'band ' + tone(s.transition),
        row(flag(s.transition), qLink(s.first), s.last === s.first ? null : '至', s.last === s.first ? null : qLink(s.last),
          '首条观测', link(s.seq), flag(report.requests[s.first - 1].origin)),
        ...s.source.map(t => line(t.role, row(t.index == null ? '指令' : '消息 ' + (t.index + 1),
          '位置 ' + t.at, t.fromSeq ? link(t.fromSeq) : null, t.journal ? tag('J' + t.journal) : null))),
        ...s.priorClips.map(i => row('此前有裁剪', link(i)))))),
      snippets.length ? box('被裁剪的来源', ...snippets.map(c => el(
        row(link(c.seq), c.path.join(' / '), c.sourceSeq ? link(c.sourceSeq) : null),
        line('保留', c.kept.map(r => '[' + r.join(', ') + ')').join(' ')),
        line('被切掉', c.removed.filter(t => t.label === m.label).map(t => '[' + t.start + ', ' + t.end + ')').join(' ')),
        line('摘要请求', row(c.requests.map(qLink)))))) : null,
      only.length ? box('唯一位置在工具提案中', ...only.map(t => row(qLink(t.q), link(t.proposal),
        flag(t.decision ?? t.disposition), t.decisionSeq ? link(t.decisionSeq) : null))) : null,
      sources.length ? box('相关动作', row(sources.map(actionLink))) : null, raw(m),
    ];
  }
  function associations(r) {
    const qs = report.requests.filter(q => q.seq === r.traceSeq || lookup.get(q.seq)?.modelCallId &&
      lookup.get(q.seq).modelCallId === r.modelCallId || q.tries.some(t => t.id && t.id === r.attemptId));
    const actions = report.actions.filter(a => a.seq === r.traceSeq || a.run === r.runId &&
      (a.call === r.fields.call || a.prompted === r.traceSeq || a.resolved === r.traceSeq));
    const summary = report.summaries.find(s => s.id && s.id === r.compactionId);
    return row(...qs.map(q => qLink(q.q)), ...actions.map(actionLink),
      ...(summary?.requests ?? []).filter(n => !qs.some(q => q.q === n)).map(qLink));
  }
  function eventView(r) {
    const extras = [];
    const stack = [[r.fields, '']];
    while (stack.length && extras.length < 150) {
      const [obj, label] = stack.pop();
      if (obj && typeof obj === 'object') {
        if (obj.version && obj.state && obj.bytes != null) extras.push(referenced(obj, label));
        else for (const [k, v] of Object.entries(obj).reverse()) stack.push([v, (label ? label + ' · ' : '') + k]);
      }
    }
    const issue = report.anomalies.filter(t => t.seq === r.traceSeq);
    const position = current.indexOf(r);
    return [
      title('#' + r.traceSeq + '  /  ' + step(r.step), tr(r.kind), tag(r.fields.type ?? r.fields.stage ?? r.kind)),
      row(current[position - 1] ? row('上一条', link(current[position - 1].traceSeq)) : null,
        current[position + 1] ? row('下一条', link(current[position + 1].traceSeq)) : null,
        r.journalSeq ? tag('J' + r.journalSeq) : null, tag(r.captureMode ?? '未知模式')),
      associations(r),
      ...issue.map(t => btn(tr(t.code), () => go('x', report.anomalies.indexOf(t) + 1), 'marker')),
      fields([['运行', short(r.runId)], ['进程', short(r.processInstanceId)],
        ['事件', short(r.eventId)], ['请求', short(r.modelCallId)], ['尝试', short(r.attemptId)], ['派发', short(r.dispatchId)]]),
      ...extras, box('原始诊断事件', e('pre', 'raw', JSON.stringify(r, null, 2))),
    ];
  }
  function anomalyView(x) {
    const rowData = lookup.get(x.seq);
    const notes = {
      forwarded_input_changed: '同一派发在 SDK 和转发层的可比字段发生变化。旧导出没有记录转换原因，请分别检查两条输入。',
      forwarding_conflict: '转发层声明与实际观测的差异不相符。',
      output_limit: '结束原因是 length。请核对用量、工具参数和是否产生了有效回复。',
      provider_missing_arguments: '收到工具片段但没有参数，需继续核对是否生成可执行提案。',
      removed_before_summary: '原始结果中的已审标记落在裁剪区间内。核对摘要的实际输入，其他来源可能仍包含相同内容。',
      summary_new_tool_line: '生成的摘要含原输入没有的工具调用整行。该行不能作为实际执行的证据。',
      summary_conflicts_with_denial: '关联提案被拒绝。即使文字像成功回执，也要查执行器和版本变化。',
      summary_transcript_syntax: '摘要里的角色或工具样式行属于模型生成内容，需回到原始事件交叉核验。',
      longer_wait_than_execution: '返回至入账超过 30 ms 且超过执行时间的两倍。可检查同批次工具及后处理。',
      unconfirmed_execution: '已进入执行器，但当前尚无返回记录。中断不代表没有副作用。',
      changed_before_throw: '执行报错前已观察到文件变化。再次执行前应核实文件当前版本。',
      denied_argument_only: '标记在这次投影中的唯一可核查位置是被拒提案的参数。它不能证明执行过。',
    };
    return [title('线索  /  #' + x.seq, tr(x.code)), p(notes[x.code] ?? '这条规则只用于定位，请结合上下游事件核验。'),
      row(link(x.seq), ...x.evidence.map(link)), rowData ? associations(rowData) : null, raw(x),
      rowData ? box('触发事件', e('pre', 'raw', JSON.stringify(rowData.fields, null, 2))) : null];
  }
  const viewers = { q: requestView, a: actionView, m: markerView, x: anomalyView, s: eventView };
  function refreshList(centre) {
    const tab = selected.tab;
    const query = $('find').value.toLowerCase().trim();
    activeRows = groups[tab].filter(item => !query || item.search.includes(query));
    $('matches').textContent = fmt(activeRows.length) + ' 项';
    const index = activeRows.findIndex(r => r.key === selected.key);
    if (centre) pageStart = Math.max(0, Math.floor(index / pageSize) * pageSize);
    function page(dir) {
      pageStart = Math.max(0, pageStart + dir * pageSize);
      refreshList(false);
      $('list').scrollTop = 0;
    }
    const items = activeRows.slice(pageStart, pageStart + pageSize).map((item, i) => {
      const button = btn('', () => {
        selected.key = item.key;
        draw(false);
      }, 'item ' + item.style);
      button.append(e('span', 'num', item.label), el(e('b', '', item.title), e('small', '', item.hint)));
      if (i + pageStart === index) button.setAttribute('aria-current', 'true');
      return button;
    });
    if (pageStart) items.unshift(btn('上一页', () => page(-1), 'pager'));
    if (pageStart + pageSize < activeRows.length) items.push(btn('下一页', () => page(1), 'pager'));
    $('list').replaceChildren(...(items.length ? items : [empty(query ? '没有匹配项' : '此角度没有记录')]));
    if (centre) {
      const currentItem = $('list').querySelector('[aria-current=true]');
      $('list').scrollTop = currentItem ? Math.max(0, currentItem.offsetTop - $('list').clientHeight / 3) : 0;
    }
  }
  function draw(centre) {
    const tab = selected.tab;
    const match = groups[tab].find(r => r.key === selected.key);
    $('tabs').replaceChildren(...ids.map((id, i) => {
      const b = btn(tabs[i], () => go(id, groups[id][0]?.key ?? ''));
      b.setAttribute('aria-pressed', String(id === tab));
      b.append(e('span', '', fmt(groups[id].length)));
      return b;
    }));
    refreshList(centre);
    const nodes = match ? viewers[tab](match.data) : [empty('当前没有记录可看。可以调整游标或切换复盘角度。')];
    doc.replaceChildren(...nodes.filter(v => v != null));
    doc.scrollTop = 0;
    if (match && count === all.length && mode === 'full') {
      try { history.replaceState(null, '', '#' + tab + encodeURIComponent(match.key)); } catch { /* optional local anchor */ }
    } else if (location.hash) {
      try { history.replaceState(null, '', location.href.split('#')[0]); } catch { /* opaque file origin */ }
    }
  }
  function screen() {
    const t = report.totals, c = report.counts;
    const stat = (name, number, hint, style = '') => e('div', 'stat ' + style, e('span', '', name),
      e('strong', '', fmt(number)), e('small', '', hint));
    const isReplay = report.requests.some(q => q.tries.some(a => a.dispatches.some(d => d.route === 'replay')));
    const kind = isReplay ? '离线回放' : report.scope === 'run' ? '运行' : '会话';
    $('headline').textContent = kind + ' · ' + (report.partial ? '逐步复盘' : tr(report.outcome));
    $('subhead').textContent = fmt(report.runs.length) + ' 段运行　/　' + fmt(report.captured) + ' 条诊断事件　/　' +
      fmt(report.reviewed) + ' 个已审标记' + (report.inherited ? '　/　有继承历史' : '');
    $('stats').replaceChildren(
      stat('模型请求', t.modelCalls, '主循环 ' + c.answer + '　摘要 ' + c.summary + '　记忆 ' + c.memory),
      stat('已核算 Token', t.totalTokens, '暂报另计 ' + fmt(t.provisionalTokens), t.provisionalTokens ? 'amber' : ''),
      stat('实际执行', c.executed, '提案 ' + c.proposed + '　拒签 ' + c.denied + '　文件变化 ' + c.effects),
      stat('压缩生效', c.storedCompactions, '重复读回 ' + report.repeats.length + ' 次'),
      stat('异常线索', report.anomalies.length, '逐项核对原始事件', report.anomalies.length ? 'amber' : ''));
    const warning = report.gaps.filter(g => g !== 'cursor_restricted');
    $('boundary').textContent = (restricted ? '文件已物理截断，只能看到本次提供的证据。' : mode === 'walk'
      ? '逐步模式只控制显示。对外盲审请用带截止序号的导出。' : '按事件先后复盘。序号可能跨会话跳号。') +
      (warning.length ? '　证据限制　' + warning.map(tr).join('、') : '');
    $('limitations').replaceChildren(
      p('本页只使用附带的脱敏导出。事件序号跨会话递增。Q 和 A 是当前导出内的请求与动作编号。'),
      p('工具提案、批准、实际进入执行器、返回、文件变化和回执是不同事实。缺失事件不能当作操作没有发生。'),
      p('显式转发或 SDK 派发只说明观测到相应边界。未证明远端一定执行。用量依据响应，无账单确认。'),
      p('标记只覆盖已授权文本和参数。未采集原始协议或私有推理。版本标识仅在对应范围内可比较。'),
      p('完整页面包含当前导出中的所有事件。逐步模式可以回退，笔记保留在内存。做盲审时应另外生成物理截断页。'),
      box('当前可用的统计', fields([['派发', t.dispatches], ['有效结束', t.terminals], ['已核算', t.settled],
        ['未收口', t.pending], ['进程段数', report.processes.length], ['重复提交', report.duplicate.length]])),
      ...report.runs.map(r => row(linkInDialog(r.start), flag(r.outcome), tag(r.steps + ' 步'), ms(r.elapsedMs))),
      ...report.gaps.map(flag));
  }
  function linkInDialog(seq) {
    return btn('#' + seq, () => { $('help').close(); go('s', seq); }, 'link');
  }
  function reveal(n, target, walk = n < all.length) {
    count = Math.max(0, Math.min(n, all.length));
    mode = walk ? 'walk' : 'full';
    current = all.slice(0, count);
    lookup = new Map(current.map(r => [r.traceSeq, r]));
    const through = count === all.length ? frame.through : current.at(-1)?.traceSeq ?? 0;
    report = analyse(data, through);
    groups = buildLists();
    $('cursor').textContent = '#' + through;
    $('slider').value = count;
    $('prev').disabled = !count;
    $('next').disabled = $('nextq').disabled = count === all.length;
    $('walk').setAttribute('aria-pressed', String(walk));
    $('full').setAttribute('aria-pressed', String(!walk));
    screen();
    if (target && groups[target.tab]?.some(r => r.key === String(target.key))) go(target.tab, target.key);
    else if (current.length) go('s', current.at(-1).traceSeq);
    else go('s', '');
    $('notes').replaceChildren(...notes.filter(m => m.through <= through).map(m => el(tag('#' + m.through), pre(m.note))));
    $('saved').textContent = '';
    $('where').value = '';
    $('where').setCustomValidity('');
  }
  function showAll() {
    const match = /^#([qamxs])([A-Za-z0-9_.-]{1,64})$/.exec(location.hash);
    const last = all.findLast(r => r.kind === 'model.requested');
    const q = all.filter(r => r.kind === 'model.requested').length;
    reveal(all.length, match ? { tab: match[1], key: match[2] } : last ? { tab: 'q', key: q } : null, false);
  }
  $('walk').onclick = () => reveal(Math.min(1, all.length), null, true);
  $('full').onclick = showAll;
  $('slider').max = all.length;
  $('slider').onchange = () => reveal(Number($('slider').value), null, true);
  $('prev').onclick = () => reveal(count - 1, null, true);
  $('next').onclick = () => reveal(count + 1, null, true);
  $('nextq').onclick = () => {
    const i = all.findIndex((r, i) => i >= count && r.kind === 'model.requested');
    if (i < 0) reveal(all.length, null, true);
    else reveal(i + 1, { tab: 'q', key: report.requests.length + 1 }, true);
  };
  $('jump').onsubmit = event => {
    event.preventDefault();
    const s = /^([qQaA#]?)(\d{1,16})$/.exec($('where').value.trim());
    const tab = /^[qQaA]$/.test(s?.[1]) ? s[1].toLowerCase() : 's';
    if (s && groups[tab].some(r => r.key === String(Number(s[2])))) {
      go(tab, Number(s[2]));
      $('where').value = '';
    } else {
      $('where').setCustomValidity('请输入已揭示的 Q、A 或事件序号');
      $('where').reportValidity();
    }
  };
  $('where').oninput = () => $('where').setCustomValidity('');
  $('find').oninput = () => refreshList(true);
  $('remember').onclick = () => {
    const note = $('note').value.trim();
    if (!note) return;
    notes.push({ through: report.through, selected: { ...selected }, note });
    $('notes').append(el(tag('#' + report.through), pre(note)));
    $('note').value = '';
    $('saved').textContent = '已记在当前页面';
  };
  $('save').onclick = () => {
    const visible = notes.filter(n => n.through <= report.through);
    const file = new Blob([JSON.stringify({ through: report.through, notes: visible }, null, 2)], { type: 'application/json' });
    const a = e('a');
    a.href = URL.createObjectURL(file);
    a.download = 'hh-notes-' + report.through + '.json';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 3000);
  };
  $('scope').onclick = () => $('help').showModal();
  $('close').onclick = () => $('help').close();
  addEventListener('hashchange', () => { if (location.hash) showAll(); });
  showAll();
}
