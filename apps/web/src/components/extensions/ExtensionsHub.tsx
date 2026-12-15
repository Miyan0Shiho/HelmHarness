import { useCallback, useEffect, useState } from 'react';
import {
  Plus,
  Trash2,
  ShieldCheck,
  RefreshCw,
  CheckCircle2,
  XCircle,
  FileCode2,
  Pencil,
  Play,
  ChevronDown,
  ChevronRight,
  FileJson,
  AlertTriangle,
} from 'lucide-react';
import {
  activateSessionSkill,
  connectAllSessionMcp,
  connectSessionMcp,
  createMcpServer,
  deactivateSessionSkill,
  deleteMcpServer,
  disconnectSessionMcp,
  fetchDefaultInstructions,
  fetchDesktopManager,
  fetchFileCapabilities,
  fetchHooks,
  fetchMcpServers,
  fetchSessionInstructions,
  fetchSessionMcp,
  testHookRule,
  trustMcpServer,
  trustProjectHooks,
  updateHooksConfig,
  updateMcpServer,
} from '../../api/endpoints.ts';
import { describeError } from '../../api/client.ts';
import type {
  DesktopManagerView,
  FileCapabilitiesView,
  HookRule,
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
import { Badge, Button, Input, ModalDialog, SelectField, Switch, Textarea } from '../ui/primitives.tsx';

const TRANSPORT_OPTIONS = [
  { value: 'stdio', label: '本地进程（stdio）' },
  { value: 'http', label: 'HTTP 服务（Streamable HTTP）' },
] as const;

const HOOK_EVENT_OPTIONS = [
  { value: 'PreToolUse', label: '工具执行前 (PreToolUse)' },
  { value: 'PostToolUse', label: '工具执行后 (PostToolUse)' },
  { value: 'UserPromptSubmit', label: '用户提交后 (UserPromptSubmit)' },
  { value: 'Stop', label: '回合结束 (Stop)' },
] as const;

const HOOK_MODE_OPTIONS = [
  { value: 'sync', label: '同步阻塞 (sync)' },
  { value: 'async', label: '异步通知 (async)' },
] as const;

function parseKeyValueLines(raw: string, separator: '=' | ':'): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const idx = trimmed.indexOf(separator);
    if (idx <= 0) continue;
    const key = trimmed.slice(0, idx).trim();
    const value = trimmed.slice(idx + 1).trim();
    if (key) out[key] = value;
  }
  return out;
}

