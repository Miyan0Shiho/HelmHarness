import { useCallback, useEffect, useState } from 'react';
import {
  Plus,
  Trash2,
  ShieldCheck,
  RefreshCw,
  CheckCircle2,
  XCircle,
  FileCode2,
} from 'lucide-react';
import {
  connectAllSessionMcp,
  connectSessionMcp,
  createMcpServer,
  deleteMcpServer,
  disconnectSessionMcp,
  fetchDefaultInstructions,
  fetchDesktopManager,
  fetchFileCapabilities,
  fetchHooks,
  fetchMcpServers,
  fetchSessionInstructions,
  fetchSessionMcp,
  trustMcpServer,
  trustProjectHooks,
  updateHooksConfig,
} from '../../api/endpoints.ts';
import { describeError } from '../../api/client.ts';
import type {
  DesktopManagerView,
  FileCapabilitiesView,
  HooksStatusView,
  InstructionsView,
  McpServerConfigView,
  McpSessionView,
} from '../../api/types.ts';
import { useSessionsStore } from '../../stores/sessions-store.ts';
import { toast } from '../../stores/toast-store.ts';
import {
  formatAgentsScope,
  formatBytes,
  formatDesktopMode,
  formatDuration,
  formatHookEvent,
  formatHookOutcome,
  formatMcpState,
  formatSkillSource,
  pathBasename,
  relativeToRoot,
} from '../../lib/format.ts';
import { Badge, Button, Input, ModalDialog, SelectField, Switch } from '../ui/primitives.tsx';

const TRANSPORT_OPTIONS = [
  { value: 'stdio', label: '本地进程（stdio）' },
  { value: 'http', label: 'HTTP 服务（Streamable HTTP）' },
] as const;

