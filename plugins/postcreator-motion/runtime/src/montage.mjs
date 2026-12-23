/**
 * Render of a Postcreator montage on this computer. `prepare_montage_render`
 * gives a one-hour link to a package: the timeline, links to its media and
 * ready title images. FFmpeg arguments are built here by the same code the
 * server uses (montage-plan.generated.mjs). The package is data from the
 * network: its links may lead only to where it came from itself, and nothing in
 * it can name a file, a protocol or an FFmpeg option.
 */
import { createHash, randomUUID } from 'node:crypto'
import { constants, createWriteStream, existsSync } from 'node:fs'
import { copyFile, link as hardLink, mkdir, mkdtemp, open, readdir, rename, rm, stat, statfs, utimes, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'

import {
  buildMontageFfmpegPlan, buildMontageProbeArgs, evaluateMontageFrame, getMontageExportPreset, hasMontageMotion, isMontageExportPreset,
  keepAudibleMontageClips, listMontageCuts, listMontageShots, LOCAL_MONTAGE_RENDER_LIMITS, montageClipDuration, MONTAGE_FFMPEG_FILTERS,
  montageFrameAt, montageMediaExtension, montagePreviewSize, montageRenderDimensions, MONTAGE_RENDER_CONTRACT_VERSION, MontageSceneDrawer,
  parseMontageProbe, validateMontageRenderState,
} from './montage-plan.generated.mjs'
import { MotionError, probe, round, run, runOk, tool } from './tools.mjs'

const LINK_PATH = /^\/api\/mcp\/direct-views\/[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/
const PLACEHOLDER = /^https:\/\/media\.invalid\/\d{1,4}\.[a-z0-9]{2,5}$/
const CACHE_KEY = /^[0-9a-f]{64}$/
const MAX_PACKAGE_BYTES = 20 * 1024 * 1024
const MAX_TITLE_EDGE = 16_384
const MAX_CACHE_BYTES = 20e9
const SPARE_DISK_BYTES = 500e6
const DAY_MS = 24 * 60 * 60_000
const RENDER_TIMEOUT_MS = 12 * 60 * 60_000
const DOWNLOADS = 4
const ATTEMPTS = 6
const FRAMES_AT_ONCE = 3
const FRAME_EDGE = 1280
const SHEET_COLUMNS = 4
const SHEET_ROWS = 6
const MIN_FFMPEG = 5

const NEW_LINK = 'Запросите новую ссылку через prepare_montage_render и повторите: уже скачанные файлы останутся.'
const log = text => process.stderr.write(`${text}\n`)
const cacheRoot = () => process.env.PC_MOTION_CACHE || path.join(os.homedir(), '.cache', 'postcreator-motion')
const isLoopback = url => ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
const megabytes = bytes => `${Math.round(bytes / 1e6)} МБ`
const minutes = seconds => (seconds < 90 ? `${Math.max(1, Math.round(seconds))} с` : `${Math.round(seconds / 60)} мин`)

/** A link of the signed view route: https, or this very computer in tests. */
export function parsePackageLink(value, origin) {
  let url
  try {
    url = new URL(value)
  } catch {
    url = null
  }
  if (!url || !(url.protocol === 'https:' || (url.protocol === 'http:' && isLoopback(url))) || url.username || url.password
    || url.search || url.hash || !LINK_PATH.test(url.pathname) || (origin !== undefined && url.origin !== origin)) {
    throw new MotionError('link_invalid', origin === undefined ? 'Это не ссылка на пакет рендера Postcreator.' : 'Пакет ссылается на посторонний адрес, скачивание остановлено.', NEW_LINK)
  }
  return url
}

function broken(what) {
  return new MotionError('package_invalid', `Пакет рендера повреждён: ${what}.`, NEW_LINK)
}

/** Checks everything the package says before a single file is downloaded. */
export function readPackage(value, origin) {
  if (!value || typeof value !== 'object' || value.kind !== 'postcreator-montage-render' || !Number.isInteger(value.contract)) throw broken('неизвестный формат')
  if (value.contract > MONTAGE_RENDER_CONTRACT_VERSION) {
    throw new MotionError('plugin_outdated', 'Этот монтаж собран для более новой версии pc-motion.', 'Обновите плагин postcreator-motion и повторите.')
  }
  if (value.contract < MONTAGE_RENDER_CONTRACT_VERSION) throw new MotionError('package_outdated', 'Пакет собран старой версией сайта.', NEW_LINK)
  if (!isMontageExportPreset(value.preset) || !Number.isInteger(value.revision) || !/^[0-9a-f-]{36}$/.test(value.projectId ?? '')) throw broken('нет настроек экспорта')
  let render
  try {
    render = validateMontageRenderState(value.state, { isManagedSource: url => PLACEHOLDER.test(url), preset: value.preset, limits: LOCAL_MONTAGE_RENDER_LIMITS })
  } catch (error) {
    if (error?.code === 'input_limit_exceeded') {
      throw new MotionError('montage_too_large', `В монтаже больше ${LOCAL_MONTAGE_RENDER_LIMITS.maxInputClips} клипов вместе со звуком: столько pc-motion за раз не рендерит.`, 'Разделите монтаж на части.')
    }
    if (error?.code === 'render_duration_exceeded') throw new MotionError('montage_too_large', 'Монтаж длиннее часа.', 'Разделите его на части.')
    throw broken(error?.code ?? 'таймлайн не читается')
  }
  const list = (items, what) => { if (!Array.isArray(items) || items.length > 1_000) throw broken(what); return items }
  const entries = new Map()
  const add = (clipIds, entry) => {
    if (!CACHE_KEY.test(entry.cacheKey ?? '')) throw broken('у файла нет ключа')
    entry.url = parsePackageLink(entry.url, origin)
    // The key comes from the package, so one site cannot plant a file for another.
    entry.name = createHash('sha256').update(`${origin}\n${entry.cacheKey}`).digest('hex') + entry.extension
    for (const id of clipIds) entries.set(id, entry)
  }
  for (const item of list(value.media, 'нет списка файлов')) {
    if (!/^\.[a-z0-9]{2,5}$/.test(item?.extension ?? '')) throw broken('тип файла не поддерживается')
    add(list(item.clipIds, 'нет клипов файла'), { kind: 'media', url: item.url, cacheKey: item.cacheKey, extension: item.extension })
  }
  for (const item of list(value.titles, 'нет списка титров')) {
    if (![item?.width, item?.height].every(edge => Number.isInteger(edge) && edge > 0 && edge <= MAX_TITLE_EDGE)) throw broken('размер титра')
    add([item.clipId], { kind: 'title', url: item.url, cacheKey: item.cacheKey, extension: '.png', width: item.width, height: item.height })
  }
  for (const clip of [...render.visualClips, ...render.audioClips]) {
    const entry = entries.get(clip.id)
    if (!entry || entry.kind !== (clip.type === 'text' ? 'title' : 'media')) throw broken('нет файла клипа')
    if (clip.type !== 'text' && entry.extension !== montageMediaExtension(clip)) throw broken('тип файла не совпадает с клипом')
  }
  return { render, entries, preset: value.preset, revision: value.revision, projectId: value.projectId }
}

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  const stop = () => { clearTimeout(timer); reject(signal.reason) }
  const timer = setTimeout(() => { signal.removeEventListener('abort', stop); resolve() }, ms)
  signal.addEventListener('abort', stop, { once: true })
})