export function McpSection() {
  const sessions = useSessionsStore(s => s.sessions);
  const activeSessionId = useSessionsStore(s => s.activeSessionId);
  const [selectedSessionId, setSelectedSessionId] = useState<string>(activeSessionId ?? sessions[0]?.sessionId ?? '');
  const [servers, setServers] = useState<McpServerConfigView[]>([]);
  const [sessionMcp, setSessionMcp] = useState<McpSessionView | null>(null);
  const [modalOpen, setModalOpen] = useState(false);
  const [editingServer, setEditingServer] = useState<McpServerConfigView | null>(null);
  const [importJsonOpen, setImportJsonOpen] = useState(false);
  const [importJsonText, setImportJsonText] = useState('');
  const [deleteTarget, setDeleteTarget] = useState<McpServerConfigView | null>(null);

  const [transportType, setTransportType] = useState<'stdio' | 'http'>('stdio');
  const [id, setId] = useState('');
  const [label, setLabel] = useState('');
  const [command, setCommand] = useState('');
  const [argsText, setArgsText] = useState('');
  const [cwd, setCwd] = useState('');
  const [envText, setEnvText] = useState('');
  const [url, setUrl] = useState('');
  const [headersText, setHeadersText] = useState('');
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

  const resetForm = () => {
    setEditingServer(null);
    setTransportType('stdio');
    setId('');
    setLabel('');
    setCommand('');
    setArgsText('');
    setCwd('');
    setEnvText('');
    setUrl('');
    setHeadersText('');
    setError(null);
  };

  const openCreateModal = () => {
    resetForm();
    setModalOpen(true);
  };

  const openEditModal = (srv: McpServerConfigView) => {
    setEditingServer(srv);
    setId(srv.id);
    setLabel(srv.label ?? '');
    if (srv.transport.type === 'stdio') {
      setTransportType('stdio');
      setCommand(srv.transport.command);
      setArgsText(srv.transport.args.join(' '));
      setCwd(srv.transport.cwd ?? '');
      setEnvText('');
      setUrl('');
      setHeadersText('');
    } else {
      setTransportType('http');
      setUrl(srv.transport.url);
      setHeadersText('');
      setCommand('');
      setArgsText('');
      setCwd('');
      setEnvText('');
    }
    setError(null);
    setModalOpen(true);
  };

  const handleSave = async () => {
    setBusy(true);
    setError(null);
    try {
      const env = parseKeyValueLines(envText, '=');
      const headers = parseKeyValueLines(headersText, ':');
      const transport = transportType === 'stdio'
        ? {
          type: 'stdio' as const,
          command: command.trim(),
          args: argsText.trim() ? argsText.trim().split(/\s+/) : [],
          ...(cwd.trim() ? { cwd: cwd.trim() } : {}),
          ...(Object.keys(env).length > 0 ? { env } : {}),
        }
        : {
          type: 'http' as const,
          url: url.trim(),
          ...(Object.keys(headers).length > 0 ? { headers } : {}),
        };

      if (editingServer) {
        await updateMcpServer(editingServer.id, {
          ...(label.trim() ? { label: label.trim() } : { label: null }),
          transport,
        });
        toast.success('已更新 MCP 服务配置（配置变更需重新信任）');
      } else {
        await createMcpServer({
          id: id.trim(),
          ...(label.trim() ? { label: label.trim() } : {}),
          transport,
        });
        toast.success('已添加 MCP 服务，信任后即可连接');
      }
      resetForm();
      setModalOpen(false);
      await load();
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  const handleImportJson = async () => {
    setBusy(true);
    setError(null);
    try {
      const parsed = JSON.parse(importJsonText) as Record<string, unknown>;
      const map = (parsed.mcpServers && typeof parsed.mcpServers === 'object'
        ? parsed.mcpServers
        : parsed) as Record<string, Record<string, unknown>>;
      const entries = Object.entries(map).filter(([, cfg]) => cfg && typeof cfg === 'object');
      if (entries.length === 0) {
        throw new Error('JSON 中未找到任何 MCP 服务定义（支持 mcpServers 格式）');
      }
      let imported = 0;
      for (const [srvId, cfg] of entries) {
        const transport = typeof cfg.url === 'string'
          ? {
            type: 'http',
            url: cfg.url,
            ...(cfg.headers && typeof cfg.headers === 'object' ? { headers: cfg.headers } : {}),
          }
          : {
            type: 'stdio',
            command: String(cfg.command ?? ''),
            args: Array.isArray(cfg.args) ? cfg.args.map(String) : [],
            ...(typeof cfg.cwd === 'string' ? { cwd: cfg.cwd } : {}),
            ...(cfg.env && typeof cfg.env === 'object' ? { env: cfg.env } : {}),
          };
        await createMcpServer({ id: srvId, transport });
        imported += 1;
      }
      setImportJsonText('');
      setImportJsonOpen(false);
      toast.success(`已导入 ${imported} 个 MCP 服务，请核对后点击信任`);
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
            接入外部工具与数据源，支持编辑、JSON 导入，信任后即可供对话调用。
          </p>
        </div>
        <div className="flex items-center gap-1.5">
          <Button size="sm" variant="secondary" onClick={() => { setError(null); setImportJsonOpen(true); }}>
            <FileJson className="w-3.5 h-3.5" /> 导入 JSON
          </Button>
          <Button size="sm" variant="primary" data-mcp-add onClick={openCreateModal}>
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

      {error && !modalOpen && !importJsonOpen && (
        <div role="alert" className="text-[12px] text-[var(--hh-err)]">{error}</div>
      )}

      {servers.length === 0 ? (
        <div className="py-12 text-center text-[12px] text-[var(--hh-text-tertiary)]">
          尚未添加任何 MCP 服务，点击右上角「添加服务」或「导入 JSON」接入外部工具。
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
                    {srv.transport.type === 'stdio' && (srv.transport.cwd || srv.transport.envKeys.length > 0) && (
                      <div className="mt-0.5 text-[11px] text-[var(--hh-text-tertiary)] font-mono">
                        {srv.transport.cwd ? `cwd: ${srv.transport.cwd}` : ''}
                        {srv.transport.cwd && srv.transport.envKeys.length > 0 ? ' · ' : ''}
                        {srv.transport.envKeys.length > 0 ? `env: ${srv.transport.envKeys.join(', ')}` : ''}
                      </div>
                    )}
                    {srv.transport.type === 'http' && srv.transport.headerKeys.length > 0 && (
                      <div className="mt-0.5 text-[11px] text-[var(--hh-text-tertiary)] font-mono">
                        headers: {srv.transport.headerKeys.join(', ')}
                      </div>
                    )}
                  </div>

                  <div className="flex items-center gap-1.5 flex-wrap">
                    {srv.trust !== 'trusted' ? (
                      <Button size="xs" variant="primary" data-mcp-trust={srv.id} disabled={busy} onClick={() => { void handleTrust(srv, true); }}>
                        <ShieldCheck className="w-3.5 h-3.5" /> 信任
                      </Button>
                    ) : (
                      <Button size="xs" variant="outline" data-mcp-trust={srv.id} disabled={busy} onClick={() => { void handleTrust(srv, false); }}>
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
                    <Button size="xs" variant="ghost" disabled={busy} onClick={() => openEditModal(srv)} title="编辑">
                      <Pencil className="w-3.5 h-3.5" />
                    </Button>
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

      {/* Add / Edit MCP Server ModalDialog */}
      <ModalDialog
        open={modalOpen}
        onOpenChange={open => { setModalOpen(open); if (!open) resetForm(); }}
        title={editingServer ? `编辑 MCP 服务：${editingServer.id}` : '添加 MCP 服务'}
        description="支持本地命令行进程（stdio）或 HTTP 端点。"
        footer={
          <>
            <Button variant="ghost" onClick={() => setModalOpen(false)}>取消</Button>
            <Button
              variant="primary"
              disabled={busy || (!editingServer && !id.trim()) || (transportType === 'stdio' ? !command.trim() : !url.trim())}
              onClick={() => { void handleSave(); }}
            >
              {busy ? '保存中…' : '保存'}
            </Button>
          </>
        }
      >
        <div className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <label className="text-[12px] font-medium text-[var(--hh-text-secondary)]">服务标识</label>
              <Input
                value={id}
                disabled={Boolean(editingServer)}
                onChange={e => setId(e.target.value)}
                placeholder="如 filesystem 或 docs"
              />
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
              onValueChange={v => setTransportType(v as 'stdio' | 'http')}
              options={TRANSPORT_OPTIONS}
            />
          </div>
          {transportType === 'stdio' ? (
            <>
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
              <div className="space-y-1.5">
                <label className="text-[12px] font-medium text-[var(--hh-text-secondary)]">工作目录（可选）</label>
                <Input value={cwd} onChange={e => setCwd(e.target.value)} placeholder="留空默认使用当前会话工作区" className="font-mono" />
              </div>
              <div className="space-y-1.5">
                <label className="text-[12px] font-medium text-[var(--hh-text-secondary)]">
                  环境变量（可选，每行 KEY=VALUE{editingServer ? '；留空保持不变' : ''}）
                </label>
                <Textarea
                  rows={3}
                  value={envText}
                  onChange={e => setEnvText(e.target.value)}
                  placeholder="GITHUB_TOKEN=ghp_..."
                  className="font-mono text-[12px]"
                />
              </div>
            </>
          ) : (
            <>
              <div className="space-y-1.5">
                <label className="text-[12px] font-medium text-[var(--hh-text-secondary)]">服务地址</label>
                <Input value={url} onChange={e => setUrl(e.target.value)} placeholder="http://127.0.0.1:8080/mcp" className="font-mono" />
              </div>
              <div className="space-y-1.5">
                <label className="text-[12px] font-medium text-[var(--hh-text-secondary)]">
                  请求头（可选，每行 Header: Value{editingServer ? '；留空保持不变' : ''}）
                </label>
                <Textarea
                  rows={3}
                  value={headersText}
                  onChange={e => setHeadersText(e.target.value)}
                  placeholder="Authorization: Bearer ..."
                  className="font-mono text-[12px]"
                />
              </div>
            </>
          )}
          {error && <div role="alert" className="text-[12px] text-[var(--hh-err)]">{error}</div>}
        </div>
      </ModalDialog>

      {/* Paste JSON Import Modal */}
      <ModalDialog
        open={importJsonOpen}
        onOpenChange={setImportJsonOpen}
        title="从 JSON 导入 MCP 服务"
        description='支持直接粘贴 Claude / Cursor 风格的 {"mcpServers": { ... }} 配置片段。'
        footer={
          <>
            <Button variant="ghost" onClick={() => setImportJsonOpen(false)}>取消</Button>
            <Button variant="primary" disabled={busy || !importJsonText.trim()} onClick={() => { void handleImportJson(); }}>
              {busy ? '导入中…' : '导入'}
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          <Textarea
            rows={8}
            value={importJsonText}
            onChange={e => setImportJsonText(e.target.value)}
            placeholder={'{\n  "mcpServers": {\n    "filesystem": {\n      "command": "npx",\n      "args": ["-y", "@modelcontextprotocol/server-filesystem", "."]\n    }\n  }\n}'}
            className="font-mono text-[12px]"
          />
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
  const [togglingSkill, setTogglingSkill] = useState<string | null>(null);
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

  const toggleSkill = async (skillName: string, currentlyActive: boolean) => {
    if (!activeSessionId) return;
    setTogglingSkill(skillName);
    setError(null);
    try {
      const updated = currentlyActive
        ? await deactivateSessionSkill(activeSessionId, skillName)
        : await activateSessionSkill(activeSessionId, skillName);
      setData(updated);
      toast.success(currentlyActive ? `已停用 /${skillName}` : `已在当前会话启用 /${skillName}`);
    } catch (err) {
      setError(describeError(err));
    } finally {
      setTogglingSkill(null);
    }
  };

  const activatedSet = new Set(data?.activatedSkills.map(s => `${s.source}:${s.name}`) ?? []);

  return (
    <div className="space-y-6" data-extensions-skills>
      <div className="flex items-start justify-between gap-4">
        <div>
          <h2 className="text-[18px] font-semibold m-0 tracking-tight">技能与规则</h2>
          <p className="text-[13px] text-[var(--hh-text-secondary)] mt-1 m-0">
            自动发现项目与全局 ~/.agents / ~/.claude / ~/.codex 规则和技能，并支持当前会话一键启停。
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

          {(data.skillDiagnostics.length > 0 || data.skillConflicts.length > 0) && (
            <section className="rounded-[8px] border border-[var(--hh-warn-border)] bg-[var(--hh-warn-bg)]/50 p-3 space-y-1.5 text-[12px]">
              <div className="flex items-center gap-1.5 font-medium text-[var(--hh-warn)]">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                <span>发现 {data.skillDiagnostics.length + data.skillConflicts.length} 项技能告警</span>
              </div>
              {data.skillConflicts.map(c => (
                <div key={c.name} className="text-[11px] text-[var(--hh-text-secondary)]">
                  同名技能 <span className="font-mono">/{c.name}</span>：已采用 {c.winner.label}，覆盖 {c.shadowed.map(s => s.label).join('、')}
                </div>
              ))}
              {data.skillDiagnostics.slice(0, 5).map((d, idx) => (
                <div key={`${d.path}:${idx}`} className="text-[11px] text-[var(--hh-text-secondary)]">
                  [{d.code}] {d.message}
                </div>
              ))}
            </section>
          )}

          <section className="space-y-2.5">
            <h3 className="text-[13px] font-medium text-[var(--hh-text-primary)] m-0">
              项目与全局规则 · {data.agents.length}
            </h3>
            {data.agents.length === 0 ? (
              <div className="py-3 text-[12px] text-[var(--hh-text-tertiary)]">
                当前工作区未发现 AGENTS.md / CLAUDE.md 规则文件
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
                未发现可用技能，可在工作区 .agents/skills 或 ~/.agents/skills 目录中添加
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
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="font-mono text-[13px] font-semibold text-[var(--hh-text-primary)]">
                            /{skill.name}
                          </span>
                          <Badge tone="neutral">{formatSkillSource(skill.source)}</Badge>
                          {isActivated && <Badge tone="accent">已启用</Badge>}
                        </div>
                        <p className="m-0 text-[12px] text-[var(--hh-text-secondary)]">
                          {skill.description || '无描述'}
                        </p>
                        <div className="font-mono text-[11px] text-[var(--hh-text-tertiary)] truncate" title={skill.path}>
                          {relativeToRoot(skill.path, data.projectRoot)}
                        </div>
                      </div>
                      {activeSessionId && (
                        <Button
                          size="xs"
                          variant={isActivated ? 'outline' : 'secondary'}
                          disabled={togglingSkill === skill.name}
                          onClick={() => { void toggleSkill(skill.name, isActivated); }}
                          className="shrink-0"
                        >
                          {isActivated ? '停用' : '启用'}
                        </Button>
                      )}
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

interface HookTestResultView {
  readonly hookId: string;
  readonly outcome: string;
  readonly blocked: boolean;
  readonly reason: string | null;
  readonly additionalContext: string | null;
  readonly stdoutPreview: string;
  readonly stderrPreview: string;
  readonly errorMessage: string | null;
  readonly durationMs: number;
}

export function HooksSection() {
  const activeSession = useSessionsStore(s => s.activeSession);
  const [status, setStatus] = useState<HooksStatusView | null>(null);
  const [busy, setBusy] = useState(false);
  const [testingRuleId, setTestingRuleId] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<HookTestResultView | null>(null);
  const [expandedLogId, setExpandedLogId] = useState<string | null>(null);
  const [ruleModalOpen, setRuleModalOpen] = useState(false);
  const [editingRuleId, setEditingRuleId] = useState<string | null>(null);
  const [ruleName, setRuleName] = useState('');
  const [ruleEvent, setRuleEvent] = useState('PreToolUse');
  const [ruleMatcher, setRuleMatcher] = useState('');
  const [ruleCommand, setRuleCommand] = useState('');
  const [ruleMode, setRuleMode] = useState<'sync' | 'async'>('sync');
  const [ruleTimeoutMs, setRuleTimeoutMs] = useState('5000');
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

  const openCreateRule = () => {
    setEditingRuleId(null);
    setRuleName('');
    setRuleEvent('PreToolUse');
    setRuleMatcher('');
    setRuleCommand('');
    setRuleMode('sync');
    setRuleTimeoutMs('5000');
    setError(null);
    setRuleModalOpen(true);
  };

  const openEditRule = (rule: HookRule) => {
    setEditingRuleId(rule.id);
    setRuleName(rule.name ?? '');
    setRuleEvent(rule.event);
    setRuleMatcher(rule.toolMatcher ?? '');
    setRuleCommand(rule.command);
    setRuleMode(rule.mode);
    setRuleTimeoutMs(String(rule.timeoutMs));
    setError(null);
    setRuleModalOpen(true);
  };

  const saveUserRules = async (nextRules: readonly HookRule[], successMsg: string) => {
    setBusy(true); setError(null);
    try {
      await updateHooksConfig({ userRules: nextRules });
      await load();
      toast.success(successMsg);
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  const handleSaveRule = async () => {
    if (!status || !ruleCommand.trim()) return;
    const timeout = Math.max(500, Math.min(60_000, Number(ruleTimeoutMs) || 5000));
    const existing = status.config.userRules;
    const nextRule: HookRule = {
      id: editingRuleId ?? `user-${Date.now().toString(36)}`,
      ...(ruleName.trim() ? { name: ruleName.trim() } : {}),
      event: ruleEvent,
      ...(ruleMatcher.trim() ? { toolMatcher: ruleMatcher.trim() } : {}),
      command: ruleCommand.trim(),
      mode: ruleMode,
      timeoutMs: timeout,
      enabled: true,
    };
    const nextRules = editingRuleId
      ? existing.map(r => (r.id === editingRuleId ? { ...nextRule, enabled: r.enabled } : r))
      : [...existing, nextRule];
    await saveUserRules(nextRules, editingRuleId ? '已更新用户钩子规则' : '已添加用户钩子规则');
    setRuleModalOpen(false);
  };

  const handleToggleRuleEnabled = async (ruleId: string, enabled: boolean) => {
    if (!status) return;
    const nextRules = status.config.userRules.map(r => (r.id === ruleId ? { ...r, enabled } : r));
    await saveUserRules(nextRules, enabled ? '已启用该规则' : '已停用该规则');
  };

  const handleDeleteRule = async (ruleId: string) => {
    if (!status) return;
    const nextRules = status.config.userRules.filter(r => r.id !== ruleId);
    await saveUserRules(nextRules, '已删除用户钩子规则');
  };

  const handleTestRule = async (rule: HookRule) => {
    setTestingRuleId(rule.id);
    setError(null);
    try {
      const res = await testHookRule({
        rule,
        ...(activeSession?.cwd ? { cwd: activeSession.cwd } : {}),
      });
      setTestResult({ hookId: rule.id, ...res });
    } catch (err) {
      setError(describeError(err));
    } finally {
      setTestingRuleId(null);
    }
  };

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
      <div className="flex items-start justify-between gap-4 flex-wrap">
        <div>
          <h2 className="text-[18px] font-semibold m-0 tracking-tight">钩子规则</h2>
          <p className="text-[13px] text-[var(--hh-text-secondary)] mt-1 m-0">
            在工具执行前后自动运行自定义检查脚本，支持参数改写、拦截与试运行验证。
          </p>
        </div>
        <div className="flex items-center gap-1.5">
          <Button size="sm" variant="primary" data-hooks-add-rule onClick={openCreateRule}>
            <Plus className="w-3.5 h-3.5" /> 新建规则
          </Button>
          <Button size="sm" variant="ghost" onClick={() => { void load(); }} title="刷新">
            <RefreshCw className="w-3.5 h-3.5" />
          </Button>
        </div>
      </div>

      {error && !ruleModalOpen && <div role="alert" className="text-[12px] text-[var(--hh-err)]">{error}</div>}

      {testResult && (
        <div
          data-hook-test-result
          className="rounded-[8px] border border-[var(--hh-border-strong)] bg-[var(--hh-bg-subtle)] p-3.5 space-y-2 text-[12px]"
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Badge tone={testResult.blocked ? 'err' : testResult.outcome === 'ok' ? 'ok' : 'warn'}>
                {testResult.blocked ? '已拦截' : formatHookOutcome(testResult.outcome).label}
              </Badge>
              <span className="font-mono text-[11px] text-[var(--hh-text-secondary)]">试运行：{testResult.hookId}</span>
              <span className="text-[11px] text-[var(--hh-text-tertiary)] tabular-nums">{formatDuration(testResult.durationMs)}</span>
            </div>
            <button
              type="button"
              onClick={() => setTestResult(null)}
              className="text-[11px] text-[var(--hh-text-tertiary)] hover:text-[var(--hh-text-primary)] cursor-pointer"
            >
              关闭
            </button>
          </div>
          {testResult.reason && <div className="text-[var(--hh-text-primary)]">原因：{testResult.reason}</div>}
          {testResult.additionalContext && <div className="text-[var(--hh-text-secondary)]">注入上下文：{testResult.additionalContext}</div>}
          {testResult.errorMessage && <div className="text-[var(--hh-err)]">错误：{testResult.errorMessage}</div>}
          {testResult.stdoutPreview && (
            <pre className="m-0 p-2 rounded bg-[var(--hh-bg-canvas)] border border-[var(--hh-border)] text-[11px] font-mono overflow-x-auto max-h-32">
              {testResult.stdoutPreview}
            </pre>
          )}
          {testResult.stderrPreview && (
            <pre className="m-0 p-2 rounded bg-[var(--hh-err-bg)] text-[var(--hh-err)] text-[11px] font-mono overflow-x-auto max-h-24">
              {testResult.stderrPreview}
            </pre>
          )}
        </div>
      )}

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

          {/* User Rules CRUD Section */}
          <section className="py-4 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <div className="text-[13px] font-medium text-[var(--hh-text-primary)]">
                用户全局规则 · {status.config.userRules.length}
              </div>
            </div>
            {status.config.userRules.length === 0 ? (
              <div className="text-[12px] text-[var(--hh-text-tertiary)]">
                暂无用户自定义规则，点击右上角「新建规则」添加。
              </div>
            ) : (
              <div className="divide-y divide-[var(--hh-border)] border-t border-[var(--hh-border)]">
                {status.config.userRules.map(rule => (
                  <div key={rule.id} data-hook-user-rule={rule.id} className="py-3 space-y-1.5">
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <div className="flex items-center gap-2 min-w-0 flex-wrap">
                        <span className="text-[13px] font-medium text-[var(--hh-text-primary)]">{rule.name || rule.id}</span>
                        <Badge tone="neutral">{formatHookEvent(rule.event)}</Badge>
                        {rule.toolMatcher && <span className="font-mono text-[11px] text-[var(--hh-text-tertiary)]">{rule.toolMatcher}</span>}
                        <Badge tone="neutral">{rule.mode}</Badge>
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0">
                        <Switch
                          aria-label={`启用规则 ${rule.name || rule.id}`}
                          checked={rule.enabled}
                          disabled={busy}
                          onCheckedChange={v => { void handleToggleRuleEnabled(rule.id, v); }}
                        />
                        <Button
                          size="xs"
                          variant="secondary"
                          data-hook-test-btn={rule.id}
                          disabled={testingRuleId === rule.id}
                          onClick={() => { void handleTestRule(rule); }}
                          title="试运行"
                        >
                          <Play className="w-3 h-3" /> 试运行
                        </Button>
                        <Button size="xs" variant="ghost" disabled={busy} onClick={() => openEditRule(rule)} title="编辑">
                          <Pencil className="w-3.5 h-3.5" />
                        </Button>
                        <Button size="xs" variant="ghost" disabled={busy} onClick={() => { void handleDeleteRule(rule.id); }} title="删除">
                          <Trash2 className="w-3.5 h-3.5 text-[var(--hh-err)]" />
                        </Button>
                      </div>
                    </div>
                    <div className="font-mono text-[11px] text-[var(--hh-text-secondary)] break-all">
                      {rule.command}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>

          {/* Project Hooks Section */}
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
                    <div className="flex items-center gap-2">
                      <span className="font-mono text-[11px] text-[var(--hh-text-tertiary)] truncate max-w-xs">{rule.command}</span>
                      <Button
                        size="xs"
                        variant="ghost"
                        disabled={testingRuleId === rule.id}
                        onClick={() => { void handleTestRule(rule); }}
                        title="试运行"
                      >
                        <Play className="w-3 h-3" />
                      </Button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </section>

          {/* Expandable Execution Logs */}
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
                  const expanded = expandedLogId === log.executionId;
                  return (
                    <div key={log.executionId} className="py-2 text-[12px]">
                      <button
                        type="button"
                        onClick={() => setExpandedLogId(expanded ? null : log.executionId)}
                        className="w-full flex items-center justify-between gap-2 text-left cursor-pointer hover:text-[var(--hh-text-primary)]"
                      >
                        <div className="flex items-center gap-2 min-w-0">
                          {expanded ? <ChevronDown className="w-3 h-3 shrink-0" /> : <ChevronRight className="w-3 h-3 shrink-0" />}
                          <Badge tone={outcome.tone}>{outcome.label}</Badge>
                          <span className="text-[var(--hh-text-primary)]" title={log.event}>{formatHookEvent(log.event)}</span>
                          {log.toolName && <span className="font-mono text-[11px] text-[var(--hh-text-secondary)]">{log.toolName}</span>}
                          <span className="text-[var(--hh-text-tertiary)] font-mono text-[11px] truncate">{log.hookId}</span>
                        </div>
                        <span className="text-[11px] text-[var(--hh-text-tertiary)] tabular-nums shrink-0">{formatDuration(log.durationMs)}</span>
                      </button>
                      {expanded && (
                        <div className="mt-2 ml-5 p-2.5 rounded-[6px] bg-[var(--hh-bg-subtle)] border border-[var(--hh-border)] space-y-1.5 text-[11px]">
                          {log.reason && <div className="text-[var(--hh-text-primary)]">原因：{log.reason}</div>}
                          {log.errorMessage && <div className="text-[var(--hh-err)]">错误：{log.errorMessage}</div>}
                          {log.stdoutPreview && (
                            <pre className="m-0 p-1.5 rounded bg-[var(--hh-bg-canvas)] font-mono overflow-x-auto max-h-28">{log.stdoutPreview}</pre>
                          )}
                          {log.stderrPreview && (
                            <pre className="m-0 p-1.5 rounded bg-[var(--hh-err-bg)] text-[var(--hh-err)] font-mono overflow-x-auto max-h-24">{log.stderrPreview}</pre>
                          )}
                          {!log.reason && !log.errorMessage && !log.stdoutPreview && !log.stderrPreview && (
                            <div className="text-[var(--hh-text-tertiary)]">无额外输出（addedContextChars: {log.addedContextChars}）</div>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </div>
      )}

      {/* Create / Edit Hook Rule Modal */}
      <ModalDialog
        open={ruleModalOpen}
        onOpenChange={setRuleModalOpen}
        title={editingRuleId ? '编辑用户钩子规则' : '新建用户钩子规则'}
        description="钩子命令通过 stdin 接收事件 JSON，stdout 输出 JSON 可控制拦截、原因或参数改写。"
        footer={
          <>
            <Button variant="ghost" onClick={() => setRuleModalOpen(false)}>取消</Button>
            <Button variant="primary" data-hook-save-rule disabled={busy || !ruleCommand.trim()} onClick={() => { void handleSaveRule(); }}>
              {busy ? '保存中…' : '保存规则'}
            </Button>
          </>
        }
      >
        <div className="space-y-3.5">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <label className="text-[12px] font-medium text-[var(--hh-text-secondary)]">规则名称</label>
              <Input data-hook-rule-name value={ruleName} onChange={e => setRuleName(e.target.value)} placeholder="如：禁止提交敏感词" />
            </div>
            <div className="space-y-1.5">
              <label className="text-[12px] font-medium text-[var(--hh-text-secondary)]">触发时机</label>
              <SelectField value={ruleEvent} onValueChange={setRuleEvent} options={HOOK_EVENT_OPTIONS} />
            </div>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div className="space-y-1.5">
              <label className="text-[12px] font-medium text-[var(--hh-text-secondary)]">工具匹配（正则可选）</label>
              <Input value={ruleMatcher} onChange={e => setRuleMatcher(e.target.value)} placeholder="如 shell|write_file" className="font-mono" />
            </div>
            <div className="space-y-1.5">
              <label className="text-[12px] font-medium text-[var(--hh-text-secondary)]">执行模式</label>
              <SelectField value={ruleMode} onValueChange={v => setRuleMode(v as 'sync' | 'async')} options={HOOK_MODE_OPTIONS} />
            </div>
            <div className="space-y-1.5">
              <label className="text-[12px] font-medium text-[var(--hh-text-secondary)]">超时 (ms)</label>
              <Input type="number" value={ruleTimeoutMs} onChange={e => setRuleTimeoutMs(e.target.value)} className="font-mono tabular-nums" />
            </div>
          </div>
          <div className="space-y-1.5">
            <label className="text-[12px] font-medium text-[var(--hh-text-secondary)]">Shell 命令</label>
            <Textarea
              data-hook-rule-command
              rows={3}
              value={ruleCommand}
              onChange={e => setRuleCommand(e.target.value)}
              placeholder={'printf \'{"additionalContext":"ok"}\''}
              className="font-mono text-[12px]"
            />
          </div>
          {error && <div role="alert" className="text-[12px] text-[var(--hh-err)]">{error}</div>}
        </div>
      </ModalDialog>
    </div>
  );
}

export function ToolchainSection() {
  const [caps, setCaps] = useState<FileCapabilitiesView | null>(null);
  const [desktop, setDesktop] = useState<DesktopManagerView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [c, d] = await Promise.all([
        fetchFileCapabilities(),
        fetchDesktopManager().catch(() => null),
      ]);
      setCaps(c);
      setDesktop(d);
    } catch (err) {
      setError(describeError(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const desktopMode = desktop ? formatDesktopMode(desktop.mode) : null;

  return (
    <div className="space-y-6" data-extensions-toolchain>
      <div className="flex items-start justify-between gap-4">
        <div>
          <h2 className="text-[18px] font-semibold m-0 tracking-tight">本地环境</h2>
          <p className="text-[13px] text-[var(--hh-text-secondary)] mt-1 m-0">
            检测文档处理工具链与桌面辅助组件是否就绪。
          </p>
        </div>
        <Button size="sm" variant="ghost" disabled={loading} onClick={() => { void load(); }} title="重新检测">
          <RefreshCw className="w-3.5 h-3.5" />
        </Button>
      </div>
      {error && <div role="alert" className="text-[12px] text-[var(--hh-err)]">{error}</div>}

      {loading && !caps && (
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
