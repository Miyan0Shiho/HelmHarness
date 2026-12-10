import { useState } from 'react'
import type { CSSProperties, ReactNode } from 'react'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import { CONNECTION, CONTROL_STATE, OPERATION, UNKNOWN_CONTROL, permissionLabel, primaryControl } from './display.ts'
import { useDesktop } from './useDesktop.ts'

const HAIRLINE = 'var(--dsw-alias-border-l1)'
const PRIMARY = 'var(--dsw-alias-label-primary)'
const SECONDARY = 'var(--dsw-alias-label-secondary)'
const WARN = 'var(--dsw-alias-state-warn-primary)'
const ERROR = 'var(--dsw-alias-state-error-primary)'
const BODY: CSSProperties = { display: 'flex', flexDirection: 'column', gap: 24,
  width: 'min(480px, calc(100vw - 40px))', maxWidth: '100%', maxHeight: '68vh', overflowY: 'auto',
  color: PRIMARY, fontSize: 14, lineHeight: 1.65, overflowWrap: 'anywhere' }
const ROW: CSSProperties = { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }
const GROUP: CSSProperties = { display: 'flex', flexDirection: 'column', gap: 12 }
const HINT: CSSProperties = { margin: 0, fontSize: 12, lineHeight: 1.5, color: SECONDARY }
const LINE: CSSProperties = { ...ROW, padding: '10px 0', borderBottom: '1px solid ' + HAIRLINE }

function DesktopGlyph(): ReactNode {
  return <svg width="14" height="14" viewBox="0 0 20 20" fill="none" aria-hidden="true">
    <rect x="2.5" y="3" width="15" height="10.5" rx="1.5" stroke="currentColor" strokeWidth="1.3" />
    <path d="M7 17h6m-3-3.5V17" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
  </svg>
}

