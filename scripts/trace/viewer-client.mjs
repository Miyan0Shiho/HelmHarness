/** Compiled into the offline reader as a single function. No imports or dynamic evaluation. */
export function mount(frame, analyse, matchLocal, traceLiteral, scanIds, historyScan, scanRevisions, privateChecks) {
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
    unlinked_effect: '变更无法关联提案', unlinked_attempt: '调用记录缺少上游', unlinked_records: '部分记录无法关联',
    ledger_inconsistent: '计量索引与记录不符', detail_unavailable: '缺少授权详情', catalog_unavailable: '标记目录不可用',
    blocked: '本地拦截', guard_blocked: '转交前拦截', local_block: '本地拦截记录', conflicting_block: '拦截与传输记录矛盾',
    unverified_block: '未转交声明待核实',
    study_policy: '实验发送条件不满足', fixture_input: '检测到离线样例标识',
    provider_network: '传输回调报错', network: '传输异常',
    private_input: '隐私保护', request_limit: '请求次数用尽', body_limit: '请求体超限', unexpected_endpoint: '地址不符',
    unexpected_tool: '不允许的工具', invalid_shape: '请求结构不符', accounting_error: '登记失败', preflight: '发送前校验',
    notDispatched: '未发出', approved: '已批准', denied: '已拒绝', superseded: '被插话替代',
    entered: '已进入执行器', returned: '已返回', threw: '执行抛错', no_return: '未见返回', error: '出错',
    change_observed: '观测到变更', no_invocation: '未调用', no_change_recorded: '无变更记录',
    seen: '可见', absent: '确认未见', lost: '离开输入', restored: '重新可见',
    sdk: 'SDK 派发', forwarded: '经守卫转发', projection: '运行时投影', replay: '离线回放', guarded: '受控转发',
    stop: '正常结束', length: '到达输出上限', tool_calls: '工具提案', provider_protocol: '协议异常',
    missing_arguments: '工具参数缺失', incomplete_arguments: '参数 JSON 残缺', no_finish: '缺少结束原因',
    max_steps: '步数已用尽', read_stalled: '重复读取未取得进展', TOOL_LOOP_LIMIT: '工具循环达到上限', run_failed: '运行失败',
    auto_budget: '预算触发', manual: '手动', mode: '权限模式', prefix: '压缩前缀', retained: '保留尾部',
    denial_conflict: '与拒签冲突', matching_change: '有对应变更', earlier: '更早历史',
    denied_arguments_retained: '拒签后参数仍在后续输入中',
    active_user_omitted: '压缩后的首个请求没有用户角色消息',
    removed_before_summary: '进入摘要前被裁剪', denied_argument_only: '唯一出处为被拒提案',
    summary_exchange_refused: '已拦截摘要开头的新调用与回执',
    summary_new_tool_line: '摘要新增工具样式行', summary_transcript_syntax: '摘要仿写了对话记录',
    summary_conflicts_with_denial: '摘要成功提示与拒签冲突', summary_size_inconsistent: '压缩估算不符',
    provider_missing_arguments: '工具流没有参数', provider_incomplete_arguments: '工具参数残缺',
    reasoning_only_limit: '输出额度全部用于推理', incomplete_summary: '摘要生成中断',
    output_limit: '输出达到上限', projected_overflow_blocked: '预算检查要求拒绝', projected_overflow_sent: '超预算投影已到 SDK 派发',
    unconfirmed_execution: '执行结果未知', changed_before_throw: '抛错前已改动文件',
    longer_wait_than_execution: '执行后等待较长', usage_conflict: '用量不一致', missing_usage: '缺少用量',
    unlinked_child: '子调用缺父项', parent_succeeded_child_error: '父工具成功，子调用失败',
    parent_failed_after_effect: '父工具报错前子项已写盘', parent_unknown: '父项未知', programmatic: '由工具发起',
    'memory.updated': '记忆写回', 'hook.routed': 'Hook 匹配', 'hook.started': 'Hook 启动尝试', 'hook.finished': 'Hook 结束',
    summary_mid_line: '摘要在长行内切分', unavailable_tool_hint: '内建提示点名了未提供工具',
    same_write_blocked_twice: '相同写入提案两次被拦截',
    batch_reread_after_cut: '压缩后成批重读同版文件',
    reads_after_verified_write: '核验写入后连续重读',
    memory_change_with_history: '记忆注入已变，仍带历史推理',
    memory_withdrawn_committed: '笔记撤回后仍写回', memory_update_overstated: '未写回却报告成功',
    goal_revision_conflict: '目标版本冲突', goal_budget_exhausted: '目标续行额度用完', goal_retry_scheduled: '续行调度重试',
    question_reply_rejected: '回复未被接收', question_reply_mismatch: '回复与问题不匹配',
    question_partly_answered: '部分问题已答', unlinked_question: '问题事件不完整',
    'budget-exhausted': '续行轮次用尽', 'retry-scheduled': '计划重试', 'continuation-submitted': '自动续行已提交',
    'round-finished': '本轮结束', automation: '自动提交', paused: '已暂停', armed: '已启用', disarmed: '已停用',
    dismiss: '已跳过', unlinked: '缺少起始记录', unknown_item: '问题编号不匹配',
    duplicate_item: '问题编号重复', empty_answer: '答案为空', invalid_choice: '选项不匹配',
    memory_superseded: '旧结果被丢弃', memory_failure: '记忆处理失败', unlinked_memory: '记忆结果缺请求',
    stale_memory_selected: '选入了失效摘要', stale_memory_withheld: '暂停使用失效摘要',
    inputs_changed: '输入来源已改变', ownership_lost: '写回时任务归属已变', source_missing: '来源已缺失',
    stale: '已失效', current: '当前有效', note_added: '新增笔记', note_retracted: '撤回笔记', all_cleared: '清空全部',
    scope_cleared: '清空作用域', updated: '已更新', stored: '已存储', not_committed: '未写回', cleared: '内容清空',
    extract: '提取', consolidate: '整理', session_disabled: '本会话停用',
    pre_hook_error_continued: '同步 Hook 失败后继续', hook_unconfirmed: 'Hook 未见结束',
    hook_store_failure: 'Hook 旧日志写入失败', hook_async_observation: '异步 Hook 异常或请求拦截',
    spawn_missing: '启动时目标或工作目录不存在', spawn_denied: '操作系统拒绝启动', nonzero_exit: '非零退出',
    no_exit_code: '未取得退出码', process_error: '进程错误', untrusted_skipped: '未获信任，跳过',
    repeated_pre_hook: '前置 Hook 重复', repeated_permission: '权限检查重复', repeated_prepare: '重复准备',
    cursor_restricted: '只读至当前游标', position_limit: '重复位置超限', clipped_tags: '标记明细不全',
    expired: '详情过期', inherited: '继承历史', legacy: '旧会话', dropped: '存在丢行', corrupt: '记录损坏',
    journal_ahead: '业务记录领先', capped: '超出保留上限', not_started: '未开始', disabled: '停采',
    'model.requested': '构造请求', 'provider.attempted': '进入适配器', 'provider.finished': '适配器收口',
    'transport.blocked': '本地拦截', 'transport.failure': '传输异常',
    'transport.dispatched': 'SDK 派发', 'transport.forwarded': '守卫转发', 'transport.headers': '收到响应头',
    answer_matched: '终态与业务消息一致', answer_differs: '终态与业务消息不同',
    no_valid_end: '未见有效终态', unconfirmed_answer: '未见对应的有效终态', no_journal_answer: '未见助手消息入库',
    readback_changed: '读回版本不同', read_after_change: '写入前后读回不同', changed_receipt: '同一读取参数返回不同内容',
    same_size_new_version: '大小相同的不同文件版本', version_discontinuity: '写入前版本不连续',
    clock_regression: '时钟顺序异常', awaiting_approval: '等待审批',
    'provider.progress': '流片段快照', first_content: '首次正文', first_tool: '首次工具片段', first_opaque: '首个非正文片段',
    interrupted_attempt: '中断时请求未收口', sample: '进度抽样',
    'usage.observed': '收到用量', 'tool.decision': '工具决策', 'tool.executing': '开始执行', 'tool.returned': '执行返回',
    'tool.effect': '文件与检查点', 'context.sources': '输入来源', 'context.budget': '预算评估',
    'context.compaction': '压缩计划', 'context.segment': '摘要分段', 'journal.link': '业务记录',
    'session.opened': '会话开始', 'session.resume': '重启恢复', 'request.duplicate': '重复提交', 'control.changed': '控制状态',
    forwarded_input_changed: '转发输入变化，原因未记录', forwarding_conflict: '转发声明与实测不符',
    sdk_message_count_changed: 'SDK 消息条数变化', instruction_render: '运行指令', request_instructions: '请求指令',
    summary_segment: '摘要分段', journal_position: '历史位置和版本一致', outside_recording: '早于本次录制', summary_slot: '仅知摘要位置',
    read_history_guide: '本轮较早的完整读取',
    closing_reminder: '工具阶段结束提示', write_receipt_guide: '已核对的写入回执',
    supplemented_read: '工具回执另附历史摘录', source_guide: '历史来源提示',
    read_progress_guide: '重复读取提示', final_report_guide: '最后一步的交接提示', continuation_guide: '继续当前任务的提示', current_user: '本次任务的原始用户指令',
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
  const ids = ['q', 'a', 'm', 'x', 's', 'w'];
  const tabs = ['模型请求', '工具动作', '证据标记', '异常线索', '全部事件', '全程概览'];
  const { data, restricted } = frame;
  const all = data.events;
  const dict = new Map(data.evidence.map(d => [d.version, d]));
  const notes = [];
  let report, current, lookup, count, groups, selected, mode, pageStart, activeRows;
  const pageSize = 65;
  const doc = $('focus');
  const go = (tab, key, range) => {
    selected = { tab, key: String(key), range };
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
    if (!item || item.markers || d.detail && d.version !== item.contentVersion) return null;
    if (item.publicText != null && d.state !== 'reviewed' && !(d.detail && d.state === 'truncated'))
      return { ...item, publicText: undefined };
    return item;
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
  function horizon(points) {
    const seen = new Set();
    const buttons = [];
    for (const [label, seq] of points) {
      if (!lookup.has(seq) || seen.has(seq)) continue;
      seen.add(seq);
      const b = btn(label + ' #' + seq, () => {
        // Request and action numbers are ordered by their origin events.
        // Alert numbers can change as a pending condition is resolved.
        const target = ['q', 'a'].includes(selected.tab) ? selected : { tab: 's', key: seq };
        atEvent(seq, target);
      });
      b.title = '隐藏事件 #' + seq + ' 之后的内容，重新计算统计和线索';
      b.disabled = mode === 'walk' && seq === report.through;
      b.dataset.until = String(seq);
      buttons.push(b);
    }
    return buttons.length ? e('div', 'row time-slice', e('span', '', '只看到'), ...buttons) : null;
  }
  function asOf(seq) {
    const prior = current[current.indexOf(lookup.get(seq)) - 1];
    return horizon([['前一条', prior?.traceSeq], ['这一步', seq]]);
  }
  function buildLists() {
    const wrap = (key, label, title, hint, style, data, query = '') => ({
      key: String(key), label, title, hint, style, data,
      search: [label, title, hint, query].join(' ').toLowerCase(),
    });
    return {
      w: [
        wrap(1, '01', '时间与负荷', '运行 · 审批 · 输入峰值', '', runOverview),
        wrap(2, '02', '文件版本', '变更 · 重读 · 回执', '', fileOverview),
        wrap(3, '03', '控制与恢复', '插话 · 重启 · 去重', '', controlsView),
        wrap(4, '04', '分项用量', '派发 · Token · 未决项', '', meterOverview),
        ...(frame.local && privateChecks ? [wrap(5, '05', '材料核对', '表格 · 计数 · 原始卷号', '', materialOverview)] : []),
        ...(frame.local && privateChecks?.history ? [wrap(6, '06', '输入复用', '重复消息 · 工具正文 · 缓存', '', historyOverview)] : []),
        ...(frame.local && privateChecks?.writes ? [wrap(7, '07', '交付核验', '写入 · 读回 · 交接证据', '', receiptOverview)] : []),
      ],
      q: report.requests.map(q => {
        const a = q.tries.at(-1);
        const origin = a?.dispatches.at(-1)?.route === 'replay' ? '离线回放' : tr(q.origin);
        const status = a?.localStop ? tr(a.localStop.reason) : a?.unverifiedBlock ? tr('unverified_block')
          : a?.issue ? tr(a.issue) : a?.finish ? tr(a.finish) : tr(a?.state ?? 'pending');
        return wrap(q.q, 'Q' + q.q, tr(q.purpose) + ' · ' + step(q.step), origin + '  /  ' + status,
          a?.localStop ? 'amber' : a?.issue ? 'red' : q.purpose === 'summary' ? 'violet' : '', q,
          [q.purpose, a?.localStop?.reason, q.tries.map(t => t.issue).join(' '), '#' + q.seq, ...q.visible].join(' '));
      }),
      a: report.actions.map((a, i) => wrap(i + 1, 'A' + (i + 1), actionName(a), (a.child ? '子调用 · ' : '') + a.tool + '  /  ' + tr(a.execution),
        tone(a.execution), a, [a.execution, a.approval, '#' + a.seq, ...a.proposed].join(' '))),
      m: report.markers.map(m => wrap(m.label, '↳', m.label,
        (m.answers.length ? '主循环 · ' : '') + (m.answers.length ? m.answers : m.spans).map(t => tr(t.transition)).join(' → '),
        m.answers.some(t => t.transition === 'lost') ? 'amber' : '', m)),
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
    for (const c of s.cuts) {
      const label = ({ line: '按物理行换段', separator: '在分隔符后换段', scalar: '行内切分，请核对相邻片段' })[c.boundary];
      blocks.push(line('材料跨段', row(link(c.seq), c.q ? qLink(c.q) : null,
        '历史位置 ' + fmt(c.history), '渲染后偏移 ' + fmt(c.offset), tag(label ?? '未记录换段方式'))));
    }
    if (s.size) blocks.push(line('投影估算', row(link(s.size.seq), fmt(s.size.before) + ' → ' + fmt(s.size.after) + ' Token',
      tag('系统消息 ' + fmt(s.size.system)), tag('保留 ' + fmt(s.size.suffix)))));
    for (const c of report.clips.filter(c => c.requests.some(n => s.requests.includes(n)))) {
      const removed = [...new Set(c.removed.map(z => z.label))];
      const heading = row(link(c.seq), e('b', '', c.path.join('/') || '工具结果'), '保留 ' +
        c.kept.map(([a, b]) => '[' + a + ', ' + b + ')').join(' ') + ' / ' + c.original, '来自', link(c.sourceSeq));
      blocks.push(el(heading, removed.length ? markers(removed) : p('未记录被切掉的已审标记。')));
    }
    for (const turn of s.recordEnds ?? []) {
      const label = { guided: '已标出记录结尾', no_room: '余量不足，未加结尾' };
      blocks.push(line('含工具记录的摘要', row(link(turn.seq), turn.q ? qLink(turn.q) : null,
        tag(label[turn.state] ?? '未知'), '原始长度 ' + fmt(turn.offset) + ' 字符，增加 ' + fmt(turn.tokens) + ' 估算 Token')));
    }
    for (const turn of s.pendingTurns ?? []) {
      const label = { guided: '已加结束提醒', legacy: '历史请求格式', no_room: '预算不足，未加提醒' };
      blocks.push(line('用户请求与工具批次分开', row(link(turn.seq), turn.q ? qLink(turn.q) : null,
        tag(label[turn.mode] ?? '未知'))));
    }
    for (const out of s.outputs) {
      if (out.discarded) blocks.push(line('摘要已丢弃', row(link(out.seq), tag(out.reason === 'unverified_exchange'
        ? '开头的调用与回执未能核实' : '结束状态不完整', 'amber'), fmt(out.chars) + ' 字符')));
      if (!out.detected) continue;
      blocks.push(e('div', 'attention', row(link(out.seq), e('b', '', '摘要中出现仿工具记录'),
        tag(out.discarded ? '未用作摘要' : out.quoted ? '已加转述提示' : '没有转述提示', out.quoted ? 'green' : 'amber')),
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
  let literal = '';
  function revealedAttempts() {
    const attempts = [], listed = new Set();
    for (const q of report.requests) {
      if (!['answer', 'summary'].includes(q.purpose)) continue;
      for (const [i, a] of q.tries.entries()) {
        listed.add(a.end);
        attempts.push({ seq: a.end ?? a.seq, purpose: q.purpose, partial: !a.terminal || a.finish === 'length', localStop: a.localStop,
          label: 'Q' + q.q + (q.tries.length > 1 ? ' / ' + (i + 1) : ''), tab: 'q', key: q.q });
      }
    }
    // A bounded volume can begin after the request. Keep the end searchable
    // by event number without inventing another request or moving its boundary.
    for (const { seq, purpose } of frame.recording?.records ?? []) {
      const end = lookup.get(seq);
      if (listed.has(seq) || end?.kind !== 'provider.finished') continue;
      attempts.push({ seq, purpose, partial: !end.fields.validTerminal || end.fields.finish === 'length',
        label: '#' + seq, tab: 's', key: seq });
    }
    return attempts;
  }
  let autoLiteral = false;
  function pastRows(attempts) {
    const seen = new Map();
    for (const r of attempts) {
      if (!lookup.has(r.seq)) continue;
      seen.set(r.seq,{ ...r, saved: lookup.get(r.seq)?.kind === 'provider.finished' ? frame.local[r.seq] : undefined });
    }
    return [...seen.values()].sort((a,b) => a.seq - b.seq);
  }
  function locateHit(text, seq) {
    autoLiteral = true;
    literal = $('literal').value = text;
    showLiteral();
    const i = revealedAttempts().filter(x => !x.localStop).findIndex(x => x.seq === seq);
    const at = $('local-rows').children[i];
    const detail = at?.querySelector('details');
    if (!detail) return;
    detail.open = true;
    at.querySelector('button').focus({ preventScroll:true });
    $('local-rows').scrollTop += at.getBoundingClientRect().top - $('local-rows').getBoundingClientRect().top;
  }
  function showCarriedIds() {
    const list = $('id-leads');
    list.replaceChildren();
    const rows = pastRows(revealedAttempts().filter(x => !x.localStop));
    const bySeq = new Map(rows.map(r => [r.seq,r]));
    const result = historyScan(rows);
    list.append(p('检查首条系统消息中曾经出现、随后从这里消失且仍在历史推理内的编号。仅比较本页 '
      + result.covered + ' 次答复输入，另有 ' + result.gaps + ' 次无法比较。'
      + (result.limited ? '触及扫描上限。' : '')
      + ' 系统消息变化不代表已撤回笔记。也可能是指令、筛选或预算变化。'));
    if (!result.groups.length) {
      list.append(p(result.covered ? '在上述范围内未发现此类编号。' : '没有可核对的答复输入。'));
      return;
    }
    list.append(row(...result.groups.map(g => btn(g.id + ' · ' + bySeq.get(g.steps[0].seq).label
      + ' 起，共 ' + g.steps.length + ' 次', () => locateHit(g.id, g.steps[0].seq), 'link'))));
  }
  function showLeads() {
    const list = $('id-leads');
    list.replaceChildren();
    const rows = pastRows(revealedAttempts().filter(x => !x.localStop));
    const bySeq = new Map(rows.map(r => [r.seq,r]));
    const result = scanIds(rows);
    const fields = { reasoning: '推理', arguments: '工具参数', content: '正文' };
    list.append(p('有单份可查输入 ' + result.covered + ' 次。缺口或不完整尝试 ' + result.gaps + ' 次。'
      + (result.limited ? '触及扫描上限，后面的记录未继续比较。' : '')
      + ' 仅检查本页已显示的消息、工具定义和参数。匹配大写字母加数字的编号。生成新编号可能符合任务要求。'));
    if (!result.leads.length) {
      list.append(p(result.covered ? '在上述范围内未发现候选。' : '当前没有可核对的输入，无法作此比较。'));
      return;
    }
    list.append(row(...result.leads.map(lead => {
      const r = bySeq.get(lead.seq);
      const label = lead.id + ' · ' + r.label + ' ' + tr(lead.purpose) + fields[lead.field]
        + (lead.gaps ? '（有缺口）' : '');
      return btn(label, () => locateHit(lead.id,lead.seq), 'link');
    })));
  }
  // Only expand a user's explicit lookup. Summary prose and a historical
  // source row are separate observations, including when their IDs agree.
  function receiptAudit(term, attempts, container) {
    if (!privateChecks?.audit || !/^[A-Za-z][A-Za-z0-9_-]{1,63}$/.test(term) || !/[0-9]/.test(term)) return;
    const result = e('div', 'receipt-audit');
    const check = btn('按编号核对历史回执', () => {
      if (!result.isConnected || literal !== term) return;
      const audit = privateChecks.audit(term, report, current, pastRows(attempts));
      if (!audit) { result.replaceChildren(p('当前记录无法核对。')); return; }
      function excerpt(parts) {
        try {
          return parts.map(t => {
            if (!lookup.has(t.seq)) throw Error();
            const m = JSON.parse(frame.local[t.seq].inputs[0].body).messages[t.position - 1].content;
            if (typeof m !== 'string' || !(t.from >= 0 && t.to <= m.length && t.from < t.to)) throw Error();
            return m.slice(t.from, t.to);
          }).join('');
        } catch { return ''; }
      }
      const items = audit.hits.map(hit => {
        const text = excerpt(hit.pieces);
        const path = excerpt(hit.pathPieces);
        const head = row(e('b', '', path || '已核对回执'), tag('物理行 ' + hit.line), tag('源行 ' + hit.sourceLine));
        const steps = hit.summaries.map(s => {
          const saved = lookup.has(s.seq) && frame.local?.[s.seq]?.content;
          if (typeof saved !== 'string' || saved.slice(s.offset, s.offset + s.length) !== term) return null;
          const label = row(qLink(s.q), link(s.seq),
            tag(s.inputWhole ? '摘要输入有原行' : '输入未见整行'),
            tag(s.whole ? '正文有原行' : '正文有编号，未见整行', s.whole ? 'green' : 'amber'),
            s.replay ? tag('回放') : null, s.partial ? tag('片段') : null);
          const end = s.offset + s.length;
          return el(label, e('pre', 'excerpt', saved.slice(Math.max(0, s.offset - 85), s.offset),
            e('mark', '', term), saved.slice(end, end + 85)));
        }).filter(Boolean);
        const detail = details(head, row('提案', qLink(hit.origin), '返回', link(hit.returned), '入账', link(hit.source)),
          ...hit.pieces.map(t => row(qLink(t.q), link(t.wire), '消息 ' + t.position, t.replay ? tag('回放') : null)),
          text ? pre(text) : p('无法显示原行。'),
          steps.length ? el(...steps) : p('此后暂未找到包含该编号的可核对摘要。'));
        detail.classList.add('receipt-row');
        return detail;
      });
      result.replaceChildren(p('已核对 ' + items.length + ' 份读取回执。逐份比较 CSV 第二列的编号、首列的来源行和后续包含该编号的摘要。'
        + '没有逐字复述整行时，仍可能保留了事实。历史行也可能已过期。'
        + (audit.incomplete || audit.limited ? '另有缺证或超过核查范围的记录。' : '')), ...items);
      if (items.length) items[0].open = true;
    }, 'link');
    container.append(row(check), result);
  }
  function showLiteral() {
    if (!frame.local || typeof matchLocal !== 'function') return;
    const list = $('local-rows'), label = $('local-count'), path = $('local-path');
    path.replaceChildren();
    list.replaceChildren();
    label.textContent = '';
    if (!literal) return;
    let total = 0, matches = 0, attached = 0;
    const columns = [['input', '输入'], ['reasoning', '推理'], ['content', '正文'], ['tools', '工具']];
    const words = { unknown: '未录', absent: '未命中', found: '有', empty: '无文字', partial: '不完整' };
    const visible = revealedAttempts(), attempts = visible.filter(x => !x.localStop);
    for (const item of attempts) {
      const end = lookup.get(item.seq);
      // A later request may repeat previously hidden text. Do not search even
      // the input copy until the corresponding end row has been revealed.
      const saved = end?.kind === 'provider.finished' ? frame.local[end.traceSeq] : null;
      total++;
      if (saved) attached++;
      const result = matchLocal(saved, literal, item.partial);
      item.result = result;
      const samples = Object.values(result).flatMap(r => r.samples);
      if (samples.length) matches++;
      const open = btn(item.label, () => {
        go(item.tab, item.key);
        $('focus').focus({ preventScroll: true });
        $('tabs').scrollIntoView({ block: 'start' });
      }, 'link');
      const line = e('div', 'match-line', row(open, tr(item.purpose)),
        columns.map(([key, title]) => {
          const state = result[key].state;
          return tag(title + ' · ' + words[state], state === 'found' ? 'green' :
            state === 'unknown' || state === 'partial' ? 'amber' : '');
        }));
      const hits = columns.flatMap(([k,title]) => result[k].occurrences ? [title + ' ' + fmt(result[k].occurrences)] : []);
      const excerpt = samples.length ? details('核对原句 · ' + hits.join('　') + '　·　摘录 ' + samples.length + ' 处',
        ...samples.map(s => el(e('b', '', s.label, s.message ? '　消息 ' + s.message : '',
          s.slot ? '　工具槽 ' + (s.slot - 1) : '', '　偏移 ' + fmt(s.offset) + '（UTF-16）'),
          e('pre', 'excerpt', s.before, e('mark', '', literal), s.after)))) : null;
      item.node = e('div', 'match-row', line, excerpt);
      list.append(item.node);
    }
    // Keep unfinished attempts in sequence as gaps. Use only the revealed rows.
    const names = { answerInput: '首次进答复输入', summarySource: '首次进摘要输入', summaryText: '首次出现在摘要正文',
      removed: '本次输入未再出现', returned: '再次进入输入', reasoning: '首次出现在答复推理',
      content: '首次出现在答复正文', tools: '首次出现在答复工具槽' };
    const rows = new Map(attempts.filter(i => i.seq && lookup.has(i.seq)).map(i => [i.seq, i]));
    const steps = traceLiteral([...rows.values()].sort((a,b) => a.seq - b.seq));
    if (steps.length) {
      const jump = seq => {
        const r = rows.get(seq);
        return btn(r.label, () => {
          const open = r.node.querySelector('details');
          if (open) open.open = true;
          r.node.querySelector('button').focus({ preventScroll: true });
          list.scrollTop += r.node.getBoundingClientRect().top - list.getBoundingClientRect().top;
        }, 'link');
      };
      path.append(p('只比较本页同一录制边界中连续可核对的答复输入。另列摘要。首次指已显示范围内，字面变化不能证明记忆或执行效果。'),
        row(...steps.map(s => e('span', 'local-step ' + s.kind, names[s.kind], s.from ? [jump(s.from), '→'] : [], jump(s.at)))));
      const history = historyScan(pastRows(attempts),literal);
      const found = history.groups[0]?.steps ?? [];
      if (found.length) {
        const only = found.filter(v => v.only);
        const contents = details('历史推理里出现 ' + fmt(found.length) + ' 次 · 仅此字段含该词 ' + fmt(only.length) + ' 次',
          p('按输入次数计数，范围限已录入的消息、工具定义与参数。来源指更早一次返回的整段推理逐字一致。重复、缺失或不完整时不指定唯一来源。'),
          ...found.map(v => row(jump(v.seq), (v.boundary === 'forwarded' ? '转交' : 'SDK') + ' #' + v.input,
            '消息 ' + v.message, v.only ? tag('仅历史推理','amber') : tag('其他字段也有'),
            v.origin ? ['整段匹配',jump(v.origin)] : '来源未唯一核对',
            v.previousInstruction ? ['首条系统消息上次含词',jump(v.previousInstruction)] : null)));
        contents.classList.add('history-path');
        contents.open = only.length > 0;
        if (history.limited) contents.append(p('触及上限，其余未继续扫描。'));
        path.append(contents);
      }
    }
    receiptAudit(literal, visible, path);
    list.scrollTop = 0;
    label.textContent = '命中 ' + matches + ' 次　·　已附原文 ' + attached + ' / ' + total + ' 次尝试　·　仅统计答复和压缩'
      + (visible.length > total ? '　·　另有本地拦截 ' + (visible.length - total) + ' 次' : '');
  }
  if (frame.local) {
    $('scan-ids').onclick = showLeads;
    $('scan-history').onclick = showCarriedIds;
    $('scan-materials').onclick = () => { $('follow').open = false; go('w', 5); };
    if ($('scan-deliveries')) $('scan-deliveries').onclick = () => { $('follow').open = false; go('w', 7); };
    $('scan-revisions').onclick = () => { $('follow').open = false; go('w', 2); };
    $('locate').onsubmit = event => { event.preventDefault(); literal = $('literal').value; showLiteral(); };
    $('locate').onreset = () => { autoLiteral = false; literal = ''; $('id-leads').replaceChildren(); showLiteral(); };
    $('literal').oninput = () => { autoLiteral = false; if (literal) { literal = ''; showLiteral(); } };
  }
  function original(part, text) {
    const node = pre(text);
    node.dataset.original = part;
    return node;
  }
  function showOriginal(part, start, length) {
    if (selected.tab !== 'q' || !frame.local || !/^(?:[rc]|[tm][1-9]\d{0,4})$/.test(part)) return false;
    const nodes = doc.querySelectorAll('[data-original="' + part + '"]');
    if (nodes.length !== 1) return false; // An attempt or input must be unambiguous.
    const node = nodes[0], text = node.textContent, stop = start + length;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(length)
      || start < 0 || length < 1 || length > 512 || stop > text.length) return false;
    const inside = i => /[\ud800-\udbff]/.test(text[i-1]) && /[\udc00-\udfff]/.test(text[i]);
    if (inside(start) || inside(stop)) return false;
    for (const prior of doc.querySelectorAll('[data-original] mark')) prior.replaceWith(prior.textContent);
    const mark = e('mark', 'original-hit', text.slice(start,stop));
    node.replaceChildren(text.slice(0,start),mark,text.slice(stop));
    for (let parent = node.closest('details'); parent; parent = parent.parentNode.closest('details')) parent.open = true;
    const hash = '#' + (mode === 'walk' ? 'at' + report.through + '-' : '') + 'q' + selected.key
      + '-' + part + '-' + start + '-' + length;
    if (!frame.stepwise) {
      try { history.replaceState(null, '', hash); } catch { /* Optional for local files. */ }
    }
    mark.scrollIntoView({ block:'center', inline:'nearest' });
    return true;
  }
  function toolLike(end, saved) {
    const f = end?.fields;
    if (end?.kind !== 'provider.finished' || end.purpose !== 'answer' || !saved
      || f.slotsTruncated !== false || !Array.isArray(f.slots) || f.slots.length || saved.tools?.length !== 0) return;
    return privateChecks?.textToolSignal?.(saved.content, f.slots.length);
  }
  function localInputView(input) {
    const why = { nontext: '含图片或非文本块', size: '超过录制限额', format: '格式无法核对' };
    const label = (input.source === 'forwarded' ? '转交输入' : 'SDK 派发输入') + '　#' + input.seq;
    if (!input.body) return p(label + '　未录入，' + val(why[input.skipped]));
    const request = JSON.parse(input.body);
    const receipts = request.messages.filter(m => m.role === 'tool');
    const advice = privateChecks?.guidance?.(request,input.body);
    return details(label + '　·　' + fmt(request.messages.length) + ' 条消息，' + receipts.length + ' 个回执',
      advice ? box('旧版提示涉及未提供的工具', tag(advice.missing.length + ' 项', 'amber'),
        p('基础指令　' + (advice.hostMissing.join('、') || '无缺项')),
        advice.memoryMissing.length ? p('记忆模板　' + advice.memoryMissing.join('、')) : null,
        p('依据系统消息中的固定文本和本次工具清单。无法证明文字来源、是否满足使用条件或是否实际调用。')) : null,
      p('下列回执来自本次已有的历史。确认本轮提案是否实际执行，请核对工具动作和后续请求。'),
      ...receipts.map(m => details('工具回执　' + m.tool_call_id, original('m' + (request.messages.indexOf(m) + 1), m.content))),
      details('逐条查看系统、用户与助手正文', ...request.messages.flatMap((m,i) =>
        m.role !== 'tool' && typeof m.content === 'string' && m.content
          ? [details('消息 ' + (i+1) + '　' + tr(m.role), original('m' + (i+1), m.content))] : [])),
      details('完整请求体 · 按字段排版', pre(JSON.stringify(request, null, 2))),
      details('原始 JSON 字符串', pre(input.body)));
  }
  function summaryClaims(end, saved, body) {
    if (end.purpose !== 'summary' || !privateChecks?.claims || !saved.content) return null;
    const attempts = revealedAttempts();
    const q = attempts.find(r => r.tab === 'q' && r.seq === end.traceSeq)?.key;
    const result = privateChecks.claims(q, report, current, pastRows(attempts));
    if (!result || !result.hits.length && !result.limited) return null;
    const label = present => present === true ? '有同一行' : present === false ? '未找到' : '不可比';
    const jumps = result.hits.map((hit, i) => {
      const action = () => {
        if (!body.isConnected || !lookup.has(end.traceSeq)) return;
        const stop = hit.offset + hit.length;
        const mark = e('mark', '', saved.content.slice(hit.offset, stop));
        body.replaceChildren(saved.content.slice(0, hit.offset), mark, saved.content.slice(stop));
        mark.scrollIntoView({ block: 'center' });
      };
      const isCall = hit.form === 'call';
      return row(btn('第 ' + (i + 1) + ' 处 · ' + (isCall ? '调用' : '返回') + ' @' + hit.offset, action, 'link'),
        tag('标题行 ' + label(hit.inInput), hit.inInput === false ? 'amber' : ''),
        isCall ? null : tag('正文首行 ' + label(hit.firstLineInInput), hit.firstLineInInput === false ? 'amber' : ''));
    });
    return e('section', 'attention summary-claims',
      row(h('摘要里的工具样式文字'), tag(result.partial ? '截断片段' : '已收正文'), tag('实际工具槽 0')),
      p('对照 Q' + q + ' 本次输入，' + result.calls + ' 条调用中 ' + result.missingCalls + ' 条未找到相同整行，'
        + result.results + ' 条返回中 ' + result.missingFirstLines + ' 条未找到相同正文首行。'),
      p('仅核对去掉行首尾空白的整行。是否执行要看工具事件，是否采用要看压缩结果。'
        + (result.limited ? '数量或长度超限，统计不完整。' : '')),
      details('定位正文 · ' + jumps.length + ' 处', ...jumps));
  }
  function localOutput(a) {
    // Only an observed end row may reveal its output, including while scrubbing backwards.
    const end = lookup.get(a.end);
    if (end?.kind !== 'provider.finished') return null;
    const saved = frame.local?.[end.traceSeq];
    if (!saved) return null;
    const partial = !end.fields.validTerminal || end.fields.finish === 'length';
    const thought = saved.reasoning_content;
    const textProposal = toolLike(end,saved);
    const transcript = details('DeepSeek 思考原文　·　' + fmt(thought.length) + ' 字符',
      thought ? original('r',thought) : p('本次未收到 reasoning_content 文本片段。'));
    transcript.open = !!thought;
    const response = original('c',saved.content);
    return e('section', 'model-output',
      partial ? p('本次输出不完整。这里只展示已经收到的片段。') : null,
      textProposal ? box('疑似把工具调用写成了正文',
        row(tag(textProposal.state === 'complete' ? '整段符合调用格式' : '可能只有片段','amber'),
          '未见结构化工具槽。请核对动作和文件变更，不能把这段文字当成执行结果。')) : null,
      summaryClaims(end, saved, response),
      transcript,
      ...(saved.inputs ?? []).map(localInputView),
      saved.content ? el(h(end.purpose === 'summary' ? '摘要生成正文' : '对外正文'), response) : p('本次没有对外正文。'),
      ...saved.tools.map((slot,i) => el(h('工具槽 ' + slot.index + '　·　' + val(slot.name, '名称未收到')),
        slot.arguments ? original('t'+(i+1),slot.arguments) : p('未收到参数。'))),
      saved.tools.length ? p('工具槽只反映接口输出。实际审批、执行与文件变化请核对动作记录。') : null);
  }
  function showRecording() {
    const book = frame.recording;
    if (!book) return;
    const why = { attached: '已附原文', expired: '录制到期', unsealed: '尾部未封口', closed: '录制已停止',
      size: '单次超过上限', quota: '录制容量用尽', limit: '核对数据超过上限', pending: '未观察到收口',
      dispatch: '输入派发无法核对', origin: '缺少本次入口', missing: '原文文件缺失',
      ambiguous: '身份或顺序冲突', invalid: '原文、校验或字段不匹配' };
    const visible = book.records.filter(r => lookup.has(r.seq));
    const attached = visible.filter(r => r.status === 'attached').length;
    const prefixes = visible.filter(r => r.checkpoint).length;
    $('coverage').textContent = '本机录制 · 第 ' + book.number + ' 页　·　已附原文 ' + attached + ' / ' + visible.length
      + ' 次　·　缺口 ' + (visible.length - attached) + ' 次' + (prefixes ? '，其中 ' + prefixes + ' 次可核对片段' : '')
      + (book.number > 1 || book.closed ? '　·　查看分卷' : '　·　查看明细');
    function volume(n, label) {
      const a = e('a', 'link', label);
      a.href = Number.isSafeInteger(n) && n > 0 ? 'private-' + n + '.html' : 'private.html';
      return a;
    }
    const nav = book.closed ? row(book.number > 1 ? volume(book.number - 1, '上一页') : null, volume(null, '最新页与目录'))
      : book.prior.length ? details('之前的分卷 · ' + book.prior.length + ' 页', ...book.prior.map(v =>
        row(volume(v.number, '第 ' + v.number + ' 页'), '#' + v.first + ' 至 #' + v.through, '已附原文 ' + v.attached + ' / ' + v.matched + ' 次'))) : null;
    $('volumes').replaceChildren(el(nav,
      p('仅统计本页已揭示、可与本次授权关联的尝试。' + (book.inputs ? '另行授权了 SDK 输入。' : '未授权 SDK 输入。')
        + '分卷间的请求编号、检索与统计相互独立，请按事件序号核对。分析文件不含录制原文。'),
      book.omitted ? p('已略过没有可关联收口的诊断分卷，共 ' + fmt(book.omitted) + ' 条事件。') : null,
      book.truncated ? p('授权清单尾行未写完，无法核对该行。') : null));
    $('recorded').replaceChildren(...visible.map(r => {
      const item = row(link(r.seq), tr(r.purpose), tag(why[r.status], r.status === 'attached' ? 'green' : 'amber'),
        r.skipped ? tag('跳过 ' + r.skipped + ' 份输入', 'amber') : null);
      const prefix = frame.prefixes[r.seq];
      if (r.status !== 'attached' && !prefix) return item;
      const open = details(prefix ? '只读已核对的片段 · 截至 #' + prefix.seq : '查看本次原文');
      // Avoid building a second copy of every large input while the list is closed.
      open.ontoggle = () => {
        if (!open.open || open.children.length > 1 || !lookup.has(r.seq)) return;
        if (!prefix) {
          const node = localOutput({ end: r.seq });
          if (node) open.append(node);
          return;
        }
        open.append(el(p('仅展示与 ' + tr(prefix.kind) + ' 的累计长度和工具槽匹配的已录片段。'
          + '未收齐的部分未知，不代表完整答复或执行结果。未附输入，不参与原文检索。'),
          prefix.reasoning_content ? el(h('已收推理片段'), pre(prefix.reasoning_content)) : null,
          prefix.content ? el(h('已收正文片段'), pre(prefix.content)) : null,
          ...prefix.tools.map(t => el(h('工具槽 ' + t.index + ' · ' + val(t.name)), pre(t.arguments)))));
      };
      return el(item, open);
    }));
  }
  function attemptView(a, i) {
    if (a.localStop) {
      const [d] = a.dispatches;
      return box('尝试 ' + (i + 1) + ' · 本地拦截',
        row(flag(d.reason), link(d.blocked), flag(a.state)),
        p('SDK 已构造请求，守卫在转交前停止。本次没有模型响应，无需核销模型用量。'),
        line('本地记录', row('开始', link(a.seq), 'SDK 派发', link(d.seq), bytes(d.sdkBytes),
          '拦截', link(d.blocked), d.checkedBytes == null ? null : bytes(d.checkedBytes), '收口', link(a.end))),
        line('底层返回', row(tag(a.issue), a.error ? tag(a.error) : null)),
        p('底层错误码保留供排查。这里不能据此判断外部网络故障。'),
        boundaryView(d.encoding, '投影到 SDK'));
    }
    const v = a.usage;
    const s = a.stream;
    const info = [
      row(link(a.seq), flag(a.unverifiedBlock ? 'unverified_block' : a.state), a.end ? link(a.end) : null, a.finish ? tag(tr(a.finish)) : null,
        a.issue ? tag(tr(a.issue), 'red') : null, a.error ? tag(tr(a.error)) : null),
      fields([['有效结束', a.terminal == null ? '待确认' : a.terminal ? '是' : '否'],
        ['输入 Token', fmt(v?.promptTokens)], ['输出 Token', fmt(v?.completionTokens)],
        ['其中推理计数', fmt(v?.reasoningTokens)], ['合计 Token', fmt(a.tokens)], ['输入缓存命中', fmt(v?.cachedPromptTokens)]]),
    ];
    if (a.finish === 'length') {
      const end = lookup.get(a.end);
      if (v?.completionTokens > 0 && v.completionTokens === v.reasoningTokens
        && end?.fields.contentChars === 0 && end.fields.slots?.length === 0 && a.state === 'settled') {
        info.push(p('这次的 ' + fmt(v.completionTokens) + ' 个输出 Token 全部计为推理。没有正文，也没有工具调用。'));
      }
      if (end?.purpose === 'summary') info.push(p('摘要已截断，无法用作新检查点。'));
    }
    const local = localOutput(a);
    if (local) {
      if (a.end) {
        const saved = frame.local[a.end];
        const parts = [
          ['r', '思考原文', saved.reasoning_content], ['c', '输出正文', saved.content],
          ...saved.tools.map((s,j) => ['t' + (j+1), '工具槽 ' + s.index, s.arguments]),
        ].filter(item => item[2]);
        if (parts.length && doc && selected.tab === 'q') info.push(row(...parts.slice(0,10).map(([part,label,value]) =>
          btn(label, () => {
            if (!showOriginal(part,0,value.codePointAt(0) > 65535 ? 2 : 1)) {
              const hit = local.querySelector('[data-original="' + part + '"]');
              if (hit?.closest('details')) hit.closest('details').open = true;
              hit?.scrollIntoView({ block:'center' });
            }
          },'link'))));
      }
      info.push(local);
    }
    else if (a.end && s.opaqueChars > 0) info.push(p('本次导出只含推理计数与长度，没有附带模型返回的思考原文。'));
    if (a.reports.length) info.push(line('用量上报', row(a.reports.map(link), '同一次尝试只结算一次')));
    if (a.unverifiedBlock) info.push(p('底层标为未派发，拦截证据不完整或相互矛盾。保留在未核销列表中。'));
    else if (a.state !== 'settled' && a.state !== 'notDispatched') info.push(p('本次没有计入已核算合计。暂报的用量可能发生变化。'));
    for (const d of a.dispatches) {
      info.push(line('传输', row(link(d.seq), bytes(d.sdkBytes),
        d.forwarded ? row('→', link(d.forwarded), bytes(d.bytes)) : null, flag(d.route))),
        line('请求参数', row(tag(val(d.model)), tag(val(d.effort, '强度未知')), '输出上限 ' + fmt(d.maxOutput))),
        line('响应头', d.header ? row(link(d.header), 'HTTP ' + val(d.status)) : p('当前没有可核对的响应头。')));
      if (d.failure) {
        const faults = { dns: '域名解析失败', reset: '连接重置', refused: '连接被拒绝', timeout: '连接或传输超时',
          tls: 'TLS 握手或证书异常', cancelled: '传输取消', unknown: '类别未知' };
        info.push(line('传输错误', row(link(d.failure.seq), tag(d.failure.kind == null
          ? '这份记录未采集具体类别' : faults[d.failure.kind] ?? faults.unknown))),
          p(d.route === 'replay' ? '错误来自回放路径。' : '缺少响应头，无法据此判断对端是否已接收或计费。'));
      }
      if (d.blocked) info.push(line('守卫拦截', row(link(d.blocked), flag(d.reason), d.checkedBytes != null ? bytes(d.checkedBytes) : null)),
        p(d.header || d.forwarded ? '存在冲突证据。请检查是否实际转发。' : '已观察到拦截记录。尚不能证明整次尝试都没有转交。'));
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
  function memoryJob(job) {
    const cause = job.cause === 'incomplete' ? '回复不完整' : tr(job.cause);
    return el(row(link(job.seq), tag(tr(job.phase)), flag(job.outcome), job.cause ? tag(cause) : null,
      job.localOnly ? tag('仅本地处理') : job.q ? qLink(job.q) : tag('缺少请求')),
      row(job.report ? tag(job.report === 'superseded' ? '旧结果未采用' : '任务报告 · ' + tr(job.report)) : null,
        job.usageState ? flag(job.usageState) : null, job.tokens != null ? tag(fmt(job.tokens) + ' Token') : null,
        job.inputsCurrent != null ? tag(job.inputsCurrent ? '来源核对通过' : '来源已变化') : null),
      row('来源会话 ' + val(job.sources), '笔记 ' + val(job.noteCount), job.limited ? tag('仅有部分标识') : null,
        job.withdrawnDuring.length ? row('整理期间撤回', ...job.withdrawnDuring.map(link)) : null));
  }
  function shiftView(s) {
    const part = r => row(qLink(r.q), link(r.source), tag(({ included: '已注入', absent: '未注入', disabled: '已停用' })[r.selection]),
      '候选笔记 ' + val(r.notes), r.summary ? tag('含摘要') : null);
    return box('记忆注入变化',
      row(part(s.from), '→', part(s.to)),
      s.wire ? row(flag(s.boundary), link(s.wire), tag(s.sameInstruction ? '首条指令版本一致' : '请核对传输时的指令变化'))
        : p('未取得可逐位比较的传输清单。'),
      ...s.retained.slice(0, 24).map(m => row('历史助手', link(m.source), '→ 第 ' + (m.position + 1) + ' 条消息',
        tag('推理长度 ' + fmt(m.opaque)))),
      s.retained.length > 24 ? p('这里显示前 24 条，完整位置见结构化字段。') : null,
      p('这里比较相邻答复请求构造时的记忆区块。摘要、开关、筛选和裁剪都会影响它。'
        + (s.retained.length ? '已核对历史位置、可见部分和推理长度。需在私密录制里查词，才能确认旧内容是否仍在。'
          : '未确认历史推理字段的对应位置，无法据此证明旧内容已消失。')), raw(s));
  }
  function rereadView(r) {
    const positions = r.items.map(i => line(i.path.join(' / ') || short(i.pathId),
      row(link(i.prior), '进入压缩', link(i.render), tag(i.clipped ? '材料有裁剪' : '未标裁剪'),
        '重读', qLink(i.againQ), link(i.again), bytes(i.bytes))));
    return box('压缩后重读了 ' + r.items.length + ' 份同版文件',
      row('读入', qLink(r.before), '→ 摘要', ...r.summaries.map(qLink), link(r.terminal),
        '→ 续答', qLink(r.after), link(r.wire), tag(r.boundary === 'sdk' ? 'SDK' : '转交')),
      p('这些完整回执进入了压缩材料。首个续答输入没有相同的工具调用标识或同版工具正文。'
        + '在下一次压缩之前又整份读回 ' + bytes(r.bytes) + '，每个路径计一次。摘要仍可能保留相关事实，核验性重读也可能必要。'),
      details('逐个核对读取、压缩和重读', ...positions));
  }
  function revisitView(r) {
    const checks = r.writes.map(w => line(w.path.join(' / ') || short(w.pathId),
      row('写入变更', link(w.change), '完整读回相同版本', link(w.read), bytes(w.bytes))));
    const first = r.groups.find(g => g.end === r.first);
    const last = r.groups.find(g => g.end === r.trigger);
    const routes = r.counts.map(k => row(tag(routeTitle[k.source] ?? tr(k.source)), fmt(k.calls) + ' 次',
      tag(fmt(k.tokens) + ' Token')));
    return box('写入并核验后，仍有 ' + fmt(r.repeats) + ' 次同版读取',
      row('写入', qLink(r.writeQ), '→ 读回全部目标', qLink(r.checkedQ), '→ 连续两批同版读取',
        qLink(first.q), qLink(last.q), link(r.trigger)), ...checks,
      p('截至 Q' + r.lastQ + '，完成上述核验后又完整读取 ' + fmt(r.reads) + ' 次。'
        + '同一路径和版本仅与本轮更早的完整读取比较。核验文件字节不代表任务正确或已经完成。'),
      ...routes,
      p('用量区间从核验后的第一条请求到最后一组读取提案，含 ' + fmt(r.summaries) + ' 次摘要。'
        + (r.other ? '另有 ' + fmt(r.other) + ' 次不在已核算范围。' : '') + '不能把区间总量都视为可以节省的成本。'),
      details('逐批查看读回与先前版本', ...r.groups.map(g => details(
        'Q' + g.q + ' · 同版 ' + g.repeats + ' / ' + g.items.length,
        row(qLink(g.q), '本批最后回执', link(g.end)), ...g.items.map(i =>
          row(link(i.read), bytes(i.bytes), i.prior ? row('同版前次', link(i.prior)) : tag('未见相同版本')))))));
  }
  function blockedWriteView(r) {
    function point(label, item) {
      const action = report.actions.find(a => a.seq === item.seq && a.call === item.call);
      return line(label, row(qLink(item.q), action ? actionLink(action) : link(item.seq),
        tag(item.kind === 'denied' ? '审批拒绝' : item.kind === 'validate' ? '校验阶段拦截' : '准备阶段拦截', 'amber'), link(item.decision), '回执', link(item.receipt),
        item.confirmed !== item.receipt ? row('确认未启动', link(item.confirmed)) : null));
    }
    return box('两次写入请求都被拦截',
      row('同一轮任务', tag('write_file'), tag('原始参数版本一致'), tag(short(r.version))),
      point('前一次', r.before),
      line('前次回执原版', r.direct.length ? row(...r.direct.map(t => row(qLink(t.q),
        tag(t.boundary === 'sdk' ? 'SDK' : '转交'), link(t.wire)))) : p('未在两次提案之间核对到原版回执。摘要可能仍有说明。')),
      point('再一次', r.after),
      p('两次均未进入执行器。核对重新提交前是否有新指示，之后的交接或答复是否区分了尝试次数和落盘次数。'));
  }
  let checkedReport, checkedSources;
  function sourceChecks() {
    if (checkedReport !== report) {
      checkedSources = privateChecks.evidence(pastRows(revealedAttempts()), report, current);
      checkedReport = report;
    }
    return checkedSources;
  }
  function scanView(v, handoff = false) {
    const s = v.scan;
    if (s == null) return null;
    const invalid = () => p('来源计数不一致，无法核对本次筛选。');
    if (typeof s !== 'object' || Array.isArray(s)) return invalid();
    const n = (handoff ? v.positions : v.items)?.length ?? 0;
    const count = x => Number.isSafeInteger(x) && x >= 0;
    if (!count(n) || !count(s.candidates)) return invalid();
    if ('limit' in s) {
      const label = new Map([['history','历史消息'],['identifiers','工具标识'],['content','获准回执总长度']]).get(s.limit);
      return label && !n && !s.candidates && Object.keys(s).length === 2
        ? p(label + '超过核对上限，本次未使用索引。') : invalid();
    }
    if (![s.indexed,s.invalid,s.denied,s.errors,s.eligible].every(count) || s.indexed > 256
        || s.invalid + s.denied + s.errors + s.eligible !== s.indexed
        || (!s.eligible && s.candidates) || (n && !s.candidates)
        || (handoff ? s.candidates > s.eligible || n > s.candidates
          : s.candidates > 640 || !count(v.omitted) || v.omitted > s.candidates)) return invalid();
    if (!s.indexed) return p('当前索引中没有完整来源记录。仅凭这一点不能推断此前没有读过。');
    return row('索引 ' + s.indexed + ' 份，本次可用 ' + s.eligible + ' 份',
      s.invalid ? tag('回执未通过 ' + s.invalid + ' 份','amber') : null,
      s.denied ? tag('授权未通过 ' + s.denied + ' 份','amber') : null,
      s.errors ? tag('授权检查异常 ' + s.errors + ' 份','amber') : null,
      handoff ? '本轮已隐藏的完整读取 ' + s.candidates + ' 份' : '形成 ' + s.candidates + ' 个匹配组');
  }
  function skipView(v, q) {
    if (v.skipped == null) return null;
    const reasons = new Map([
      ['term_limit', ['单词命中过多', '行']], ['group_limit', ['整组超过上限', '行']],
      ['line_length', ['原行过长', '个 UTF-16 单元']], ['remaining_lines', ['剩余行数不够', '行']],
      ['token_budget', ['整段附注超预算', '估算 Token']],
    ]);
    const valid = n => Number.isSafeInteger(n) && n >= 0;
    const invalid = () => p('略过原因与记录不符，无法核对分项。');
    if (!Array.isArray(v.skipped) || !v.skipped.length || v.skipped.length > 9) return invalid();
    const seen = new Set(), lines = [];
    const final = v.state === 'lines' ? 'lines' : 'locations';
    let omitted = 0;
    for (const s of v.skipped) {
      if (!s || !reasons.has(s.reason) || !['lines','locations'].includes(s.mode)
          || (s.mode === 'locations' && (final === 'lines' || s.reason === 'line_length'))
          || !valid(s.groups) || !s.groups || !valid(s.explicit) || s.explicit > s.groups
          || !valid(s.needed) || !valid(s.remaining) || s.needed <= s.remaining
          || seen.has(s.mode + s.reason)) return invalid();
      seen.add(s.mode + s.reason);
      if (s.mode === final) omitted += s.groups;
      const u = s.user;
      if (Boolean(s.explicit) !== Boolean(u) || (u && (!valid(u.query) || !valid(u.queryStart)
          || !valid(u.termChars) || u.termChars < 3 || u.termChars > 64 || u.queryStart + u.termChars > 8192))) return invalid();
      const input = u && q.inputs.find(m => m.history === u.query && m.role === 'user'
        && ['journal_position','current_user'].includes(m.kind));
      const [label,unit] = reasons.get(s.reason);
      lines.push(row(tag(s.mode === 'lines' ? '尝试原行' : '尝试坐标'), label + ' · ' + fmt(s.groups) + ' 组',
        s.explicit ? tag('含用户词 ' + fmt(s.explicit) + ' 组', 'amber') : null,
        '示例 ' + (s.reason === 'term_limit' ? '至少 ' : '') + fmt(s.needed) + ' / ' + fmt(s.remaining) + ' ' + unit,
        u ? row('用户词在历史 ' + fmt(u.query) + '，起点 ' + fmt(u.queryStart) + '，长度 ' + fmt(u.termChars),
          input ? row('消息 ' + (input.position + 1), link(input.source)) : null) : null));
    }
    if (omitted !== v.omitted) return invalid();
    return details('为什么略过这些匹配', ...lines,
      p('每组只记首个不满足的条件。示例给出需求量和当时上限，优先列出含用户词的一组。'
        + '用户位置从零开始，按 UTF-16 计。若退到坐标，两个尝试分开看，不能相加。'
        + '这里解释附注选择，其他消息或摘要仍可能包含相同信息。'));
  }
  function evidenceView(b, q) {
    const v = b.readEvidence;
    if (!v) return null;
    const label = ({ notice: '仅提醒证据可能缺失', locations: '投影只含原件位置', lines: '投影在工具消息内补入原行',
      no_room: '未选出可完整带入的材料', no_match: '无可用匹配', withheld: '本次不使用历史资料' })[v.state] ?? '未知';
    const slot = q.inputs.find(m => m.kind === 'supplemented_read' && m.budget === b.seq
      || m.kind === 'source_guide' && m.source === b.seq);
    const matches = Array.isArray(v.items) ? v.items.length : 0;
    const head = line('压缩后查证', row(tag(label), '估计 ' + fmt(v.tokens) + ' / ' + fmt(v.room) + ' Token',
      matches ? matches + ' 处' : null, v.omitted ? '略过 ' + fmt(v.omitted) + ' 组' : null,
      slot ? tag('投影第 ' + (slot.position + 1) + ' 条消息') : null,
      v.narrowed ? p('候选超限，收窄 ' + fmt(v.narrowed.groups) + ' 组，移除 ' + fmt(v.narrowed.implicitTerms)
        + ' 个从文件自动扩展的不含数字的词。保留用户词和含数字标识，重新按整组筛选。') : null));
    const scan = scanView(v);
    if (scan) head.append(scan);
    const skipped = skipView(v, q);
    if (skipped) head.append(skipped);
    if (!matches || !frame.local || !privateChecks?.evidence) return head;
    const sources = sourceChecks();
    const blocked = sources.blocked.find(item => item.q === q.q && item.seq === b.seq);
    if (blocked) return el(head,
      row(tag('本地拦截', 'amber'), flag(blocked.reason), 'SDK 派发', link(blocked.wire),
        '拦截', link(blocked.stop), '收口', link(blocked.end)),
      p('这里只核对到本机生成的投影。守卫没有转交这次请求，不计入模型收到的材料。'));
    const matchesBudget = item => item.q === q.q && item.seq === b.seq;
    const proof = sources.requests.find(matchesBudget) ?? sources.unconfirmed?.find(matchesBudget);
    if (!proof) return el(head, p('当前游标内缺少匹配的私密输入或已确认的传输与终态。'));
    const checked = proof.items.filter(item => item.queryMatches).length;
    const extra = proof.extraUserGroup;
    if (extra) head.append(row(tag('额外保留一组用户词匹配'), '原有 ' + extra.start + ' 行，补入 '
      + (proof.items.length - extra.start) + ' 行，增加 ' + fmt(extra.tokens) + ' 个估算 Token。'
      + '第 ' + (extra.direct + 1) + ' 项可回指当前用户输入。'));
    const missing = proof.items.filter(item => item.trigger?.state === 'absent').length;
    const failed = proof.unconfirmed;
    if (failed) head.append(row(tag('仅核对本机转交 · 未核销','amber'), link(failed.wire),
      failed.replay ? flag('replay') : null,
      failed.header ? row('响应头',link(failed.header)) : '未见响应头',
      failed.failure ? row('传输错误',link(failed.failure)) : null, '异常收口', link(failed.end)),
      p('只核对这一份输入与之前的回执。不能据此断定模型使用了它、工具已执行或供应商已计费。'
        + '不计入可比较输入或交付依据。'));
    return el(head, details((failed ? '异常转交中的原行 · 本机核对 ' : '原行与检索来源 · 已核对 ') + checked + ' / ' + matches + ' 处',
      row(flag(proof.boundary), link(proof.wire), '消息 ' + (proof.position + 1), proof.replay ? flag('replay') : null),
      missing ? p('有 ' + fmt(missing) + ' 处匹配由已压缩的回执触发，本次附加列表没带回对应触发行。'
        + '同一触发行可关联多处。请另查原回执、摘要和本次输入。') : null,
      p(proof.full ? '按工具消息的原始长度把回执和附注分开，再用更早的主答或摘要输入逐行比对。'
        : '只核对文件位置。定位信息没有附上该行内容。'),
      proof.attachment && proof.full ? p('移除本段附注，在同次请求各消息正文中查找完全相同的原行。'
        + '另见同文不证明出处相同，未见同文也可能有转述。工具参数、推理字段和返回不参与。') : null,
      ...proof.items.map(item => {
        const cite = item.mention;
        return line('物理行 ' + item.line,
          row(item.term ? btn(item.term, () => locateHit(item.term, proof.end), 'link')
            : tag(item.lineMatches ? '缺检索来源' : '缺可核实的原行'),
          item.source ? row('来源', link(item.source)) : null,
          item.priorQ && item.priorQ < q.q ? qLink(item.priorQ) : null,
          item.query ? row('触发', link(item.query),
            item.trigger ? (item.trigger.state === 'absent' ? tag('列表缺触发行', 'amber')
              : tag((item.trigger.state === 'excerpt' ? '同带原行 ' : '同列位置 ') + item.trigger.line)) : null) : null),
          proof.attachment && proof.full ? (item.sameText === null ? tag('其余正文未见同文')
            : item.sameText ? btn('同文在消息 ' + (item.sameText.position + 1), () => {
              const v = item.sameText;
              if (!showOriginal('m' + (v.position + 1), v.at, v.chars)) {
                $('boundary').textContent += '　同文位置不可用或有多个候选。';
              }
            }, 'link') : tag('同文未核对')) : null,
          cite ? row(cite.reasoning != null ? tag('推理 +' + cite.reasoning) : null,
            cite.text != null ? tag('答复 +' + cite.text) : null,
            ...cite.arguments.map((at, i) => at != null ? tag('工具槽 ' + i + ' +' + at) : null),
            cite.reasoning == null && cite.text == null && cite.arguments.every(x => x == null) ? '本次返回未见字面值' : null) : null);
      }),
      p('偏移从零开始，以 UTF-16 计。点检索词查本机原文。字面重复只能说明出现过，是否采用仍需核对工具执行及交付。')));
  }
  function requestView(q) {
    const run = report.runs.find(r => r.run === q.run);
    const related = report.actions.filter(a => a.originQ === q.q);
    const budget = report.budgets.filter(b => b.q === q.q);
    const source = report.instructions.findLast(s => s.run === q.run && s.step === q.step && s.seq < q.seq);
    const selection = source?.parts.find(v => v.kind === 'memory')?.memory;
    const messages = lookup.get(q.wire ?? q.seq)?.fields.messages ?? [];
    const detailsOfMessages = [];
    for (const [i, m] of messages.entries()) {
      if (m.content) detailsOfMessages.push(referenced(m.content, (i + 1) + ' · ' + m.role));
      for (const c of m.calls ?? []) detailsOfMessages.push(referenced(c.arguments, (i + 1) + ' · ' + c.tool + ' 参数'));
      for (const b of m.parts ?? []) if (b.text) detailsOfMessages.push(referenced(b.text, (i + 1) + ' · 文本块'));
    }
    const replay = q.tries.some(t => t.dispatches.some(d => d.route === 'replay'));
    const stop = q.tries.at(-1)?.localStop;
    const boundary = stop ? 'SDK 派发' : '传输';
    return [
      title('Q' + q.q + '  /  ' + step(q.step), tr(q.purpose), flag(q.origin), replay ? flag('replay') : null),
      row('构造', link(q.seq), q.wire ? row(boundary, link(q.wire)) : null, run ? row('所属运行', link(run.start)) : null,
        q.segment == null ? null : tag('分段索引 ' + q.segment)),
      horizon([['构造', q.seq], [boundary, q.wire], ['本地拦截', stop?.stop], ...q.tries.map((t, i) =>
        [(q.tries.length === 1 ? '' : '尝试 ' + (i + 1) + ' ') + (t.terminal ? '返回' : '收口'), t.end]), ['入库', q.delivery?.assistant]]),
      ...q.tries.map(attemptView),
      !q.tries.length ? empty('目前只看到投影，没有看到适配器尝试。') : null,
      q.delivery && !stop ? box('助手回复是否入库', row(flag(q.delivery.state),
        q.delivery.terminal ? row('终态', link(q.delivery.terminal)) : null,
        q.delivery.assistant ? row('助手消息', link(q.delivery.assistant), tag('J' + q.delivery.journal)) : null),
        q.delivery.state === 'answer_matched'
          ? p('同一请求的可核对正文版本、结束原因、工具提案及顺序一致。非正文部分只核对长度。')
          : q.delivery.changes?.length ? p(q.delivery.changes.map(tr).join('、')) : null,
        related.length ? line('已核实提案', row(...related.map(actionLink))) : null) : null,
      ...report.summaries.filter(s => s.requests.includes(q.q)).map(summaryView),
      ...(report.continued ?? []).filter(c => c.q === q.q).map(c => box('自动压缩后，当前任务还在吗',
        row(tag(c.state === 'matched' ? '用户原话在请求中' : c.state === 'no_user_role' ? '请求中没有用户角色' : '未能核对原话'),
          tag(c.boundary === 'forwarded' ? '已转发的请求' : 'SDK 请求')),
        row('原始指令', ...c.source.map(link), '压缩', link(c.summary), '预算', link(c.budget), '请求', link(c.seq)),
        p(c.state === 'matched' ? '已按原始消息位置和内容版本核对。还需判断后续行为是否遵从了要求。'
          : '请核对摘要与原始指令。不能仅凭角色变化认定模型已经忘记要求。'))),
      budget.length ? box('输入预算 · 本地估算', ...budget.map(b => el(
        row(link(b.seq), tag(tr(b.stage)), tag(tr(b.action)), '预计 ' + fmt(b.projected) + ' / 可用 ' + fmt(b.available)),
        b.reportOnly ? line('最后一步', row(tag('只生成交接'), '本次预算不含工具。交接正文不能证明任务完成。')) : null,
        ...[[b.writeReceipts,'write_receipt_guide'],[b.readHistory,'read_history_guide'],[b.closingReminder,'closing_reminder']].map(([notice,kind]) => {
          if (!notice) return null;
          const found = q.inputs.find(m => m.kind === kind && m.source === b.seq);
          return line(tr(kind),row(tag(found ? '消息 ' + (found.position + 1) + ' 与记录一致' :
            notice.state === 'no_room' ? '空间不足' :
              kind === 'read_history_guide' && notice.state === 'no_match' ? '没有符合条件的读取' : '未核对',found ? '' : 'amber'),
            fmt(notice.tokens) + ' 个估算 Token',
            kind === 'read_history_guide' && Array.isArray(notice.positions) ? tag(notice.positions.length + ' 条原读回执') : null,
            frame.local && ['write_receipt_guide','read_history_guide'].includes(kind) && privateChecks?.writes
              ? btn('交付核验', () => go('w', 7), 'link') : null),
            kind === 'read_history_guide' ? scanView(notice, true) : null);
        }),
        evidenceView(b, q),
        b.readProgress ? line('上一组读取', row(
          tag(({ new: '新观测', changed: '版本变化', repeat: '全部重复', boundary: '操作或证据边界',
            steering: '用户追加指令', capacity: '已达记忆上限' })[b.readProgress.state] ?? '未知'),
          '相同回执 ' + fmt(b.readProgress.repeated) + ' / ' + fmt(b.readProgress.total) +
          '，连续相同 ' + fmt(b.readProgress.matching) + ' 轮，计入停止条件 ' +
          fmt(b.readProgress.consecutive) + ' 轮，本次未完整带入 ' + fmt(b.readProgress.hidden) + ' 份',
          b.readProgress.policy === 'guide' ? tag('只提示，不触发提前交接')
            : b.readProgress.policy === 'guard' ? tag('启用读循环保护') : null,
          b.readProgress.afterChange && b.readProgress.reopened
            ? tag(({ write:'写入后首次复核', version:'版本变动后首次复核' })[b.readProgress.afterChange]
              + ' ' + fmt(b.readProgress.reopened) + ' 种选区，本组重置停止计数') : null,
          b.readProgress.advice ? tag(({ failures:'提示查证可用路径', verify:'提示核实推导',
            hidden:'提示补查缺失证据', visible:'提示避免原样重读' })[b.readProgress.advice] ?? '其他提示') : null,
          b.readProgress.failedReads ? tag('本组读取失败 ' + fmt(b.readProgress.failedReads)
            + ' 次，连续出错的读取组共 ' + fmt(b.readProgress.recentFailures) + ' 次，未计入重复') : null,
          b.readProgress.readbacks?.length ? tag('与已报告成功写入的内容完全一致 '
            + fmt(b.readProgress.readbacks.length) + ' 份，结论待独立核实') : null,
          b.readProgress.firstRechecks ? tag('首次分批复核 ' + fmt(b.readProgress.firstRechecks) + ' 项') : null,
          tag(({ observe: '仅观察', guide: '建议改变做法', no_room: '未留出提示空间',
            handoff: '提前交接，完成情况未确认' })[b.readProgress.action] ?? '未知'),
          b.readProgress.guide ? tag(q.inputs.some(i => i.kind === 'read_progress_guide') ? '提示与请求相符' : '提示待核') : null)) : null,
        b.active ? line('当前用户消息', row(tag(({ carried: '带入原话', disabled: '本次关闭', attachments: '涉及附件', over_limit: '超过保留上限' })[b.active.state] ?? '无法判断'),
          '带入 ' + fmt(b.active.count) + ' 条，估算 ' + fmt(b.active.tokens) + ' / ' + fmt(b.active.limit) + ' Token')) : null,
        b.recentReads ? line('本次压缩前的最后一组读取', row(tag(({ carried: '整组带入一次', no_room: '余量不足', ineligible: '无适用的完整读取组' })[b.recentReads.state] ?? '未知'),
          b.recentReads.state !== 'ineligible' ? fmt(b.recentReads.end - b.recentReads.start - 1) + ' 份回执，估算 '
            + fmt(b.recentReads.tokens) + ' Token，另留 ' + fmt(b.recentReads.allowance) + '，可用 ' + fmt(b.recentReads.room) : null,
          b.recentReads.state === 'carried' ? tag('请求构造清单核对到 ' + q.inputs.filter(i => i.recentRead && i.role === 'tool').length + ' 份') : null)) : null,
        b.correction ? line('历史估算修正', row(b.previousQ ? qLink(b.previousQ) : tag('缺少上次请求'),
          '上次估计 ' + fmt(b.previousRaw) + '，实报 ' + fmt(b.previousActual) +
          (b.previousTransient ? '，其中 ' + fmt(b.previousTransient) + ' 为上次临时补充，不随历史放大' : '') +
          '。本次原估 ' + fmt(b.rawInput) + '，补入 ' + fmt(b.correction) + ' Token。')) : null,
        fields([['窗口', fmt(b.window)], ['预留输出', fmt(b.output)], ['剩余', fmt(b.headroom)],
          ['记忆', fmt(b.memory)], ['后置输入', fmt(b.tail)], ['不透明部分', fmt(b.opaque)]])))) : null,
      ...report.shifts.filter(s => s.to.q === q.q).map(shiftView),
      ...report.revisits.filter(r => [r.writeQ,r.checkedQ,r.lastQ].includes(q.q)
        || r.groups.some(g => g.q === q.q && g.end === r.trigger)).map(revisitView),
      ...report.rereads.filter(r => r.before === q.q || r.after === q.q || r.summaries.includes(q.q)).map(rereadView),
      ...report.blockedWrites.filter(r => r.before.q === q.q || r.after.q === q.q).map(blockedWriteView),
      ...report.memoryJobs.filter(j => j.q === q.q).map(j => box('后台记忆的实际结果', memoryJob(j))),
      selection && selection.state !== 'disabled' ? box('本步记忆来源', row(link(source.seq), tag(tr(selection.state)),
        tag(selection.summarySelected ? '选入摘要' : '未选摘要'), selection.clipped ? tag('存在字节裁剪') : null),
        fields([['有效直接笔记', val(selection.activeNotes)], ['候选笔记', val(selection.selectedNotes)],
          ['裁剪前', bytes(selection.originalBytes)], ['裁剪后', bytes(selection.boundedBytes)]]),
        p('候选数量先于字节裁剪。是否在输入中仍可见，请核对下方标记。')) : null,
      q.guidance ? box('内建工具提示', row(link(q.guidance.source), '构造时可见 ' + fmt(q.guidance.available) + ' 个工具',
        q.guidance.missing.length ? tag('缺少 ' + fmt(q.guidance.missing.length) + ' 个', 'amber') : tag('点名项都可见')),
        ...q.guidance.parts.map(part => line(({ base:'基础指令', files:'附件', memory:'记忆' })[part.kind] ?? part.kind,
          row(...part.named.map(t => tag(t,part.missing.includes(t) ? 'amber' : '')), !part.named.length ? '未点名工具' : null))),
        p('仅核对宿主明确登记的提示。工具可见不保证参数通过审批或实际执行。')) : null,
      source?.locations && q.purpose === 'answer' ? box('此前读过的原件线索',
        row(link(source.seq), tag('估算 ' + fmt(source.locations.tokens) + ' Token'),
          '已核对 ' + fmt(source.locations.links.length) + ' / ' + fmt(source.locations.count) + ' 组历史位置'),
        p('名称和编号在此前的读取回执里共同出现。文件现状和该版本是否生效仍需查证。'),
        ...source.locations.links.map(m => row('曾经提议', link(m.proposal), '实际回执', link(m.receipt)))) : null,
      source ? box('指令来源', row(link(source.seq), ...source.parts.filter(v => v.tokens || v.truncated).map(v =>
        tag(v.kind + ' · ' + fmt(v.tokens) + (v.truncated ? ' · 有截断' : ''))))) : null,
      box((stop ? '本地 SDK 投影 · 未转交 · ' : '当前输入 · ') + messages.length + ' 条消息',
        stop ? null : markers(q.visible, report.reviewed ? '本次未匹配标记。' : '未授权标记，无法判定具体内容。'),
        q.unavailable.length ? details('有 ' + q.unavailable.length + ' 个标记无法判定', markers(q.unavailable)) : null,
        p('这里只显示已审标记与已授权摘录。标记出现不能证明模型采纳了它。'),
        details('逐条追溯投影来源', ...q.inputs.map(m =>
          line('消息 ' + (m.position + 1), row(tag(tr(m.role)), tr(m.kind), m.recentRead ? tag('压缩后带回') : null, m.source ? link(m.source) : null,
            m.journal ? tag('J' + m.journal) : null,
            m.historyOffset && m.kind !== 'outside_recording' ? tag('仅核对录制内后缀 · 前 ' + fmt(m.historyOffset) + ' 条未录') : null, m.envelope ? row('系统消息', link(m.envelope)) : null,
            m.budget ? row('预算', link(m.budget)) : null))),
          p('历史位置匹配要求消息角色、正文、调用和内容块版本一致。唯一版本仅为候选。私有推理未参与版本比较。')),
        details('按记录顺序看描述符与摘录', ...detailsOfMessages)),
      raw(q),
    ];
  }
  function hookStatus(h) {
    return row(h.start ? link(h.start) : null, h.end ? link(h.end) : null, tag(h.event), tag(h.mode === 'sync' ? '同步' : '异步'),
      flag(h.outcome), h.errorClass ? tag(tr(h.errorClass), 'red') : null,
      h.requestedBlock ? tag('请求拦截') : null, h.blocked == null ? null : tag(h.blocked ? '已拦截' : '未拦截'),
      h.stored === false ? tag('旧日志写入失败', 'red') : null, h.durationMs != null ? ms(h.durationMs) : null);
  }
  function actionView(a) {
    const source = lookup.get(a.seq)?.fields;
    const args = a.child ? source?.input : source?.calls?.find(c => c.call === a.call)?.arguments;
    const q = a.originQ != null ? report.requests[a.originQ - 1] : null;
    const parent = a.child ? report.actions.find(p => p.seq === a.parentProposal && p.call === a.parent && p.run === a.run) : null;
    const children = report.actions.filter(p => p.parentProposal === a.seq && p.parent === a.call && p.run === a.run);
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
      row(q ? row(qLink(q.q), link(q.delivery.terminal), flag(a.originState)) : a.child ? flag(a.originState) : tag('无法核实发起请求'),
        link(a.seq), tag(a.tool), a.journal != null ? tag('J' + val(a.journal)) : null),
      horizon([['提案', a.seq], ['审批决定', a.resolved], ['启动', a.entered],
        ['首次变化', a.changes[0]?.seq], ['返回', a.returned], ['回执', a.observedAt],
        ['交付标记', a.decisions.find(d => d.stage === 'delivery')?.seq]]),
      a.deniedCopies?.length ? box('拒签后的参数去向',
        p('下列位置保留了被拒提案的完整参数。拒绝写入后，已有对话历史仍可进入后续步骤。仅构造时不代表已发送，参数出现也不代表动作执行。'),
        ...a.deniedCopies.map(c => row(qLink(c.q), link(c.seq), flag(c.boundary),
          '消息 ' + (c.index + 1), c.form === 'call' ? '历史工具参数' :
            row('摘要材料', link(c.segment), '正文 [' + c.range.join(', ') + ')')))) : null,
      ...report.goals.flatMap(g => g.operations.filter(o => o.proposal === a.seq && o.call === a.call).map(
        o => box('目标工具的实际结果', goalWrite(o), btn('打开目标与轮次', () => go('w', 3), 'link')))),
      ...report.questions.filter(t => t.proposal === a.seq && t.call === a.call).map(t => box('用户询问', pendingView(t))),
      parent ? box('由父工具发起', row(actionLink(parent), link(a.parentEntry), a.rootQ ? qLink(a.rootQ) : null),
        a.parentReceipt ? row('父工具回执', link(a.parentReceipt), a.parentNextQ ? qLink(a.parentNextQ) : null) : null,
        p('子调用回执交给父工具。下一次请求里有父工具结果，不能证明里面包含原始子调用内容。')) : null,
      children.length ? box('独立检查每个子调用', ...children.map(c => row(actionLink(c), flag(c.execution),
        c.approval ? flag(c.approval) : null, ...c.changes.map(v => link(v.seq)))),
        p('本页文件状态只计本次直接操作，子调用的审批和写入分别计算。')) : null,
      a.hookRoutes.length || a.hooks.length ? box('Hook 执行',
        ...a.hookRoutes.map(r => row(link(r.seq), r.enabled ? '已启用' : '未启用', '匹配 ' + r.matched, '可信 ' + r.trusted)),
        ...a.hooks.map(hookStatus),
        a.hooks.length ? p('允许继续检查权限不代表每条 Hook 都执行成功。实际写入请核对审批与版本变化。') : null) : null,
      box('提案与决策', args ? referenced(args, '原始参数') : null,
        ...a.decisions.map(d => line(tr(d.stage), row(link(d.seq), flag(d.outcome), d.changed ? tag('参数有变动', 'amber') : null,
          d.source ? tag(tr(d.source)) : null, d.mode ? tag(tr(d.mode)) : null))),
        a.prompted ? line('人工审批', row(link(a.prompted), flag(a.approval ?? 'pending'), a.resolved ? link(a.resolved) : null,
          ms(a.approvalWaitMs))) : null),
      box('实际执行与副作用', row(a.entered ? row('执行器', link(a.entered)) : '尚未观察到执行器入口',
        a.returned ? row('返回', link(a.returned)) : null),
        a.capture.length ? row(...a.capture.map(c => row(tag(c.stage), link(c.seq)))) : null,
        ...written, a.disk === 'unknown' ? p('截至当前证据，无法确定实际副作用。') : null,
        fields([['执行耗时', ms(a.elapsedMs)], ['后处理总计', ms(a.postProcessMs)], ['就绪至入账', ms(a.readyToJournalMs)]]),
        a.postProcessMs != null ? line('其中返回事件采集', a.returnCaptureMs == null ? '无法单独确认' :
          row(ms(a.returnCaptureMs), tag('已计入后处理'))) : null),
      box('工具回执', row(a.observedAt ? link(a.observedAt) : tag('待确认'), a.receipt ? tag(tr(a.receipt)) : null,
        a.error == null ? null : tag(a.error ? '错误回执' : '正常回执', a.error ? 'red' : 'green')),
        rawContent ? referenced(rawContent, '原始结果') : null, receipt ? referenced(receipt, '交付结果') : null,
        a.read ? line('源文件', row(tag(readLabel(a.read.coverage)), bytes(a.read.bytes), '共 ' + fmt(a.read.lines) + ' 个行位置',
          a.read.physicalLines == null ? null : tag(a.read.physicalLines === 0 ? '空文件' :
            fmt(a.read.physicalLines) + ' 个物理行，' + (a.read.endsWithLf ? '以换行符结尾' : '末尾无换行符')
            + (a.read.lastPhysicalLineEmpty ? '，最后一行为空行' : '，最后一行非空')),
          '选取位置 [' + a.read.start + ', ' + a.read.end + ')，正文返回 ' + fmt(a.read.returnedChars) + ' / ' + fmt(a.read.selectedChars) + ' 字符',
          !a.read.exactUtf8 ? tag('解码有损', 'amber') : null)) : null,
        a.rawEqualsReceipt == null ? null : p(a.rawEqualsReceipt ? '原始结果和交付版本一致。' : '工具返回和实际交付的版本不同。'),
        a.nextReceiptQ ? line('原样再现', row(qLink(a.nextReceiptQ), flag(a.nextReceiptBoundary))) :
          !a.transformedReceipt && !a.withEvidence ? p('当前未找到调用 ID 与回执版本均一致的后续输入。') : null,
        a.withEvidence ? line('另附历史摘录', row(qLink(a.withEvidence.q), flag(a.withEvidence.boundary),
          '已核对附加版本。原回执与历史摘录需分开判断。')) : null,
        a.transformedReceipt ? el(
          line('转交内容发生变化', row(qLink(a.transformedReceipt.q), '第 ' + (a.transformedReceipt.position + 1) + ' 条消息',
            'SDK', link(a.transformedReceipt.sdk), bytes(a.transformedReceipt.originalBytes),
            '→ 转交', link(a.transformedReceipt.forwarded), bytes(a.transformedReceipt.sentBytes))),
          p('历史位置、调用标识与 SDK 版本已核对。该位置的转交版本不同。宿主标记为“'
            + tr(a.transformedReceipt.transform ?? 'unknown') + '”。需另查实际文本才能确认具体差别。')) : null,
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
      m.answers.length ? box('主循环中的可见性',
        p('只比较主请求。两个端点之间若有摘要或记忆请求，单独列在下方。'),
        ...m.answers.map(s => row(flag(s.transition), qLink(s.first), s.first !== s.last ? row('至', qLink(s.last)) : null,
          tag(s.requests + ' 个主请求'), link(s.seq))),
        ...m.auxiliaryOnly.map(t => e('div', 'band amber',
          row('前后主请求可见', qLink(t.before), '→', qLink(t.after)),
          row('未包含该标记的辅助请求', ...t.missing.map(qLink)),
          p(t.sameReceipts.length ? '前后核对到了同一条工具回执。不能据此认定主循环丢失后重新找回。' :
            '辅助输入范围可能更小。前后可见不能证明材料来自同一处。')))) : null,
      box('全部请求，含摘要与记忆', ...m.spans.map(s => e('div', 'band ' + tone(s.transition),
        row(flag(s.transition), qLink(s.first), s.last === s.first ? null : '至', s.last === s.first ? null : qLink(s.last),
          '首条观测', link(s.seq), flag(report.requests[s.first - 1].purpose), flag(report.requests[s.first - 1].origin)),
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
      asOf(r.traceSeq),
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
      provider_network: '传输回调报错。仅有转交记录不能证明已访问外部服务。若没有 HTTP 响应，应同时检查本地准入、预留账本和实际网络调用边界。',
      parent_succeeded_child_error: '父工具正常返回，其中一项子操作却产生错误回执。核对是否被拒签、参数无效，或已进入执行器。',
      parent_failed_after_effect: '父工具报告错误时，子调用已经造成文件变化。重新运行前先核验该版本。',
      unlinked_child: '子调用没有可靠的父工具入口。缺明确信息时不猜测由哪个模型请求发起。',
      reads_after_verified_write: '最近一批写入经过完整读回。随后连续两批读取都曾在本轮读到同一版本。请检查是否还有必要核验的事实，以及用户是否已经收到交付。',
      batch_reread_after_cut: '本轮压缩之前刚读到的材料，在续答里又按原版读了一批。可结合当时余量和摘要原文判断哪些重读可以避免。',
      unavailable_tool_hint: '系统指令或记忆模板提到的工具没有出现在本次请求的定义里。请检查宿主是否按实际权限生成了提示。出现提示不等于提出或执行过调用。',
      summary_mid_line: '当前片段装不下一整行，也没有找到靠近切口的分隔符。请对照前一段末尾和后一段开头，检查数字或编号是否被断开。仅由行内切分不能证明生成错误。',
      same_write_blocked_twice: '同一轮任务里发生了两次可核对的写入拦截，适合与交接说明对照。',
      memory_change_with_history: '记忆区块已变化，输入还带着变化前的历史助手推理。请核对以下位置和私密录制。长度相同不能证明内容相同。',
      memory_withdrawn_committed: '同一匿名笔记在整理请求与写回之间撤回，写回记录仍将它列作输入。请核对下一次选取，不能仅由输入判断摘要包含了什么。',
      memory_update_overstated: '任务报告已更新，存储结果没有成功写入。请核对任务归属和输入版本。',
      goal_revision_conflict: '条件写入的预期版本与存储版本不同。回查续行提示和最新 get_goal，先核查已有进度，再决定怎样更新。',
      goal_budget_exhausted: '控制器已用完这一时点的续行次数。即使这轮运行正常结束，也要另外核查持久目标是否完成。',
      goal_retry_scheduled: '目标控制器计划重试。只有后续新运行能证明实际续行。它与单个请求的网络重试分开统计。',
      question_reply_rejected: '回答未被接收，后续仍需检查是否有有效提交、取消或跳过。',
      question_reply_mismatch: '提交的条目没有唯一对应，或都为空。核对真正交给工具的回答。',
      question_partly_answered: '提交了部分回答。保留的空项不能作为用户已确认的依据。',
      unlinked_question: '无法把问答事件唯一配对。不能由零条开始记录推断从未询问。',
      memory_superseded: '整理期间输入或任务归属有变，旧结果未写回。模型用量单独核算。',
      stale_memory_selected: '已失效的摘要仍被选入候选。请核查本次实际投影中的标记和有效笔记数。',
      stale_memory_withheld: '本次暂停使用失效的旧摘要。有效的直接笔记仍可进入候选。',
      memory_failure: '模型回复是否计量与能否形成可用记忆分别判断。请检查结束原因、结构校验和写回阶段。',
      pre_hook_error_continued: '同步前置 Hook 发生错误或超时。流程仍进入后续检查。请分别确认权限、审批、执行器和文件效果。',
      hook_async_observation: '该规则异步执行。其异常或拦截请求仅供观察，不能据此判断工具已被阻止。',
      hook_store_failure: 'Hook 执行历史没有成功落库。此处为独立诊断记录。',
      hook_unconfirmed: '观察到启动尝试，尚无可关联的结果。可能仍在执行，不能推断已放行。',
      same_size_new_version: '两次写入返回的字节数相同，但文件版本不同。不能仅用成功回执里的大小判断版本。',
      version_discontinuity: '写入前版本与上次记录的写入后版本不同。请核查恢复、外部修改与采集缺口。',
      forwarded_input_changed: '同一派发在 SDK 和转发层的可比字段发生变化。旧导出没有记录转换原因，请分别检查两条输入。',
      forwarding_conflict: '转发层声明与实际观测的差异不相符。',
      answer_differs: '同一请求的终态与入库助手消息存在差异。已停止按时间或步号匹配提案，请对照两条事件。',
      changed_receipt: '两次已执行的读取，准备后的参数与路径相同，工具回执不同。期间没有匹配的文件变更记录。不能据此判断谁改了文件。',
      readback_changed: '读取到的原始字节版本与最近一次观测到的写入版本不同。仅凭版本无法判定改动人。',
      read_after_change: '同一路径、相同参数在文件变更前后产生了不同的回执。回执可能是节选，不能由此证明全部内容。',
      unlinked_effect: '记录到了文件版本变化，当前证据中缺少唯一对应的提案。请勿据此推断审批、变更原因或操作者。',
      unlinked_attempt: '可核查的请求或适配器入口缺失。保留已有用量、派发或终态，不补造请求次数。',
      local_block: '本地守卫记录了拦截。请核对原因、其他派发与尝试收口，确认有没有实际转交。',
      unverified_block: '本次尝试标为未派发，但拦截证据有缺失或冲突。无法排除实际转交，保留待核销。',
      conflicting_block: '同一条派发同时记录了拦截和下游响应或转发，无法仅凭拦截断言没有调用。',
      output_limit: '结束原因是 length。请核对用量、工具参数和是否产生了有效回复。',
      reasoning_only_limit: '接口报告全部输出 Token 用于推理，没有收到正文或工具槽。本次用量可以结算，但没有可交付的答复。',
      incomplete_summary: '摘要达到输出上限。请核对压缩失败事件和旧检查点。即使已有部分文字，运行时也不会将截断的摘要写入检查点。',
      provider_missing_arguments: '收到工具片段但没有参数，需继续核对是否生成可执行提案。',
      removed_before_summary: '原始结果中的已审标记落在裁剪区间内。核对摘要的实际输入，其他来源可能仍包含相同内容。',
      summary_exchange_refused: '摘要以未能从本段输入核实的调用与返回开头。运行时已丢弃这段生成内容，未将它送入下段或安装成检查点。',
      summary_new_tool_line: '生成的摘要含原输入没有的工具调用整行。该行不能作为实际执行的证据。',
      summary_conflicts_with_denial: '关联提案被拒绝。即使文字像成功回执，也要查执行器和版本变化。',
      summary_transcript_syntax: '摘要里的角色或工具样式行属于模型生成内容，需回到原始事件交叉核验。',
      projected_overflow_blocked: '预算检查明确给出拒绝决定。是否真的拦住了发送，需另查模型请求和派发记录。',
      projected_overflow_sent: '同一步的超预算估算之后出现 SDK 派发。仍可被本地门禁阻止，实际输入大小和远端接收需要另查。',
      interrupted_attempt: '恢复时仍缺少这次尝试的结束记录。可回查恢复前的派发和最后一次观察。无法据此推断远端是否完成或收费。',
      longer_wait_than_execution: '返回至入账超过 30 ms 且超过执行时间的两倍。可检查同批次工具及后处理。',
      unconfirmed_execution: '已进入执行器，但当前尚无返回记录。中断不代表没有副作用。',
      changed_before_throw: '执行报错前已观察到文件变化。再次执行前应核实文件当前版本。',
      active_user_omitted: '当前任务的原始用户消息已被自动压缩覆盖。请核对续跑输入中的摘要是否准确保留了要求、追加纠正和操作约束。仅从角色变化不能断定模型遗忘。',
      denied_arguments_retained: '检查工具动作中的后续位置。拒签会阻止执行，原提案仍可能随对话历史或压缩材料继续传递。',
      denied_argument_only: '标记在这次投影中的唯一可核查位置是被拒提案的参数。它不能证明执行过。',
    };
    const followup = x.evidence.filter(n => n > x.seq);
    return [title('线索  /  #' + x.seq, tr(x.code)), p(notes[x.code] ?? '这条规则只用于定位，请结合上下游事件核验。'),
      asOf(x.seq),
      ...(x.code === 'batch_reread_after_cut' ? report.rereads.filter(r => r.trigger === x.seq).map(rereadView) : []),
      ...(x.code === 'reads_after_verified_write' ? report.revisits.filter(r => r.trigger === x.seq).map(revisitView) : []),
      ...(x.code === 'same_write_blocked_twice' ? report.blockedWrites.filter(r => r.trigger === x.seq).map(blockedWriteView) : []),
      ...(x.code === 'memory_change_with_history' ? report.shifts.filter(s => s.wire === x.seq).map(shiftView) : []),
      line('当时可查', row(link(x.seq), ...x.evidence.filter(n => n < x.seq).map(link))),
      followup.length ? line('后续关联', row(...followup.map(link))) : null,
      rowData ? associations(rowData) : null, raw(x),
      rowData ? box('触发事件', e('pre', 'raw', JSON.stringify(rowData.fields, null, 2))) : null];
  }
  function historyOverview() {
    const items = pastRows(revealedAttempts());
    const scan = privateChecks.history(items, report, current);
    const head = title('全程概览  /  输入复用', '模型反复收到哪些内容');
    if (scan.incomplete) return [head, empty(scan.limited ? '可核对输入超过本页检查上限。' : '事件范围或请求顺序不完整，无法比较。')];
    const blockRow = s => row(qLink(s.q), '本地拦截', flag(s.reason), link(s.stop), '未转交');
    const unconfirmedRow = s => row(qLink(s.q), tag('转交后未核销','amber'),
      s.unconfirmed.replay ? flag('replay') : null, '转交', link(s.unconfirmed.wire),
      s.unconfirmed.header ? row('响应头', link(s.unconfirmed.header)) : '未见响应头',
      s.unconfirmed.failure ? row('失败',link(s.unconfirmed.failure)) : null, '收口', link(s.unconfirmed.end));
    if (!scan.records.length) return [head, ...scan.skipped.filter(s => s.why === 'blocked').map(blockRow),
      ...scan.skipped.filter(s => s.unconfirmed).map(unconfirmedRow),
      empty('当前没有同时具备完整输入、单次派发和有效核销的请求。')];
    const segments = privateChecks.splits(items, report, current, true);
    const routes = privateChecks.destinations(scan, segments, report, current);
    const counts = privateChecks.readCounts(routes, scan, items, report, current);
    const byReceipt = new Map(counts.checks.map(c => [c.source, c]));
    const differs = d => {
      const c = byReceipt.get(d.source);
      return c && c.printed !== c.physical;
    };
    const nearby = d => !!byReceipt.get(d.source)?.near.length;
    const host = el(), table = el();
    const locate = new Map(items.map(t => [t.seq, t.saved]));
    const points = new Map(scan.records.map(t => [t.q, t]));
    const why = { boundary: '派发或有效终态', recording: '录制与授权', format: '输入格式', attempt: '尝试次数', usage: '用量' };
    const first = e('input'), last = e('input'), playback = e('input');
    first.value = selected.range?.[0] ?? '1';
    last.value = selected.range?.[1] ?? String(report.requests.length);
    for (const input of [first, last]) {
      input.type = 'number';
      input.min = '1';
      input.max = String(report.requests.length);
      input.step = '1';
      input.setAttribute('aria-label', input === first ? '起始请求' : '结束请求');
    }
    playback.type = 'checkbox';
    playback.onchange = drawRange;
    const ratio = (n, d) => d ? fmt(Math.round(n / d * 1000) / 10) + '%' : '未知';
    const message = part => {
      const saved = locate.get(points.get(part.q)?.end);
      try { return JSON.parse(saved.inputs[0].body).messages[part.position - 1]; } catch { return null; }
    };
    function proof(item) {
      const origin = x => row(qLink(x.q), link(x.wire), '消息 ' + x.position,
        x.receipt ? row('回执', link(x.receipt)) : null);
      const labels = { same: '重带同一回执', read: '另一次同版读取', error: '另一条错误回执',
        other: '回执不同', unknown: '回执关系未核实' };
      const open = btn('看相同正文', () => {
        const a = message(item.from), b = message(item.to);
        if (!a?.content || a.role !== 'tool' || b?.role !== 'tool' || a.content !== b.content) {
          open.replaceWith(empty('正文不可核对。'));
          return;
        }
        open.replaceWith(el(tag(a.tool_call_id && a.tool_call_id === b.tool_call_id ? '调用标识相同'
          : a.tool_call_id && b.tool_call_id ? '调用标识不同' : '调用标识未核实'), pre(a.content)));
      });
      return el(row(tag(item.whole ? '整条相同' : '正文相同'), tag(labels[item.match]), open),
        row(origin(item.from), '→', origin(item.to)));
    }
    function countView(c) {
      if (!c) return null;
      const mismatch = c.physical !== c.printed;
      const facts = row(tag('回执显示 ' + fmt(c.printed) + ' 行', mismatch ? 'amber' : ''),
        tag('实际 ' + fmt(c.physical) + ' 个物理行'),
        c.physical ? tag(c.lf ? '末尾有 LF' : '末尾无 LF') : tag('空文件'),
        c.blank == null ? null : tag(c.blank ? '最后一行为空' : '最后一行非空'));
      const notes = c.near.map(v => {
        const snippet = details('看行数所在原文');
        snippet.ontoggle = () => {
          if (!snippet.open || snippet.childElementCount > 1 || !lookup.has(v.seq)) return;
          const saved = locate.get(v.seq);
          const text = v.reason ? saved?.reasoning_content : saved?.content;
          const a = Math.max(0, v.pathOffset - 48), b = v.offset + v.length;
          if (!text || !text.startsWith(String(v.number), v.offset)) return;
          snippet.append(e('pre', 'excerpt', a ? '…' : '', text.slice(a, v.offset),
            e('mark', '', text.slice(v.offset, b)), text.slice(b, b + 80), b + 80 < text.length ? '…' : ''));
        };
        return e('div', 'match-row count-hit', row(qLink(v.q), link(v.seq),
          v.reason ? '推理原文' : v.purpose === 'summary' ? '摘要正文' : '答复正文',
          tag(v.number + ' 行', v.number === c.physical ? '' : 'amber'), '偏移 ' + fmt(v.offset),
          v.replay ? tag('离线回放') : null), snippet);
      });
      return el(facts, mismatch ? p('旧回执按换行符切分后的位置计数。空文件或末尾换行会多一个位置。') : null,
        ...notes, notes.length ? p('同一次返回中，文件名后出现相同行数。可能是在引用工具或讨论错误，需对照原文。') : null);
    }
    function routeView(d) {
      const a = report.actions[d.action - 1];
      const summary = d.summary, answer = d.answer, local = d.local;
      const describe = type => type === 'sdk' ? 'SDK 派发' : '转交';
      const steps = [];
      if (answer) steps.push([answer.q, row(tag('主答 · ' + describe(answer.boundary)), qLink(answer.q),
        link(answer.wire), '消息 ' + answer.position)]);
      if (summary) steps.push([summary.first, el(row(tag('摘要 · ' + describe(summary.boundary)),
        '压缩材料', link(summary.render), summary.pieces.length > 1 ? tag('跨 ' + summary.pieces.length + ' 段') : null),
        ...summary.pieces.map(t => row(qLink(t.q), link(t.wire), '消息 ' + t.position, '[' + t.from + ', ' + t.to + ')')))]);
      if (local) steps.push([local.q, row(tag(local.blocked ? '本地拦截' : '仅见构造', 'amber'),
        qLink(local.q), link(local.seq), local.blocked ? link(local.stop) : null, link(local.end))]);
      const open = btn(answer && summary ? '对照两处正文' : '看输入中的回执', () => {
        const direct = answer && message(answer);
        const texts = summary?.pieces.map(t => {
          const part = message(t);
          return part?.role === 'user' && typeof part.content === 'string' && part.content.length >= t.to
            ? part.content.slice(t.from, t.to) : null;
        });
        const combined = texts?.join('');
        if (answer && (direct?.role !== 'tool' || direct.content?.length !== d.length)
          || summary && (texts.includes(null) || combined.length !== d.length)) {
          open.replaceWith(empty('正文不可核对。'));
          return;
        }
        const both = answer && summary;
        const match = both && direct.content === combined;
        open.replaceWith(el(both ? tag(match ? '两处逐字相同' : '内容不一致，需复查', match ? '' : 'amber') : null,
          answer ? el(p('主答输入 · 工具消息'), pre(direct.content)) : null,
          summary ? el(p('摘要请求 · 按上面区间拼回的正文'),
            match ? p('与上文相同，不再重复显示。') : pre(combined)) : null));
      });
      const label = answer && summary ? d.first === 'summary' ? '先摘要，后主答' : '先主答，后摘要'
        : answer ? '仅核对到主答' : summary ? '仅核对到摘要' : local ? local.blocked ? '本地拦截' : '仅见构造' : '去向未核实';
      const item = details('Q' + d.origin + ' · 回执 #' + d.source + ' · ' + label,
        row('提案', qLink(d.origin), actionLink(a), '完整读取', link(a.returned), '回执', link(d.source)),
        ...steps.sort((a, b) => a[0] - b[0]).map(s => s[1]), countView(byReceipt.get(d.source)),
        answer || summary ? open : null);
      item.classList.add('read-route');
      item.dataset.source = d.source;
      return item;
    }
    function showRoutes(stats) {
      const z = privateChecks.readRange(routes, stats);
      if (!z) return empty('去向所需的材料不完整或超过上限。');
      if (!z.rows.length) return null;
      const list = el();
      const group = box('完整读取之后，回执去了哪里',
        row(tag(fmt(z.rows.length) + ' 次完整读取'), tag('两处都有 ' + z.both),
          tag('仅核对到主答 ' + z.answerOnly), tag('仅核对到摘要 ' + z.summaryOnly)),
        row(tag('本地拦截 ' + z.blocked), tag('仅见构造 ' + z.projection), tag('未核实 ' + z.unknown)),
        counts.incomplete ? p(counts.limited ? '行数核对超过本页上限。' : '行数证据不完整。') :
          row(tag('核对行数 ' + z.rows.filter(d => byReceipt.has(d.source)).length),
            tag('回执行数有差异 ' + z.rows.filter(differs).length),
            tag('返回中也提到行数 ' + z.rows.filter(nearby).length)),
        z.both ? p('两处都能核实的 ' + z.both + ' 份中，' + z.summariesFirst + ' 份先进入摘要请求，'
          + z.answersFirst + ' 份先进入主答请求。') : null,
        p('每份按实际执行计一次。起止范围选提案，往后查到当前截止事件。'
          + '主答和摘要各列本页最早可核实的一次。摘要核对输入，不代表要点留进了摘要输出。'
          + (z.multiple ? '其中 ' + z.multiple + ' 份需跨段拼回。' : '')),
        details('怎样核对行数',
          p('只查能与完整原文和工具标记对上的回执。按 LF 或 CRLF 计数，未以换行结束的最后一行也算一行。物理行数与 CSV 逻辑记录数可能不同。'),
          p('回执显示数与物理行数有差异时，查这份回执进入的主答和摘要请求。跨段时只查收齐回执首行的那次请求。只列每份返回的正文、推理各自首处线索。'
            + '文件路径后同一行内 192 个字符以内须出现相应的数字和行数单位（行、line、lines）。过滤明显的跨句、邻近文件名、序号和范围。不查后续转述或工具参数。'
            + '按回执计数，缺少线索不能证明没有影响。')),
        details('哪些情况会缺证',
          p('只看已纳入请求提出、整份读取成功且原样送达历史的非空回执。'
            + '路径归一化、裁剪、分卷、调用标识冲突或授权范围不足都可能让正文无法逐条核对。'
            + '仅见构造不能证明没有出站。本地拦截只对该次尝试成立。'),
          p('只列主答与摘要输入中可定位到该次回执的完整正文。坐标为消息正文内的 UTF-16 半开区间。'
            + '每条去向标明派发或转交，回放只能证明重放路径。')),
        list);
      group.classList.add('read-routes');
      const filters = [['全部', () => true], ['两处都有', d => d.answer && d.summary],
        ['先摘要后主答', d => d.answer && d.first === 'summary'],
        ['仅主答', d => d.answer && !d.summary], ['仅摘要', d => d.summary && !d.answer],
        ['跨段', d => d.summary?.pieces.length > 1], ['本地与缺证', d => !d.answer && !d.summary],
        ['行数有差异', differs], ['返回提及行数', nearby]];
      const buttons = row(), entries = el();
      function pageOf(filter, offset = 0) {
        const rows = z.rows.filter(filter), end = Math.min(rows.length, offset + 12);
        buttons.replaceChildren(...filters.filter(([, test]) => z.rows.some(test)).map(([label, test]) => {
          const button = btn(label, () => pageOf(test));
          button.setAttribute('aria-pressed', String(test === filter));
          return button;
        }));
        entries.replaceChildren(row('回执 ' + (offset + 1) + ' – ' + end + ' / ' + rows.length,
          offset ? btn('上一组回执', () => pageOf(filter, offset - 12)) : null,
          end < rows.length ? btn('下一组回执', () => pageOf(filter, end)) : null),
          ...rows.slice(offset, end).map(routeView));
      }
      list.append(buttons, entries);
      pageOf(filters[0][1]);
      return group;
    }
    function showAttachments(data) {
      if (!privateChecks?.reuse || !privateChecks.evidence) return;
      const keys = new Set(data.map(p => p.q));
      if (!report.budgets.some(b => keys.has(b.q) && b.readEvidence?.items?.length)) return;
      const section = e('section','source-reuse');
      const show = () => {
        const evidence = sourceChecks();
        const v = privateChecks.reuse(evidence, data);
        if (!v?.count) {
          section.replaceChildren(empty('所选范围内没有可完整核对来源与输入的附注。'));
          return;
        }
        section.replaceChildren(box('压缩后带回的附注',
          fields([
            ['可核对的附注', fmt(v.count) + ' 次'],
            ['带回原行 / 只列位置', fmt(v.lines) + ' / ' + fmt(v.locations) + ' 处'],
            ['列表缺少触发行', fmt(v.missing) + ' / ' + fmt(v.matches) + ' 处'],
            ['相同附注再次出现', fmt(v.repeats.length) + ' 次'],
            ['其中换了工具回执', fmt(v.moved) + ' 次'],
            ['重复 / 附注总量', bytes(v.repeatedBytes) + ' / ' + bytes(v.bytes)],
          ]),
          p('只比当前区间内可核对的附注。须在同一轮运行、相同传输类型下，原件回执位置、行号、顺序和附注全文都相同。'
           + '按附注文本的 UTF-8 字节计，含提示语。重复不代表可以安全删除，也不等于计费用量。'),
          v.copies.lines ? p('重复附注中的 ' + fmt(v.copies.lines) + ' 行原文已核对 ' + fmt(v.copies.checked)
            + ' 行，其中 ' + fmt(v.copies.absent) + ' 行在该次请求的其余正文未见同文。'
            + '逐条查看后一次请求的原行可定位同文。只查消息正文，排除本段附注、工具参数和推理。'
            + '未核对的行不算缺失，同文可能出自转述。') : null,
          v.repeats.length ? details('逐次核对重复附注',
            ...v.repeats.map(x => row(qLink(x.from), '→', qLink(x.to), tag(x.full ? '原行' : '位置'),
              x.moved ? tag('换了工具回执') : null, bytes(x.bytes),
              x.copies ? tag('其余正文未见同文 ' + x.copies.absent + ' / ' + x.copies.checked
                + (x.copies.lines > x.copies.checked ? '，另有 ' + (x.copies.lines - x.copies.checked) + ' 行未核对' : '')) : null))) : null,
          v.gaps.length ? details('哪些附注缺少触发行',
            ...v.gaps.map(g => row(qLink(g.q), tag('匹配 ' + fmt(g.missing) + ' 处','amber')))) : null,
          evidence.incomplete ? p('存在缺少证据或未核销的请求，未计入这些数字。') : null));
      };
      section.append(btn('核对附注复用', show));
      host.append(section);
    }
    function messageRow(r) {
      const bar = e('meter');
      bar.max = r.bytes;
      bar.value = r.repeatedBytes;
      bar.setAttribute('aria-label', 'Q' + r.q + ' 重复消息字节占比');
      const item = details(row(e('b', '', 'Q' + r.q), tag(tr(r.purpose)),
        r.replay ? tag('回放') : null, fmt(r.prompt) + ' 输入 Token', bar,
        '重复字节 ' + ratio(r.repeatedBytes, r.bytes), r.tools ? tag('工具正文重复 ' + r.repeatedTools + ' / ' + r.tools) : null),
        row(qLink(r.q), tag(r.boundary === 'sdk' ? 'SDK' : '转交'), link(r.wire), '返回', link(r.end)),
        p('此前出现过 ' + r.repeated + ' / ' + r.messages + ' 条完整消息，' + bytes(r.repeatedBytes)
          + ' / ' + bytes(r.bytes) + '。接口报告缓存命中 ' + fmt(r.cached) + ' Token。'),
        ...r.examples.map(proof),
        r.repeatedTools > r.examples.length ? p('只列前 ' + r.examples.length + ' 条重复工具正文。') : null);
      item.classList.add('history-sample');
      return item;
    }
    function drawRange() {
      const requested = [first.value, last.value];
      selected.range = requested.every(v => /^[0-9]{1,6}$/.test(v)) ? requested : undefined;
      // Opening a range must preserve a time boundary, even at the last event.
      if (selected.range && !frame.stepwise) {
        const head = mode === 'walk' ? '#at' + report.through + '-' : '#';
        try { history.replaceState(null, '', head + 'w6-' + requested.join('-')); } catch { /* optional local anchor */ }
      }
      const stats = privateChecks.range(scan, first.valueAsNumber, last.valueAsNumber, playback.checked);
      table.replaceChildren();
      if (!stats || last.valueAsNumber > report.requests.length) {
        host.replaceChildren(empty('请选择本页可见的有效请求区间。'));
        return;
      }
      const { data, peak } = stats;
      const blocked = stats.skipped.filter(s => s.why === 'blocked'), skipped = stats.skipped.filter(s => s.why !== 'blocked');
      const totals = fields([
        ['累计输入', fmt(stats.prompt) + ' Token'], ['输入和输出', fmt(stats.total) + ' Token'],
        ['输入峰值', peak ? row(qLink(peak.q), fmt(peak.prompt) + ' Token') : null],
        ['缓存命中', stats.cachedCalls ? fmt(stats.cached) + ' Token（' + stats.cachedCalls + ' 次已知）' : null],
        ['整条重复', fmt(stats.repeated) + ' / ' + fmt(stats.messages) + ' 条'],
        ['重复字节', bytes(stats.repeatedBytes) + ' / ' + bytes(stats.bytes) + '（' + ratio(stats.repeatedBytes, stats.bytes) + '）'],
        ['工具正文重复', fmt(stats.repeatedTools) + ' / ' + fmt(stats.tools) + ' 条'],
        ['其中整条相同', fmt(stats.exactTools) + ' 条'],
      ]);
      totals.classList.add('history-totals');
      host.replaceChildren(row(tag('Q' + stats.first + ' – Q' + stats.last), '纳入 ' + data.length + ' 次',
        stats.replay ? tag((playback.checked ? '含' : '已排除') + stats.replay + ' 次回放') : null,
        blocked.length ? tag('本地拦截 ' + blocked.length + ' 次') : null,
        skipped.length ? tag('缺证或不适用 ' + skipped.length + ' 次', 'amber') : null));
      if (blocked.length) host.append(details('未转交的请求', ...blocked.map(blockRow)));
      if (skipped.length) host.append(details('查看未纳入的请求',
        ...skipped.slice(0, 80).map(s => s.unconfirmed ? unconfirmedRow(s) : row(qLink(s.q), '请查', why[s.why])),
        skipped.length > 80 ? p('只列前 80 次。') : null));
      if (!data.length) { host.append(empty('这个区间没有可比较的请求。')); return; }
      host.append(totals);
      showAttachments(data);
      if (stats.repeatedTools) {
        host.append(box('这些相同正文来自哪里',
          row(tag('重带同一回执 ' + fmt(stats.carried)), tag('来自另一回执 ' + fmt(stats.distinct)),
            tag('关系未核实 ' + fmt(stats.repeatedTools - stats.carried - stats.distinct))),
          p('在来自另一回执的 ' + fmt(stats.distinct) + ' 条中，' + fmt(stats.readAgain) + ' 条可核实为同一路径、同版文件的另一次完整读取，'
            + fmt(stats.errors) + ' 条来自错误回执。这里数的是输入里的消息，每条回执可能被带入多次。')));
      }
      const trail = showRoutes(stats);
      if (trail) host.append(trail);
      function chunk(start) {
        const end = Math.min(data.length, start + 24);
        table.replaceChildren(row('按请求查看 · ' + (start + 1) + ' – ' + end + ' / ' + data.length,
          start ? btn('前 24 次', () => chunk(start - 24)) : null,
          end < data.length ? btn('后续请求', () => chunk(end)) : null),
          ...data.slice(start, end).map(messageRow));
      }
      chunk(0);
    }
    const jump = (label, from, to) => btn(label, () => {
      first.value = String(from);
      last.value = String(to);
      drawRange();
    });
    const latest = report.runs.findLast(r => r.firstQ && r.lastQ);
    const controls = e('div', 'history-controls',
      row('Q', first, '到 Q', last, btn('按区间核对', drawRange),
        scan.records.some(r => r.replay) ? e('label', '', playback, ' 计入回放') : null),
      row(jump('全页', 1, report.requests.length),
        latest ? jump('最后一轮', latest.firstQ, latest.lastQ) : null,
        ...report.revisits.slice(-4).map(r => jump('核验后 Q' + (r.checkedQ + 1) + ' – Q' + r.lastQ, r.checkedQ + 1, r.lastQ))));
    drawRange();
    return [head, p('对照当前页更早的已核对请求，包含区间之前和回放前缀。SDK 与转交分开匹配。'),
      controls, host,
      details('怎样理解这些数字',
        p('整条重复要求同一条消息按原键顺序紧凑序列化后全部一致，包括角色、历史推理、工具提案和调用标识。'
          + '只计各条消息的 UTF-8 字节，不含工具定义、数组分隔符等外层字段。条形图表示这些字节中再次出现的比例。'),
        p('工具正文只比较非空 tool 消息的 content。正文相同可能是历史重带，也可能是一次新的执行。'
          + '摘要内引用的材料不另算工具消息。要确认是否再次执行，另查工具动作与版本。'),
        p('先找整条一致的最近一次记录，否则找正文相同的最近一条工具消息。查不到唯一的历史位置、调用标识或版本时，保留文字比较，标明回执关系未核实。'),
        p('按当时可验证的输入计数，未见更早副本不代表内容首次出现。缓存命中取自接口的用量字段。'
          + '不能从相同字节数推算命中 Token、推理质量或可节省费用。')),
      table];
  }

  function runOverview() {
    const w = report.workload, r = w.runs;
    const peaks = [
      w.peakBytes && line('最大传输', row(qLink(w.peakBytes.q), link(w.peakBytes.seq), bytes(w.peakBytes.bytes))),
      w.peakSettledPrompt && line('已核算峰值', row(qLink(w.peakSettledPrompt.q), link(w.peakSettledPrompt.seq),
        fmt(w.peakSettledPrompt.prompt) + ' 输入 Token')),
      w.peakProjection && line('最高估算', row(link(w.peakProjection.seq),
        fmt(w.peakProjection.projected) + ' / ' + fmt(w.peakProjection.available) + ' Token', flag(w.peakProjection.action))),
    ];
    return [
      title('全程概览  /  时间与负荷', '任务经历了什么', flag(report.partial ? 'cursor_restricted' : report.outcome)),
      frame.local && privateChecks?.history ? btn('核对输入中有多少旧消息', () => go('w', 6), 'link') : null,
      ...report.goals.map(g => row(btn(goalStatus(g), () => go('w', 3), 'link'), tag(tr(g.lastSignal)),
        '已用 ' + val(g.used) + ' / ' + val(g.limit) + ' 轮', link(g.finalSnapshot))),
      report.questions.length ? row(btn('核对 ' + report.questions.length + ' 次询问', () => go('w', 3), 'link'),
        tag('等待已包含在运行区间内')) : null,
      p('统计只覆盖当前可查的事件。工作时间含模型和工具等待。独立手动压缩或两轮之间的停顿可能在运行区间之外。'),
      fields([['运行首尾跨度', ms(r.windowMs)], ['已结束运行', fmt(r.closed) + ' / ' + fmt(r.count)],
        ['最长单轮', r.maxSteps == null ? null : fmt(r.maxSteps) + ' 个主请求'],
        ['运行中', ms(r.runningMs)], ['等待审批', ms(r.awaitingApprovalMs)], ['跨进程等未分类', ms(r.unclassifiedMs)]]),
      box('分轮核对', ...report.runs.map((t, i) => details(
        row(e('b', '', '第 ' + (i + 1) + ' 轮'), flag(t.outcome), tag(t.steps + ' 步'), ms(t.elapsedMs)),
        row('状态', link(t.start), '→', link(t.end), t.firstQ ? qLink(t.firstQ) : null,
          t.lastQ !== t.firstQ ? qLink(t.lastQ) : null),
        t.localStop ? row(tag('本地拦截', 'amber'), flag(t.localStop.reason), qLink(t.localStop.q),
          link(t.localStop.stop), '底层错误码', tag(t.error))
          : t.error || t.finish ? row(t.error ? tag(tr(t.error), 'red') : null, t.finish ? '模型结束标记 ' + t.finish : null,
          t.error === 'TOOL_LOOP_LIMIT' && t.finish === 'stop' ? '交接已收口，任务完成情况未确认。' : null) : null,
        ...t.periods.map(period =>
          line(tr(period.status), row(link(period.start), link(period.end), ms(period.ms), !period.sameProcess ? tag('跨进程') : null))))),
        p('按运行状态时间戳求差。截断、未结束或时钟倒退时不计算整轮用时。不同运行区间可能重叠。')),
      box('请求压力', ...peaks,
        row(btn('查看用量及派发', () => go('w', 4), 'link'), btn('查看文件版本', () => go('w', 2), 'link'))),
      box('上下文替换', ...report.summaries.map(s => row(link(s.seq), flag(s.result), ...s.requests.map(qLink),
        s.terminal ? link(s.terminal) : null, s.size ? tag(fmt(s.size.before) + ' → ' + fmt(s.size.after)) : null)),
        !report.summaries.length ? p('没有记录到压缩计划。') : null),
      raw(w),
    ];
  }
  function readLabel(scope) {
    return ({ whole: '全文', selection: '部分行', past_end: '超出末尾', clipped: '字符截断', lossy: '解码有损' })[scope] ?? '读取范围未知';
  }
  function evidenceLink(term, seq, label) {
    return btn(label, () => {
      $('follow').open = true;
      locateHit(term, seq);
      $('follow').scrollIntoView({ block: 'start' });
    }, 'link');
  }
  // Reconstruct historical reads from the same strict whole-file checks as
  // the input history. A later request can include the original receipt, a
  // different read or no receipt at all. A summary is never a raw receipt.
  function runReads(rows) {
    const history = privateChecks.history(rows, report, current);
    const routes = privateChecks.destinations(history, privateChecks.splits(rows, report, current, true), report, current);
    const counts = privateChecks.readCounts(routes, history, rows, report, current);
    if (counts.incomplete) return empty('缺少可核对的输入或动作，无法分轮比较。');
    const bySource = new Map(counts.checks.map(c => [c.source, c]));
    const recordings = new Map(rows.map(r => [r.seq, r.saved]));
    const packets = new Map(history.records.map(r => [r.q, r]));
    const groups = new Map();
    let seen = 0;
    for (const d of routes.reads) {
      const proof = bySource.get(d.source), src = packets.get(d.origin), a = report.actions[d.action - 1];
      if (!proof || !src || !a?.run) continue;
      const proposals = recordings.get(src.end)?.tools?.filter(t => t.index === proof.slot);
      if (proposals?.length !== 1) continue;
      let path;
      try { path = JSON.parse(proposals[0].arguments).path.replace(/^\.[\\/]/, '').replaceAll('\\', '/'); }
      catch { continue; }
      if (++seen > 2048) return empty('本页完整读取较多，请缩小回看范围。');
      if (!groups.has(a.run)) groups.set(a.run, new Map());
      const paths = groups.get(a.run);
      if (!paths.has(path)) paths.set(path, []);
      paths.get(path).push({ ...d, replay:src.replay });
    }
    const list = [];
    const last = new Map();
    for (const q of report.requests) if (q.purpose === 'answer') last.set(q.run,q.q);
    for (const [i,run] of report.runs.entries()) {
      const paths = groups.get(run.run);
      if (!paths?.size) continue;
      const n = last.get(run.run), end = packets.get(n);
      const positions = new Map(end?.receipts.map(m => [m.receipt, m.position]));
      const files = [];
      for (const [path,reads] of paths) {
        const pos = reads.map(d => positions.get(d.source)).filter(Boolean);
        const visible = !end ? tag('末次输入未核验','amber')
          : pos.length ? tag('末次带回 · 消息 ' + pos.join('、')) : tag('末次未定位到这批回执','amber');
        const entries = reads.map(d => row(qLink(d.origin), d.replay ? tag('回放') : null,
          actionLink(report.actions[d.action - 1]), '回执',link(d.source),
          d.answer ? row('交给主答',qLink(d.answer.q)) : null,
          d.summary ? row('交给摘要',qLink(d.summary.first)) : null));
        files.push(details(row(e('b','',path),tag('完整读过 ' + reads.length + ' 次'),visible),...entries));
      }
      const group = details(row(e('b','','第 ' + (i+1) + ' 轮'),'可查 ' + paths.size + ' 份'),
        row('本轮最后一份主答输入',qLink(n),end?.replay ? tag('回放') : null),...files);
      list.push(group);
    }
    if (!list.length) return empty('此范围内还没有能同时核对到执行、完整回执和后续输入的文件。');
    list.at(-1).open = true;
    return e('div','run-reads',...list);
  }
  function receiptOverview() {
    const rows = pastRows(revealedAttempts());
    const audit = privateChecks.writes(rows, report, current);
    const signals = rows.flatMap(r => {
      const signal = toolLike(lookup.get(r.seq), r.saved);
      return signal ? [row(r.tab === 'q' ? qLink(r.key) : link(r.seq),
        tag(signal.state === 'complete' ? '正文形似工具调用' : '正文形似未结束的工具调用', 'amber'),
        '未见结构化工具槽。请核实动作记录。')] : [];
    });
    const checked = audit.checks.filter(c => c.state === 'matched').length;
    const states = { matched:'完整读回一致', unread:'未见后续可比读取', mismatch:'版本冲突',
      overwritten:'已有后续版本', unverified:'证据不足' };
    const via = item => row(qLink(item.q), link(item.wire),
      tag(item.boundary === 'forwarded' ? '已转交' : 'SDK 派发'),
      item.replay ? tag('回放') : null, '消息 ' + item.position);
    const effects = report.budgets.filter(b => b.writeReceipts && b.q);
    const expand = btn('核对本轮读过的文件', () => expand.replaceWith(runReads(rows)), 'link');
    return [
      title('07  /  本机私密记录', '交付核验'),
      p('从写入提案追到真实变更、读回和下次请求。版本相同只能说明读到的字节一致。判断结论对错仍要核对原件和当时的约束。'),
      fields([['写入动作', fmt(audit.checks.length)],['读回一致且未见覆盖',fmt(checked)],
        ['被拒',fmt(audit.denied)],['其他未执行或嵌套',fmt(audit.skipped)]]),
      audit.incomplete ? p(audit.limited ? '核对超过本机上限，仅展示已确认的部分。'
        : '有未能核对的输入或记录缺口。空白处不能说明该动作没有发生。') : null,
      box('本轮读过，末次还在吗', p('按运行分组。仅列可核对的全文读取及其后续输入。末次找不到这次回执，也可能有摘要、其他版本或不同来源。'),expand),
      signals.length ? box('没有工具槽的调用样式正文', ...signals,
        p('这里只检查接收到的正文外形，示例文本也可能匹配。没有把这些文字当作工具提案或执行结果。')) : null,
      effects.length ? box('较早写入的凭据何时重新出现', ...effects.map(b => {
        const dest = report.requests[b.q - 1]?.inputs.find(m => m.kind === 'write_receipt_guide' && m.source === b.seq);
        const w = b.writeReceipts;
        return row(qLink(b.q), link(b.seq), tag(dest ? '消息 ' + (dest.position + 1) + ' 已核对' :
          w.state === 'no_room' ? '空间不足，未附上' : '仅见投影', dest ? '' : 'amber'),
          '历史位置按写入 → 读回排列', (Array.isArray(w.pairs) ? w.pairs : []).slice(0,8)
            .filter(pair => Array.isArray(pair) && pair.length === 2 && pair.every(Number.isSafeInteger))
            .map(pair => tag(pair[1] + ' → ' + pair[0])));
      }), p('历史位置从 0 开始。消息编号从 1 开始。提示送达不能证明模型采纳。')) : null,
      ...audit.checks.map(c => {
        const w = report.actions[c.w - 1], r = c.r && report.actions[c.r - 1];
        return box(c.path ?? ('写入动作 A' + c.w),
          row(tag(states[c.state], c.state === 'mismatch' ? 'red' : c.state === 'matched' ? '' : 'amber'),
            c.path ? btn('查找文件名', () => {
              $('follow').open = true;
              locateHit(c.path, report.requests[c.q - 1]?.tries.at(-1)?.end);
              $('follow').scrollIntoView({ block:'start' });
            }, 'link') : null),
          line('写入', row(qLink(c.q), w ? actionLink(w) : null, '变更或入口', link(c.seq), '回执', link(c.write))),
          r ? line('读回', row(qLink(r.originQ), actionLink(r), '回执', link(c.read))) : null,
          c.answer ? line('交给主答',via(c.answer)) : null,
          c.summary ? line('交给摘要',row(qLink(c.summary.first),
            c.summary.last !== c.summary.first ? qLink(c.summary.last) : null,'无法据此判断摘要是否保留原意')) : null,
          c.guide ? line('核验提醒',row(via(c.guide),'预算',link(c.guide.seq))) : null,
          !c.answer && !c.summary && r ? p('没有足够输入证据说明这次读回交给了哪一轮。') : null,
          horizon([['写入',c.write],['读回',c.read],['收到主答输入',c.answer?.wire]]));
      }),
      !audit.checks.length ? empty('当前范围没有可单独核对的写入。') : null,
    ];
  }
  function materialOverview() {
    const items = pastRows(revealedAttempts());
    const counts = privateChecks.tables(items, report, current);
    const volumes = privateChecks.citations(items, report, current);
    const cuts = privateChecks.splits(items, report, current);
    const facts = t => p('跳过 ' + fmt(t.skipped) + ' 项，另有 ' + fmt(t.gaps) + ' 处无法核对。'
      + (t.limited ? '触及扫描上限，结果不完整。' : '未检出线索不能证明没有错误。'));
    function table(g) {
      const name = g.header.join(', ');
      const list = g.files.map(f => el(
        line(f.path, row(tag(fmt(f.dataRows) + ' 条数据'), '物理数据行 ' + fmt(f.physicalRows),
          tag(f.versionCount > 1 ? '多版 · ' + short(f.version) : '同版另读 ' + f.repeats + ' 次'))),
        row('提案', qLink(f.q), link(f.seq), '返回', link(f.returned), '入账', link(f.receipt), '→',
          qLink(f.nextQ), f.boundary === 'forwarded' ? '转交' : 'SDK', link(f.input), '第 ' + f.message + ' 条消息',
          evidenceLink(f.path, f.nextEnd, '查找文件名')),
        f.again.length ? details('相同版本的其他读取', ...f.again.map(v =>
          row(qLink(v.q), link(v.returned), link(v.receipt), '→', qLink(v.nextQ), link(v.input)))) : null));
      return e('section', 'revision-pair csv-group', e('h4', '', name),
        row(tag(g.files.length + ' 个文件版本'), tag(g.reads + ' 次读取'), tag(g.repeats + ' 次同版重读')),
        g.versionsChanged ? p('包含同一路径的多个版本。下面按版本列出，不把多版累计当作当前表格大小。') :
          line('数据记录', row(tag(fmt(g.dataRows) + ' 条', 'green'), '有 ' + fmt(g.physicalRows) + ' 个物理数据行',
            '每份表头都算 ' + fmt(g.withHeaders), '只算一次表头 ' + fmt(g.withSingleHeader))),
        ...g.mentions.map(m => e('div','band amber count-pair',
          row(qLink(m.q), link(m.seq), '答复第 ' + m.line + ' 行',
            evidenceLink(String(m.values[1]), m.seq, '查找 ' + m.values.join(' 和 '))),
          p('当时有 ' + m.files + ' 份同表头材料。两个数分别与数据条数和'
            + (m.kind === 'withHeaders' ? '逐份计入表头' : '整组只计一次表头') + '的结果一致。请核对它们各自在说什么。'))),
        details('查看材料与输入位置', ...list));
    }
    let verified;
    function followSplit(cut) {
      const { left, right } = cut, [tail, code] = right.text.split(',');
      const whole = left.text + tail, isId = cut.kind === 'identifier';
      if (!code && !isId) return p('没有能对应到这一行的编号，不用孤立的尾数推断后续引用。');
      const panel = e('div', 'split-trail');
      const open = btn('核对切口后的返回与写入', () => {
        verified ??= scanRevisions(items, report, current, true);
        const trail = privateChecks.trail(cut, items, report, current, verified);
        if (!trail.applicable) {
          panel.replaceChildren(p(trail.limited ? '核对超过本地上限。' : '当前记录不能核对后续位置。'));
          return;
        }
        const target = trail.installed;
        const title = v => v.field === 'write' ? '写入文件 · 工具槽 ' + v.slot : v.field === 'reason'
          ? '推理原文' : v.purpose === 'summary' ? '摘要正文' : '答复正文';
        const label = isId ? '只查完整编号，不用孤立片段推断。'
          : '以 ' + code + ' 为线索，在同一行附近分别查找 ' + whole + ' 和 ' + tail
            + '。文件只查已核实写入的简单 CSV 编号行和行号列。';
        function show(v) {
          const term = v.form === 'original' ? whole : tail;
          const excerpt = details('就地看这一处原文');
          excerpt.ontoggle = () => {
            if (!excerpt.open || excerpt.childElementCount !== 1 || !lookup.has(v.seq)) return;
            const saved = frame.local?.[v.seq];
            const value = v.field === 'reason' ? saved?.reasoning_content : v.field === 'content' ? saved?.content
              : JSON.parse(saved.tools.find(t => t.index + 1 === v.slot).arguments).content;
            const end = v.offset + term.length;
            if (value?.slice(v.offset, end) !== term) return;
            const start = Math.max(0, Math.min(v.offset, v.codeOffset ?? v.offset) - 44);
            const stop = Math.max(end, (v.codeOffset ?? 0) + (code?.length ?? 0)) + 44;
            excerpt.append(e('pre','excerpt', start ? '…' : '', value.slice(start, v.offset),
              e('mark','',term), value.slice(end, stop), stop < value.length ? '…' : ''));
          };
          return e('div','match-row trail-hit',
            row(qLink(v.q), link(v.seq), title(v), v.replay ? tag('离线回放') : null,
              tag(term, v.form === 'suffix' ? 'amber' : ''), '第 ' + v.line + ' 行',
              v.column ? '第 ' + v.column + ' 列' : null, '偏移 ' + fmt(v.offset)),
            v.carried ? row('完整摘要出现在', v.carried.boundary === 'sdk' ? 'SDK 派发' : '转交',
              link(v.carried.seq), '消息 ' + (v.carried.position + 1), '偏移 ' + fmt(v.carried.offset)) : null,
            v.effect ? row('变更', link(v.effect), '回执', link(v.receipt),
              v.readback ? row('同版完整回读', link(v.readback)) : tag('未核实完整回读'),
              v.input ? row(v.boundary === 'sdk' ? '后续 SDK 输入' : '后续转交输入', link(v.input)) : null) : null,
            excerpt);
        }
        panel.replaceChildren(
          p(label + '同现不能证明含义相同或采用了某段推理。只查同轮与同次压缩的返回，跨轮须核对已安装摘要的原文。'),
          target ? row('最终摘要', qLink(target.q), link(target.generated), '已安装', link(target.seq))
            : p('未核实完整生成文本原样安装。'),
          trail.firstCarry ? row('首次可证的完整带回', qLink(trail.firstCarry.q),
            trail.firstCarry.boundary === 'sdk' ? 'SDK 派发' : '转交', link(trail.firstCarry.seq),
            '消息 ' + (trail.firstCarry.position + 1), '对应收口', link(trail.firstCarry.end)) : null,
          ...trail.hits.map(show),
          p('已查 ' + fmt(trail.checked) + ' 次完整返回，' + fmt(trail.hits.length) + ' 处线索。'
            + '另有 ' + fmt(trail.gaps) + ' 处缺口，' + fmt(trail.writeGaps ?? 0) + ' 项写入证据或表格结构不适用。未命中不能证明没有影响。'));
      });
      panel.append(open);
      return panel;
    }
    function splitEvidence(c) {
      const { left, right, reference } = c;
      const whole = left.text + right.text;
      const location = (label, a) => line(label, row(
        qLink(a.q), '分段', link(a.segment), a.boundary === 'forwarded' ? '转交' : 'SDK', link(a.input),
        a.route === 'replay' ? tag('离线回放') : null,
        '消息 ' + (a.position + 1) + ' · 偏移 ' + fmt(a.offset), '收口', link(a.seq)));
      return e('section', 'revision-pair summary-split',
        e('h4', '', (c.kind === 'number' ? '数字' : '编号') + '在这里断开'),
        row(tag(left.text, 'amber'), '│', tag(right.text, 'amber'), '拼接后', e('b', '', whole)),
        row('原消息', link(c.source), '历史位置 ' + c.historyIndex, '渲染', link(c.render),
          '渲染偏移 ' + fmt(c.offset) + ' · 正文偏移 ' + fmt(c.contentOffset)),
        location('前段结束', left), location('后段开始', right),
        c.coverage?.count > 2 ? row('完整消息跨 ' + fmt(c.coverage.count) + ' 段',
          qLink(c.coverage.first.q), '至', qLink(c.coverage.last.q)) : null,
        reference ? location('同版完整记录', reference) : p('未找到更早的同版完整输入。'),
        row(reference ? evidenceLink(whole, reference.seq, '查完整输入') : null,
          evidenceLink(right.text, right.seq, '查后段原文')),
        followSplit(c));
    }
    function mismatch(m) {
      const source = (label, s) => line(label, row(s.path, s.line ? 'CSV 文件第 ' + s.line + ' 行' : null,
        qLink(s.q), '提案', link(s.proposal), '返回', link(s.returned), '回执', link(s.receipt),
        s.boundary === 'forwarded' ? '转交' : 'SDK', link(s.input)));
      return e('section','revision-pair citation-mismatch',
        e('h4','',m.code + ' · 源行 ' + m.sourceLine),
        row(qLink(m.q),link(m.seq),m.slot ? '写入提案 ' + m.slot : '答复', '第 ' + m.line + ' 行',
          evidenceLink(m.code, m.seq, '查原文'), m.receipt ? row('写入回执', link(m.receipt)) : null),
        source('文中所引', m.cited), source('原行所在', m.actual));
    }
    return [
      title('全程概览  /  私密录制', '核对材料、数字和摘要切口'),
      p('只读到当前游标。核对依赖提前录制的输入、输出和执行记录。缺失的原文无法补录。'),
      box('摘要切口 · ' + cuts.splits.length + ' 处数字或编号被切开',
        p('已对齐 ' + fmt(cuts.checked) + ' 处消息正文切口。按实际输入核对两侧。切开只能证明输入分段，是否误读须另查后续推理、摘要与文件。'),
        ...cuts.splits.map(splitEvidence),
        cuts.splits.length ? p('消息从第 1 条算起。历史位置与 UTF-16 偏移从 0 算起。前段偏移在最后一个字符之后。') : null,
        facts(cuts)),
      box('分卷引用 · ' + volumes.mismatches.length + ' 处不一致',
        p('核实了 ' + fmt(volumes.checked) + ' 处明确卷名和源行的引用。比较同组同表头的完整材料。写入提案仍须单独核对执行结果。'),
        ...volumes.mismatches.map(mismatch), facts(volumes)),
      box('表格行数 · ' + counts.covered + ' 次已核实的读取',
        p('按相同列头分组。同一路径和版本只算一次。首行按候选表头处理。数字同时出现只能定位疑点，不能证明模型如何计算。'),
        ...counts.groups.map(table),facts(counts)),
    ];
  }
  function revisionView() {
    if (!frame.local || typeof scanRevisions !== 'function') return null;
    const result = scanRevisions(pastRows(revealedAttempts()), report, current);
    if (!(result.covered || result.skipped || result.gaps || result.limited)) return null;
    const detail = (label, v) => el(
      row(tag(label), qLink(v.q), '工具槽 ' + v.slot, link(v.seq), bytes(v.bytes), '写入', link(v.effect), '回执', link(v.receipt)),
      row(v.readback ? row('同版完整回读', link(v.readback)) : tag('未确认同版完整回读'),
        v.input ? row(v.boundary === 'sdk' ? 'SDK 输入逐字一致' : '转交输入逐字一致', link(v.input)) : tag('未确认回读全文进入输入')));
    function findIn(code, version) {
      $('follow').open = true;
      locateHit(code, version.seq);
      $('follow').scrollIntoView({ block: 'start' });
    }
    const chips = (label, terms, version) => terms.length
      ? line(label + '（' + terms.length + '）', row(...terms.map(t => btn(t, () => findIn(t, version), 'link'))))
      : null;
    return box('两次写入之间的编号变化',
      p('按同一文件的相邻版本比对。本页核对了 ' + result.covered + ' 次写入，另跳过 ' + result.skipped
        + ' 次未执行提案。无法确认的项目 ' + result.gaps + ' 处。' + (result.limited ? '触及分析容量上限，结果不完整。' : '')),
      p('文字来自与执行效果关联的提案。点编号查看出现位置。“所在行变化”也包括同一行里的其他文字发生变化。'
        + '删掉编号不一定删错，需核对原始依据和最新要求。'),
      !result.pairs.length ? p('当前未找到可比较的两次写入。须提前授权保存输入，且在本页能核对两个连续版本的实际变更。') : null,
      ...result.pairs.map(pair => e('section', 'revision-pair',
        e('h4', '', pair.path), detail('前一版', pair.before), detail('后一版', pair.after),
        chips('消失', pair.removed, pair.before), chips('新增', pair.added, pair.after),
        chips('所在行变化', pair.changed, pair.after),
        pair.limited ? tag('超过编号展示上限，清单不完整', 'amber') : null,
        !(pair.removed.length || pair.added.length || pair.changed.length) ? p('未检出编号差异，其他文字仍可能变化。') : null)));
  }
  function fileOverview() {
    const measured = report.workload.reads;
    const write = version => {
      const info = lookup.get(version.seq)?.fields.observed;
      return e('div', 'band ' + (version.continuous === false ? 'red' : !version.proposal ? 'amber' : 'green'),
        !version.proposal ? tag('变更原因与审批无法确认', 'amber') : null,
        row(link(version.seq), e('b', '', bytes(version.bytes)), tag(short(version.before)), '→', tag(short(version.after))),
        version.sameBytesDifferentVersion ? tag('字节数没变，内容版本变了', 'amber') : null,
        version.continuous === false ? tag('与上一版不连续', 'amber') : null,
        version.matchesProposal != null ? tag(version.matchesProposal ? '与拟写版本相同' : '与拟写版本不同',
          version.matchesProposal ? 'green' : 'red') : null,
        ...(version.readbacks ?? []).map(r => line('写后读取', row(link(r.returned),
          r.same === null ? tag('版本未知') : tag(r.same ? '与该版本一致' : '版本不同', r.same ? 'green' : 'amber'),
          tag(readLabel(r.coverage)), r.afterRestore ? tag('中途有恢复') : null, r.nextInput ? qLink(r.nextInput) : null))),
        ...version.interveningReads.map(r => line('其间读取', row(link(r.receipt), r.nextInput ? qLink(r.nextInput) : null,
          r.beforeProposal ? tag('回执先于新提案进入输入') : null))),
        row(version.originQ ? row('来源', qLink(version.originQ)) : null,
          version.parentProposal ? row('父项', link(version.parentProposal)) : null, '提案', link(version.proposal), version.approval ? row('审批', link(version.approval)) : null,
          '执行', link(version.executor), version.receipt ? row('回执', link(version.receipt)) : null),
        info && detail(info)?.publicText != null ? referenced(info, '该版本内容') : null);
    };
    return [
      title('全程概览  /  文件', '读回与覆盖', tag(report.files.length + ' 个变更路径')),
      p('每一版都保留实际观测的位置。两次写入同一路径之间的读取可能只读到片段，外部改动也可能没有记录。'),
      ...report.revisits.map(revisitView),
      ...report.blockedWrites.map(blockedWriteView),
      revisionView(),
      ...report.rereads.map(rereadView),
      ...report.files.map(f => box(f.labels.join(' / ') || short(f.pathId),
        ...f.versions.map(write), f.restores.length ? line('恢复相关', row(f.restores.map(link))) : null)),
      report.changedReads.length ? box('相同参数，回执改变',
        ...report.changedReads.map(t => line(t.path.join(' / ') || short(t.pathId),
          row(link(t.previous), '→', link(t.seq), tag(short(t.from)), '→', tag(short(t.to))),
          row(t.changedBetween.length ? row('其间的文件变更', t.changedBetween.map(link)) : tag('未观察到对应写入', 'amber'),
            t.nextQ ? row('下次输入', qLink(t.nextQ)) : null))),
        p('按相同路径和相同的准备后参数比较。读取相同区间也可能返回不同的节选，外部修改和未捕获的写入仍有可能。')) : null,
      box('读文件回执', fields([['成功读取', fmt(measured.executions)], ['可比较', fmt(measured.comparable)],
        ['其中重复', fmt(measured.repeats)], ['总回执', bytes(measured.returnedBytes)], ['可比去重后', bytes(measured.uniqueBytes)],
        ['重复部分', bytes(measured.repeatedBytes)]]),
        ...report.repeats.map(r => line(r.path.join(' / ') || '相同回执',
          row(link(r.previous), '→', link(r.seq), tag(bytes(r.bytes)), r.afterCompression ? tag('其间发生压缩') : null,
            r.nextReceiptQ ? qLink(r.nextReceiptQ) : null))),
        p('按相同路径和回执版本比较。计数包含工具包装，不能直接当作文件大小或多余开销。')),
    ];
  }
  function goalStatus(goal) {
    const zh = { active: '仍在进行', blocked: '受阻', complete: '已完成', paused: '已暂停', cancelled: '已取消' };
    return '目标' + (Object.hasOwn(zh, goal.status) ? zh[goal.status] : '状态未知');
  }
  function goalWrite(op) {
    return el(row(link(op.seq), tag(op.action), tag(tr(op.outcome), op.code ? 'red' : ''),
      op.originQ ? qLink(op.originQ) : null, op.expected != null ? '要求版本 ' + op.expected : null,
      '返回版本 ' + val(op.actual), op.snapshot ? link(op.snapshot) : null),
      op.code ? row(tag(op.code, 'red'), op.matchesPromptRevision === true ? '使用了与续行提示相同的版本号' : null) : null,
      row('工具回执', link(op.receipt), op.nextReceiptQ ? qLink(op.nextReceiptQ) : tag('未见匹配输入')));
  }
  function taskView(goal) {
    return box(goalStatus(goal) + '　/　' + short(goal.goal),
      row('最后可查修订', link(goal.finalSnapshot), tag('版本 ' + val(goal.revision)), '轮次 ' + val(goal.used) + ' / ' + val(goal.limit),
        '进度 ' + val(goal.progress) + ' 项', '依据 ' + val(goal.evidence) + ' 项'),
      row('驱动信号', flag(goal.lastSignal), link(goal.lastSignalAt)),
      p('目标记录、续行控制和每轮运行分别判断。停止信号不等于之后一直停机，完成标记也不验证实际交付。'),
      ...goal.rounds.slice(0, 80).map(r => el(
        row(e('b', '', '续行 ' + val(r.round)), link(r.seq), tag(tr(r.origin)), link(r.user), qLink(r.firstQ),
          r.promptLinked ? tag('输入已关联') : null, r.end ? link(r.end) : tag('未见轮次收口'), flag(r.outcome)),
        p('依据版本 ' + val(r.basis) + '。提示中' + (r.promptFormat === 'no_revision' ? '未给出写入版本。'
          : r.promptFormat === 'numbered' ? '给出版本 ' + r.promptRevision + '。' : '是否包含版本未知。')))),
      ...goal.operations.slice(0, 80).map(goalWrite),
      details('按序查看控制与预算', ...goal.driver.map(d =>
        row(link(d.seq), tag(tr(d.action)), d.round ? '第 ' + d.round + ' 轮' : null,
          d.reason ? tag(d.reason) : null, d.delayMs != null ? ms(d.delayMs) : null,
          d.status ? flag(d.status) : null, d.used != null ? d.used + ' / ' + d.limit : null))),
      details('逐版查看目标', ...goal.history.map(h => row(link(h.seq), '版本 ' + val(h.revision), tag(h.status),
        '轮次 ' + val(h.used) + ' / ' + val(h.limit), '证据 ' + val(h.evidence), ...h.labels.map(marker)))),
      goal.rounds.length > 80 || goal.operations.length > 80 ? p('只列前 80 项，完整版本见结构化字段。') : null, raw(goal));
  }
  function pendingView(item) {
    return el(
      row(link(item.start), tag('共 ' + val(item.count) + ' 问'), '→', link(item.end),
        item.state === 'answer' ? tag('已作答') : flag(item.state), '等待 ' + ms(item.waitMs)),
      ...item.declined.map(j => row(link(j.seq), tag('拒收回复', 'red'), tr(j.reason), '仍在等待')),
      item.state === 'answer' ? row('提交条目 ' + val(item.submitted), '实际有值 ' + val(item.filled),
        '无匹配 ' + val(item.unmatched), '重复 ' + val(item.duplicate)) : null,
      row('发起', item.originQ ? qLink(item.originQ) : tag('未知'), '回执', link(item.receipt),
        item.nextReceiptQ ? qLink(item.nextReceiptQ) : tag('未定位后续输入')), raw(item));
  }
  function controlsView() {
    const changes = current.filter(r => r.kind === 'control.changed');
    return [
      title('全程概览  /  控制', '恢复、去重与修订'),
      ...report.goals.map(taskView),
      report.questions.length ? box('等待用户回答', p('等待时间已包含在工具执行与运行区间中，请勿重复相加。旧条目数不能推出有效回答数。'),
        ...report.questions.map(pendingView)) : null,
      box('进程与检查点', ...report.boundaries.map(b => row(link(b.seq), tag(b.stage), tag(short(b.process)),
        '业务游标 ' + val(b.cursor), b.checkpoint ? tag(short(b.checkpoint)) : null)),
        ...report.resume.map(r => row(link(r.seq), tag(tr(r.reason)), '外部副作用', flag(r.externalEffect))),
        ...report.duplicate.map(r => row(link(r.seq), tag('重复提交'), '其后同轮新增模型或工具入口 ' + r.laterStartsInRun)),
        p('同轮后续动作可能来自原有执行。仅凭时间先后无法将动作归因给重复提交。')),
      box('中途插话', ...report.steering.map(r => row(link(r.seq), '→',
        r.appliedSeq ? link(r.appliedSeq) : tag('未见应用'), r.q ? qLink(r.q) : tag('未定位后续输入'), ...r.labels.map(marker))),
        !report.steering.length ? p('未见排队记录。') : null),
      report.shifts.length ? box('记忆注入发生变化的答复', ...report.shifts.slice(0, 100).map(s =>
        row(qLink(s.from.q), '→', qLink(s.to.q), link(s.to.source), '可核对的历史推理位置 ' + s.retained.length)),
        report.shifts.length > 100 ? p('只列前 100 项，完整记录见对应答复。') : null) : null,
      report.memoryJobs.length ? box('后台整理与提取', ...report.memoryJobs.slice(0, 100).map(memoryJob)) : null,
      report.hooks.length ? box('Hook 活动', ...report.hooks.slice(0, 100).map(hookStatus),
        report.hooks.length > 100 ? p('这里显示前 100 条，全部事件中可继续查。') : null) : null,
      box('控制状态', ...changes.slice(0, 100).map(r =>
        row(link(r.traceSeq), tag(r.fields.control), tag(tr(r.fields.stage ?? r.fields.action)),
          r.fields.reason != null ? tag(tr(r.fields.reason)) : null)),
        changes.length > 100 ? p('这里显示前 100 条，全部事件中可继续查。') : null),
    ];
  }
  const routeTitle = { guarded: '受控转发', official: '官方直连', replay: '离线回放', unattributed: '来源待核对' };
  function meterOverview() {
    const w = report.workload;
    const unknowns = w.purposes.flatMap(p => p.unresolved);
    const money = n => '¥' + (n / 1e9).toFixed(9).replace(/0+$/, '').replace(/\.$/, '');
    const priced = group => group.priced ? (group.source === 'replay' ? '样本参考价 ' : '公开价估算 ')
      + money(group.priceMinNanoCny) + (group.priceMinNanoCny !== group.priceMaxNanoCny
        ? ' – ' + money(group.priceMaxNanoCny) : '') + '，覆盖 ' + group.priced + ' / ' + group.settled + ' 次' : '无报价';
    const groupRow = group => row(tag(routeTitle[group.source]), fmt(group.settled) + ' 次',
      fmt(group.totalTokens) + ' Token', priced(group));
    return [
      title('全程概览  /  计量', '每笔用量从哪里来'),
      frame.local && privateChecks?.history ? btn('核对输入中有多少旧消息', () => go('w', 6), 'link') : null,
      p('已核算、暂报与未确认传输分开。报价只覆盖可计价的有效终态，不能确认账单。'),
      w.dispatches.replayed ? e('div', 'attention', '包含 ' + fmt(w.dispatches.replayed) +
        ' 次本地回放。样本用量和相应报价只作对照，不产生真实费用。') : null,
      w.bySource.length ? box('按有效终态的来源拆分', ...w.bySource.map(groupRow),
        p('仅按可关联的最后一次派发归类。转发记录不证明平台扣款，来源待核对项与之前未核销的重发需另查。')) : null,
      fields([['逻辑请求', fmt(report.totals.modelCalls)], ['适配器尝试', fmt(report.totals.attempts)],
        ['SDK 派发', fmt(report.totals.dispatches)], ['拦截记录', fmt(w.dispatches.blocked)], ['转发层记录', fmt(w.dispatches.forwarded)],
        ['运行时重试', fmt(w.dispatches.runtimeRetries)], ['SDK 重发', fmt(w.dispatches.sdkRetries)]]),
      report.detached.length ? box('无法完整关联的记录', p('上游请求或适配器入口缺失。此处列出剩余的逐笔证据。'),
        ...report.detached.map(t => details(row(link(t.first), flag(t.purpose), flag(t.state),
          t.tokens == null ? '用量未知' : fmt(t.tokens) + ' Token'), row(t.events.map(link)), raw(t)))) : null,
      report.gaps.includes('ledger_inconsistent') ? box('索引与事件有差异',
        p('统计采用逐行可见记录，无法确认全部用量。请保留原始导出，核对损坏或缺行。'),
        raw({ overall: report.totals.mismatches, purposes: w.mismatches })) : null,
      w.localStops.length ? box('已核对的本地拦截 · ' + fmt(w.localStops.length) + ' 次',
        p('这些请求只到达本地守卫。它们不计入模型用量，也无需核销。'),
        ...w.localStops.map(s => row(qLink(s.q), flag(s.reason), 'SDK 派发', link(s.wire),
          '拦截', link(s.stop), '收口', link(s.end)))) : null,
      unknowns.length ? box('未核销的尝试', ...unknowns.map(t => row(qLink(t.q), link(t.seq), flag(t.state),
        t.tokens == null ? '用量未知' : fmt(t.tokens) + ' Token'))) : null,
      ...w.purposes.filter(t => t.requests || t.attempts || t.settled || t.unresolved.length).map(t => box(tr(t.purpose) + ' · ' + fmt(t.totalTokens) + ' Token',
        fields([['请求 / 尝试', t.requests + ' / ' + t.attempts], ['已核算', fmt(t.settled)], ['累计用时', ms(t.summedMs)],
          ['输入', fmt(t.promptTokens)], ['输出', fmt(t.completionTokens)], ['已知推理计数', t.knownReasoningCalls ? fmt(t.reasoningTokens) : null],
          ['已知缓存命中', t.knownCacheCalls ? fmt(t.cachedPromptTokens) : null], ['SDK 字节', bytes(t.sdkBytes)],
          ['最后观测字节', bytes(t.observedBytes)]]),
        ...t.bySource.map(groupRow),
        row(...report.requests.filter(item => item.purpose === t.purpose).map(item => qLink(item.q))))),
      p('多次尝试的用时累加，可能包含等待或跨请求重叠。传输不可见时，不将零条观测当作零次发送。'),
    ];
  }
  const viewers = { w: render => render(), q: requestView, a: actionView, m: markerView, x: anomalyView, s: eventView };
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
    if (match && tab === 'w' && match.key === '6' && selected.range && !frame.stepwise) return;
    if (match && count === all.length && mode === 'full') {
      try { history.replaceState(null, '', '#' + tab + encodeURIComponent(match.key)); } catch { /* optional local anchor */ }
    } else if (mode === 'walk' && !frame.stepwise) {
      const suffix = match && /^[qasxw]$/.test(tab) && /^\d{1,16}$/.test(match.key)
        && !(tab === 's' && Number(match.key) === report.through) ? '-' + tab + match.key : '';
      try { history.replaceState(null, '', '#at' + report.through + suffix); } catch { /* optional local anchor */ }
    } else if (location.hash) {
      try { history.replaceState(null, '', location.href.split('#')[0]); } catch { /* opaque file origin */ }
    }
  }
  function screen() {
    const t = report.totals, c = report.counts;
    const stat = (name, number, hint, style = '') => e('div', 'stat ' + style, e('span', '', name),
      e('strong', '', fmt(number)), e('small', '', hint));
    const replayed = report.workload.dispatches.replayed, stopped = report.workload.localStops.length;
    const kind = !replayed ? (report.scope === 'run' ? '运行' : '会话')
      : replayed + stopped === t.dispatches ? '离线回放' : '混合记录';
    const split = report.workload.bySource.map(g => routeTitle[g.source] + ' ' + fmt(g.totalTokens));
    const label = report.goals.length ? '末轮' + tr(report.outcome) + (report.goals.length === 1 ? ' · ' + goalStatus(report.goals[0]) : '') : tr(report.outcome);
    const stop = report.runs.at(-1)?.localStop;
    $('headline').textContent = kind + ' · ' + (report.partial ? '逐步复盘' : label)
      + (stop ? ' · 本地拦截（' + tr(stop.reason) + '）' : '');
    $('subhead').textContent = fmt(report.runs.length) + ' 段运行　/　' + fmt(report.captured) + ' 条诊断事件　/　' +
      fmt(report.reviewed) + ' 个已审标记' + (report.inherited ? '　/　有继承历史' : '');
    $('stats').replaceChildren(
      stat(stopped ? '逻辑请求' : '模型请求', t.modelCalls, stopped
        ? '转交 ' + fmt(report.workload.dispatches.forwarded) + '　已核对本地拦截 ' + fmt(stopped)
        : '主循环 ' + c.answer + '　摘要 ' + c.summary + '　记忆 ' + c.memory),
      stat(replayed ? '已核算 Token（含回放）' : '已核算 Token', t.totalTokens,
        [...(replayed ? split : []), '暂报另计 ' + fmt(t.provisionalTokens)].join('　'), t.provisionalTokens ? 'amber' : ''),
      stat('实际执行', c.executed, '提案 ' + c.proposed + (c.programProposals ? '（含子项 ' + c.programProposals + '）' : '') + '　拒签 ' + c.denied + '　文件变化 ' + c.effects),
      stat('压缩生效', c.storedCompactions, '重复读回 ' + report.repeats.length + ' 次'),
      stat('异常线索', report.anomalies.length, '逐项核对原始事件', report.anomalies.length ? 'amber' : ''));
    const warning = report.gaps.filter(g => g !== 'cursor_restricted');
    $('boundary').textContent = (restricted ? '文件已物理截断，只能看到本次提供的证据。' : mode === 'walk'
      ? '逐步模式只控制显示。对外盲审请用带截止序号的导出。' : '按事件先后复盘。序号可能跨会话跳号。') +
      (warning.length ? '　证据限制　' + warning.map(tr).join('、') : '');
    $('limitations').replaceChildren(
      p(frame.local ? '本页含单独授权的 DeepSeek 返回字段。思考原文、正文和工具参数来自同一次尝试的已接收片段，不能代替执行证据。'
        : '本页只使用附带的脱敏导出。事件序号跨会话递增。Q 和 A 是当前导出内的请求与动作编号。'),
      p('工具提案、批准、实际进入执行器、返回、文件变化和回执是不同事实。缺失事件不能当作操作没有发生。'),
      p('显式转发或 SDK 派发只说明观测到相应边界。未证明远端一定执行。用量依据响应，无账单确认。'),
      p(frame.local ? 'SDK 派发和下游转交可能不同。输入包含这次重带的历史。保存分析只保留诊断结果，原文检索在页面内完成。整页 HTML 含原文，请勿分享。'
        : '标记只覆盖已授权文本和参数。未采集原始协议或私有推理。版本标识仅在对应范围内可比较。'),
      p('完整页面包含当前导出中的所有事件。逐步模式可以回退，笔记保留在内存。做盲审时应另外生成物理截断页。'),
      box('当前可用的统计', fields([['派发', t.dispatches], ['有效结束', t.terminals], ['已核算', t.settled],
        ['未收口', t.pending], ['进程段数', report.processes.length], ['重复提交', report.duplicate.length]])),
      ...report.runs.map(r => row(linkInDialog(r.start), flag(r.outcome), tag(r.steps + ' 步'), ms(r.elapsedMs))),
      ...report.gaps.map(flag));
  }
  function linkInDialog(seq) {
    return btn('#' + seq, () => { $('help').close(); go('s', seq); }, 'link');
  }
  function reveal(n, target, walk = n < all.length, boundary) {
    count = Math.max(0, Math.min(n, all.length));
    mode = walk ? 'walk' : 'full';
    current = all.slice(0, count);
    lookup = new Map(current.map(r => [r.traceSeq, r]));
    const through = boundary ?? (count === all.length ? frame.through : current.at(-1)?.traceSeq ?? 0);
    report = analyse(data, through);
    groups = buildLists();
    $('cursor').textContent = '#' + through;
    $('slider').value = count;
    $('prev').disabled = !count;
    $('next').disabled = $('nextq').disabled = count === all.length;
    $('walk').setAttribute('aria-pressed', String(walk));
    $('full').setAttribute('aria-pressed', String(!walk));
    screen();
    showRecording();
    if (frame.local) {
      $('id-leads').replaceChildren();
      if (autoLiteral) {
        autoLiteral = false;
        literal = $('literal').value = '';
      }
    }
    showLiteral();
    if (target && groups[target.tab]?.some(r => r.key === String(target.key))) go(target.tab, target.key, target.range);
    else if (current.length) go('s', current.at(-1).traceSeq);
    else go('s', '');
    $('notes').replaceChildren(...notes.filter(m => m.through <= through).map(m => el(tag('#' + m.through), pre(m.note))));
    $('saved').textContent = '';
    $('where').value = '';
    $('where').setCustomValidity('');
  }
  function atEvent(seq, target) {
    const i = all.findIndex(r => r.traceSeq === seq);
    if (i < 0) return false;
    reveal(i + 1, target, true, seq);
    return true;
  }
  function openLocation() {
    // Private deep links carry numeric coordinates only, never a search literal.
    const focus = frame.local && /^#(?:at([0-9]{1,16})-)?q([1-9][0-9]{0,6})-(r|c|[tm][1-9]\d{0,4})-(\d{1,8})-([1-9]\d{0,2})$/.exec(location.hash);
    if (focus) {
      const target = { tab:'q', key:focus[2] };
      if (focus[1]) {
        if (!atEvent(Number(focus[1]),target)) {
          reveal(0,null,true,0);
          $('boundary').textContent = '这个事件不在本页。已停在开头。';
          return;
        }
      } else reveal(all.length,target,false);
      if (selected.key !== focus[2] || !showOriginal(focus[3], Number(focus[4]), Number(focus[5]))) {
        $('boundary').textContent += '　原文位置不可用或有多个候选，请核对所选请求。';
      }
      return;
    }
    const scope = frame.local && /^#(?:at([0-9]{1,16})-)?w6-([0-9]{1,6})-([0-9]{1,6})$/.exec(location.hash);
    if (scope) {
      const target = { tab: 'w', key: '6', range: scope.slice(2) };
      if (!scope[1]) return reveal(all.length, target, false);
      if (atEvent(Number(scope[1]), target)) return;
    }
    if (!location.hash.startsWith('#at')) return showAll();
    const match = /^#at([0-9]{1,16})(?:-([qasxw])([0-9]{1,16}))?$/.exec(location.hash);
    if (match && atEvent(Number(match[1]), match[2] ? { tab: match[2], key: Number(match[3]) } : null)) return;
    // A stale link or a gap in a scoped file must never open the full book.
    reveal(0, null, true, 0);
    if (!match || match[1] !== '0') $('boundary').textContent =
      '本页没有这个事件。已停在开头，可逐步查看或选择全部记录。';
  }
  function showAll() {
    const match = /^#([qamxsw])([A-Za-z0-9_.-]{1,64})$/.exec(location.hash);
    const last = all.findLast(r => r.kind === 'model.requested');
    const q = all.filter(r => r.kind === 'model.requested').length;
    reveal(all.length, match ? { tab: match[1], key: match[2] } : last ? { tab: 'q', key: q } : null, false);
  }
  $('walk').onclick = () => reveal(Math.min(1, all.length), null, true);
  $('full').onclick = () => {
    if (mode === 'walk' && ['q', 'a', 's'].includes(selected.tab) && selected.key) reveal(all.length, selected, false);
    else showAll();
  };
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
  const download = (kind, value) => {
    const file = new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' });
    const a = e('a');
    a.href = URL.createObjectURL(file);
    a.download = 'hh-' + kind + '-' + report.through + '.json';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 3000);
  };
  $('save').onclick = () => download('notes', { through: report.through, notes: notes.filter(n => n.through <= report.through) });
  $('report').onclick = () => download('report', report);
  $('overview').onclick = () => go('w', 1);
  $('scope').onclick = () => $('help').showModal();
  $('close').onclick = () => $('help').close();
  addEventListener('hashchange', () => { if (location.hash) openLocation(); });
  if (frame.stepwise) reveal(Math.min(1, all.length), null, true);
  else openLocation();
}

/** A standalone reader has no preselected file, origin access or knowledge of the filesystem. */
export function chooseFile(mountTrace, analyse, format) {
  'use strict';
  const $ = id => document.getElementById(id);
  const input = $('choose');
  const target = $('drop');
  const status = $('load-status');
  let busy = false;
  const explain = {
    UNSUPPORTED_FILE: '请选择一份非空的 JSON 或 JSONL 导出，文件上限为 84 MiB。',
    INTEGRITY_MISMATCH: '正文大小或 SHA-256 校验不符。请重新导出，检查内容是否被修改。',
    BAD_WATERLINE: '读取水位不一致。',
    ROW_COUNT_MISMATCH: '记录数量不符，请检查是否缺页。',
    SCOPE_MISMATCH: '包含了其他会话或运行的事件。',
    DUPLICATE_OR_UNORDERED: '存在重复事件或次序异常。',
    UNSUPPORTED_BUNDLE: '需要 HelmHarness 的完整诊断导出。分析结论和笔记不能作为原始记录。',
    INVALID_JSONL_ORDER: '请保持 JSONL 的清单、统计、事件和证据顺序。',
    NO_DIGEST: '当前浏览器不提供本地校验。请用支持 Web Crypto 的浏览器直接打开此文件。',
  };
  async function load(files) {
    if (busy) return;
    busy = true;
    input.disabled = $('browse').disabled = true;
    status.className = '';
    status.textContent = '正在本机校验文件和记录范围…';
    try {
      if (files.length !== 1 || !/\.jsonl?$/i.test(files[0].name) || !files[0].size || files[0].size > format.maxSize)
        throw new Error('UNSUPPORTED_FILE');
      if (!globalThis.crypto?.subtle) throw new Error('NO_DIGEST');
      const data = format.decode(await files[0].arrayBuffer(), /\.jsonl$/i.test(files[0].name));
      const bytes = format.bodyOf(data);
      const raw = await crypto.subtle.digest('SHA-256', bytes);
      const digest = Array.from(new Uint8Array(raw), b => b.toString(16).padStart(2, '0')).join('');
      format.check(data, bytes.length, digest);
      const frame = { data, through: data.manifest.through, restricted: false, stepwise: $('from-start').checked };
      mountTrace(frame, analyse);
      $('chooser').hidden = true;
      $('reader').hidden = false;
      $('new-file').onclick = () => location.reload();
      $('headline').focus();
    } catch (err) {
      const reason = Object.hasOwn(explain, err?.message) ? explain[err.message] : '未识别文件或字段不完整，请检查导出格式。';
      status.className = 'load-error';
      status.textContent = reason;
      input.disabled = $('browse').disabled = false;
      busy = false;
    } finally {
      input.value = '';
      target.classList.remove('drag');
    }
  }
  $('browse').onclick = () => input.click();
  input.onchange = () => { if (input.files?.length) void load(input.files); };
  document.addEventListener('dragover', e => e.preventDefault());
  document.addEventListener('drop', e => e.preventDefault());
  target.ondragover = () => target.classList.add('drag');
  target.ondragleave = () => target.classList.remove('drag');
  target.ondrop = e => { e.preventDefault(); if (e.dataTransfer?.files) void load(e.dataTransfer.files); };
}