/** One request with retries. The body, if wanted, is read by `consume`, so that a broken download is retried too. */
async function request(url, { signal, method = 'GET', headers, consume }) {
  const base = Number(process.env.PC_MOTION_RETRY_MS) || 1_000
  for (let attempt = 1; ; attempt += 1) {
    let wait = base * 2 ** (attempt - 1)
    let reason
    try {
      const response = await fetch(url, { method, signal, headers: headers?.(), redirect: 'error' })
      if (response.ok) return await consume(response)
      await response.body?.cancel()
      if (response.status === 404) throw new MotionError('link_expired', 'Ссылка на пакет больше не действует: прошёл час, доступ к проекту закрыт или файл удалён.', NEW_LINK)
      if (response.status !== 429 && response.status < 500) throw new MotionError('download_failed', `Скачивание не удалось: HTTP ${response.status}.`, NEW_LINK)
      reason = `HTTP ${response.status}`
      if (response.status === 429) wait = Math.max(wait, Math.min(60, Number(response.headers.get('retry-after')) || 0) * 1_000)
    } catch (error) {
      signal.throwIfAborted()
      if (error instanceof MotionError) throw error
      if (error?.code === 'ENOSPC') throw new MotionError('disk_full', 'На диске кончилось место.', 'Освободите место и повторите: скачанные файлы останутся.')
      reason = 'соединение оборвалось'
    }
    if (attempt === ATTEMPTS) throw new MotionError('download_failed', `Скачивание не удалось: ${reason}.`, 'Проверьте интернет и повторите: уже скачанные файлы останутся.')
    await sleep(wait, signal)
  }
}

