import type { TraceGap, TraceKind, TraceMeter, TraceRow } from '@helmharness/contracts';

export const gapLabel: Record<TraceGap, string> = {
  disabled: '已停采', unavailable: '诊断库不可用', legacy: '早期记录未采集', journal_ahead: '业务进度领先',
  interrupted: '曾中断', dropped: '写入缺失', expired: '部分已过期', corrupt: '记录损坏', capped: '达到容量限制',
  inherited: '含继承历史', pending: '请求未结束', unsupported: '版本不兼容', window: '当前只展示一卷',
};
export const purposes = { answer: '主循环', summary: '压缩', memory: '记忆' } as const;
export const sections = { model: '模型', context: '上下文', action: '工具与 Hook', control: '控制', journal: '业务回执' } as const;
const kinds: Record<TraceKind, string> = {
  'session.opened': '创建会话', 'session.forked': '复制历史', 'session.resume': '启动恢复', 'request.duplicate': '重复请求',
  'context.sources': '指令来源', 'context.budget': '预算检查', 'context.compaction': '选择压缩范围', 'context.segment': '分段处理',
  'model.requested': '构造请求', 'provider.attempted': '调用适配器', 'transport.dispatched': 'SDK 派发',
  'transport.blocked': '转发前拦截',
  'transport.forwarded': '转交受控传输', 'transport.headers': '收到响应头', 'transport.failure': '传输异常', 'usage.observed': '收到用量',
  'provider.progress': '流片段快照', 'provider.finished': '请求结束', 'tool.decision': '工具决策', 'tool.executing': '进入执行器',
  'tool.returned': '执行器返回', 'tool.effect': '文件检查点', 'journal.link': '业务记录',
  'control.changed': '控制事件', 'hook.routed': 'Hook 匹配', 'hook.started': 'Hook 启动', 'hook.finished': 'Hook 结束', 'memory.updated': '记忆更新', 'capture.gap': '采集缺口',
};
const labels: Record<string, string> = {
  inputs_changed: '输入来源已改变', ownership_lost: '任务归属已变', extract: '提取', consolidate: '整理',
  note_added: '新增笔记', note_retracted: '撤回笔记', stored: '已写回', incomplete: '回复不完整',
  spawn_missing: '启动目标或工作目录不存在', spawn_denied: '启动被拒绝', process_error: '进程错误', nonzero_exit: '非零退出',
  no_exit_code: '未取得退出码', untrusted_skipped: '未获信任，跳过', sync: '同步', async: '异步', timeout: '超时', error: '错误',
  request_limit: '请求次数用尽', private_input: '隐私保护', body_limit: '请求体超限', guard_blocked: '本地拦截',
  unexpected_tool: '不允许的工具', invalid_shape: '请求结构不符', unexpected_endpoint: '地址不符', accounting_error: '登记失败',
  notDispatched: '发送前拦截', missing: '用量缺失', settled: '已核算', provisional: '待核销', conflicting: '用量冲突',
  length: '输出达上限', stop: '正常结束', tool_calls: '提议工具', incomplete_arguments: '工具参数残缺', no_finish: '缺结束标记',
  'tool.started': '工具开始', 'tool.finished': '工具回执', 'approval.requested': '等待审批', 'approval.resolved': '审批结束',
  'steering.queued': '插话排队', 'message.user': '用户输入', 'message.assistant': '助手消息', 'run.status': '运行状态',
  'compaction.started': '压缩开始', 'compaction.completed': '替换检查点', 'compaction.failed': '压缩失败',
  executed: '已执行', returned: '已返回', threw: '抛出异常', denied: '已拒绝', approved: '已批准', allow: '放行',
  failed: '失败', interrupted: '中断', completed: '已完成', running: '进行中', cancelled: '已取消', awaiting_approval: '等待审批',
  delivery: '回执入库', permission: '权限', prepare: '准备参数', pre_hook: '执行前 Hook', approval: '审批',
  changed: '观察到变更', before: '变更前', restore_conflict: '恢复冲突', restore_applied: '已恢复', uncaptured: '未捕获',
  first_content: '首次正文', first_tool: '首次工具片段', first_opaque: '首个非正文片段', sample: '进度抽样',
  summary_output: '摘要候选', shrink_check: '压缩前后估算', missing_arguments: '工具参数缺失',
  workspace_normalized: '临时路径已替换', unchanged: '原样转发',
  render: '裁剪与拼接', segment: '摘要输入', submit: '提交', goal: '目标修订', question: '提问', sse: '事件连接',
};
function label(v: unknown) {
  const s = typeof v === 'string' || typeof v === 'number' ? String(v) : '';
  return Object.hasOwn(labels, s) ? labels[s] : s;
}

// A budget row describes a candidate context. It cannot prove dispatch,
// the presence of a particular file, or what the model used.
function evidenceSummary(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !Object.hasOwn(value, 'state')) return '';
  switch ((value as { state?: unknown }).state) {
    case 'lines': return '本次组装含原文行';
    case 'locations': return '本次检索仅加入原文位置';
    // no_room can also indicate term or group limits with tokens to spare.
    case 'no_room': return '本次未补回原文';
    default: return '';
  }
}

