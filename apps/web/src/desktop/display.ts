import type { DesktopManagerMode, DesktopSessionStatus } from '../../shared/desktop-contract.ts'
import type { DesktopOperation } from './useDesktop.ts'

export const CONTROL_STATE: Record<DesktopManagerMode, { readonly title: string; readonly detail: string }> = {
  agent: { title: '控制权在 Agent', detail: '需要自己操作时，可以随时接管。' },
  human: { title: '你在控制桌面', detail: 'Agent 的鼠标与键盘操作已暂停。' },
  draining: { title: '正在交给你', detail: '正在停止并排空 Agent 的桌面操作。' },
  releasing: { title: '正在交还 Agent', detail: '正在重新观察桌面，完成后再允许 Agent 操作。' },
}
export const UNKNOWN_CONTROL = {
  title: '控制权待确认', detail: '暂时无法确认谁能操作桌面。重新读取状态后再继续。',
}
export const CONNECTION: Record<DesktopSessionStatus, string> = {
  idle: '尚未连接', connected: '已连接', quarantined: '已隔离', closed: '连接已关闭',
}
export const OPERATION: Record<DesktopOperation, string> = {
  take: '正在接管…', release: '正在归还…', release_inputs: '正在释放…', recover: '正在重置…', permissions: '检查中…',
}

export function permissionLabel(value: boolean | undefined): string {
  return value === undefined ? '尚未检查' : value ? '已允许' : '需要开启'
}

export function primaryControl(mode: DesktopManagerMode): 'take' | 'release' | null {
  switch (mode) {
    case 'agent': return 'take'
    case 'human': return 'release'
    case 'draining':
    case 'releasing': return null
  }
}