async function loadPackage(link, signal) {
  const url = parsePackageLink(link)
  const text = await request(url, {
    signal,
    consume: async response => {
      const chunks = []
      let size = 0
      for await (const chunk of response.body) {
        size += chunk.length
        if (size > MAX_PACKAGE_BYTES) throw broken('слишком большой')
        chunks.push(chunk)
      }
      return Buffer.concat(chunks).toString('utf8')
    },
  })
  let value
  try {
    value = JSON.parse(text)
  } catch {
    throw broken('это не JSON')
  }
  return readPackage(value, url.origin)
}

/** Runs `task` over the items, a few at a time; the first failure stops the rest. */
async function pool(items, size, signal, task) {
  const stop = new AbortController()
  const both = AbortSignal.any([signal, stop.signal])
  const queue = [...items.entries()]
  const results = []
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      both.throwIfAborted()
      try {
        results[next[0]] = await task(next[1], both)
      } catch (error) {
        stop.abort(error)
        throw error
      }
    }
  }))
  return results
}

/** Downloads into the cache under a temporary name; a break continues from the byte it stopped at. */
async function download(entry, directory, signal) {
  const target = path.join(directory, entry.name)
  const part = path.join(directory, `${randomUUID()}.part`)
  let received = 0
  try {
    await request(entry.url, {
      signal,
      headers: () => (received ? { range: `bytes=${received}-` } : {}),
      consume: async response => {
        const range = /^bytes (\d+)-\d+\/(\d+)$/.exec(response.headers.get('content-range') ?? '')
        const resumed = response.status === 206 && Number(range?.[1]) === received
        if (!resumed) received = 0
        const length = Number(response.headers.get('content-length')) || 0
        const total = resumed ? Number(range[2]) : length
        try {
          await pipeline(Readable.fromWeb(response.body), createWriteStream(part, { flags: resumed ? 'a' : 'w' }), { signal })
        } finally {
          received = (await stat(part).catch(() => null))?.size ?? 0
        }
        if (!received || (total && received !== total)) throw new Error('short body')
      },
    })
    await rename(part, target)
  } finally {
    await rm(part, { force: true })
  }
  return target
}

async function freeBytes(directory) {
  const { bavail, bsize } = await statfs(directory)
  return bavail * bsize
}

/** Fetches what is missing from the cache and returns clip id → local file. */
async function fetchFiles({ entries }, clipIds, { signal, outputDirectory, outputBytes }) {
  const directory = path.join(cacheRoot(), 'montage')
  await mkdir(directory, { recursive: true })
  const needed = [...new Set(clipIds.map(id => entries.get(id)))]
  const missing = []
  for (const entry of needed) {
    entry.path = path.join(directory, entry.name)
    const now = new Date()
    if (existsSync(entry.path)) await utimes(entry.path, now, now)
    else missing.push(entry)
  }
  const sizes = await pool(missing.filter(entry => entry.kind === 'media'), DOWNLOADS, signal, (entry, stop) => request(entry.url, {
    signal: stop, method: 'HEAD', consume: async response => Number(response.headers.get('content-length')) || 0,
  }))
  const toDownload = sizes.reduce((sum, size) => sum + size, 0)
  const sameDisk = (await stat(directory)).dev === (await stat(outputDirectory)).dev
  const checks = sameDisk
    ? [[directory, toDownload + outputBytes]]
    : [[directory, toDownload], [outputDirectory, outputBytes]]
  for (const [place, bytes] of checks) {
    const free = await freeBytes(place)
    if (free < bytes + SPARE_DISK_BYTES) {
      throw new MotionError('disk_full', `Нужно около ${megabytes(bytes + SPARE_DISK_BYTES)} свободного места, есть ${megabytes(free)}.`, `Освободите место на диске с папкой ${place}.`)
    }
  }
  if (missing.length) log(`Скачиваю файлов: ${missing.length} (${megabytes(toDownload)}), в кэше уже ${needed.length - missing.length}`)
  await pool(missing, DOWNLOADS, signal, (entry, stop) => download(entry, directory, stop))
  for (const entry of needed) if (entry.kind === 'title') await checkTitle(entry)
  await pruneCache(directory)
  return {
    files: new Map(clipIds.map(id => [id, entries.get(id)])),
    downloadedFiles: missing.length, cachedFiles: needed.length - missing.length,
  }
}

