import { PDFDocument, PDFImage } from 'pdf-lib'

import { FrameResult, PageSize } from './types'

const A4_WIDTH = 595.28
const A4_HEIGHT = 841.89
const A4_MARGIN = 24

export interface BuildOptions {
  pageSize: PageSize
  quality: number
  whiteBackground: boolean
  title: string
  author: string
}

function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index++) {
    bytes[index] = binary.charCodeAt(index)
  }
  return bytes
}

function a4Dimensions(sourceWidth: number, sourceHeight: number) {
  return sourceWidth > sourceHeight
    ? { width: A4_HEIGHT, height: A4_WIDTH }
    : { width: A4_WIDTH, height: A4_HEIGHT }
}

function fitWithin(
  sourceWidth: number,
  sourceHeight: number,
  pageWidth: number,
  pageHeight: number,
  margin: number
) {
  const maxWidth = Math.max(1, pageWidth - margin * 2)
  const maxHeight = Math.max(1, pageHeight - margin * 2)
  const scale = Math.min(maxWidth / sourceWidth, maxHeight / sourceHeight)
  const width = sourceWidth * scale
  const height = sourceHeight * scale
  return {
    x: (pageWidth - width) / 2,
    y: (pageHeight - height) / 2,
    width,
    height
  }
}

async function loadImageBitmap(blob: Blob) {
  if (typeof createImageBitmap === 'function') {
    const bitmap = await createImageBitmap(blob)
    return {
      width: bitmap.width,
      height: bitmap.height,
      source: bitmap as CanvasImageSource,
      dispose: function () {
        bitmap.close()
      }
    }
  }
  const image = await loadHtmlImage(blob)
  return {
    width: image.naturalWidth,
    height: image.naturalHeight,
    source: image as CanvasImageSource,
    dispose: function () {}
  }
}

function loadHtmlImage(blob: Blob): Promise<HTMLImageElement> {
  return new Promise(function (resolve, reject) {
    const url = URL.createObjectURL(blob)
    const image = new Image()
    image.onload = function () {
      URL.revokeObjectURL(url)
      resolve(image)
    }
    image.onerror = function () {
      URL.revokeObjectURL(url)
      reject(new Error('Не удалось декодировать экспортированный PNG.'))
    }
    image.src = url
  })
}

function canvasToBlob(canvas: HTMLCanvasElement, quality: number): Promise<Blob> {
  return new Promise(function (resolve, reject) {
    canvas.toBlob(
      function (blob) {
        if (blob === null) {
          reject(new Error('Не удалось закодировать изображение в JPEG.'))
        } else {
          resolve(blob)
        }
      },
      'image/jpeg',
      quality
    )
  })
}

async function encodeJpeg(
  pngBytes: Uint8Array,
  qualityPercent: number
): Promise<Uint8Array> {
  const blob = new Blob([pngBytes], { type: 'image/png' })
  const bitmap = await loadImageBitmap(blob)
  const canvas = document.createElement('canvas')
  canvas.width = bitmap.width
  canvas.height = bitmap.height
  const context = canvas.getContext('2d')
  if (context === null) {
    bitmap.dispose()
    throw new Error('Недоступен 2D-контекст canvas.')
  }
  context.fillStyle = '#ffffff'
  context.fillRect(0, 0, bitmap.width, bitmap.height)
  context.drawImage(bitmap.source, 0, 0)
  bitmap.dispose()
  const quality = Math.min(1, Math.max(0.1, qualityPercent / 100))
  const jpegBlob = await canvasToBlob(canvas, quality)
  return new Uint8Array(await jpegBlob.arrayBuffer())
}

async function embedRasterImage(
  document: PDFDocument,
  result: FrameResult,
  options: BuildOptions
): Promise<PDFImage> {
  const pngBytes = base64ToBytes(result.base64)
  if (options.whiteBackground === false) {
    return await document.embedPng(pngBytes)
  }
  const jpegBytes = await encodeJpeg(pngBytes, options.quality)
  return await document.embedJpg(jpegBytes)
}

async function addVectorPages(
  document: PDFDocument,
  result: FrameResult,
  options: BuildOptions
): Promise<void> {
  const source = await PDFDocument.load(base64ToBytes(result.base64))
  const pageIndices = source.getPageIndices()
  for (const pageIndex of pageIndices) {
    if (options.pageSize === 'frame') {
      const [copiedPage] = await document.copyPages(source, [pageIndex])
      document.addPage(copiedPage)
      continue
    }
    const sourcePage = source.getPage(pageIndex)
    const { width: sourceWidth, height: sourceHeight } = sourcePage.getSize()
    const dimensions = a4Dimensions(sourceWidth, sourceHeight)
    const embedded = await document.embedPage(sourcePage)
    const page = document.addPage([dimensions.width, dimensions.height])
    page.drawPage(
      embedded,
      fitWithin(
        sourceWidth,
        sourceHeight,
        dimensions.width,
        dimensions.height,
        A4_MARGIN
      )
    )
  }
}

async function addRasterPage(
  document: PDFDocument,
  result: FrameResult,
  options: BuildOptions
): Promise<void> {
  const image = await embedRasterImage(document, result, options)
  const sourceWidth = result.width > 0 ? result.width : image.width
  const sourceHeight = result.height > 0 ? result.height : image.height

  if (options.pageSize === 'frame') {
    const page = document.addPage([sourceWidth, sourceHeight])
    page.drawImage(image, { x: 0, y: 0, width: sourceWidth, height: sourceHeight })
    return
  }

  const dimensions = a4Dimensions(sourceWidth, sourceHeight)
  const page = document.addPage([dimensions.width, dimensions.height])
  page.drawImage(
    image,
    fitWithin(
      sourceWidth,
      sourceHeight,
      dimensions.width,
      dimensions.height,
      A4_MARGIN
    )
  )
}

export async function buildPdf(
  results: Array<FrameResult>,
  options: BuildOptions
): Promise<Uint8Array> {
  const document = await PDFDocument.create()
  document.setProducer('Фреймы в PDF')
  document.setCreator('Фреймы в PDF')
  document.setCreationDate(new Date())
  if (options.title !== '') {
    document.setTitle(options.title)
  }
  if (options.author !== '') {
    document.setAuthor(options.author)
  }

  const ordered = results
    .slice()
    .sort(function (left, right) {
      return left.index - right.index
    })

  for (const result of ordered) {
    try {
      if (result.mode === 'vector') {
        await addVectorPages(document, result, options)
      } else {
        await addRasterPage(document, result, options)
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      throw new Error('Фрейм «' + result.name + '»: ' + message)
    }
  }

  return await document.save({ useObjectStreams: true })
}
