import { EventHandler } from '@create-figma-plugin/utilities'

export type ExportMode = 'vector' | 'raster'

export type PageSize = 'frame' | 'a4'

export interface FrameInfo {
  id: string
  name: string
  width: number
  height: number
}

export interface ExportRequest {
  ids: string[]
  mode: ExportMode
  scale: number
}

export interface FrameResult {
  index: number
  id: string
  name: string
  base64: string
  width: number
  height: number
  mode: ExportMode
}

export interface ExportProgress {
  index: number
  total: number
  name: string
}

export interface UiReadyHandler extends EventHandler {
  name: 'UI_READY'
  handler: () => void
}

export interface FramesReadyHandler extends EventHandler {
  name: 'FRAMES_READY'
  handler: (frames: Array<FrameInfo>) => void
}

export interface SelectionChangedHandler extends EventHandler {
  name: 'SELECTION_CHANGED'
  handler: (frames: Array<FrameInfo>) => void
}

export interface StartExportHandler extends EventHandler {
  name: 'START_EXPORT'
  handler: (request: ExportRequest) => void
}

export interface ExportProgressHandler extends EventHandler {
  name: 'EXPORT_PROGRESS'
  handler: (progress: ExportProgress) => void
}

export interface FrameResultHandler extends EventHandler {
  name: 'FRAME_RESULT'
  handler: (result: FrameResult) => void
}

export interface ExportDoneHandler extends EventHandler {
  name: 'EXPORT_DONE'
  handler: () => void
}

export interface ExportErrorHandler extends EventHandler {
  name: 'EXPORT_ERROR'
  handler: (message: string) => void
}