/** The filter graph relies on the size the package names, so the image must have it. */
async function checkTitle(entry) {
  const file = await open(entry.path)
  try {
    const header = Buffer.alloc(24)
    await file.read(header, 0, 24, 0)
    if (header.toString('latin1', 1, 4) === 'PNG' && header.readUInt32BE(16) === entry.width && header.readUInt32BE(20) === entry.height) return
  } finally {
    await file.close()
  }
  await rm(entry.path, { force: true })
  throw broken('картинка титра другого размера')
}

/** Oldest files go first; anything used within a day may belong to a render that runs now. */
async function pruneCache(directory) {
  const files = await Promise.all((await readdir(directory)).map(async name => {
    const file = path.join(directory, name)
    const info = await stat(file).catch(() => null)
    return info?.isFile() ? { file, size: info.size, usedAt: info.mtimeMs } : null
  }))
  const known = files.filter(Boolean).sort((left, right) => left.usedAt - right.usedAt)
  let total = known.reduce((sum, file) => sum + file.size, 0)
  for (const { file, size, usedAt } of known) {
    if (usedAt > Date.now() - DAY_MS || (total <= MAX_CACHE_BYTES && !file.endsWith('.part'))) continue
    await rm(file, { force: true })
    total -= size
  }
}

async function ffmpegMajor(ffmpeg) {
  const { stdout } = await runOk(ffmpeg, ['-hide_banner', '-version'], { timeoutMs: 20_000 })
  // A build from git ("N-12345-g…") is newer than any release that matters here.
  return Number(/^ffmpeg version n?(\d+)\./m.exec(stdout)?.[1] ?? 99)
}

/** Filters and the encoder a montage render needs and this FFmpeg build lacks. */
export async function missingMontageFilters(ffmpeg) {
  const list = async kind => (await run(ffmpeg, ['-hide_banner', `-${kind}`], { timeoutMs: 20_000 }).catch(() => null))?.stdout ?? ''
  const [filters, encoders] = [await list('filters'), await list('encoders')]
  const has = (text, name) => new RegExp(`^\\s*\\S+\\s+${name}\\s`, 'm').test(text)
  return [...MONTAGE_FFMPEG_FILTERS.filter(name => !has(filters, name)), ...(has(encoders, 'libx264') ? [] : ['libx264'])]
}

async function checkFfmpeg() {
  const ffmpeg = await tool('ffmpeg')
  const major = await ffmpegMajor(ffmpeg)
  const missing = await missingMontageFilters(ffmpeg)
  if (major < MIN_FFMPEG || missing.length) {
    throw new MotionError('ffmpeg_unsupported', major < MIN_FFMPEG ? `FFmpeg ${major} слишком старый, нужен ${MIN_FFMPEG} или новее.` : `В этой сборке FFmpeg нет ${missing.join(', ')}.`, 'Поставьте полную сборку FFmpeg: `pc-motion doctor` покажет команду.')
  }
  return { ffmpeg, major }
}

/**
 * Seconds a render should take. Fitted to runs on a 10-core Mac at 1080p: 0.4 s
 * per second of a plain clip, three times that for an animated one, and every
 * output frame passes through the layer of every clip, shown or not. Other
 * computers differ, hence the range.
 */
