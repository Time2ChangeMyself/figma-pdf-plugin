import { emit, on, showUI } from '@create-figma-plugin/utilities'

import {
  ExportErrorHandler,
  ExportDoneHandler,
  ExportProgressHandler,
  ExportRequest,
  FrameInfo,
  FrameResultHandler,
  FramesReadyHandler,
  SelectionChangedHandler,
  StartExportHandler,
  UiReadyHandler
} from './types'

const BASE64_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

function uint8ToBase64(bytes: Uint8Array): string {
  const parts: Array<string> = []
  const length = bytes.length
  for (let index = 0; index < length; index += 3) {
    const b0 = bytes[index]
    const hasB1 = index + 1 < length
    const hasB2 = index + 2 < length
    const b1 = hasB1 ? bytes[index + 1] : 0
    const b2 = hasB2 ? bytes[index + 2] : 0
    parts.push(
      BASE64_ALPHABET[b0 >> 2] +
        BASE64_ALPHABET[((b0 & 3) << 4) | (b1 >> 4)] +
        (hasB1 ? BASE64_ALPHABET[((b1 & 15) << 2) | (b2 >> 6)] : '=') +
        (hasB2 ? BASE64_ALPHABET[b2 & 63] : '=')
    )
  }
  return parts.join('')
}

type SizedSceneNode = SceneNode & {
  width: number
  height: number
}

function toSizedNode(node: SceneNode): SizedSceneNode {
  return node as unknown as SizedSceneNode
}

function toFrameInfo(node: SceneNode): FrameInfo {
  const sized = toSizedNode(node)
  return {
    id: node.id,
    name: node.name,
    width: safeDimension(sized.width),
    height: safeDimension(sized.height)
  }
}

function safeDimension(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0
}

const selectionCache = new Map<string, SizedSceneNode>()

function readSelection(): Array<FrameInfo> {
  selectionCache.clear()
  return figma.currentPage.selection.map(function (node) {
    const sized = toSizedNode(node)
    selectionCache.set(node.id, sized)
    return toFrameInfo(node)
  })
}

function resolveNode(id: string): SizedSceneNode | null {
  const cached = selectionCache.get(id)
  if (cached !== undefined) {
    return cached
  }
  const node = figma.getNodeById(id)
  if (node === null) {
    return null
  }
  return toSizedNode(node as SceneNode)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function imageConstraint(node: SizedSceneNode, scale: number) {
  if (scale <= 4) {
    return { type: 'SCALE' as const, value: scale }
  }
  const width = safeDimension(node.width)
  if (width > 0) {
    return { type: 'WIDTH' as const, value: Math.max(1, Math.round(width * scale)) }
  }
  const height = safeDimension(node.height)
  return {
    type: 'HEIGHT' as const,
    value: Math.max(1, Math.round(Math.max(1, height) * scale))
  }
}

export default function () {
  let exporting = false

  function sendFrames(type: 'FRAMES_READY' | 'SELECTION_CHANGED') {
    const frames = readSelection()
    if (type === 'FRAMES_READY') {
      emit<FramesReadyHandler>('FRAMES_READY', frames)
    } else {
      emit<SelectionChangedHandler>('SELECTION_CHANGED', frames)
    }
  }

  on<UiReadyHandler>('UI_READY', function () {
    sendFrames('FRAMES_READY')
  })

  on<StartExportHandler>('START_EXPORT', async function (request: ExportRequest) {
    if (exporting) {
      emit<ExportErrorHandler>('EXPORT_ERROR', 'Экспорт уже выполняется.')
      return
    }
    exporting = true
    try {
      await exportFrames(request)
      emit<ExportDoneHandler>('EXPORT_DONE')
    } catch (error) {
      emit<ExportErrorHandler>('EXPORT_ERROR', errorMessage(error))
    } finally {
      exporting = false
    }
  })

  figma.on('selectionchange', function () {
    if (exporting === false) {
      sendFrames('SELECTION_CHANGED')
    }
  })

  showUI({ width: 360, height: 620 })
}

async function exportFrames(request: ExportRequest): Promise<void> {
  const nodes: Array<SizedSceneNode> = []
  for (const id of request.ids) {
    const node = resolveNode(id)
    if (node !== null) {
      nodes.push(node)
    }
  }
  const total = nodes.length
  if (total === 0) {
    throw new Error('Нет фреймов для экспорта. Выделите фреймы на канвасе.')
  }

  const dpi = Number.isFinite(request.dpi) && request.dpi > 0 ? request.dpi : 72
  const scale = Math.max(0.5, Math.min(10, dpi / 72))
  let limitNotified = false

  for (let index = 0; index < total; index++) {
    const node = nodes[index]
    emit<ExportProgressHandler>('EXPORT_PROGRESS', {
      index,
      total,
      name: node.name
    })

    let bytes: Uint8Array
    try {
      if (request.mode === 'vector') {
        bytes = await node.exportAsync({ format: 'PDF' })
      } else {
        try {
          bytes = await node.exportAsync({
            format: 'PNG',
            constraint: imageConstraint(node, scale)
          })
        } catch (error) {
          if (scale <= 4) {
            throw error
          }
          bytes = await node.exportAsync({
            format: 'PNG',
            constraint: { type: 'SCALE', value: 4 }
          })
          if (limitNotified === false) {
            limitNotified = true
            figma.notify('Разрешение выше 4× не поддерживается, использовано 4×.')
          }
        }
      }
    } catch (error) {
      throw new Error('Фрейм «' + node.name + '»: ' + errorMessage(error))
    }

    emit<FrameResultHandler>('FRAME_RESULT', {
      index,
      id: node.id,
      name: node.name,
      base64: uint8ToBase64(bytes),
      width: safeDimension(node.width),
      height: safeDimension(node.height),
      mode: request.mode
    })
  }
}