export function McpSection() {
  const sessions = useSessionsStore(s => s.sessions);
  const activeSessionId = useSessionsStore(s => s.activeSessionId);
  const [selectedSessionId, setSelectedSessionId] = useState<string>(activeSessionId ?? sessions[0]?.sessionId ?? '');
  const [servers, setServers] = useState<McpServerConfigView[]>([]);
  const [sessionMcp, setSessionMcp] = useState<McpSessionView | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<McpServerConfigView | null>(null);
  const [transportType, setTransportType] = useState<'stdio' | 'http'>('stdio');
  const [id, setId] = useState('');
  const [label, setLabel] = useState('');
  const [command, setCommand] = useState('');
  const [argsText, setArgsText] = useState('');
  const [url, setUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!selectedSessionId && (activeSessionId || sessions[0]?.sessionId)) {
      setSelectedSessionId(activeSessionId ?? sessions[0]!.sessionId);
    }
  }, [activeSessionId, sessions, selectedSessionId]);

  const load = useCallback(async () => {
    try {
      const list = await fetchMcpServers();
      setServers(list.servers);
      if (selectedSessionId) {
        const sess = await fetchSessionMcp(selectedSessionId).catch(() => null);
        setSessionMcp(sess);
      } else {
        setSessionMcp(null);
      }
      setError(null);
    } catch (err) {
      setError(describeError(err));
    }
  }, [selectedSessionId]);

  useEffect(() => { void load(); }, [load]);

  const handleCreate = async () => {
    setBusy(true);
    setError(null);
    try {
      const payload = transportType === 'stdio'
        ? {
          id: id.trim(),
          ...(label.trim() ? { label: label.trim() } : {}),
          transport: {
            type: 'stdio',
            command: command.trim(),
            args: argsText.trim() ? argsText.trim().split(/\s+/) : [],
          },
        }
        : {
          id: id.trim(),
          ...(label.trim() ? { label: label.trim() } : {}),
          transport: { type: 'http', url: url.trim() },
        };
      await createMcpServer(payload);
      setId(''); setLabel(''); setCommand(''); setArgsText(''); setUrl('');
      setCreateOpen(false);
      toast.success('已添加 MCP 服务，信任后即可连接');
      await load();
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  const handleTrust = async (srv: McpServerConfigView, trusted: boolean) => {
    setBusy(true); setError(null);
    try {
      await trustMcpServer(srv.id, trusted, srv.fingerprint);
      toast.success(trusted ? `已信任 ${srv.label || srv.id}` : `已取消信任 ${srv.label || srv.id}`);
      await load();
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async (srv: McpServerConfigView) => {
    setBusy(true); setError(null);
    try {
      await deleteMcpServer(srv.id);
      setDeleteTarget(null);
      toast.info(`已删除 ${srv.label || srv.id}`);
      await load();
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  const handleConnect = async (serverId?: string) => {
    if (!selectedSessionId) return;
    setBusy(true); setError(null);
    try {
      const next = serverId
        ? await connectSessionMcp(selectedSessionId, serverId)
        : await connectAllSessionMcp(selectedSessionId);
      setSessionMcp(next);
      toast.success(serverId ? `已连接 ${serverId}` : '已连接全部受信任服务');
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  const handleDisconnect = async (serverId: string) => {
    if (!selectedSessionId) return;
    setBusy(true); setError(null);
    try {
      const next = await disconnectSessionMcp(selectedSessionId, serverId);
      setSessionMcp(next);
      toast.info(`已断开 ${serverId}`);
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  const statusMap = new Map(sessionMcp?.servers.map(s => [s.config.id, s.status]) ?? []);
  const sessionOptions = sessions.map(s => ({
    value: s.sessionId,
    label: s.title?.trim() || '未命名会话',
  }));

  return (
    <div className="space-y-6" data-extensions-mcp>
      <div className="flex items-start justify-between gap-4 flex-wrap">
        <div>
          <h2 className="text-[18px] font-semibold m-0 tracking-tight">MCP 服务</h2>
          <p className="text-[13px] text-[var(--hh-text-secondary)] mt-1 m-0">
            接入外部工具与数据源，信任后即可供对话调用。
          </p>
        </div>
        <div className="flex items-center gap-1.5">
          <Button size="sm" variant="primary" onClick={() => { setError(null); setCreateOpen(true); }}>
            <Plus className="w-3.5 h-3.5" /> 添加服务
          </Button>
          <Button size="sm" variant="ghost" onClick={() => { void load(); }} title="刷新">
            <RefreshCw className="w-3.5 h-3.5" />
          </Button>
        </div>
      </div>

      {/* Target Session Row */}
      {sessions.length > 0 && (
        <div className="py-3.5 border-t border-b border-[var(--hh-border)] flex items-center justify-between gap-3 flex-wrap">
          <div className="flex items-center gap-2.5 min-w-0">
            <span className="text-[12px] text-[var(--hh-text-secondary)] shrink-0">连接至会话</span>
            <SelectField
              size="sm"
              className="w-56"
              value={selectedSessionId}
              onValueChange={setSelectedSessionId}
              options={sessionOptions}
              placeholder="选择会话"
            />
          </div>
          <Button
            size="xs"
            variant="secondary"
            disabled={busy || !selectedSessionId || servers.every(s => s.trust !== 'trusted')}
            onClick={() => { void handleConnect(); }}
          >
            全部连接
          </Button>
        </div>
      )}

      {error && !createOpen && <div role="alert" className="text-[12px] text-[var(--hh-err)]">{error}</div>}

      {servers.length === 0 ? (
        <div className="py-12 text-center text-[12px] text-[var(--hh-text-tertiary)]">
          尚未添加任何 MCP 服务，点击右上角「添加服务」接入外部工具。
        </div>
      ) : (
        <div className="divide-y divide-[var(--hh-border)]">
          {servers.map(srv => {
            const st = statusMap.get(srv.id);
            const isConnected = st?.state === 'ready';
            const stView = st ? formatMcpState(st.state, st.toolCount) : null;
            return (
              <div
                key={srv.id}
                data-mcp-server={srv.id}
                className="py-4 space-y-2"
              >
                <div className="flex items-start justify-between gap-3 flex-wrap">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-[13px] font-semibold text-[var(--hh-text-primary)]">{srv.label || srv.id}</span>
                      <Badge tone={srv.trust === 'trusted' ? 'ok' : srv.trust === 'stale' ? 'warn' : 'neutral'}>
                        {srv.trust === 'trusted' ? '已信任' : srv.trust === 'stale' ? '待重审' : '未信任'}
                      </Badge>
                      {stView && <Badge tone={stView.tone}>{stView.label}</Badge>}
                    </div>
                    <div className="mt-1 font-mono text-[12px] text-[var(--hh-text-secondary)] break-all">
                      {srv.transport.type === 'stdio'
                        ? `${srv.transport.command} ${srv.transport.args.join(' ')}`
                        : srv.transport.url}
                    </div>
                  </div>

                  <div className="flex items-center gap-1.5 flex-wrap">
                    {srv.trust !== 'trusted' ? (
                      <Button size="xs" variant="primary" disabled={busy} onClick={() => { void handleTrust(srv, true); }}>
                        <ShieldCheck className="w-3.5 h-3.5" /> 信任
                      </Button>
                    ) : (
                      <Button size="xs" variant="outline" disabled={busy} onClick={() => { void handleTrust(srv, false); }}>
                        取消信任
                      </Button>
                    )}
                    {selectedSessionId && srv.trust === 'trusted' && (
                      isConnected ? (
                        <Button size="xs" variant="secondary" disabled={busy} onClick={() => { void handleDisconnect(srv.id); }}>
                          断开
                        </Button>
                      ) : (
                        <Button size="xs" variant="secondary" disabled={busy} onClick={() => { void handleConnect(srv.id); }}>
                          连接
                        </Button>
                      )
                    )}
                    <Button size="xs" variant="ghost" disabled={busy} onClick={() => setDeleteTarget(srv)} title="删除">
                      <Trash2 className="w-3.5 h-3.5 text-[var(--hh-err)]" />
                    </Button>
                  </div>
                </div>
                {st?.error && (
                  <div className="text-[12px] text-[var(--hh-err)] bg-[var(--hh-err-bg)] px-3 py-1.5 rounded-[6px]">
                    {st.error.message}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* Add MCP Server ModalDialog */}
      <ModalDialog
        open={createOpen}
        onOpenChange={setCreateOpen}
        title="添加 MCP 服务"
        description="支持本地命令行进程（stdio）或 HTTP 端点。"
        footer={
          <>
            <Button variant="ghost" onClick={() => setCreateOpen(false)}>取消</Button>
            <Button variant="primary" disabled={busy || !id.trim()} onClick={() => { void handleCreate(); }}>
              {busy ? '保存中…' : '保存'}
            </Button>
          </>
        }
      >
        <div className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <label className="text-[12px] font-medium text-[var(--hh-text-secondary)]">服务标识</label>
              <Input value={id} onChange={e => setId(e.target.value)} placeholder="如 filesystem 或 docs" />
            </div>
            <div className="space-y-1.5">
              <label className="text-[12px] font-medium text-[var(--hh-text-secondary)]">显示名称（可选）</label>
              <Input value={label} onChange={e => setLabel(e.target.value)} placeholder="便于辨认的名称" />
            </div>
          </div>
          <div className="space-y-1.5">
            <label className="text-[12px] font-medium text-[var(--hh-text-secondary)]">连接方式</label>
            <SelectField
              value={transportType}
              onValueChange={v => setTransportType(v)}
              options={TRANSPORT_OPTIONS}
            />
          </div>
          {transportType === 'stdio' ? (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <label className="text-[12px] font-medium text-[var(--hh-text-secondary)]">启动命令</label>
                <Input value={command} onChange={e => setCommand(e.target.value)} placeholder="npx" />
              </div>
              <div className="space-y-1.5">
                <label className="text-[12px] font-medium text-[var(--hh-text-secondary)]">参数（空格分隔）</label>
                <Input value={argsText} onChange={e => setArgsText(e.target.value)} placeholder="-y @modelcontextprotocol/server-filesystem ." />
              </div>
            </div>
          ) : (
            <div className="space-y-1.5">
              <label className="text-[12px] font-medium text-[var(--hh-text-secondary)]">服务地址</label>
              <Input value={url} onChange={e => setUrl(e.target.value)} placeholder="http://127.0.0.1:8080/mcp" />
            </div>
          )}
          {error && <div role="alert" className="text-[12px] text-[var(--hh-err)]">{error}</div>}
        </div>
      </ModalDialog>

      {/* Delete MCP Confirmation Dialog */}
      <ModalDialog
        open={deleteTarget !== null}
        onOpenChange={open => { if (!open) setDeleteTarget(null); }}
        title="删除 MCP 服务？"
        description={`确定删除「${deleteTarget?.label || deleteTarget?.id || ''}」吗？相关连接将一并断开。`}
        maxWidth="max-w-sm"
        footer={
          <>
            <Button variant="ghost" onClick={() => setDeleteTarget(null)}>取消</Button>
            <Button variant="danger" disabled={busy} onClick={() => { if (deleteTarget) void handleDelete(deleteTarget); }}>
              确认删除
            </Button>
          </>
        }
      >
        <p className="m-0 text-[12px] text-[var(--hh-text-secondary)]">
          删除后可随时重新添加配置。
        </p>
      </ModalDialog>
    </div>
  );
}

export function SkillsRulesSection() {
  const activeSessionId = useSessionsStore(s => s.activeSessionId);
  const [data, setData] = useState<InstructionsView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const view = activeSessionId
        ? await fetchSessionInstructions(activeSessionId)
        : await fetchDefaultInstructions();
      setData(view);
      setError(null);
    } catch (err) {
      setError(describeError(err));
    } finally {
      setLoading(false);
    }
  }, [activeSessionId]);

  useEffect(() => { void load(); }, [load]);

  const activatedSet = new Set(data?.activatedSkills.map(s => `${s.source}:${s.name}`) ?? []);

  return (
    <div className="space-y-6" data-extensions-skills>
      <div className="flex items-start justify-between gap-4">
        <div>
          <h2 className="text-[18px] font-semibold m-0 tracking-tight">技能与规则</h2>
          <p className="text-[13px] text-[var(--hh-text-secondary)] mt-1 m-0">
            查看当前工作区已加载的规则文件与可用技能。
          </p>
        </div>
        <Button size="sm" variant="ghost" onClick={() => { void load(); }} title="刷新">
          <RefreshCw className="w-3.5 h-3.5" />
        </Button>
      </div>

      {error && <div role="alert" className="text-[12px] text-[var(--hh-err)]">{error}</div>}
      {loading && !data && (
        <div className="space-y-3 pt-2">
          <div className="hh-skeleton h-8 w-full" />
          <div className="hh-skeleton h-12 w-full" />
          <div className="hh-skeleton h-12 w-full" />
        </div>
      )}

      {data && (
        <>
          <div className="py-3 border-t border-b border-[var(--hh-border)] flex items-center justify-between gap-4 text-[12px]">
            <span className="text-[var(--hh-text-tertiary)] shrink-0">当前项目</span>
            <span className="font-mono text-[var(--hh-text-primary)] truncate" title={data.cwd}>
              {pathBasename(data.cwd)}
            </span>
          </div>

          <section className="space-y-2.5">
            <h3 className="text-[13px] font-medium text-[var(--hh-text-primary)] m-0">
              项目规则 · {data.agents.length}
            </h3>
            {data.agents.length === 0 ? (
              <div className="py-3 text-[12px] text-[var(--hh-text-tertiary)]">
                当前工作区未发现 AGENTS.md 规则文件
              </div>
            ) : (
              <div className="divide-y divide-[var(--hh-border)] border-t border-[var(--hh-border)]">
                {data.agents.map(file => (
                  <div key={file.path} className="py-3 flex items-center justify-between gap-3">
                    <div className="flex items-center gap-2 min-w-0">
                      <FileCode2 className="w-3.5 h-3.5 text-[var(--hh-text-tertiary)] shrink-0" />
                      <span className="font-mono text-[12px] text-[var(--hh-text-primary)] truncate" title={file.path}>
                        {relativeToRoot(file.path, data.projectRoot)}
                      </span>
                    </div>
                    <div className="flex items-center gap-2 shrink-0 text-[11px] text-[var(--hh-text-tertiary)] tabular-nums">
                      <span>{formatAgentsScope(file.scope)}</span>
                      <span>·</span>
                      <span>{formatBytes(file.bytes)}</span>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>

          <section className="space-y-2.5">
            <h3 className="text-[13px] font-medium text-[var(--hh-text-primary)] m-0">
              可用技能 · {data.skills.length}
              {data.activatedSkills.length > 0 && (
                <span className="ml-2 text-[12px] font-normal text-[var(--hh-text-tertiary)]">
                  已启用 {data.activatedSkills.length}
                </span>
              )}
            </h3>
            {data.skills.length === 0 ? (
              <div className="py-3 text-[12px] text-[var(--hh-text-tertiary)]">
                未发现可用技能，可在工作区 .agents/skills 目录中添加
              </div>
            ) : (
              <div className="divide-y divide-[var(--hh-border)] border-t border-[var(--hh-border)]">
                {data.skills.map(skill => {
                  const isActivated = activatedSet.has(`${skill.source}:${skill.name}`);
                  return (
                    <div
                      key={`${skill.source}:${skill.path}`}
                      data-skill-card={skill.name}
                      className="py-3 flex items-start justify-between gap-4"
                    >
                      <div className="min-w-0 space-y-1">
                        <div className="flex items-center gap-2">
                          <span className="font-mono text-[13px] font-semibold text-[var(--hh-text-primary)]">
                            /{skill.name}
                          </span>
                          {isActivated && <Badge tone="accent">已启用</Badge>}
                        </div>
                        <p className="m-0 text-[12px] text-[var(--hh-text-secondary)]">
                          {skill.description || '无描述'}
                        </p>
                        <div className="font-mono text-[11px] text-[var(--hh-text-tertiary)] truncate" title={skill.path}>
                          {relativeToRoot(skill.path, data.projectRoot)}
                        </div>
                      </div>
                      <Badge tone="neutral">{formatSkillSource(skill.source)}</Badge>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
}

export function HooksSection() {
  const activeSession = useSessionsStore(s => s.activeSession);
  const [status, setStatus] = useState<HooksStatusView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const view = await fetchHooks(activeSession?.cwd);
      setStatus(view);
      setError(null);
    } catch (err) {
      setError(describeError(err));
    }
  }, [activeSession?.cwd]);

  useEffect(() => { void load(); }, [load]);

  const toggleEnabled = async (enabled: boolean) => {
    setBusy(true); setError(null);
    try {
      await updateHooksConfig({ enabled });
      await load();
      toast.success(enabled ? '已启用钩子规则' : '已关闭钩子规则');
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  const toggleProjectTrust = async (trusted: boolean) => {
    if (!status?.project || !status.project.fingerprint) return;
    setBusy(true); setError(null);
    try {
      await trustProjectHooks({
        projectRoot: status.project.projectRoot,
        fingerprint: status.project.fingerprint,
        trusted,
      });
      await load();
      toast.success(trusted ? '已信任当前项目配置' : '已取消信任该项目配置');
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-6" data-extensions-hooks>
      <div className="flex items-start justify-between gap-4">
        <div>
          <h2 className="text-[18px] font-semibold m-0 tracking-tight">钩子规则</h2>
          <p className="text-[13px] text-[var(--hh-text-secondary)] mt-1 m-0">
            在工具执行前后自动运行自定义检查或脚本。
          </p>
        </div>
        <Button size="sm" variant="ghost" onClick={() => { void load(); }} title="刷新">
          <RefreshCw className="w-3.5 h-3.5" />
        </Button>
      </div>

      {error && <div role="alert" className="text-[12px] text-[var(--hh-err)]">{error}</div>}

      {status && (
        <div className="divide-y divide-[var(--hh-border)] border-t border-[var(--hh-border)]">
          <div className="py-4 flex items-center justify-between gap-4">
            <div>
              <div className="text-[13px] font-medium text-[var(--hh-text-primary)]">启用钩子执行</div>
              <div className="text-[12px] text-[var(--hh-text-tertiary)] mt-0.5">
                关闭后不运行自定义脚本，原有审批与沙箱保护不变
              </div>
            </div>
            <Switch
              aria-label="启用钩子执行"
              checked={status.config.enabled}
              disabled={busy}
              onCheckedChange={checked => { void toggleEnabled(checked); }}
            />
          </div>

          <section className="py-4 space-y-3">
            <div className="flex items-start justify-between gap-3 flex-wrap">
              <div>
                <div className="text-[13px] font-medium flex items-center gap-2">
                  <span>项目配置</span>
                  {status.project?.exists ? (
                    status.project.trusted ? (
                      <Badge tone="ok">已信任</Badge>
                    ) : (
                      <Badge tone="warn">未信任</Badge>
                    )
                  ) : (
                    <Badge tone="neutral">未配置</Badge>
                  )}
                </div>
                {status.project && (
                  <div className="font-mono text-[11px] text-[var(--hh-text-tertiary)] mt-1 truncate" title={status.project.configPath}>
                    {relativeToRoot(status.project.configPath, status.project.projectRoot)}
                  </div>
                )}
              </div>

              {status.project?.exists && status.project.valid && (
                <div className="flex items-center gap-2">
                  {status.project.trusted ? (
                    <Button size="xs" variant="outline" data-trust-project-hooks disabled={busy} onClick={() => { void toggleProjectTrust(false); }}>
                      取消信任
                    </Button>
                  ) : (
                    <Button size="xs" variant="primary" data-trust-project-hooks disabled={busy} onClick={() => { void toggleProjectTrust(true); }}>
                      信任项目配置
                    </Button>
                  )}
                </div>
              )}
            </div>

            {status.project?.parseError && (
              <div className="text-[12px] text-[var(--hh-err)]">配置解析失败：{status.project.parseError}</div>
            )}

            {status.project && status.project.rules.length > 0 && (
              <div className="divide-y divide-[var(--hh-border)] border-t border-[var(--hh-border)] pt-1">
                {status.project.rules.map(rule => (
                  <div key={rule.id} className="py-2.5 text-[12px] flex items-center justify-between gap-2 flex-wrap">
                    <div className="min-w-0 flex items-center gap-2">
                      <span className="font-medium text-[var(--hh-text-primary)]">{rule.name || rule.id}</span>
                      <Badge tone="neutral">
                        <span title={rule.event}>{formatHookEvent(rule.event)}</span>
                      </Badge>
                      {rule.toolMatcher && <span className="font-mono text-[11px] text-[var(--hh-text-tertiary)]">{rule.toolMatcher}</span>}
                    </div>
                    <span className="font-mono text-[11px] text-[var(--hh-text-tertiary)] truncate max-w-xs">{rule.command}</span>
                  </div>
                ))}
              </div>
            )}
          </section>

          <section className="py-4 space-y-2.5">
            <h3 className="text-[13px] font-medium text-[var(--hh-text-primary)] m-0">
              最近记录 · {status.recentLogs.length}
            </h3>
            {status.recentLogs.length === 0 ? (
              <div className="py-2 text-[12px] text-[var(--hh-text-tertiary)]">暂无执行记录</div>
            ) : (
              <div className="divide-y divide-[var(--hh-border)]">
                {status.recentLogs.slice(0, 20).map(log => {
                  const outcome = formatHookOutcome(log.blocked ? 'blocked' : log.outcome);
                  return (
                    <div key={log.executionId} className="py-2.5 text-[12px] flex items-center justify-between gap-2 flex-wrap">
                      <div className="flex items-center gap-2 min-w-0">
                        <Badge tone={outcome.tone}>{outcome.label}</Badge>
                        <span className="text-[var(--hh-text-primary)]" title={log.event}>{formatHookEvent(log.event)}</span>
                        <span className="text-[var(--hh-text-tertiary)] font-mono text-[11px] truncate">{log.hookId}</span>
                      </div>
                      <span className="text-[11px] text-[var(--hh-text-tertiary)] tabular-nums">{formatDuration(log.durationMs)}</span>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </div>
      )}
    </div>
  );
}

export function ToolchainSection() {
  const [caps, setCaps] = useState<FileCapabilitiesView | null>(null);
  const [desktop, setDesktop] = useState<DesktopManagerView | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    void Promise.all([
      fetchFileCapabilities().catch(() => null),
      fetchDesktopManager().catch(() => null),
    ])
      .then(([c, d]) => { setCaps(c); setDesktop(d); })
      .catch(err => setError(describeError(err)));
  }, []);

  const desktopMode = desktop ? formatDesktopMode(desktop.mode) : null;

  return (
    <div className="space-y-6" data-extensions-toolchain>
      <div>
        <h2 className="text-[18px] font-semibold m-0 tracking-tight">本地环境</h2>
        <p className="text-[13px] text-[var(--hh-text-secondary)] mt-1 m-0">
          检测文档处理工具链与桌面辅助组件是否就绪。
        </p>
      </div>
      {error && <div role="alert" className="text-[12px] text-[var(--hh-err)]">{error}</div>}

      {!caps && !error && (
        <div className="space-y-3 pt-2">
          <div className="hh-skeleton h-8 w-full" />
          <div className="hh-skeleton h-8 w-full" />
          <div className="hh-skeleton h-8 w-3/4" />
        </div>
      )}

      {caps && (
        <div className="grid grid-cols-1 md:grid-cols-2 border-t border-[var(--hh-border)] md:divide-x divide-[var(--hh-border)]">
          <div className="py-4 md:pr-6 space-y-2.5">
            <div className="text-[12px] font-medium text-[var(--hh-text-secondary)]">命令行工具</div>
            <div className="divide-y divide-[var(--hh-border)]">
              {Object.entries(caps.dependencies.commands).map(([name, ok]) => (
                <div key={name} className="py-2 flex items-center justify-between text-[12px]">
                  <span className="font-mono text-[var(--hh-text-primary)]">{name}</span>
                  {ok ? (
                    <span className="inline-flex items-center gap-1 text-[var(--hh-ok)]"><CheckCircle2 className="w-3.5 h-3.5" /> 可用</span>
                  ) : (
                    <span className="inline-flex items-center gap-1 text-[var(--hh-text-tertiary)]"><XCircle className="w-3.5 h-3.5" /> 未安装</span>
                  )}
                </div>
              ))}
            </div>
          </div>

          <div className="py-4 md:pl-6 border-t md:border-t-0 border-[var(--hh-border)] space-y-2.5">
            <div className="text-[12px] font-medium text-[var(--hh-text-secondary)]">文档处理依赖</div>
            <div className="divide-y divide-[var(--hh-border)]">
              {Object.entries(caps.dependencies.pythonPackages).map(([name, ok]) => (
                <div key={name} className="py-2 flex items-center justify-between text-[12px]">
                  <span className="font-mono text-[var(--hh-text-primary)]">{name}</span>
                  {ok ? (
                    <span className="inline-flex items-center gap-1 text-[var(--hh-ok)]"><CheckCircle2 className="w-3.5 h-3.5" /> 可用</span>
                  ) : (
                    <span className="inline-flex items-center gap-1 text-[var(--hh-text-tertiary)]"><XCircle className="w-3.5 h-3.5" /> 未安装</span>
                  )}
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {desktop && desktopMode && (
        <div className="py-4 border-t border-[var(--hh-border)] flex items-center justify-between gap-3">
          <div>
            <div className="text-[13px] font-medium text-[var(--hh-text-primary)]">macOS 桌面控制</div>
            <div className="text-[12px] text-[var(--hh-text-tertiary)] mt-0.5">
              已连接 {desktop.sessions.length} 个会话
            </div>
          </div>
          <Badge tone={desktopMode.tone}>{desktopMode.label}</Badge>
        </div>
      )}
    </div>
  );
}