export function estimateRenderSeconds(render, preset, cores = os.availableParallelism()) {
  const { width, height } = montageRenderDimensions(render.state.aspectRatio, preset)
  const animated = clip => ['scaleX', 'scaleY', 'posX', 'posY', 'rotation', 'opacity'].some(property => hasMontageMotion(clip, property))
  const work = render.visualClips.reduce((sum, clip) => sum + montageClipDuration(clip) * (animated(clip) ? 3 : 1), 0)
  const layers = render.duration * render.visualClips.length * 0.0022
  const seconds = (Math.max(work, render.duration * 0.2) * 0.4 + layers) * (width * height) / (1920 * 1080) * (10 / Math.max(1, cores))
  return { low: Math.ceil(seconds / 2), high: Math.ceil(seconds * 2) }
}

function estimateOutputBytes(render, preset) {
  const { width, height } = montageRenderDimensions(render.state.aspectRatio, preset)
  const bitrate = getMontageExportPreset(preset).videoBitrate
  const video = bitrate ? Number.parseFloat(bitrate) * 1e6 : 12e6 * (width * height) / (1920 * 1080)
  return Math.ceil(render.duration * (video + 256e3) / 8 * 1.2)
}

/** Probes every source once, with the protocol and format limits of the render itself. */
async function probeFiles(files, signal) {
  const ffprobe = await tool('ffprobe')
  const probes = new Map()
  await pool([...new Set(files.values())].filter(entry => entry.kind === 'media'), DOWNLOADS, signal, async (entry, stop) => {
    const result = await run(ffprobe, buildMontageProbeArgs(entry.path), { signal: stop, timeoutMs: 60_000 })
    stop.throwIfAborted()
    if (result.code !== 0) {
      await rm(entry.path, { force: true })
      throw new MotionError('media_broken', 'Один из файлов монтажа не читается.', 'Повторите: файл скачается заново. Если не поможет, замените клип в монтаже.')
    }
    probes.set(entry, parseMontageProbe(result.stdout))
  })
  return probes
}

const numbered = (file, number) => {
  const { dir, name, ext } = path.parse(file)
  return number === 1 ? file : path.join(dir, `${name}-${number}${ext}`)
}

/** Moves the finished file into place. An existing file is never replaced, even one that appeared during the render. */
async function publish(temporary, wanted, exact) {
  for (let number = 1; ; number += 1) {
    const target = numbered(wanted, number)
    try {
      await hardLink(temporary, target).catch(error => {
        if (error.code === 'EEXIST') throw error
        // A disk without hard links, such as an external exFAT one.
        return copyFile(temporary, target, constants.COPYFILE_EXCL)
      })
      return target
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
      if (exact) throw outputExists(target)
    }
  }
}

function outputExists(target) {
  return new MotionError('output_exists', `${target} уже существует.`, 'Укажите другое имя: pc-motion ничего не перезаписывает.')
}

/** Ctrl+C and a closing agent stop the download or FFmpeg, and the temporary files go with them. */
async function cancellable(task) {
  const controller = new AbortController()
  const cancel = () => controller.abort(new MotionError('cancelled', 'Остановлено. Готовый файл не создан.', 'Скачанные файлы остались в кэше, повтор пойдёт быстрее.'))
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP']
  for (const name of signals) process.on(name, cancel)
  try {
    return await task(controller.signal)
  } catch (error) {
    throw controller.signal.aborted ? controller.signal.reason : error
  } finally {
    for (const name of signals) process.off(name, cancel)
  }
}

