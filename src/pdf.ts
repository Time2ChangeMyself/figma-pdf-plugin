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
const RASTER_JPEG_QUALITY = 85
const VECTOR_JPEG_QUALITY = 70
const VECTOR_DPI_BASE = 72
const MIN_IMAGE_SCALE = 0.25

export interface BuildOptions {
  pageSize: PageSize
  whiteBackground: boolean
  compressImages: boolean
  imageDpi: number
  title: string
  author: string
}

export interface BuildStats {
  images: number
  compressed: number
  savedBytes: number
}

export interface BuildResult {
  bytes: Uint8Array
  stats: BuildStats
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

async function deflateBytes(data: Uint8Array): Promise<Uint8Array | null> {
  if (typeof CompressionStream !== 'function') {
    return null
  }
  try {
    const stream = new Blob([data])
      .stream()
      .pipeThrough(new CompressionStream('deflate'))
    return new Uint8Array(await new Response(stream).arrayBuffer())
  } catch {
    return null
  }
}

function fillRgba(
  samples: Uint8Array,
  width: number,
  height: number,
  colors: number
): Uint8ClampedArray | null {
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
  return rgba
}

function samplesToCanvas(
  samples: Uint8Array,
  width: number,
  height: number,
  colors: number
): HTMLCanvasElement | null {
  const rgba = fillRgba(samples, width, height, colors)
  if (rgba === null) {
    return null
  }
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const context = canvas.getContext('2d')
  if (context === null) {
    return null
  }
  context.putImageData(new ImageData(rgba, width, height), 0, 0)
  return canvas
}

function drawScaledCanvas(
  source: CanvasImageSource,
  width: number,
  height: number
): HTMLCanvasElement | null {
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const context = canvas.getContext('2d')
  if (context === null) {
    return null
  }
  context.imageSmoothingEnabled = true
  context.imageSmoothingQuality = 'high'
  context.fillStyle = '#ffffff'
  context.fillRect(0, 0, width, height)
  context.drawImage(source, 0, 0, width, height)
  return canvas
}

async function encodeCanvasJpeg(canvas: HTMLCanvasElement): Promise<Uint8Array> {
  const jpegBlob = await canvasToBlob(canvas, VECTOR_JPEG_QUALITY / 100)
  return new Uint8Array(await jpegBlob.arrayBuffer())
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

function resizeGray(
  samples: Uint8Array,
  width: number,
  height: number,
  nextWidth: number,
  nextHeight: number
): Uint8Array {
  const result = new Uint8Array(nextWidth * nextHeight)
  if (width === nextWidth && height === nextHeight) {
    result.set(samples.subarray(0, nextWidth * nextHeight))
    return result
  }
  const xRatio = width / nextWidth
  const yRatio = height / nextHeight
  for (let y = 0; y < nextHeight; y++) {
    const sourceY = (y + 0.5) * yRatio - 0.5
    const y0 = Math.max(0, Math.min(height - 1, Math.floor(sourceY)))
    const y1 = Math.min(height - 1, y0 + 1)
    const wy = Math.max(0, Math.min(1, sourceY - y0))
    for (let x = 0; x < nextWidth; x++) {
      const sourceX = (x + 0.5) * xRatio - 0.5
      const x0 = Math.max(0, Math.min(width - 1, Math.floor(sourceX)))
      const x1 = Math.min(width - 1, x0 + 1)
      const wx = Math.max(0, Math.min(1, sourceX - x0))
      const topLeft = samples[y0 * width + x0]
      const topRight = samples[y0 * width + x1]
      const bottomLeft = samples[y1 * width + x0]
      const bottomRight = samples[y1 * width + x1]
      const top = topLeft + (topRight - topLeft) * wx
      const bottom = bottomLeft + (bottomRight - bottomLeft) * wx
      result[y * nextWidth + x] = Math.round(top + (bottom - top) * wy)
    }
  }
  return result
}

interface GrayMask {
  samples: Uint8Array
  width: number
  height: number
}

function readGrayMask(mask: PDFRawStream): GrayMask | null {
  const dict = mask.dict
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
  const colorSpace = dict.lookup(PDFName.of('ColorSpace'))
  const colors = colorSpace === undefined ? 1 : resolveColorComponents(colorSpace)
  if (colors !== 1) {
    return null
  }
  const params = readPredictorParams(dict)
  if (params === null) {
    return null
  }
  if (params.predictor !== 1) {
    if (params.colors !== 0 && params.colors !== 1) {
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
    decoded = decodePDFRawStream(mask).decode()
  } catch {
    return null
  }
  const samples = applyPredictor(decoded, params.predictor, 1, 8, width)
  if (samples === null || samples.length < width * height) {
    return null
  }
  return { samples, width, height }
}

interface ImageRecompression {
  stream: PDFRawStream
  originalBytes: number
  newBytes: number
  mask: PDFRawStream | null
  maskRef: PDFRef | null
  maskOriginalBytes: number
  maskNewBytes: number
}

async function recompressImageStream(
  document: PDFDocument,
  stream: PDFRawStream,
  scale: number
): Promise<ImageRecompression | null> {
  const dict = stream.dict
  const filter = imageFilter(dict)
  if (filter !== '/DCTDecode' && filter !== '/FlateDecode') {
    return null
  }
  if (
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
  let predictorParams: PredictorParams = {
    predictor: 1,
    colors: 0,
    bitsPerComponent: 0,
    columns: 0
  }
  if (filter === '/FlateDecode') {
    const params = readPredictorParams(dict)
    if (params === null) {
      return null
    }
    predictorParams = params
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
  }
  const nextWidth = Math.max(1, Math.round(width * scale))
  const nextHeight = Math.max(1, Math.round(height * scale))
  const needsResize = nextWidth !== width || nextHeight !== height

  let jpeg: Uint8Array
  if (filter === '/DCTDecode') {
    const bitmap = await loadImageBitmap(
      new Blob([stream.getContents()], { type: 'image/jpeg' })
    )
    try {
      const canvas = drawScaledCanvas(bitmap.source, nextWidth, nextHeight)
      if (canvas === null) {
        return null
      }
      jpeg = await encodeCanvasJpeg(canvas)
    } finally {
      bitmap.dispose()
    }
  } else {
    let decoded: Uint8Array
    try {
      decoded = decodePDFRawStream(stream).decode()
    } catch {
      return null
    }
    const samples = applyPredictor(
      decoded,
      predictorParams.predictor,
      colors,
      8,
      width
    )
    if (samples === null || samples.length < width * height * colors) {
      return null
    }
    const sourceCanvas = samplesToCanvas(samples, width, height, colors)
    if (sourceCanvas === null) {
      return null
    }
    const canvas = needsResize
      ? drawScaledCanvas(sourceCanvas, nextWidth, nextHeight)
      : sourceCanvas
    if (canvas === null) {
      return null
    }
    jpeg = await encodeCanvasJpeg(canvas)
  }

  const originalBytes = stream.getContentsSize()
  if (jpeg.length >= originalBytes) {
    return null
  }

  let maskReplacement: PDFRawStream | null = null
  let maskRef: PDFRef | null = null
  let maskOriginalBytes = 0
  let maskNewBytes = 0
  if (needsResize) {
    const softMask = dict.get(PDFName.of('SMask'))
    if (softMask !== undefined) {
      if (!(softMask instanceof PDFRef)) {
        return null
      }
      const maskObject = document.context.lookup(softMask)
      if (!(maskObject instanceof PDFRawStream)) {
        return null
      }
      const mask = readGrayMask(maskObject)
      if (mask === null) {
        return null
      }
      const resizedMask = resizeGray(
        mask.samples,
        mask.width,
        mask.height,
        nextWidth,
        nextHeight
      )
      const compressedMask = await deflateBytes(resizedMask)
      if (compressedMask === null) {
        return null
      }
      const maskDict = maskObject.dict
      maskOriginalBytes = maskObject.getContentsSize()
      maskNewBytes = compressedMask.length
      if (jpeg.length + maskNewBytes >= originalBytes + maskOriginalBytes) {
        return null
      }
      maskDict.set(PDFName.of('Filter'), PDFName.of('FlateDecode'))
      maskDict.delete(PDFName.of('DecodeParms'))
      maskDict.set(PDFName.of('ColorSpace'), PDFName.of('DeviceGray'))
      maskDict.set(PDFName.of('BitsPerComponent'), PDFNumber.of(8))
      maskDict.set(PDFName.of('Width'), PDFNumber.of(nextWidth))
      maskDict.set(PDFName.of('Height'), PDFNumber.of(nextHeight))
      maskReplacement = PDFRawStream.of(maskDict, compressedMask)
      maskRef = softMask
    }
  }

  dict.set(PDFName.of('Filter'), PDFName.of('DCTDecode'))
  dict.delete(PDFName.of('DecodeParms'))
  dict.set(PDFName.of('ColorSpace'), PDFName.of('DeviceRGB'))
  dict.set(PDFName.of('BitsPerComponent'), PDFNumber.of(8))
  dict.set(PDFName.of('Width'), PDFNumber.of(nextWidth))
  dict.set(PDFName.of('Height'), PDFNumber.of(nextHeight))

  return {
    stream: PDFRawStream.of(dict, jpeg),
    originalBytes,
    newBytes: jpeg.length,
    mask: maskReplacement,
    maskRef,
    maskOriginalBytes,
    maskNewBytes
  }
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
  imageDpi: number,
  stats: BuildStats
): Promise<void> {
  const scale = Math.min(1, Math.max(MIN_IMAGE_SCALE, imageDpi / VECTOR_DPI_BASE))
  const entries = document.context.enumerateIndirectObjects()
  const maskRefs = new Set<PDFRef>()
  const smaskCounts = new Map<string, number>()
  for (const entry of entries) {
    if (!(entry[1] instanceof PDFRawStream)) {
      continue
    }
    const dict = entry[1].dict
    collectMaskRefs(dict, maskRefs)
    const softMask = dict.get(PDFName.of('SMask'))
    if (softMask instanceof PDFRef) {
      const key = softMask.toString()
      smaskCounts.set(key, (smaskCounts.get(key) ?? 0) + 1)
    }
  }
  for (const entry of entries) {
    const ref = entry[0]
    const object = entry[1]
    if (!(object instanceof PDFRawStream) || maskRefs.has(ref)) {
      continue
    }
    if (dictName(object.dict, 'Subtype') !== '/Image') {
      continue
    }
    stats.images++
    const softMask = object.dict.get(PDFName.of('SMask'))
    if (softMask instanceof PDFRef && (smaskCounts.get(softMask.toString()) ?? 0) > 1) {
      continue
    }
    let result: ImageRecompression | null = null
    try {
      result = await recompressImageStream(document, object, scale)
    } catch {
      result = null
    }
    if (result === null) {
      continue
    }
    document.context.assign(ref, result.stream)
    if (result.mask !== null && result.maskRef !== null) {
      document.context.assign(result.maskRef, result.mask)
    }
    stats.compressed++
    stats.savedBytes += result.originalBytes - result.newBytes
    stats.savedBytes += result.maskOriginalBytes - result.maskNewBytes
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
  const jpegBytes = await encodeJpeg(pngBytes, RASTER_JPEG_QUALITY)
  return await document.embedJpg(jpegBytes)
}

async function addVectorPages(
  document: PDFDocument,
  result: FrameResult,
  options: BuildOptions,
  stats: BuildStats
): Promise<void> {
  const source = await PDFDocument.load(base64ToBytes(result.base64))
  if (options.compressImages) {
    await optimizeVectorImages(source, options.imageDpi, stats)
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

async function compressUnfilteredStreams(
  document: PDFDocument,
  stats: BuildStats
): Promise<void> {
  const entries = document.context.enumerateIndirectObjects()
  for (const entry of entries) {
    const ref = entry[0]
    const object = entry[1]
    if (!(object instanceof PDFRawStream)) {
      continue
    }
    if (object.dict.has(PDFName.of('Filter'))) {
      continue
    }
    const originalBytes = object.getContentsSize()
    if (originalBytes <= 256) {
      continue
    }
    const compressed = await deflateBytes(object.getContents())
    if (compressed === null || compressed.length >= originalBytes) {
      continue
    }
    object.dict.set(PDFName.of('Filter'), PDFName.of('FlateDecode'))
    document.context.assign(ref, PDFRawStream.of(object.dict, compressed))
    stats.savedBytes += originalBytes - compressed.length
  }
}

export async function buildPdf(
  results: Array<FrameResult>,
  options: BuildOptions
): Promise<BuildResult> {
  const document = await PDFDocument.create()
  const stats: BuildStats = { images: 0, compressed: 0, savedBytes: 0 }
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
        await addVectorPages(document, result, options, stats)
      } else {
        await addRasterPage(document, result, options)
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      throw new Error('Фрейм «' + result.name + '»: ' + message)
    }
  }

  if (options.compressImages) {
    await compressUnfilteredStreams(document, stats)
  }

  const bytes = await document.save({ useObjectStreams: true })
  return { bytes, stats }
}