export function DesktopControl({ sessionId }: { readonly sessionId: string }): ReactNode {
  const [open, setOpen] = useState(false)
  const controller = useDesktop(sessionId, open)
  const snapshot = controller.snapshot
  const mode = snapshot?.manager.mode
  const state = controller.uncertain ? UNKNOWN_CONTROL : mode === undefined ? null : CONTROL_STATE[mode]
  const operation = mode === undefined ? null : primaryControl(mode)
  const busy = controller.pending !== null
  const transitioning = mode === 'draining' || mode === 'releasing'
  const isolated = !controller.uncertain && (snapshot?.session.status === 'quarantined' || snapshot?.session.status === 'closed')
  const permission = controller.permissions?.value
  const missing = permission !== undefined && (!permission.accessibility || !permission.screenRecording)
  const currentInput = snapshot?.manager.lease?.sessionId === sessionId
  const otherConnections = snapshot?.manager.sessions.filter(item => item.sessionId !== sessionId && item.connected).length ?? 0
  const error = controller.error

  return <>
    <Button size="sm" variant="ghost" data-helm-desktop-entry data-desktop-session={sessionId}
      aria-label="桌面控制" aria-haspopup="dialog" aria-expanded={open}
      title={!open || state === null ? '桌面控制' : state.title}
      style={{ color: open && (controller.uncertain || mode === 'human' || transitioning) ? WARN : undefined, flex: 'none' }}
      onClick={() => { setOpen(true) }}>
      <DesktopGlyph /><span>{!open ? '桌面' : controller.uncertain ? '桌面待确认' : mode === 'human' ? '桌面已接管' : transitioning ? '桌面交接中' : '桌面'}</span>
    </Button>
    <Modal open={open} onClose={() => { setOpen(false) }} title="桌面控制" closeLabel="关闭"
      description="查看这台 Mac 的控制权与权限。"
      footer={<div style={{ ...ROW, width: '100%' }}>
        <span style={HINT}>接管影响所有会话。</span>
        <Button size="sm" variant="outline" data-desktop-close onClick={() => { setOpen(false) }}>关闭</Button>
      </div>}>
      <div style={BODY} data-helm-desktop-dialog data-desktop-session={sessionId} data-desktop-mode={controller.uncertain ? 'unknown' : mode ?? 'loading'}>
        {state === null ? <div style={GROUP}>
          <p style={{ margin: 0 }}>{error === null ? '正在读取桌面状态…' : '暂时无法读取桌面状态。'}</p>
          {error !== null && <Button size="sm" variant="outline" onClick={controller.refresh}>重新读取</Button>}
        </div> : <>
          <section style={GROUP} aria-label="当前控制权">
            <div>
              <h3 style={{ margin: 0, fontSize: 20, lineHeight: 1.35, fontWeight: 600 }} data-desktop-owner>{state.title}</h3>
              <p style={{ margin: '8px 0 0', color: SECONDARY }}>{state.detail}</p>
            </div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
              {controller.uncertain ? <Button size="sm" variant="primary" data-desktop-refresh data-modal-autofocus="true"
                disabled={busy} onClick={controller.refresh}>重新读取</Button>
                : <Button size="sm" variant="primary" data-desktop-primary data-modal-autofocus="true"
                disabled={busy || transitioning || controller.uncertain || isolated || operation === null}
                onClick={() => { if (operation !== null) controller.perform(operation) }}>
                {controller.pending !== null && controller.pending !== 'permissions' ? OPERATION[controller.pending]
                  : operation === 'release' ? '交还 Agent' : transitioning ? '交接中…' : '接管桌面'}
              </Button>}
              <Button size="sm" variant="ghost" data-desktop-release-inputs
                disabled={busy || transitioning || !snapshot?.session.connected || controller.uncertain}
                onClick={() => { controller.perform('release_inputs') }}>释放按住的键与按钮</Button>
            </div>
            <p style={HINT}>所有会话共用这台 Mac。接管会先停止并排空 Agent 的桌面操作。</p>
          </section>
          {snapshot !== null && <section aria-label="桌面连接">
            <div style={LINE}>
              <span>当前会话</span>
              <strong style={{ fontWeight: 500, color: isolated ? ERROR : SECONDARY }} data-desktop-connection>
                {controller.uncertain ? '待确认' : CONNECTION[snapshot.session.status]}{currentInput && !controller.uncertain ? ' · 正在操作' : ''}
              </strong>
            </div>
            {otherConnections > 0 && !controller.uncertain && <p style={{ ...HINT, marginTop: 8 }}>另有 {otherConnections} 个会话共享桌面连接。</p>}
            {isolated && <p style={{ margin: '10px 0 0', color: ERROR }}>连接未能安全结束，已隔离。重置后再继续。</p>}
            {isolated && <Button size="sm" variant="outline" data-desktop-recover
              style={{ marginTop: 10 }} disabled={busy || transitioning}
              onClick={() => { controller.perform('recover') }}>重置连接</Button>}
          </section>}
          <section aria-label="桌面权限">
            <div style={ROW}>
              <h4 style={{ margin: 0, fontSize: 14, fontWeight: 600 }}>macOS 权限</h4>
              <Button size="sm" variant="outline" data-desktop-probe disabled={busy || transitioning}
                onClick={() => { controller.perform('permissions') }}>
                {controller.pending === 'permissions' ? '检查中…' : '检查权限'}
              </Button>
            </div>
            <div style={LINE}><span>辅助功能</span><span data-desktop-accessibility
              style={{ color: permission?.accessibility === false ? WARN : SECONDARY }}>{permissionLabel(permission?.accessibility)}</span></div>
            <div style={LINE}><span>屏幕录制</span><span data-desktop-recording
              style={{ color: permission?.screenRecording === false ? WARN : SECONDARY }}>{permissionLabel(permission?.screenRecording)}</span></div>
            <p style={{ ...HINT, marginTop: 10 }}>{controller.permissions === null
              ? '检查时会启动 Helper，只读取权限状态。'
              : '最近检查 ' + new Date(controller.permissions.at).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}</p>
            {permission?.sessionLocked === true && <p style={{ margin: '10px 0 0', color: WARN }}>这台 Mac 已锁定，解锁后再继续。</p>}
            {missing && <p style={{ margin: '12px 0 0' }} data-desktop-permission-guide>
              在“系统设置 → 隐私与安全性”中，为 HelmHarness Desktop Helper 开启{!permission.accessibility && !permission.screenRecording
                ? '辅助功能和屏幕录制' : !permission.accessibility ? '辅助功能' : '屏幕录制'}，然后重新检查。
            </p>}
            {permission?.helperPath !== undefined && <details style={{ marginTop: 12, fontSize: 12, color: SECONDARY }}>
              <summary style={{ cursor: 'pointer' }}>Helper 位置</summary>
              <code style={{ display: 'block', marginTop: 8, fontFamily: 'var(--ds-font-family-code)', whiteSpace: 'pre-wrap', userSelect: 'text' }}>{permission.helperPath}</code>
            </details>}
          </section>
        </>}
        {controller.feedback !== null && <p role="status" style={{ margin: 0, color: 'var(--dsw-alias-state-success-primary)' }}>{controller.feedback}</p>}
        {error !== null && <div role="alert" style={GROUP} data-desktop-error>
          <p style={{ margin: 0, color: ERROR }}>{error}</p>
        </div>}
      </div>
    </Modal>
  </>
}