export const numberText = (n: number) => n.toLocaleString('zh-CN', { maximumFractionDigits: 2 });
export function comparison(m: TraceMeter): string {
  if (!m.priced) return '无可计价项';
  const money = (v: number) => (v / 1e9).toFixed(9).replace(/0+$/, '').replace(/\.$/, '') || '0';
  return '¥' + money(m.priceMinNanoCny) + (m.priceMaxNanoCny === m.priceMinNanoCny ? '' : ' – ' + money(m.priceMaxNanoCny));
}

export function rowSummary(row: TraceRow) {
  const v = row.fields;
  const ms = (n: unknown) => typeof n === 'number' ? numberText(n) + ' ms' : '';
  const brief = (() => {
    switch (row.kind) {
      case 'transport.blocked': return [v['reason'], v['bytes'] != null ? String(v['bytes']) + ' B' : ''];
      case 'transport.forwarded': return [v['bytes'] != null ? String(v['bytes']) + ' B' : '', v['transform']];
      case 'transport.dispatched': return [v['bytes'] != null ? String(v['bytes']) + ' B' : '', v['retryOf'] ? '重发' : ''];
      case 'transport.headers': return ['HTTP ' + String(v['status']), ms(v['elapsedMs'])];
      case 'provider.progress': return [v['stage'], ms(v['elapsedMs']), v['frames'] ? String(v['frames']) + ' 帧' : ''];
      case 'provider.finished': {
        const usage = v['usage'];
        const reasonOnly = v['validTerminal'] === true && v['usageState'] === 'settled'
          && v['finish'] === 'length' && v['contentChars'] === 0 && Array.isArray(v['slots']) && !v['slots'].length
          && usage && typeof usage === 'object' && 'completionTokens' in usage && 'reasoningTokens' in usage
          && typeof usage['completionTokens'] === 'number' && usage['completionTokens'] > 0
          && usage['completionTokens'] === usage['reasoningTokens'];
        const outcome = reasonOnly ? '额度全用于推理，正文为空'
          : row.purpose === 'summary' && v['finish'] === 'length' ? '摘要截断，不能写入' : v['issue'] ?? v['finish'];
        return [outcome, v['usageState'], ms(v['elapsedMs'])];
      }
      case 'memory.updated': return [v['phase'], v['outcome'], v['cause'] === v['outcome'] ? '' : v['cause']];
      case 'hook.routed': return [v['event'], v['enabled'] ? '匹配 ' + v['matched'] + '，可信 ' + v['trusted'] : '未启用'];
      case 'hook.started': return [v['event'], v['mode'], v['canBlock'] ? '可拦截' : '仅观察'];
      case 'hook.finished': return [v['event'], v['outcome'], v['errorClass'], v['blocked'] ? '已拦截' : '未拦截'];
      case 'tool.executing': return [v['tool'], v['batch'] ? '并行' : ''];
      case 'tool.returned': return [v['tool'], v['outcome'], ms(v['elapsedMs'])];
      case 'tool.decision': return [v['stage'], v['outcome'], v['returnToJournalMs'] != null ? '返回后 ' + ms(v['returnToJournalMs']) : ''];
      case 'context.segment':
        if (v['stage'] === 'shrink_check') return [v['stage'], String(v['before']) + ' → ' + String(v['after']),
          v['shrinks'] === false ? '未缩小' : ''];
        if (v['stage'] === 'summary_output') return [v['stage'],
          v['transcriptSyntax'] ? '疑似仿写工具记录' : '', v['quoted'] ? '已转述' : ''];
        return [v['stage'], v['reason']];
      case 'context.budget': return [v['action'], v['projectedInput'] != null
        ? String(v['projectedInput']) + ' / ' + String(v['availableInputTokens']) : '', evidenceSummary(v['readEvidence'])];
      case 'control.changed': return [v['control'], v['action'] ?? v['stage'], v['reason']];
      case 'journal.link': return [v['type'], v['decision'] ?? v['status'] ?? v['tool'], v['source'] === 'recovered' ? '重启补偿' : ''];
      default: return [v['stage'], v['outcome'] ?? v['status'] ?? v['reason']];
    }
  })();
  const alert = row.kind === 'memory.updated' && (v['outcome'] === 'failed' || v['report'] === 'superseded')
    || row.kind === 'hook.finished' && (v['hasError'] === true || v['blocked'] === true || v['stored'] === false)
    || !!v['issue'] || v['finish'] === 'length' || v['error'] === true || v['decision'] === 'denied'
    || ['failed', 'interrupted'].includes(String(v['status'])) || v['outcome'] === 'threw' || v['stage'] === 'restore_conflict'
    || ['provisional', 'conflicting', 'missing'].includes(String(v['usageState'])) || row.kind === 'capture.gap'
    || row.kind === 'transport.blocked' || row.kind === 'transport.failure' || row.kind === 'session.resume' || v['transcriptSyntax'] === true
    || v['stage'] === 'shrink_check' && v['shrinks'] === false;
  return { name: kinds[row.kind] ?? row.kind, brief: brief.map(label).filter(Boolean).join(' · '), alert };
}
