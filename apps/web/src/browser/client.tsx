/**
 * HelmHarness browser plugin: the native right-Sidebar tab type, its body and
 * its chip title. It only reaches the shell through the published tab registry
 * and slot seats; page transport lives in the wire contract.
 */
import type { ComponentType, ReactNode } from 'react'
import type { IconProps } from '@deepseek-ai/dsh-client-ui-primitives'
import { IconBrowseOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import type { SidebarRightTabDefinition, UseSidebarRightTabInfo } from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import { BrowserPanel, BrowserPanelBoundary, BrowserTabTitle, type BrowserPanelProps } from './BrowserPanel.tsx'
import { ensureBrowserPanelStyles } from './styles.ts'

/** Local implementation identity used by the keyed body/title seats. */
export const BROWSER_TAB_ID = '@helmharness/browser-panel'

/** Page kind opened by the guide entry. */
export const BROWSER_TAB_KIND = 'helmharness-browser'

/** Cordis services required by this plugin. */
export const inject = ['slots', 'sidebarRightTabs'] as const

interface SlotsApi {
  inject(name: string, callback: () => (() => void) | Iterable<() => void>): () => void
  register<P extends object>(options: {
    readonly name: string
    readonly key?: string
    readonly id?: string
    readonly priority?: number
    readonly order?: number
    readonly label?: () => string
  }, component: (props: P) => ReactNode): () => void
}

interface SidebarTabsApi {
  register(definition: SidebarRightTabDefinition): () => void
}

interface BrowserClientContext {
  readonly slots: SlotsApi
  readonly sidebarRightTabs: SidebarTabsApi
  effect(callback: () => (() => void) | void, label?: string): void
}

const definition: SidebarRightTabDefinition = {
  id: BROWSER_TAB_ID,
  kind: BROWSER_TAB_KIND,
  multiple: false,
  keepMounted: false,
  title: () => '浏览器',
  guide: [{
    id: 'browser',
    order: 10,
    title: () => '浏览器',
    description: () => '与 Agent 共享的受控浏览页面',
    icon: IconBrowseOutlineRegular as ComponentType<IconProps>,
  }],
}

/** Register the browser panel into the native right Sidebar. */
export function apply(context: BrowserClientContext): void {
  ensureBrowserPanelStyles()
  context.effect(() => context.sidebarRightTabs.register(definition), 'browser panel: tab type')
  context.effect(() => context.slots.inject('sidebar.right.pane.tab', () => context.slots.register<BrowserPanelProps>({
    name: 'sidebar.right.pane.tab',
    key: BROWSER_TAB_ID,
  }, props => (
    <BrowserPanelBoundary key={props.sessionId}>
      <BrowserPanel sessionId={props.sessionId} useTabInfo={props.useTabInfo} />
    </BrowserPanelBoundary>
  ))), 'browser panel: body')
  context.effect(() => context.slots.inject('sidebar.right.pane.tab.title', () => context.slots.register<{ useTabInfo: UseSidebarRightTabInfo }>({
    name: 'sidebar.right.pane.tab.title',
    key: BROWSER_TAB_ID,
  }, BrowserTabTitle)), 'browser panel: title')
}