export function renderMontage(link, { output, fast = false } = {}) {
  return cancellable(async signal => {
    if (fast && process.platform !== 'darwin') throw new MotionError('fast_unsupported', '--fast работает только на macOS.', 'Повторите без --fast.')
    const wanted = output === undefined ? undefined : path.resolve(output)
    if (wanted !== undefined) {
      if (path.extname(wanted).toLowerCase() !== '.mp4') throw new MotionError('argument_invalid', '--output должен быть файлом .mp4.')
      if (existsSync(wanted)) throw outputExists(wanted)
    }
    const pack = await loadPackage(link, signal)
    const { ffmpeg, major } = await checkFfmpeg()
    const { render, preset, revision, projectId } = pack
    const target = wanted ?? path.resolve(`montage-${projectId.slice(0, 8)}-r${revision}.mp4`)
    const outputDirectory = path.dirname(target)
    await mkdir(outputDirectory, { recursive: true })
    const estimate = estimateRenderSeconds(render, preset)
    log(`Монтаж ${minutes(render.duration)}, клипов ${render.visualClips.length + render.audioClips.length}. Рендер займёт примерно от ${minutes(estimate.low)} до ${minutes(estimate.high)}, не считая скачивания.`)

    const clips = [...render.visualClips, ...render.audioClips]
    const { files, ...fetched } = await fetchFiles(pack, clips.map(clip => clip.id), { signal, outputDirectory, outputBytes: estimateOutputBytes(render, preset) })
    const probes = await probeFiles(files, signal)
    for (const clip of render.visualClips) {
      if (clip.type !== 'text' && !probes.get(files.get(clip.id)).hasVideo) throw new MotionError('media_broken', `В файле клипа «${clip.name}» нет изображения.`, 'Замените клип в монтаже.')
    }
    const audible = keepAudibleMontageClips(render, clip => probes.get(files.get(clip.id)).hasAudio)

    const work = await mkdtemp(path.join(outputDirectory, '.pc-motion-'))
    try {
      const temporary = path.join(work, 'output.mp4')
      const plan = buildMontageFfmpegPlan(audible, new Map([...files].map(([id, entry]) => [id, entry.path])), {
        outputPath: temporary, preset, limits: LOCAL_MONTAGE_RENDER_LIMITS, hardwareEncoder: fast,
        untaggedHdClips: new Set([...files].filter(([, entry]) => probes.get(entry)?.isUntaggedHd).map(([id]) => id)),
        monoClips: new Set([...files].filter(([, entry]) => probes.get(entry)?.isMono).map(([id]) => id)),
        inputDimensions: new Map([...files].filter(([, entry]) => entry.kind === 'title').map(([id, { width, height }]) => [id, { width, height }])),
      })
      // A long graph does not fit the command line of Windows, so it goes by file.
      const graph = path.join(work, 'graph.txt')
      await writeFile(graph, plan.graph)
      const args = [...plan.args]
      args.splice(args.indexOf('-filter_complex'), 2, major >= 7 ? '-/filter_complex' : '-filter_complex_script', graph)
      const startedAt = Date.now()
      let reported = 0
      await runOk(ffmpeg, ['-nostats', '-progress', 'pipe:1', ...args], {
        signal, timeoutMs: RENDER_TIMEOUT_MS,
        onStdout: text => {
          const done = Number([...text.matchAll(/^out_time_us=(\d+)/gm)].at(-1)?.[1]) / 1e6 / plan.duration
          if (done >= reported + 0.1) { reported = Math.min(1, done); log(`Рендер: ${Math.round(reported * 100)}%`) }
        },
      })
      const renderSeconds = round((Date.now() - startedAt) / 1_000, 1)
      const result = await probe(temporary)
      const wantsSound = audible.audioClips.length > 0
      if (Math.abs(result.duration - plan.duration) > 0.25 || result.width !== plan.width || result.height !== plan.height || (wantsSound && !result.hasAudio)) {
        throw new MotionError('render_invalid', `Проверка готового файла не прошла: ${round(result.duration)} с вместо ${round(plan.duration)}, ${result.width}×${result.height}, звук ${result.hasAudio ? 'есть' : 'пропал'}.`, 'Файл не сохранён. Повторите рендер.')
      }
      const saved = await publish(temporary, target, wanted !== undefined)
      return {
        output: saved, revision, preset, durationSeconds: round(result.duration), width: result.width, height: result.height, hasAudio: wantsSound,
        bytes: (await stat(saved)).size, renderSeconds, estimatedSeconds: estimate, ...fetched,
        ...(audible.audioClips.length < render.audioClips.length ? { silentClips: render.audioClips.filter(clip => !audible.audioClips.includes(clip)).map(clip => clip.name) } : {}),
      }
    } finally {
      await rm(work, { recursive: true, force: true, maxRetries: 5 })
    }
  })
}

