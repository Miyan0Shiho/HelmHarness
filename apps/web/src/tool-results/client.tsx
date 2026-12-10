import { useMemo, useState, type ReactNode, type CSSProperties } from 'react'
import { DisclosureRow, IconBrowseOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives'
import type { ToolCallOwnerProps } from '@deepseek-ai/dsh-client-ui-tool/client'
import { createImageToolRegistry, toolImages, type ToolImage } from './model.ts'

interface ImageToolSlots {
  inject(name: string, callback: () => (() => void) | Iterable<() => void>): () => void
  register<P extends object>(options: { name: string; key: string; priority: number }, component: (props: P) => ReactNode): () => void
}
let registry: ReturnType<typeof createImageToolRegistry> | undefined
export const observeImageToolSnapshot = (messages: readonly unknown[]): void => { registry?.snapshot(messages) }
export const observeImageToolEvent = (event: unknown): void => { registry?.event(event) }

/** Register only names that actually returned canonical images; other native cards keep their seats. */
export function installImageToolViews(slots: ImageToolSlots): void {
  registry = createImageToolRegistry(toolName => {
    slots.inject('tool.call.toolview', () => slots.register({
      name: 'tool.call.toolview', key: toolName, priority: -1,
    }, ImageToolResult))
  })
}

const textStyle: CSSProperties = { margin: 0, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', font: 'inherit' }
function ImagePreview({ image, index }: { image: ToolImage; index: number }): ReactNode {
  const [failed, setFailed] = useState(false)
  return <figure style={{ margin: 0, display: 'grid', gap: 6 }}>
    {failed ? <p role="status" style={textStyle}>图片无法解码</p> : <img
      data-helm-tool-image
      src={'data:' + image.mimeType + ';base64,' + image.data}
      alt={image.alt ?? image.name ?? '工具返回的图片 ' + String(index + 1)}
      onError={() => { setFailed(true) }}
      style={{ display: 'block', minWidth: 96, maxWidth: '100%', maxHeight: 480, height: 'auto', objectFit: 'contain', borderRadius: 6 }}
    />}
    {image.name !== undefined && <figcaption style={{ color: 'var(--dsw-alias-label-tertiary)', fontSize: 12 }}>{image.name}</figcaption>}
  </figure>
}

function ImageToolResult(props: ToolCallOwnerProps): ReactNode {
  const { expanded, toggle } = props.useDisclosure()
  const { block, toolName, phase } = props
  const settled = phase === 'result' ? block : undefined
  const images = useMemo(() => toolImages(settled?.meta), [settled?.meta])
  const args = phase === 'result' ? block.call?.argsRaw ?? '' : phase === 'start' ? block.argsRaw : ''
  const text = useMemo(() => settled?.content.flatMap(part => part.type === 'text' ? [part.text] : []).join('\n') ?? '', [settled?.content])
  const state = settled === undefined ? phase === 'preparing' ? 'preparing' : 'running'
    : settled.isError ? 'error' : 'ok'
  return <div data-tool={toolName} data-state={state} data-helm-tool-result style={{ fontSize: 13, lineHeight: 1.6 }}>
    <DisclosureRow icon={<IconBrowseOutlineRegular size={14} />} title="工具调用"
      running={settled === undefined} open={expanded} expandable={phase !== 'preparing'} onToggle={toggle}
      expandOnRowClick keepContentWhenOpen
      collapsedContent={<span style={{ marginLeft: 8, color: 'var(--dsw-alias-label-tertiary)' }}>{toolName}</span>}>
      {expanded && <div style={{ display: 'grid', gap: 12, padding: '12px 0 12px 22px' }}>
        {args !== '' && <div><span style={{ color: 'var(--dsw-alias-label-tertiary)' }}>输入</span><pre style={textStyle}>{args}</pre></div>}
        {images.map((image, index) => <ImagePreview key={String(index) + image.data.slice(0, 32)} image={image} index={index} />)}
        {text !== '' && <div data-helm-tool-output style={{ color: state === 'error' ? 'var(--dsw-alias-status-danger)' : undefined }}>
          <span style={{ color: 'var(--dsw-alias-label-tertiary)' }}>{state === 'error' ? '执行失败' : '输出'}</span><pre style={textStyle}>{text}</pre>
        </div>}
      </div>}
    </DisclosureRow>
  </div>
}
