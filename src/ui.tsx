import {
  Banner,
  Button,
  Checkbox,
  Container,
  Divider,
  IconWarningSmall24,
  Muted,
  SegmentedControl,
  Text,
  Textbox,
  TextboxNumeric,
  Toggle,
  VerticalSpace,
  render
} from '@create-figma-plugin/ui'
import { emit, on } from '@create-figma-plugin/utilities'
import { h } from 'preact'
import { useCallback, useEffect, useRef, useState } from 'preact/hooks'

import { buildPdf, BuildOptions } from './pdf'
import styles from './styles.css'
import {
  ExportDoneHandler,
  ExportErrorHandler,
  ExportMode,
  ExportProgressHandler,
  FrameInfo,
  FrameResult,
  FrameResultHandler,
  FramesReadyHandler,
  PageSize,
  SelectionChangedHandler,
  StartExportHandler,
  UiReadyHandler
} from './types'

type Phase = 'idle' | 'exporting' | 'assembling' | 'done' | 'error'

const DEFAULT_FILENAME = 'frames.pdf'

function sanitizeFilename(value: string): string {
  const trimmed = value.trim()
  const base = trimmed === '' ? DEFAULT_FILENAME : trimmed
  return base.toLowerCase().endsWith('.pdf') ? base : base + '.pdf'
}

