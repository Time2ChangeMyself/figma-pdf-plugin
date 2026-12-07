import {
  decodePDFRawStream,
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFImage,
  PDFName,
  PDFNumber,
  PDFObject,
  PDFRawStream,
  PDFRef,
  PDFStream
} from 'pdf-lib'

import { FrameResult, PageSize } from './types'

const A4_WIDTH = 595.28
const A4_HEIGHT = 841.89
const A4_MARGIN = 24
const MAX_IMAGE_PIXELS = 24000000

export interface BuildOptions {
  pageSize: PageSize
  quality: number
  whiteBackground: boolean
  compressImages: boolean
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

function dictNumber(dict: PDFDict, key: string): number | null {
  const value = dict.lookup(PDFName.of(key))
  return value instanceof PDFNumber ? value.asNumber() : null
}

function dictName(dict: PDFDict, key: string): string | null {
  const value = dict.lookup(PDFName.of(key))
  return value instanceof PDFName ? value.asString() : null
}

function resolveColorComponents(colorSpace: PDFObject | undefined): number | null {
  if (colorSpace instanceof PDFName) {
    const name = colorSpace.asString()
    if (name === '/DeviceRGB' || name === '/CalRGB' || name === '/RGB') {
      return 3
    }
    if (name === '/DeviceGray' || name === '/CalGray') {
      return 1
    }
    return null
  }
  if (colorSpace instanceof PDFArray && colorSpace.size() > 1) {
    const family = colorSpace.lookup(0, PDFName).asString()
    if (family === '/ICCBased') {
      const icc = colorSpace.lookup(1, PDFStream)
      const components = dictNumber(icc.dict, 'N')
      return components === 1 || components === 3 ? components : null
    }
    if (family === '/CalRGB') {
      return 3
    }
    if (family === '/CalGray') {
      return 1
    }
  }
  return null
}

function imageFilter(dict: PDFDict): string | null {
  const filter = dict.lookup(PDFName.of('Filter'))
  if (filter instanceof PDFName) {
    return filter.asString()
  }
  if (filter instanceof PDFArray && filter.size() === 1) {
    return filter.lookup(0, PDFName).asString()
  }
  return null
}

interface PredictorParams {
  predictor: number
  colors: number
  bitsPerComponent: number
  columns: number
}

function readPredictorParams(dict: PDFDict): PredictorParams | null {
  const parms = dict.lookup(PDFName.of('DecodeParms'))
  if (parms === undefined) {
    return { predictor: 1, colors: 0, bitsPerComponent: 0, columns: 0 }
  }
  let paramsDict: PDFDict | null = null
  if (parms instanceof PDFDict) {
    paramsDict = parms
  } else if (parms instanceof PDFArray && parms.size() === 1) {
    const first = parms.get(0)
    if (first instanceof PDFDict) {
      paramsDict = first
    }
  }
  if (paramsDict === null) {
    return null
  }
  return {
    predictor: dictNumber(paramsDict, 'Predictor') ?? 1,
    colors: dictNumber(paramsDict, 'Colors') ?? 0,
    bitsPerComponent: dictNumber(paramsDict, 'BitsPerComponent') ?? 0,
    columns: dictNumber(paramsDict, 'Columns') ?? 0
  }
}

function paethPredictor(left: number, up: number, upLeft: number): number {
  const estimate = left + up - upLeft
  const distanceLeft = Math.abs(estimate - left)
  const distanceUp = Math.abs(estimate - up)
  const distanceUpLeft = Math.abs(estimate - upLeft)
  if (distanceLeft <= distanceUp && distanceLeft <= distanceUpLeft) {
    return left
  }
  if (distanceUp <= distanceUpLeft) {
    return up
  }
  return upLeft
}

function applyPredictor(
  data: Uint8Array,
  predictor: number,
  colors: number,
  bitsPerComponent: number,
  columns: number
): Uint8Array | null {
  if (predictor <= 1) {
    return data
  }
  if (bitsPerComponent !== 8 || colors < 1 || columns < 1) {
    return null
  }
  const rowLength = columns * colors
  if (predictor === 2) {
    if (data.length % rowLength !== 0) {
      return null
    }
    const result = data.slice()
    for (let row = 0; row < result.length; row += rowLength) {
      for (let index = colors; index < rowLength; index++) {
        result[row + index] = (result[row + index] + result[row + index - colors]) & 0xff
      }
    }
    return result
  }
  if (predictor < 10) {
    return null
  }
  const stride = rowLength + 1
  if (data.length % stride !== 0) {
    return null
  }
  const rows = data.length / stride
  const result = new Uint8Array(rows * rowLength)
  let previous = new Uint8Array(rowLength)
  for (let row = 0; row < rows; row++) {
    const offset = row * stride
    const filter = data[offset]
    const current = result.subarray(row * rowLength, (row + 1) * rowLength)
    for (let index = 0; index < rowLength; index++) {
      const raw = data[offset + 1 + index]
      const left = index >= colors ? current[index - colors] : 0
      const up = previous[index]
      const upLeft = index >= colors ? previous[index - colors] : 0
      let value: number
      if (filter === 0) {
        value = raw
      } else if (filter === 1) {
        value = raw + left
      } else if (filter === 2) {
        value = raw + up
      } else if (filter === 3) {
        value = raw + ((left + up) >> 1)
      } else if (filter === 4) {
        value = raw + paethPredictor(left, up, upLeft)
      } else {
        return null
      }
      current[index] = value & 0xff
    }
    previous = current
  }
  return result
}

async function rawPixelsToJpeg(
  samples: Uint8Array,
  width: number,
  height: number,
  colors: number,
  qualityPercent: number
): Promise<Uint8Array | null> {
  const pixelCount = width * height
  if (pixelCount <= 0 || samples.length < pixelCount * colors) {
    return null
  }
  const rgba = new Uint8ClampedArray(pixelCount * 4)
  if (colors === 3) {
    for (let index = 0; index < pixelCount; index++) {
      const source = index * 3
      const target = index * 4
      rgba[target] = samples[source]
      rgba[target + 1] = samples[source + 1]
      rgba[target + 2] = samples[source + 2]
      rgba[target + 3] = 255
    }
  } else {
    for (let index = 0; index < pixelCount; index++) {
      const gray = samples[index]
      const target = index * 4
      rgba[target] = gray
      rgba[target + 1] = gray
      rgba[target + 2] = gray
      rgba[target + 3] = 255
    }
  }
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const context = canvas.getContext('2d')
  if (context === null) {
    return null
  }
  context.putImageData(new ImageData(rgba, width, height), 0, 0)
  const quality = Math.min(1, Math.max(0.1, qualityPercent / 100))
  const jpegBlob = await canvasToBlob(canvas, quality)
  return new Uint8Array(await jpegBlob.arrayBuffer())
}

async function recompressImageStream(
  stream: PDFRawStream,
  qualityPercent: number
): Promise<PDFRawStream | null> {
  const dict = stream.dict
  if (imageFilter(dict) !== '/FlateDecode') {
    return null
  }
  if (
    dict.has(PDFName.of('SMask')) ||
    dict.has(PDFName.of('Mask')) ||
    dict.has(PDFName.of('Decode')) ||
    dict.has(PDFName.of('ImageMask'))
  ) {
    return null
  }
  const width = dictNumber(dict, 'Width')
  const height = dictNumber(dict, 'Height')
  if (width === null || height === null || width <= 0 || height <= 0) {
    return null
  }
  if (width * height > MAX_IMAGE_PIXELS) {
    return null
  }
  const bitsPerComponent = dictNumber(dict, 'BitsPerComponent') ?? 8
  if (bitsPerComponent !== 8) {
    return null
  }
  const colors = resolveColorComponents(dict.lookup(PDFName.of('ColorSpace')))
  if (colors !== 1 && colors !== 3) {
    return null
  }
  const params = readPredictorParams(dict)
  if (params === null) {
    return null
  }
  if (params.predictor !== 1) {
    if (params.colors !== 0 && params.colors !== colors) {
      return null
    }
    if (params.bitsPerComponent !== 0 && params.bitsPerComponent !== 8) {
      return null
    }
    if (params.columns !== 0 && params.columns !== width) {
      return null
    }
  }
  let decoded: Uint8Array
  try {
    decoded = decodePDFRawStream(stream).decode()
  } catch {
    return null
  }
  const samples = applyPredictor(decoded, params.predictor, colors, 8, width)
  if (samples === null || samples.length < width * height * colors) {
    return null
  }
  let jpeg: Uint8Array | null
  try {
    jpeg = await rawPixelsToJpeg(samples, width, height, colors, qualityPercent)
  } catch {
    return null
  }
  if (jpeg === null || jpeg.length >= stream.getContentsSize()) {
    return null
  }
  dict.set(PDFName.of('Filter'), PDFName.of('DCTDecode'))
  dict.delete(PDFName.of('DecodeParms'))
  dict.set(PDFName.of('ColorSpace'), PDFName.of('DeviceRGB'))
  dict.set(PDFName.of('BitsPerComponent'), PDFNumber.of(8))
  dict.set(PDFName.of('Width'), PDFNumber.of(width))
  dict.set(PDFName.of('Height'), PDFNumber.of(height))
  return PDFRawStream.of(dict, jpeg)
}

function collectMaskRefs(dict: PDFDict, refs: Set<PDFRef>): void {
  const softMask = dict.get(PDFName.of('SMask'))
  if (softMask instanceof PDFRef) {
    refs.add(softMask)
  }
  const mask = dict.get(PDFName.of('Mask'))
  if (mask instanceof PDFRef) {
    refs.add(mask)
  }
}

async function optimizeVectorImages(
  document: PDFDocument,
  qualityPercent: number
): Promise<void> {
  const entries = document.context.enumerateIndirectObjects()
  const maskRefs = new Set<PDFRef>()
  for (const entry of entries) {
    if (entry[1] instanceof PDFRawStream) {
      collectMaskRefs(entry[1].dict, maskRefs)
    }
  }
  for (const entry of entries) {
    const ref = entry[0]
    const object = entry[1]
    if (!(object instanceof PDFRawStream) || maskRefs.has(ref)) {
      continue
    }
    const subtype = dictName(object.dict, 'Subtype')
    if (subtype !== '/Image') {
      continue
    }
    let replacement: PDFRawStream | null = null
    try {
      replacement = await recompressImageStream(object, qualityPercent)
    } catch {
      replacement = null
    }
    if (replacement !== null) {
      document.context.assign(ref, replacement)
    }
  }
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
  if (options.compressImages) {
    await optimizeVectorImages(source, options.quality)
  }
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