export function montageFrames(link, { out, at, cuts = false } = {}) {
  return cancellable(async signal => {
    if (out !== undefined && (await readdir(path.resolve(out)).catch(() => [])).length) throw outputExists(path.resolve(out))
    const pack = await loadPackage(link, signal)
    const { ffmpeg } = await checkFfmpeg()
    const { render, preset, revision, projectId } = pack
    const state = { ...render.state, clips: [...render.visualClips, ...render.audioClips] }
    const moments = at
      ? at.map(time => ({ frame: montageFrameAt(time) }))
      : cuts
        ? listMontageCuts(state).flatMap(cut => [{ frame: cut.frame - 1, side: 'before_cut' }, { frame: cut.frame, side: 'after_cut' }])
        : listMontageShots(state).map(shot => ({ frame: shot.frame, clip: shot.clipId }))
    if (at?.some(time => time >= render.duration)) throw new MotionError('argument_invalid', `Монтаж длится ${round(render.duration)} с.`)
    if (!moments.length) throw new MotionError('frames_empty', cuts ? 'В монтаже нет склеек.' : 'В монтаже нет шотов.', 'Укажите секунды: --at 0,2.5')

    let directory
    for (let number = 1; directory === undefined; number += 1) {
      const candidate = out === undefined ? numbered(path.resolve(`montage-${projectId.slice(0, 8)}-r${revision}-frames`), number) : path.resolve(out)
      if (out !== undefined || !existsSync(candidate)) directory = candidate
    }
    await mkdir(directory, { recursive: true })
    const scenes = moments.map(moment => evaluateMontageFrame(state, moment.frame))
    const { files, ...fetched } = await fetchFiles(pack, [...new Set(scenes.flatMap(scene => scene.layers.map(layer => layer.clipId)))], {
      signal, outputDirectory: directory, outputBytes: scenes.length * 2e6,
    })
    const exported = montageRenderDimensions(render.state.aspectRatio, preset)
    const ffprobe = await tool('ffprobe')
    const names = new Map(state.clips.map(clip => [clip.id, clip.name]))
    const drawer = new MontageSceneDrawer(
      { ...montagePreviewSize(exported.width, exported.height, FRAME_EDGE), exportWidth: exported.width, exportHeight: exported.height },
      async (name, args) => (await runOk(name === 'ffmpeg' ? ffmpeg : ffprobe, args, { signal, timeoutMs: 120_000 })).stdout,
    )
    const file = index => `frame-${String(index + 1).padStart(3, '0')}.png`
    const frames = await pool(scenes.map((scene, index) => ({ scene, index })), FRAMES_AT_ONCE, signal, async ({ scene, index }) => {
      await drawer.draw(scene, files, path.join(directory, file(index)))
      const { frame, ...about } = moments[index]
      return { file: path.join(directory, file(index)), timeSeconds: round(frame / 30), ...about, clips: scene.layers.map(layer => names.get(layer.clipId)) }
    })
    const perSheet = SHEET_COLUMNS * SHEET_ROWS
    const sheets = []
    for (let start = 0; start < frames.length; start += perSheet) {
      const count = Math.min(perSheet, frames.length - start)
      const columns = Math.min(SHEET_COLUMNS, count)
      const sheet = `sheet-${sheets.length + 1}.jpg`
      // Relative names: a % in the folder would be read as a frame number.
      await runOk(ffmpeg, ['-hide_banner', '-nostdin', '-loglevel', 'error', '-n', '-framerate', '1', '-start_number', String(start + 1), '-i', 'frame-%03d.png',
        '-vf', `scale=480:-2,tile=${columns}x${Math.ceil(count / columns)}:nb_frames=${count}:padding=8:color=0x111214`, '-frames:v', '1', '-q:v', '3', sheet], { cwd: directory, signal, timeoutMs: 120_000 })
      sheets.push(path.join(directory, sheet))
    }
    return { directory, revision, durationSeconds: round(render.duration), sheets, frames, ...fetched }
  })
}