function suggestedFilename(frames: Array<FrameInfo>): string {
  if (frames.length !== 1) {
    return DEFAULT_FILENAME
  }
  const safeName = frames[0].name.replace(/[\\/:*?"<>|]+/g, ' ').trim()
  return (safeName === '' ? 'frame' : safeName) + '.pdf'
}

function clampDpi(value: number): number {
  if (Number.isFinite(value) === false) {
    return 144
  }
  return Math.min(600, Math.max(72, Math.round(value)))
}

function clampImageDpi(value: number): number {
  if (Number.isFinite(value) === false) {
    return 60
  }
  return Math.min(144, Math.max(36, Math.round(value)))
}

function formatBytes(bytes: number): string {
  if (bytes <= 0) {
    return '0 KB'
  }
  if (bytes < 1024 * 1024) {
    return Math.max(1, Math.round(bytes / 1024)) + ' KB'
  }
  return (bytes / (1024 * 1024)).toFixed(1) + ' MB'
}

function Plugin() {
  const [frames, setFrames] = useState<Array<FrameInfo>>([])
  const [order, setOrder] = useState<Array<string>>([])
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [mode, setMode] = useState<ExportMode>('vector')
  const [pageSize, setPageSize] = useState<PageSize>('frame')
  const [dpi, setDpi] = useState<number>(144)
  const [imageDpi, setImageDpi] = useState<number>(60)
  const [whiteBackground, setWhiteBackground] = useState<boolean>(true)
  const [compressImages, setCompressImages] = useState<boolean>(false)
  const [filename, setFilename] = useState<string>(DEFAULT_FILENAME)
  const [title, setTitle] = useState<string>('')
  const [author, setAuthor] = useState<string>('')
  const [phase, setPhase] = useState<Phase>('idle')
  const [progress, setProgress] = useState({ done: 0, total: 0, name: '' })
  const [errorText, setErrorText] = useState<string>('')
  const [blobUrl, setBlobUrl] = useState<string | null>(null)
  const [blobSize, setBlobSize] = useState<number>(0)
  const [savedBytes, setSavedBytes] = useState<number>(0)
  const [compressedImages, setCompressedImages] = useState<number>(0)
  const [totalImages, setTotalImages] = useState<number>(0)

  const resultsRef = useRef<Array<FrameResult>>([])
  const buildRef = useRef<BuildOptions>({
    pageSize: 'frame',
    whiteBackground: true,
    compressImages: false,
    imageDpi: 60,
    title: '',
    author: ''
  })
  const filenameRef = useRef<string>(DEFAULT_FILENAME)
  const phaseRef = useRef<Phase>('idle')
  const blobUrlRef = useRef<string | null>(null)

  useEffect(function () {
    buildRef.current = {
      pageSize,
      whiteBackground,
      compressImages,
      imageDpi,
      title,
      author
    }
    filenameRef.current = filename
    phaseRef.current = phase
    blobUrlRef.current = blobUrl
  })

  useEffect(function () {
    return function () {
      if (blobUrlRef.current !== null) {
        URL.revokeObjectURL(blobUrlRef.current)
        blobUrlRef.current = null
      }
    }
  }, [])

  const replaceBlobUrl = useCallback(function (next: string | null) {
    if (blobUrlRef.current !== null && blobUrlRef.current !== next) {
      URL.revokeObjectURL(blobUrlRef.current)
    }
    blobUrlRef.current = next
    setBlobUrl(next)
  }, [])

  function handleFramesUpdate(nextFrames: Array<FrameInfo>) {
    if (phaseRef.current === 'exporting' || phaseRef.current === 'assembling') {
      return
    }
    const ids = nextFrames.map(function (frame) {
      return frame.id
    })
    setFrames(nextFrames)
    setOrder(ids)
    setSelected(new Set(ids))
    setFilename(function (current) {
      return current === DEFAULT_FILENAME ? suggestedFilename(nextFrames) : current
    })
    setErrorText('')
    replaceBlobUrl(null)
    setBlobSize(0)
    setSavedBytes(0)
    setCompressedImages(0)
    setTotalImages(0)
    setPhase('idle')
  }

  useEffect(function () {
    on<FramesReadyHandler>('FRAMES_READY', handleFramesUpdate)
    on<SelectionChangedHandler>('SELECTION_CHANGED', handleFramesUpdate)
    on<ExportProgressHandler>('EXPORT_PROGRESS', function (value) {
      setProgress({ done: value.index, total: value.total, name: value.name })
    })
    on<FrameResultHandler>('FRAME_RESULT', function (result) {
      resultsRef.current.push(result)
      setProgress(function (current) {
        return {
          done: result.index + 1,
          total: current.total > 0 ? current.total : resultsRef.current.length,
          name: result.name
        }
      })
    })
    on<ExportDoneHandler>('EXPORT_DONE', function () {
      setPhase('assembling')
    })
    on<ExportErrorHandler>('EXPORT_ERROR', function (message) {
      setErrorText(message)
      setPhase('error')
    })
    emit<UiReadyHandler>('UI_READY')
  }, [])

  useEffect(
    function () {
      if (phase !== 'assembling') {
        return
      }
      let cancelled = false
      void (async function () {
        try {
          const result = await buildPdf(resultsRef.current, buildRef.current)
          if (cancelled) {
            return
          }
          const blob = new Blob([result.bytes], { type: 'application/pdf' })
          const url = URL.createObjectURL(blob)
          resultsRef.current = []
          replaceBlobUrl(url)
          setBlobSize(blob.size)
          setSavedBytes(result.stats.savedBytes)
          setCompressedImages(result.stats.compressed)
          setTotalImages(result.stats.images)
          setPhase('done')
        } catch (error) {
          if (cancelled) {
            return
          }
          resultsRef.current = []
          const message = error instanceof Error ? error.message : String(error)
          setErrorText(message)
          setPhase('error')
        }
      })()
      return function () {
        cancelled = true
      }
    },
    [phase]
  )

  const handleExport = useCallback(
    function () {
      const ids = order.filter(function (id) {
        return selected.has(id)
      })
      if (ids.length === 0) {
        setErrorText('Выберите хотя бы один фрейм на канвасе.')
        setPhase('error')
        return
      }
      replaceBlobUrl(null)
      setBlobSize(0)
      setSavedBytes(0)
      setCompressedImages(0)
      setTotalImages(0)
      setErrorText('')
      resultsRef.current = []
      setProgress({ done: 0, total: ids.length, name: '' })
      setPhase('exporting')
      emit<StartExportHandler>('START_EXPORT', {
        ids,
        mode,
        dpi: clampDpi(dpi)
      })
    },
    [order, selected, mode, dpi, replaceBlobUrl]
  )

  const handleDownload = useCallback(
    function () {
      if (blobUrl === null) {
        return
      }
      const anchor = document.createElement('a')
      anchor.href = blobUrl
      anchor.download = sanitizeFilename(filename)
      document.body.appendChild(anchor)
      anchor.click()
      anchor.remove()
    },
    [blobUrl, filename]
  )

  const toggleAll = useCallback(
    function (next: boolean) {
      setSelected(next ? new Set(order) : new Set())
    },
    [order]
  )

  const toggleOne = useCallback(function (id: string, next: boolean) {
    setSelected(function (current) {
      const copy = new Set(current)
      if (next) {
        copy.add(id)
      } else {
        copy.delete(id)
      }
      return copy
    })
  }, [])

  const moveFrame = useCallback(function (id: string, direction: number) {
    setOrder(function (current) {
      const index = current.indexOf(id)
      const target = index + direction
      if (index === -1 || target < 0 || target >= current.length) {
        return current
      }
      const copy = current.slice()
      const moved = copy.splice(index, 1)[0]
      copy.splice(target, 0, moved)
      return copy
    })
  }, [])

  const busy = phase === 'exporting' || phase === 'assembling'
  const frameById = new Map<string, FrameInfo>()
  for (const frame of frames) {
    frameById.set(frame.id, frame)
  }
  const selectedCount = order.filter(function (id) {
    return selected.has(id)
  }).length
  const allSelected = order.length > 0 && selectedCount === order.length
  const percent =
    progress.total > 0
      ? Math.max(0, Math.min(100, Math.round((progress.done / progress.total) * 100)))
      : 0

  let statusText = ''
  if (phase === 'exporting') {
    statusText =
      'Экспорт ' +
      progress.done +
      '/' +
      progress.total +
      (progress.name !== '' ? ' — ' + progress.name : '') +
      '…'
  } else if (phase === 'assembling') {
    statusText = 'Сборка PDF…'
  } else if (phase === 'done') {
    statusText = 'PDF готов.'
  } else if (phase === 'error') {
    statusText = ''
  } else if (frames.length === 0) {
    statusText = 'Фреймы не выбраны.'
  } else {
    statusText = 'Выбрано ' + selectedCount + ' из ' + frames.length + ' фреймов.'
  }

  let statsText = ''
  if (phase === 'done' && compressImages) {
    if (totalImages > 0) {
      if (compressedImages > 0) {
        statsText =
          'Сжато ' +
          compressedImages +
          ' из ' +
          totalImages +
          ' изображений' +
          (savedBytes > 0 ? ' (−' + formatBytes(savedBytes) + ')' : '')
      } else {
        statsText = 'Изображения не удалось сжать.'
      }
    } else {
      statsText = 'Растровых изображений в PDF нет.'
    }
  }

  return (
    <Container space="medium">
      <div class={styles.root}>
        <Text>Фреймы в выделении</Text>
        <VerticalSpace space="small" />

        {frames.length === 0 ? (
          <Muted>Выделите один или несколько фреймов на канвасе.</Muted>
        ) : (
          <div>
            <Checkbox
              value={allSelected}
              onValueChange={toggleAll}
              disabled={busy}
            >
              Выбрать все
            </Checkbox>
            <VerticalSpace space="extraSmall" />
            <div class={styles.frameList}>
              {order.map(function (id) {
                const frame = frameById.get(id)
                if (frame === undefined) {
                  return null
                }
                return (
                  <div class={styles.frameRow} key={id}>
                    <Checkbox
                      value={selected.has(id)}
                      onValueChange={function (next: boolean) {
                        toggleOne(id, next)
                      }}
                      disabled={busy}
                    >
                      {''}
                    </Checkbox>
                    <div class={styles.frameInfo}>
                      <div class={styles.frameName}>{frame.name}</div>
                      <div class={styles.frameSize}>
                        {Math.round(frame.width)} × {Math.round(frame.height)}
                      </div>
                    </div>
                    <div class={styles.moveButtons}>
                      <button
                        class={styles.moveButton}
                        disabled={busy}
                        onClick={function () {
                          moveFrame(id, -1)
                        }}
                        type="button"
                      >
                        ↑
                      </button>
                      <button
                        class={styles.moveButton}
                        disabled={busy}
                        onClick={function () {
                          moveFrame(id, 1)
                        }}
                        type="button"
                      >
                        ↓
                      </button>
                    </div>
                  </div>
                )
              })}
            </div>
          </div>
        )}

        <VerticalSpace space="medium" />
        <Divider />
        <VerticalSpace space="medium" />

        <div class={styles.fieldLabel}>Режим экспорта</div>
        <SegmentedControl
          value={mode}
          onValueChange={function (value: string) {
            setMode(value === 'raster' ? 'raster' : 'vector')
          }}
          options={[
            { value: 'vector', children: 'Вектор' },
            { value: 'raster', children: 'Растр (JPEG)' }
          ]}
          disabled={busy}
        />
        <VerticalSpace space="extraSmall" />
        <Muted>
          {mode === 'vector'
            ? 'Векторный PDF. Текст и фигуры остаются чёткими.'
            : 'Каждый фрейм растрируется и сжимается в JPEG.'}
        </Muted>

        {mode === 'vector' ? (
          <div>
            <VerticalSpace space="small" />
            <Toggle
              value={compressImages}
              onValueChange={function (value: boolean) {
                setCompressImages(value)
              }}
              disabled={busy}
            >
              Сжимать изображения (JPEG)
            </Toggle>
            {compressImages ? (
              <div>
                <VerticalSpace space="small" />
                <div class={styles.fieldLabel}>Разрешение изображений (DPI)</div>
                <TextboxNumeric
                  value={String(imageDpi)}
                  onNumericValueInput={function (value: number | null) {
                    setImageDpi(value === null ? 60 : value)
                  }}
                  validateOnBlur={function (value: number | null) {
                    return clampImageDpi(value === null ? 60 : value)
                  }}
                  integer={true}
                  disabled={busy}
                />
                <VerticalSpace space="extraSmall" />
                <Muted>
                  Перекодирует растровые картинки внутри PDF в JPEG и понижает их
                  разрешение относительно 72 DPI. Текст и вектор не меняются,
                  прозрачность сохраняется.
                </Muted>
              </div>
            ) : null}
          </div>
        ) : null}

        {mode === 'raster' ? (
          <div>
            <VerticalSpace space="small" />
            <div class={styles.fieldLabel}>Разрешение (DPI)</div>
            <TextboxNumeric
              value={String(dpi)}
              onNumericValueInput={function (value: number | null) {
                setDpi(value === null ? 144 : value)
              }}
              validateOnBlur={function (value: number | null) {
                return clampDpi(value === null ? 144 : value)
              }}
              integer={true}
              disabled={busy}
            />
            <VerticalSpace space="extraSmall" />
            <Muted>Выше 288 DPI экспорт идёт по ширине в пикселях.</Muted>
            <VerticalSpace space="small" />
            <Toggle
              value={whiteBackground}
              onValueChange={function (value: boolean) {
                setWhiteBackground(value)
              }}
              disabled={busy}
            >
              Белый фон (JPEG)
            </Toggle>
            <VerticalSpace space="extraSmall" />
            <Muted>
              Выключите, чтобы сохранить прозрачность и встроить PNG без потерь.
            </Muted>
          </div>
        ) : null}

        <VerticalSpace space="medium" />
        <div class={styles.fieldLabel}>Размер страницы</div>
        <SegmentedControl
          value={pageSize}
          onValueChange={function (value: string) {
            setPageSize(value === 'a4' ? 'a4' : 'frame')
          }}
          options={[
            { value: 'frame', children: 'Размер фрейма' },
            { value: 'a4', children: 'A4' }
          ]}
          disabled={busy}
        />

        <VerticalSpace space="medium" />
        <div class={styles.fieldLabel}>Имя файла</div>
        <Textbox
          value={filename}
          onValueInput={function (value: string) {
            setFilename(value)
          }}
          placeholder={DEFAULT_FILENAME}
          disabled={busy}
        />

        <VerticalSpace space="small" />
        <div class={styles.twoColumns}>
          <div>
            <div class={styles.fieldLabel}>Заголовок</div>
            <Textbox
              value={title}
              onValueInput={function (value: string) {
                setTitle(value)
              }}
              placeholder="Необязательно"
              disabled={busy}
            />
          </div>
          <div>
            <div class={styles.fieldLabel}>Автор</div>
            <Textbox
              value={author}
              onValueInput={function (value: string) {
                setAuthor(value)
              }}
              placeholder="Необязательно"
              disabled={busy}
            />
          </div>
        </div>

        <VerticalSpace space="medium" />
        <Button
          fullWidth
          loading={busy}
          disabled={busy || selectedCount === 0}
          onClick={handleExport}
        >
          {phase === 'done' ? 'Экспортировать снова' : 'Экспорт в PDF'}
        </Button>

        {phase === 'done' && blobUrl !== null ? (
          <div>
            <VerticalSpace space="small" />
            <Button fullWidth onClick={handleDownload}>
              Скачать PDF ({formatBytes(blobSize)})
            </Button>
          </div>
        ) : null}

        {busy ? (
          <div>
            <VerticalSpace space="small" />
            <div class={styles.progressTrack}>
              <div
                class={styles.progressFill}
                style={{ width: (phase === 'assembling' ? 100 : percent) + '%' }}
              />
            </div>
          </div>
        ) : null}

        <VerticalSpace space="small" />
        {errorText !== '' ? (
          <Banner variant="warning" icon={<IconWarningSmall24 />}>
            {errorText}
          </Banner>
        ) : (
          <div>
            <Muted>{statusText}</Muted>
            {statsText !== '' ? (
              <div>
                <VerticalSpace space="extraSmall" />
                <Muted>{statsText}</Muted>
              </div>
            ) : null}
          </div>
        )}
      </div>
    </Container>
  )
}

export default render(Plugin)
