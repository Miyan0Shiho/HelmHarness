import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Plus,
  Search,
  ChevronDown,
  ChevronRight,
  MoreHorizontal,
  Pencil,
  Trash2,
  Blocks,
  Settings,
  PanelLeftClose,
  AlertCircle,
} from 'lucide-react';
import { clsx } from 'clsx';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import type { SessionRecord } from '../../api/types.ts';
import { describeError } from '../../api/client.ts';
import { useSessionsStore } from '../../stores/sessions-store.ts';
import { useSystemStore } from '../../stores/system-store.ts';
import { useUiStore } from '../../stores/ui-store.ts';
import { toast } from '../../stores/toast-store.ts';
import { formatRelativeTime, isImeComposing, pathBasename } from '../../lib/format.ts';
import { Button, HelmMark, Input, ModalDialog } from '../ui/primitives.tsx';

export function LeftSidebar({
  onCloseMobile,
  onCollapse,
}: {
  readonly onCloseMobile?: () => void;
  readonly onCollapse?: () => void;
}) {
  const sessions = useSessionsStore(s => s.sessions);
  const activeSessionId = useSessionsStore(s => s.activeSessionId);
  const activeActivity = useSessionsStore(s => s.activity);
  const activeApprovals = useSessionsStore(s => s.approvals);
  const selectSession = useSessionsStore(s => s.selectSession);
  const createNewSession = useSessionsStore(s => s.createNewSession);
  const renameSession = useSessionsStore(s => s.renameActiveOrTargetSession);
  const deleteSession = useSessionsStore(s => s.deleteTargetSession);

  const info = useSystemStore(s => s.info);
  const mainView = useUiStore(s => s.mainView);
  const openView = useUiStore(s => s.openView);
  const toggleLeftSidebar = useUiStore(s => s.toggleLeftSidebar);
  const recentCwds = useUiStore(s => s.recentCwds);
  const rememberCwd = useUiStore(s => s.rememberCwd);

  const [query, setQuery] = useState('');
  const [collapsedDirs, setCollapsedDirs] = useState<Record<string, boolean>>({});
  const [newOpen, setNewOpen] = useState(false);
  const [newCwd, setNewCwd] = useState('');
  const [newTitle, setNewTitle] = useState('');
  const [newBusy, setNewBusy] = useState(false);
  const [newError, setNewError] = useState<string | null>(null);

  const [renameTarget, setRenameTarget] = useState<SessionRecord | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [renameBusy, setRenameBusy] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<SessionRecord | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);

  const unconfigured = info !== null && !info.demo && !info.configured;

  const grouped = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const filtered = needle === ''
      ? sessions
      : sessions.filter(s =>
        (s.title ?? '').toLowerCase().includes(needle) ||
        s.cwd.toLowerCase().includes(needle) ||
        s.sessionId.toLowerCase().includes(needle),
      );
    const map = new Map<string, SessionRecord[]>();
    for (const s of filtered) {
      const list = map.get(s.cwd);
      if (list) list.push(s);
      else map.set(s.cwd, [s]);
    }
    return [...map.entries()];
  }, [sessions, query]);

  const openNewModal = useCallback(() => {
    setNewCwd(prev => prev || info?.defaultWorkspace || '');
    setNewTitle('');
    setNewError(null);
    setNewOpen(true);
  }, [info?.defaultWorkspace]);

  useEffect(() => {
    const onNew = () => openNewModal();
    const onFocusSearch = () => {
      window.setTimeout(() => {
        searchRef.current?.focus();
        searchRef.current?.select();
      }, 40);
    };
    window.addEventListener('hh:new-session', onNew);
    window.addEventListener('hh:focus-search', onFocusSearch);
    return () => {
      window.removeEventListener('hh:new-session', onNew);
      window.removeEventListener('hh:focus-search', onFocusSearch);
    };
  }, [openNewModal]);

  const quickCreateInDir = async (cwd: string) => {
    setActionError(null);
    try {
      const created = await createNewSession({ cwd });
      rememberCwd(created.cwd);
      openView('chat');
      onCloseMobile?.();
    } catch (err) {
      setActionError(describeError(err));
    }
  };

  const handleCreate = async () => {
    setNewBusy(true);
    setNewError(null);
    try {
      const cwd = newCwd.trim();
      const title = newTitle.trim();
      const created = await createNewSession({
        ...(cwd ? { cwd } : {}),
        ...(title ? { title } : {}),
      });
      rememberCwd(created.cwd);
      openView('chat');
      setNewOpen(false);
      onCloseMobile?.();
    } catch (err) {
      setNewError(describeError(err));
    } finally {
      setNewBusy(false);
    }
  };

  const handleRename = async () => {
    if (!renameTarget || !renameValue.trim()) return;
    setRenameBusy(true);
    setActionError(null);
    try {
      await renameSession(renameTarget.sessionId, renameValue.trim());
      setRenameTarget(null);
      toast.success('已重命名会话');
    } catch (err) {
      setActionError(describeError(err));
    } finally {
      setRenameBusy(false);
    }
  };

  const confirmDelete = async () => {
    if (!deleteTarget) return;
    setDeleteBusy(true);
    setActionError(null);
    try {
      await deleteSession(deleteTarget.sessionId);
      setDeleteTarget(null);
      toast.info('已删除会话');
    } catch (err) {
      setActionError(describeError(err));
      setDeleteTarget(null);
    } finally {
      setDeleteBusy(false);
    }
  };

  return (
    <aside
      data-left-sidebar
      className="h-full w-full flex flex-col bg-[var(--hh-bg-subtle)] border-r border-[var(--hh-border)] select-none"
    >
      {/* Top Brand Bar */}
      <div className="h-11 px-3 flex items-center justify-between gap-1 shrink-0">
        <button
          type="button"
          onClick={() => openView('chat')}
          className="flex items-center gap-2 text-[var(--hh-text-primary)] font-semibold text-[13px] tracking-tight cursor-pointer"
        >
          <HelmMark size={17} className="text-[var(--hh-text-primary)]" />
          <span>HelmHarness</span>
        </button>
        <div className="flex items-center gap-0.5">
          <button
            type="button"
            data-new-session-btn
            onClick={openNewModal}
            title="新建会话"
            aria-label="新建会话"
            className="p-1.5 rounded-[6px] text-[var(--hh-text-secondary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)] cursor-pointer transition-colors"
          >
            <Plus className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={onCollapse ?? onCloseMobile ?? toggleLeftSidebar}
            title="收起侧栏 (⌘B)"
            aria-label="收起侧栏"
            className="p-1.5 rounded-[6px] text-[var(--hh-text-tertiary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)] cursor-pointer transition-colors"
          >
            <PanelLeftClose className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Crisp Search Input */}
      <div className="px-2.5 pb-2.5 shrink-0">
        <div className="relative">
          <Search className="w-3.5 h-3.5 text-[var(--hh-text-tertiary)] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            ref={searchRef}
            type="text"
            value={query}
            onChange={e => setQuery(e.target.value)}
            placeholder="筛选会话…"
            data-session-search
            className="w-full h-8 pl-7 pr-9 rounded-[6px] text-[12px] bg-[var(--hh-bg-surface)] border border-[var(--hh-border)] text-[var(--hh-text-primary)] placeholder:text-[var(--hh-text-tertiary)] focus:outline-none focus:border-[var(--hh-border-strong)] transition-colors"
          />
          {!query && (
            <kbd className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 px-1 py-0.5 rounded-[4px] bg-[var(--hh-bg-muted)] text-[10px] font-mono text-[var(--hh-text-tertiary)]">
              ⌘K
            </kbd>
          )}
        </div>
      </div>

      {actionError && (
        <div role="alert" className="mx-2.5 mb-2 px-2.5 py-1.5 rounded-[6px] bg-[var(--hh-err-bg)] text-[12px] text-[var(--hh-err)]">
          {actionError}
        </div>
      )}

      {/* Workspace-Grouped Session List */}
      <div className="flex-1 overflow-y-auto px-2 pb-3 space-y-3" data-session-list>
        {grouped.length === 0 ? (
          <div className="px-3 py-8 text-center text-[12px] text-[var(--hh-text-tertiary)] space-y-2">
            <div>{query ? '无匹配会话' : '暂无会话'}</div>
            {!query && (
              <button
                type="button"
                onClick={openNewModal}
                className="text-[var(--hh-text-primary)] font-medium hover:underline cursor-pointer"
              >
                新建会话
              </button>
            )}
          </div>
        ) : (
          grouped.map(([cwd, items]) => {
            const collapsed = Boolean(collapsedDirs[cwd]);
            return (
              <div key={cwd} className="space-y-0.5">
                <div className="group/dir flex items-center gap-1 px-1.5 py-1">
                  <button
                    type="button"
                    onClick={() => setCollapsedDirs(prev => ({ ...prev, [cwd]: !collapsed }))}
                    title={cwd}
                    className="flex items-center gap-1 flex-1 min-w-0 text-[11px] font-medium text-[var(--hh-text-tertiary)] hover:text-[var(--hh-text-secondary)] cursor-pointer transition-colors"
                  >
                    {collapsed ? <ChevronRight className="w-3 h-3 shrink-0" /> : <ChevronDown className="w-3 h-3 shrink-0" />}
                    <span className="truncate">{pathBasename(cwd)}</span>
                  </button>
                  <span className="text-[11px] text-[var(--hh-text-tertiary)] opacity-60 tabular-nums group-hover/dir:hidden">
                    {items.length}
                  </span>
                  <button
                    type="button"
                    onClick={() => { void quickCreateInDir(cwd); }}
                    title={`在 ${pathBasename(cwd)} 新建会话`}
                    aria-label={`在 ${pathBasename(cwd)} 新建会话`}
                    className="hidden group-hover/dir:inline-flex p-0.5 rounded-[4px] text-[var(--hh-text-tertiary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)] cursor-pointer shrink-0"
                  >
                    <Plus className="w-3 h-3" />
                  </button>
                </div>

                {!collapsed && (
                  <div className="space-y-0.5">
                    {items.map(item => {
                      const selected = mainView === 'chat' && item.sessionId === activeSessionId;
                      const isRunningHere = item.sessionId === activeSessionId && activeActivity.kind === 'run';
                      const hasPendingApproval = item.sessionId === activeSessionId && activeApprovals.length > 0;
                      const title = item.title?.trim() || '未命名会话';

                      return (
                        <div
                          key={item.sessionId}
                          data-session-item={item.sessionId}
                          className={clsx(
                            'group relative flex items-center gap-1.5 px-2 py-1.5 rounded-[6px] text-[13px] transition-colors duration-[var(--hh-dur-fast)]',
                            selected
                              ? 'bg-[var(--hh-bg-active)] text-[var(--hh-text-primary)] font-medium'
                              : 'text-[var(--hh-text-secondary)] hover:bg-[var(--hh-bg-hover)] hover:text-[var(--hh-text-primary)]',
                          )}
                        >
                          <button
                            type="button"
                            onClick={() => {
                              openView('chat');
                              void selectSession(item.sessionId);
                              onCloseMobile?.();
                            }}
                            className="flex items-center gap-2 flex-1 min-w-0 text-left cursor-pointer"
                          >
                            {hasPendingApproval ? (
                              <span className="w-1.5 h-1.5 rounded-full bg-[var(--hh-warn)] shrink-0 hh-pulse-dot" title="等待授权" />
                            ) : isRunningHere ? (
                              <HelmMark size={13} calibrating className="text-[var(--hh-accent)] shrink-0" />
                            ) : null}
                            <span className="truncate flex-1">{title}</span>
                            <span className="text-[11px] text-[var(--hh-text-tertiary)] shrink-0 tabular-nums group-hover:hidden">
                              {formatRelativeTime(item.updatedAt)}
                            </span>
                          </button>

                          <DropdownMenu.Root>
                            <DropdownMenu.Trigger asChild>
                              <button
                                type="button"
                                aria-label="会话操作"
                                data-session-menu={item.sessionId}
                                className="opacity-0 group-hover:opacity-100 focus:opacity-100 p-0.5 rounded-[4px] hover:bg-[var(--hh-bg-muted)] text-[var(--hh-text-tertiary)] hover:text-[var(--hh-text-primary)] cursor-pointer shrink-0"
                              >
                                <MoreHorizontal className="w-3.5 h-3.5" />
                              </button>
                            </DropdownMenu.Trigger>
                            <DropdownMenu.Portal>
                              <DropdownMenu.Content
                                align="end"
                                sideOffset={4}
                                className="z-50 min-w-[132px] rounded-[8px] border border-[var(--hh-border-strong)] bg-[var(--hh-bg-elevated)] p-1 shadow-[var(--hh-shadow-md)]"
                              >
                                <DropdownMenu.Item
                                  onSelect={() => {
                                    setRenameTarget(item);
                                    setRenameValue(item.title ?? '');
                                    setActionError(null);
                                  }}
                                  className="flex items-center gap-2 px-2 py-1.5 rounded-[5px] text-[12px] text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)] cursor-pointer outline-none"
                                >
                                  <Pencil className="w-3.5 h-3.5 text-[var(--hh-text-tertiary)]" />
                                  <span>重命名</span>
                                </DropdownMenu.Item>
                                <DropdownMenu.Item
                                  disabled={isRunningHere}
                                  onSelect={() => setDeleteTarget(item)}
                                  className="flex items-center gap-2 px-2 py-1.5 rounded-[5px] text-[12px] text-[var(--hh-err)] hover:bg-[var(--hh-err-bg)] disabled:opacity-40 cursor-pointer outline-none"
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                  <span>{isRunningHere ? '运行中不可删' : '删除'}</span>
                                </DropdownMenu.Item>
                              </DropdownMenu.Content>
                            </DropdownMenu.Portal>
                          </DropdownMenu.Root>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>

      {/* Footer Navigation */}
      <div className="p-2 border-t border-[var(--hh-border)] space-y-0.5 shrink-0">
        {unconfigured && (
          <button
            type="button"
            data-sidebar-no-key
            onClick={() => {
              openView('settings', 'model');
              onCloseMobile?.();
            }}
            className="w-full mb-1 px-2.5 py-1.5 rounded-[6px] bg-[var(--hh-warn-bg)] text-left cursor-pointer hover:opacity-90"
          >
            <div className="flex items-center gap-1.5 text-[12px] font-medium text-[var(--hh-warn)]">
              <AlertCircle className="w-3.5 h-3.5 shrink-0" />
              <span>尚未配置 API 密钥 →</span>
            </div>
          </button>
        )}

        <button
          type="button"
          data-nav-extensions
          onClick={() => {
            openView('extensions');
            onCloseMobile?.();
          }}
          className={clsx(
            'w-full flex items-center gap-2 px-2.5 py-1.5 rounded-[6px] text-[13px] cursor-pointer transition-colors',
            mainView === 'extensions'
              ? 'bg-[var(--hh-bg-active)] text-[var(--hh-text-primary)] font-medium'
              : 'text-[var(--hh-text-secondary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)]',
          )}
        >
          <Blocks className="w-3.5 h-3.5 shrink-0 text-[var(--hh-text-tertiary)]" />
          <span>扩展中心</span>
        </button>

        <button
          type="button"
          data-nav-settings
          onClick={() => {
            openView('settings');
            onCloseMobile?.();
          }}
          className={clsx(
            'w-full flex items-center gap-2 px-2.5 py-1.5 rounded-[6px] text-[13px] cursor-pointer transition-colors',
            mainView === 'settings'
              ? 'bg-[var(--hh-bg-active)] text-[var(--hh-text-primary)] font-medium'
              : 'text-[var(--hh-text-secondary)] hover:text-[var(--hh-text-primary)] hover:bg-[var(--hh-bg-hover)]',
          )}
        >
          <Settings className="w-3.5 h-3.5 shrink-0 text-[var(--hh-text-tertiary)]" />
          <span>设置</span>
        </button>
      </div>

      {/* New Session Dialog */}
      <ModalDialog
        open={newOpen}
        onOpenChange={setNewOpen}
        title="新建会话"
        description="指定项目目录，留空则使用默认工作区。"
        footer={
          <>
            <Button variant="ghost" onClick={() => setNewOpen(false)}>取消</Button>
            <Button variant="primary" data-create-session-submit disabled={newBusy} onClick={() => { void handleCreate(); }}>
              {newBusy ? '创建中…' : '创建'}
            </Button>
          </>
        }
      >
        <div className="space-y-4">
          <div className="space-y-1.5">
            <label htmlFor="hh-new-cwd" className="text-[12px] font-medium text-[var(--hh-text-secondary)]">工作目录</label>
            <Input
              id="hh-new-cwd"
              data-new-session-cwd
              value={newCwd}
              onChange={e => setNewCwd(e.target.value)}
              placeholder={info?.defaultWorkspace || '/path/to/workspace'}
            />
            {recentCwds.length > 0 && (
              <div className="flex flex-wrap gap-1.5 pt-1">
                {recentCwds.slice(0, 4).map(dir => (
                  <button
                    key={dir}
                    type="button"
                    onClick={() => setNewCwd(dir)}
                    className="px-2 py-0.5 rounded-[4px] bg-[var(--hh-bg-subtle)] text-[11px] font-mono text-[var(--hh-text-secondary)] hover:text-[var(--hh-text-primary)] cursor-pointer truncate max-w-[200px]"
                    title={dir}
                  >
                    {pathBasename(dir)}
                  </button>
                ))}
              </div>
            )}
          </div>
          <div className="space-y-1.5">
            <label htmlFor="hh-new-title" className="text-[12px] font-medium text-[var(--hh-text-secondary)]">会话标题（可选）</label>
            <Input
              id="hh-new-title"
              data-new-session-title
              value={newTitle}
              onChange={e => setNewTitle(e.target.value)}
              placeholder="留空将自动命名"
              onKeyDown={e => { if (e.key === 'Enter' && !isImeComposing(e)) void handleCreate(); }}
            />
          </div>
          {newError && <div role="alert" className="text-[12px] text-[var(--hh-err)]">{newError}</div>}
        </div>
      </ModalDialog>

      {/* Rename Session Dialog */}
      <ModalDialog
        open={renameTarget !== null}
        onOpenChange={open => { if (!open) setRenameTarget(null); }}
        title="重命名会话"
        footer={
          <>
            <Button variant="ghost" onClick={() => setRenameTarget(null)}>取消</Button>
            <Button variant="primary" data-rename-submit disabled={renameBusy || !renameValue.trim()} onClick={() => { void handleRename(); }}>
              {renameBusy ? '保存中…' : '保存'}
            </Button>
          </>
        }
      >
        <Input
          data-rename-input
          value={renameValue}
          onChange={e => setRenameValue(e.target.value)}
          placeholder="输入会话名称"
          onKeyDown={e => { if (e.key === 'Enter' && !isImeComposing(e)) void handleRename(); }}
          autoFocus
        />
      </ModalDialog>

      {/* Delete Session Confirmation Dialog */}
      <ModalDialog
        open={deleteTarget !== null}
        onOpenChange={open => { if (!open) setDeleteTarget(null); }}
        title="删除会话？"
        description={`将永久移除「${deleteTarget?.title?.trim() || '未命名会话'}」的对话记录和未保存的草稿。工作区中的本地文件会保留。`}
        maxWidth="max-w-sm"
        footer={
          <>
            <Button variant="ghost" onClick={() => setDeleteTarget(null)}>取消</Button>
            <Button variant="danger" data-delete-session-confirm disabled={deleteBusy} onClick={() => { void confirmDelete(); }}>
              {deleteBusy ? '删除中…' : '确认删除'}
            </Button>
          </>
        }
      >
        <p className="m-0 text-[12px] text-[var(--hh-text-tertiary)]">此操作无法撤销。</p>
      </ModalDialog>
    </aside>
  );
}
