import { useCallback, useEffect, useState } from 'react';
import {
  ArrowLeft,
  Plug,
  Sparkles,
  Webhook,
  Wrench,
  Plus,
  Trash2,
  ShieldCheck,
  ShieldAlert,
  RefreshCw,
  CheckCircle2,
  XCircle,
  FileCode2,
} from 'lucide-react';
import { clsx } from 'clsx';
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
import { useUiStore, type ExtensionsTab } from '../../stores/ui-store.ts';
import { formatBytes, formatDuration } from '../../lib/format.ts';
import { Badge, Button, Input, Select, Switch } from '../ui/primitives.tsx';

function McpSection() {
  const sessions = useSessionsStore(s => s.sessions);
  const activeSessionId = useSessionsStore(s => s.activeSessionId);
  const [selectedSessionId, setSelectedSessionId] = useState<string>(activeSessionId ?? sessions[0]?.sessionId ?? '');
  const [servers, setServers] = useState<McpServerConfigView[]>([]);
  const [sessionMcp, setSessionMcp] = useState<McpSessionView | null>(null);
  const [creating, setCreating] = useState(false);
  const [transportType, setTransportType] = useState<'stdio' | 'http'>('stdio');
  const [id, setId] = useState('');
  const [label, setLabel] = useState('');
  const [command, setCommand] = useState('');
  const [argsText, setArgsText] = useState('');
  const [url, setUrl] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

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
    setNotice(null);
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
      setCreating(false);
      setNotice('已保存 MCP 服务器配置，需显式审核信任后方可连接。');
      await load();
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  const handleTrust = async (srv: McpServerConfigView, trusted: boolean) => {
    setBusy(true); setError(null); setNotice(null);
    try {
      await trustMcpServer(srv.id, trusted, srv.fingerprint);
      setNotice(trusted ? `已信任 ${srv.id}` : `已撤销 ${srv.id} 信任`);
      await load();
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async (serverId: string) => {
    setBusy(true); setError(null); setNotice(null);
    try {
      await deleteMcpServer(serverId);
      setNotice(`已删除 ${serverId}`);
      await load();
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  const handleConnect = async (serverId?: string) => {
    if (!selectedSessionId) return;
    setBusy(true); setError(null); setNotice(null);
    try {
      const next = serverId
        ? await connectSessionMcp(selectedSessionId, serverId)
        : await connectAllSessionMcp(selectedSessionId);
      setSessionMcp(next);
      setNotice(serverId ? `已连接 ${serverId}` : '已尝试连接所有受信任服务器');
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  const handleDisconnect = async (serverId: string) => {
    if (!selectedSessionId) return;
    setBusy(true); setError(null); setNotice(null);
    try {
      const next = await disconnectSessionMcp(selectedSessionId, serverId);
      setSessionMcp(next);
      setNotice(`已断开 ${serverId}`);
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  const statusMap = new Map(sessionMcp?.servers.map(s => [s.config.id, s.status]) ?? []);

  return (
    <div className="space-y-5" data-extensions-mcp>
      <div className="flex items-start justify-between gap-4 flex-wrap">
        <div>
          <h2 className="text-base font-semibold m-0">MCP 服务器</h2>
          <p className="text-xs text-[var(--hh-text-secondary)] mt-1 m-0">
            管理 stdio 与 Streamable HTTP 工具服务。配置变更后需重新审核指纹信任，工具目录在回合边界发布。
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Button size="sm" variant="primary" onClick={() => setCreating(v => !v)}>
            <Plus className="w-3.5 h-3.5" /> 新增服务器
          </Button>
          <Button size="sm" variant="ghost" onClick={() => { void load(); }} title="刷新">
            <RefreshCw className="w-3.5 h-3.5" />
          </Button>
        </div>
      </div>

      {/* Session connection context selector */}
      <div className="p-3.5 rounded-xl border border-[var(--hh-border)] bg-[var(--hh-bg-surface)] flex items-center justify-between gap-3 flex-wrap">
        <div className="flex items-center gap-2 min-w-0 flex-1">
          <span className="text-xs font-medium text-[var(--hh-text-secondary)] shrink-0">会话连接作用域</span>
          <Select
            value={selectedSessionId}
            onChange={e => setSelectedSessionId(e.target.value)}
            className="max-w-xs h-8 text-xs"
          >
            {sessions.length === 0 && <option value="">暂无会话</option>}
            {sessions.map(s => (
              <option key={s.sessionId} value={s.sessionId}>
                {s.title?.trim() || s.sessionId.slice(0, 12)}
              </option>
            ))}
          </Select>
        </div>
        <Button
          size="xs"
          variant="secondary"
          disabled={busy || !selectedSessionId || servers.every(s => s.trust !== 'trusted')}
          onClick={() => { void handleConnect(); }}
        >
          连接全部已信任服务器
        </Button>
      </div>

      {error && <div role="alert" className="text-xs text-[var(--hh-err)]">{error}</div>}
      {notice && <div role="status" className="text-xs text-[var(--hh-ok)]">{notice}</div>}

      {creating && (
        <div className="p-4 rounded-xl border border-[var(--hh-accent-border)] bg-[var(--hh-bg-surface)] space-y-3 hh-animate-in">
          <div className="text-xs font-semibold">新增 MCP 服务器</div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="space-y-1">
              <label className="text-xs text-[var(--hh-text-secondary)]">服务器 ID（英文标识）</label>
              <Input value={id} onChange={e => setId(e.target.value)} placeholder="例如：filesystem 或 docs" />
            </div>
            <div className="space-y-1">
              <label className="text-xs text-[var(--hh-text-secondary)]">显示名称（可选）</label>
              <Input value={label} onChange={e => setLabel(e.target.value)} placeholder="便于辨认的名称" />
            </div>
          </div>
          <div className="space-y-1">
            <label className="text-xs text-[var(--hh-text-secondary)]">传输协议</label>
            <Select value={transportType} onChange={e => setTransportType(e.target.value as 'stdio' | 'http')}>
              <option value="stdio">stdio（本地子进程）</option>
              <option value="http">Streamable HTTP（远端/本地端点）</option>
            </Select>
          </div>
          {transportType === 'stdio' ? (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="space-y-1">
                <label className="text-xs text-[var(--hh-text-secondary)]">可执行命令</label>
                <Input value={command} onChange={e => setCommand(e.target.value)} placeholder="npx 或 /usr/local/bin/server" />
              </div>
              <div className="space-y-1">
                <label className="text-xs text-[var(--hh-text-secondary)]">参数（空格分隔）</label>
                <Input value={argsText} onChange={e => setArgsText(e.target.value)} placeholder="-y @modelcontextprotocol/server-..." />
              </div>
            </div>
          ) : (
            <div className="space-y-1">
              <label className="text-xs text-[var(--hh-text-secondary)]">HTTP 端点 URL</label>
              <Input value={url} onChange={e => setUrl(e.target.value)} placeholder="http://127.0.0.1:8080/mcp" />
            </div>
          )}
          <div className="flex items-center justify-end gap-2">
            <Button size="sm" variant="ghost" onClick={() => setCreating(false)}>取消</Button>
            <Button size="sm" variant="primary" disabled={busy || !id.trim()} onClick={() => { void handleCreate(); }}>
              保存配置
            </Button>
          </div>
        </div>
      )}

      {servers.length === 0 ? (
        <div className="p-8 rounded-xl border border-dashed border-[var(--hh-border)] text-center text-xs text-[var(--hh-text-tertiary)]">
          尚未配置任何 MCP 服务器。点击右上角「新增服务器」接入外部工具与资源。
        </div>
      ) : (
        <div className="space-y-2.5">
          {servers.map(srv => {
            const st = statusMap.get(srv.id);
            const isConnected = st?.state === 'ready';
            return (
              <div
                key={srv.id}
                data-mcp-server={srv.id}
                className="p-4 rounded-xl border border-[var(--hh-border)] bg-[var(--hh-bg-surface)] space-y-2.5"
              >
                <div className="flex items-start justify-between gap-3 flex-wrap">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-sm font-semibold">{srv.label || srv.id}</span>
                      <span className="font-mono text-xs text-[var(--hh-text-tertiary)]">{srv.id}</span>
                      <Badge tone="neutral">{srv.transport.type.toUpperCase()}</Badge>
                      <Badge tone={srv.trust === 'trusted' ? 'ok' : srv.trust === 'stale' ? 'warn' : 'neutral'}>
                        {srv.trust === 'trusted' ? '已信任' : srv.trust === 'stale' ? '配置已变·待重审' : '未信任'}
                      </Badge>
                      {st && (
                        <Badge tone={st.state === 'ready' ? 'accent' : st.state === 'failed' ? 'err' : 'neutral'}>
                          {st.state === 'ready' ? `已连接 · ${st.toolCount} 工具` : st.state}
                        </Badge>
                      )}
                    </div>
                    <div className="mt-1 font-mono text-xs text-[var(--hh-text-secondary)] break-all">
                      {srv.transport.type === 'stdio'
                        ? `${srv.transport.command} ${srv.transport.args.join(' ')}`
                        : srv.transport.url}
                    </div>
                    <div className="mt-0.5 font-mono text-[11px] text-[var(--hh-text-tertiary)]">
                      指纹：{srv.fingerprint.slice(0, 16)}…
                    </div>
                  </div>

                  <div className="flex items-center gap-1.5 flex-wrap">
                    {srv.trust !== 'trusted' ? (
                      <Button size="xs" variant="primary" disabled={busy} onClick={() => { void handleTrust(srv, true); }}>
                        <ShieldCheck className="w-3.5 h-3.5" /> 信任此指纹
                      </Button>
                    ) : (
                      <Button size="xs" variant="outline" disabled={busy} onClick={() => { void handleTrust(srv, false); }}>
                        撤销信任
                      </Button>
                    )}
                    {selectedSessionId && srv.trust === 'trusted' && (
                      isConnected ? (
                        <Button size="xs" variant="secondary" disabled={busy} onClick={() => { void handleDisconnect(srv.id); }}>
                          断开
                        </Button>
                      ) : (
                        <Button size="xs" variant="secondary" disabled={busy} onClick={() => { void handleConnect(srv.id); }}>
                          连接会话
                        </Button>
                      )
                    )}
                    <Button size="xs" variant="ghost" disabled={busy} onClick={() => { void handleDelete(srv.id); }} title="删除">
                      <Trash2 className="w-3.5 h-3.5 text-[var(--hh-err)]" />
                    </Button>
                  </div>
                </div>
                {st?.error && (
                  <div className="text-xs text-[var(--hh-err)] bg-[var(--hh-err-bg)] px-2.5 py-1.5 rounded-lg">
                    {st.error.message}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function SkillsRulesSection() {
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
    <div className="space-y-5" data-extensions-skills>
      <div className="flex items-start justify-between gap-4">
        <div>
          <h2 className="text-base font-semibold m-0">Skills 与项目规则（AGENTS.md）</h2>
          <p className="text-xs text-[var(--hh-text-secondary)] mt-1 m-0">
            只读观测当前工作区发现的指令文件层级、可用技能目录，以及当前会话已激活的技能。
          </p>
        </div>
        <Button size="sm" variant="ghost" onClick={() => { void load(); }}>
          <RefreshCw className="w-3.5 h-3.5" />
        </Button>
      </div>

      {error && <div role="alert" className="text-xs text-[var(--hh-err)]">{error}</div>}
      {loading && !data && <div className="text-xs text-[var(--hh-text-tertiary)]">正在扫描规则与技能…</div>}

      {data && (
        <>
          <div className="p-3 rounded-xl border border-[var(--hh-border)] bg-[var(--hh-bg-subtle)]/50 text-xs font-mono text-[var(--hh-text-secondary)] space-y-1">
            <div>工作目录：{data.cwd}</div>
            <div>项目根：{data.projectRoot}</div>
          </div>

          <section className="space-y-2">
            <h3 className="text-xs font-semibold text-[var(--hh-text-secondary)] uppercase tracking-wider m-0">
              生效的项目规则 AGENTS.md ({data.agents.length})
            </h3>
            {data.agents.length === 0 ? (
              <div className="p-4 rounded-xl border border-dashed border-[var(--hh-border)] text-xs text-[var(--hh-text-tertiary)]">
                当前工作区未发现 AGENTS.md 规则文件。
              </div>
            ) : (
              <div className="space-y-1.5">
                {data.agents.map(file => (
                  <div key={file.path} className="p-3 rounded-xl border border-[var(--hh-border)] bg-[var(--hh-bg-surface)] flex items-center justify-between gap-3">
                    <div className="flex items-center gap-2 min-w-0">
                      <FileCode2 className="w-4 h-4 text-[var(--hh-accent)] shrink-0" />
                      <span className="font-mono text-xs truncate">{file.path}</span>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <Badge tone="neutral">{file.scope}</Badge>
                      <span className="text-[11px] text-[var(--hh-text-tertiary)] tabular-nums">{formatBytes(file.bytes)}</span>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>

          <section className="space-y-2">
            <h3 className="text-xs font-semibold text-[var(--hh-text-secondary)] uppercase tracking-wider m-0">
              已发现 Skills ({data.skills.length}) · 当前已激活 ({data.activatedSkills.length})
            </h3>
            {data.skills.length === 0 ? (
              <div className="p-4 rounded-xl border border-dashed border-[var(--hh-border)] text-xs text-[var(--hh-text-tertiary)]">
                未在 `.agents/skills`、`.agent/skills` 或用户配置目录中发现技能。
              </div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
                {data.skills.map(skill => {
                  const isActivated = activatedSet.has(`${skill.source}:${skill.name}`);
                  return (
                    <div
                      key={`${skill.source}:${skill.path}`}
                      data-skill-card={skill.name}
                      className={clsx(
                        'p-3.5 rounded-xl border bg-[var(--hh-bg-surface)] space-y-1.5',
                        isActivated ? 'border-[var(--hh-accent-border)]' : 'border-[var(--hh-border)]',
                      )}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-mono text-[13px] font-semibold text-[var(--hh-text-primary)] truncate">
                          /{skill.name}
                        </span>
                        <div className="flex items-center gap-1 shrink-0">
                          {isActivated && <Badge tone="accent">已激活</Badge>}
                          <Badge tone="neutral">{skill.source}</Badge>
                        </div>
                      </div>
                      <p className="m-0 text-xs text-[var(--hh-text-secondary)] line-clamp-2">
                        {skill.description || '无描述'}
                      </p>
                      <div className="font-mono text-[10.5px] text-[var(--hh-text-tertiary)] truncate" title={skill.path}>
                        {skill.path}
                      </div>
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

function HooksSection() {
  const activeSession = useSessionsStore(s => s.activeSession);
  const [status, setStatus] = useState<HooksStatusView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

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
    setBusy(true); setError(null); setNotice(null);
    try {
      await updateHooksConfig({ enabled });
      await load();
      setNotice(enabled ? '已启用 Hooks 生命周期执行' : '已关闭 Hooks（审批与沙箱约束仍继续生效）');
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  const toggleProjectTrust = async (trusted: boolean) => {
    if (!status?.project || !status.project.fingerprint) return;
    setBusy(true); setError(null); setNotice(null);
    try {
      await trustProjectHooks({
        projectRoot: status.project.projectRoot,
        fingerprint: status.project.fingerprint,
        trusted,
      });
      await load();
      setNotice(trusted ? '已信任当前项目 .helmharness/hooks.json 指纹' : '已撤销该项目 Hooks 信任');
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-5" data-extensions-hooks>
      <div className="flex items-start justify-between gap-4">
        <div>
          <h2 className="text-base font-semibold m-0">Hooks 生命周期</h2>
          <p className="text-xs text-[var(--hh-text-secondary)] mt-1 m-0">
            覆盖 10 个运行生命周期事件，普通工具与 Code Mode 子调用共用拦截门禁。项目级配置须显式信任 SHA-256 指纹后方可执行。
          </p>
        </div>
        <Button size="sm" variant="ghost" onClick={() => { void load(); }}>
          <RefreshCw className="w-3.5 h-3.5" />
        </Button>
      </div>

      {error && <div role="alert" className="text-xs text-[var(--hh-err)]">{error}</div>}
      {notice && <div role="status" className="text-xs text-[var(--hh-ok)]">{notice}</div>}

      {status && (
        <>
          <div className="p-4 rounded-xl border border-[var(--hh-border)] bg-[var(--hh-bg-surface)] flex items-center justify-between gap-4">
            <div>
              <div className="text-sm font-medium">启用 Hooks 生命周期引擎</div>
              <div className="text-xs text-[var(--hh-text-secondary)] mt-0.5">
                关闭后不会触发任何用户/项目 Hook 命令，Runtime 审批、沙箱和取消语义保持不变。
              </div>
            </div>
            <Switch
              aria-label="启用 Hooks 生命周期"
              checked={status.config.enabled}
              disabled={busy}
              onCheckedChange={checked => { void toggleEnabled(checked); }}
            />
          </div>

          {/* Project Hooks Trust Card */}
          <section className="p-4 rounded-xl border border-[var(--hh-border)] bg-[var(--hh-bg-surface)] space-y-3">
            <div className="flex items-start justify-between gap-3 flex-wrap">
              <div>
                <div className="text-sm font-semibold flex items-center gap-2">
                  <span>项目级配置（.helmharness/hooks.json）</span>
                  {status.project?.exists ? (
                    status.project.trusted ? (
                      <Badge tone="ok"><ShieldCheck className="w-3 h-3" /> 已信任</Badge>
                    ) : (
                      <Badge tone="warn"><ShieldAlert className="w-3 h-3" /> 未信任·已拦截</Badge>
                    )
                  ) : (
                    <Badge tone="neutral">未发现</Badge>
                  )}
                </div>
                {status.project && (
                  <div className="font-mono text-[11px] text-[var(--hh-text-tertiary)] mt-1 break-all">
                    {status.project.configPath}
                  </div>
                )}
              </div>

              {status.project?.exists && status.project.valid && (
                <div className="flex items-center gap-2">
                  {status.project.trusted ? (
                    <Button size="xs" variant="outline" disabled={busy} onClick={() => { void toggleProjectTrust(false); }}>
                      撤销信任
                    </Button>
                  ) : (
                    <Button size="xs" variant="primary" disabled={busy} onClick={() => { void toggleProjectTrust(true); }}>
                      信任当前 SHA-256 指纹
                    </Button>
                  )}
                </div>
              )}
            </div>

            {status.project?.fingerprint && (
              <div className="font-mono text-[11px] px-2.5 py-1.5 rounded bg-[var(--hh-bg-subtle)] text-[var(--hh-text-secondary)] break-all">
                SHA-256: {status.project.fingerprint}
              </div>
            )}

            {status.project?.parseError && (
              <div className="text-xs text-[var(--hh-err)]">配置解析失败：{status.project.parseError}</div>
            )}

            {status.project && status.project.rules.length > 0 && (
              <div className="space-y-1.5 pt-1">
                {status.project.rules.map(rule => (
                  <div key={rule.id} className="p-2.5 rounded-lg border border-[var(--hh-border)] bg-[var(--hh-bg-subtle)]/50 text-xs flex items-center justify-between gap-2 flex-wrap">
                    <div className="min-w-0">
                      <span className="font-semibold">{rule.name || rule.id}</span>
                      <span className="mx-1.5 text-[var(--hh-text-tertiary)]">·</span>
                      <Badge tone="accent">{rule.event}</Badge>
                      {rule.toolMatcher && <span className="ml-1.5 font-mono text-[11px] text-[var(--hh-text-secondary)]">matcher: {rule.toolMatcher}</span>}
                    </div>
                    <span className="font-mono text-[11px] text-[var(--hh-text-tertiary)] truncate max-w-xs">{rule.command}</span>
                  </div>
                ))}
              </div>
            )}
          </section>

          {/* Recent Execution Audit Logs */}
          <section className="space-y-2">
            <h3 className="text-xs font-semibold text-[var(--hh-text-secondary)] uppercase tracking-wider m-0">
              最近执行日志 ({status.recentLogs.length})
            </h3>
            {status.recentLogs.length === 0 ? (
              <div className="p-4 rounded-xl border border-dashed border-[var(--hh-border)] text-xs text-[var(--hh-text-tertiary)]">
                暂无 Hook 执行记录。
              </div>
            ) : (
              <div className="space-y-1.5">
                {status.recentLogs.slice(0, 20).map(log => (
                  <div key={log.executionId} className="p-2.5 rounded-lg border border-[var(--hh-border)] bg-[var(--hh-bg-surface)] text-xs flex items-center justify-between gap-2 flex-wrap">
                    <div className="flex items-center gap-2 min-w-0">
                      <Badge tone={log.blocked || log.outcome === 'error' || log.outcome === 'timeout' ? 'err' : log.outcome === 'untrusted_skipped' ? 'warn' : 'ok'}>
                        {log.outcome}
                      </Badge>
                      <span className="font-mono font-medium">{log.event}</span>
                      <span className="text-[var(--hh-text-secondary)] truncate">{log.hookId}</span>
                      {log.toolName && <span className="font-mono text-[11px] text-[var(--hh-text-tertiary)]">({log.toolName})</span>}
                    </div>
                    <span className="text-[11px] text-[var(--hh-text-tertiary)] tabular-nums">{formatDuration(log.durationMs)}</span>
                  </div>
                ))}
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
}

function ToolchainSection() {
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

  return (
    <div className="space-y-5" data-extensions-toolchain>
      <div>
        <h2 className="text-base font-semibold m-0">本地工具链与依赖健康状态</h2>
        <p className="text-xs text-[var(--hh-text-secondary)] mt-1 m-0">
          只读诊断文档处理 Worker（PDF / DOCX / XLSX / PPTX / LaTeX / OCR）及桌面辅助器就绪情况。
        </p>
      </div>
      {error && <div role="alert" className="text-xs text-[var(--hh-err)]">{error}</div>}

      {caps && (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <div className="p-4 rounded-xl border border-[var(--hh-border)] bg-[var(--hh-bg-surface)] space-y-2.5">
            <div className="text-xs font-semibold text-[var(--hh-text-secondary)]">命令行依赖</div>
            <div className="space-y-1.5">
              {Object.entries(caps.dependencies.commands).map(([name, ok]) => (
                <div key={name} className="flex items-center justify-between text-xs">
                  <span className="font-mono">{name}</span>
                  {ok ? (
                    <span className="inline-flex items-center gap-1 text-[var(--hh-ok)]"><CheckCircle2 className="w-3.5 h-3.5" /> 可用</span>
                  ) : (
                    <span className="inline-flex items-center gap-1 text-[var(--hh-text-tertiary)]"><XCircle className="w-3.5 h-3.5" /> 未安装</span>
                  )}
                </div>
              ))}
            </div>
          </div>

          <div className="p-4 rounded-xl border border-[var(--hh-border)] bg-[var(--hh-bg-surface)] space-y-2.5">
            <div className="text-xs font-semibold text-[var(--hh-text-secondary)]">Python 文档处理库</div>
            <div className="space-y-1.5">
              {Object.entries(caps.dependencies.pythonPackages).map(([name, ok]) => (
                <div key={name} className="flex items-center justify-between text-xs">
                  <span className="font-mono">{name}</span>
                  {ok ? (
                    <span className="inline-flex items-center gap-1 text-[var(--hh-ok)]"><CheckCircle2 className="w-3.5 h-3.5" /> 可用</span>
                  ) : (
                    <span className="inline-flex items-center gap-1 text-[var(--hh-text-tertiary)]"><XCircle className="w-3.5 h-3.5" /> 缺失</span>
                  )}
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {desktop && (
        <div className="p-4 rounded-xl border border-[var(--hh-border)] bg-[var(--hh-bg-surface)] flex items-center justify-between gap-3">
          <div>
            <div className="text-sm font-medium">macOS 物理桌面控制器</div>
            <div className="text-xs text-[var(--hh-text-secondary)] mt-0.5">
              当前全局控制模式：<span className="font-mono">{desktop.mode}</span> · 活跃连接会话：{desktop.sessions.length}
            </div>
          </div>
          <Badge tone={desktop.mode === 'human' ? 'warn' : 'ok'}>{desktop.mode}</Badge>
        </div>
      )}
    </div>
  );
}

const EXT_TABS: readonly { readonly id: ExtensionsTab; readonly label: string; readonly icon: React.ReactNode }[] = [
  { id: 'mcp', label: 'MCP 服务器', icon: <Plug className="w-4 h-4" /> },
  { id: 'skills', label: 'Skills 与规则', icon: <Sparkles className="w-4 h-4" /> },
  { id: 'hooks', label: 'Hooks 生命周期', icon: <Webhook className="w-4 h-4" /> },
  { id: 'toolchain', label: '本地工具链', icon: <Wrench className="w-4 h-4" /> },
];

export function ExtensionsHub() {
  const tab = useUiStore(s => s.extensionsTab);
  const openView = useUiStore(s => s.openView);

  return (
    <div className="h-full flex flex-col bg-[var(--hh-bg-canvas)]" data-extensions-hub>
      <header className="h-12 px-4 border-b border-[var(--hh-border)] flex items-center justify-between gap-3 shrink-0">
        <div className="flex items-center gap-3">
          <Button size="xs" variant="ghost" data-back-to-chat onClick={() => openView('chat')}>
            <ArrowLeft className="w-3.5 h-3.5" />
            返回对话
          </Button>
          <span className="w-px h-4 bg-[var(--hh-border)]" />
          <h1 className="text-[14px] font-semibold m-0">扩展中心</h1>
        </div>
      </header>

      <div className="flex-1 min-h-0 flex flex-col md:flex-row overflow-hidden">
        <nav className="md:w-52 p-3 border-b md:border-b-0 md:border-r border-[var(--hh-border)] flex md:flex-col gap-1 overflow-x-auto shrink-0">
          {EXT_TABS.map(item => (
            <button
              key={item.id}
              type="button"
              data-ext-tab={item.id}
              onClick={() => openView('extensions', item.id)}
              className={clsx(
                'flex items-center gap-2 px-3 py-2 rounded-lg text-[13px] whitespace-nowrap cursor-pointer',
                tab === item.id
                  ? 'bg-[var(--hh-bg-active)] text-[var(--hh-accent)] font-medium'
                  : 'text-[var(--hh-text-secondary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)]',
              )}
            >
              {item.icon}
              <span>{item.label}</span>
            </button>
          ))}
        </nav>

        <div className="flex-1 overflow-y-auto p-5 sm:p-7">
          <div className="max-w-3xl">
            {tab === 'mcp' && <McpSection />}
            {tab === 'skills' && <SkillsRulesSection />}
            {tab === 'hooks' && <HooksSection />}
            {tab === 'toolchain' && <ToolchainSection />}
          </div>
        </div>
      </div>
    </div>
  );
}
