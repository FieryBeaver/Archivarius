/*
 * Pure helpers for the scripting API's images and plugins (API.md): image type sniffing,
 * data: URL decoding, the compress-or-not decision and imageBlock node building.
 * No imports, no DOM — tested by scripts/test-api-media.mjs.
 */

/** Inputs larger than this are refused before anything else (even compression wouldn't help). */
export const MAX_SOURCE_BYTES = 50 * 1024 * 1024

const MB = 1024 * 1024
const mb = (bytes: number) => `${Math.max(0.1, Math.round((bytes / MB) * 10) / 10).toFixed(1)} MB`

function ascii(bytes: Uint8Array, start: number, end: number): string {
  let s = ''
  for (let i = start; i < Math.min(end, bytes.length); i++) s += String.fromCharCode(bytes[i])
  return s
}

/**
 * The image MIME type from the file's first bytes (its "magic number"), or null when it is not
 * an image the editor can show: PNG, JPEG, GIF, WebP, AVIF, BMP or SVG.
 */
export function sniffImageType(bytes: Uint8Array): string | null {
  const b = bytes
  if (b.length >= 8 && b[0] === 0x89 && ascii(b, 1, 4) === 'PNG' && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) {
    return 'image/png'
  }
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg'
  if (/^GIF8[79]a$/.test(ascii(b, 0, 6))) return 'image/gif'
  if (ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 12) === 'WEBP') return 'image/webp'
  if (ascii(b, 4, 8) === 'ftyp') {
    // ISO-BMFF: the major brand, then compatible brands, inside the ftyp box.
    const boxEnd = Math.min(b.length, Math.max(16, ((b[0] << 24) | (b[1] << 16) | (b[2] << 8) | b[3]) >>> 0), 64)
    for (let i = 8; i + 4 <= boxEnd; i += 4) {
      const brand = ascii(b, i, i + 4)
      if (brand === 'avif' || brand === 'avis') return 'image/avif'
    }
    return null
  }
  // BMP: "BM", then a known DIB header size at offset 14 (so text starting with "BM" isn't one).
  if (b.length >= 26 && ascii(b, 0, 2) === 'BM' && [12, 40, 52, 56, 64, 108, 124].includes(b[14] | (b[15] << 8)) && b[16] === 0 && b[17] === 0) {
    return 'image/bmp'
  }
  // SVG: text whose first tag-ish content is an <svg> element (after an optional prolog/comments).
  const head = new TextDecoder('utf-8', { fatal: false }).decode(b.subarray(0, 4096)).replace(/^﻿/, '').trimStart()
  if (!head.includes('\u0000') && head.startsWith('<') && /<svg[\s>/]/i.test(head)
    && !/<(html|body|head)[\s>]/i.test(head.slice(0, head.search(/<svg[\s>/]/i)))) {
    return 'image/svg+xml'
  }
  return null
}

/** Decodes a data: URL to its declared MIME type and bytes. Throws on a malformed one. */
export function parseDataUrl(url: string): { mime: string; bytes: Uint8Array } {
  const m = /^data:([^,]*?),(.*)$/is.exec(url)
  if (!m) throw new Error('That data: URL is malformed (expected data:<type>;base64,<data>).')
  const meta = m[1].split(';').map((s) => s.trim())
  const base64 = meta.slice(1).some((p) => p.toLowerCase() === 'base64')
  const mime = (meta[0] || 'text/plain').toLowerCase()
  if (base64) {
    let bin: string
    try {
      bin = atob(m[2].replace(/\s+/g, ''))
    } catch {
      throw new Error('That data: URL has invalid base64 data.')
    }
    const bytes = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
    return { mime, bytes }
  }
  let text: string
  try {
    text = decodeURIComponent(m[2])
  } catch {
    throw new Error('That data: URL has invalid percent-encoding.')
  }
  return { mime, bytes: new TextEncoder().encode(text) }
}

/** Throws for inputs too large to even try (MAX_SOURCE_BYTES). */
export function assertSourceSize(size: number): void {
  if (size > MAX_SOURCE_BYTES) {
    throw new Error(`That image is ${mb(size)} — too large to upload or compress (the most accepted is ${mb(MAX_SOURCE_BYTES)}).`)
  }
}

/** Whether the canvas compressor may re-encode this type (raster, not GIF/SVG). */
export function isCompressibleType(mime: string): boolean {
  return mime.startsWith('image/') && mime !== 'image/svg+xml' && mime !== 'image/gif'
}

export interface CompressionInput {
  /** Size of the original image. */
  size: number
  mime: string
  /** The world's threshold (prefs.imageWarnBytes, clamped). */
  threshold: number
  /** The storage cap (10 MB). */
  hardMax: number
  /** The caller's opts.compress: undefined = automatic. */
  compress?: boolean
}

/**
 * Whether to compress before uploading. Throws a readable error when the image can't be
 * uploaded with these options (too large, or compression asked for a GIF/SVG).
 */
export function planCompression({ size, mime, threshold, hardMax, compress }: CompressionInput): 'compress' | 'original' {
  assertSourceSize(size)
  const compressible = isCompressibleType(mime)
  const overHard = size > hardMax
  if (compress === false) {
    if (overHard) throw new Error(`That image is ${mb(size)} — over the ${mb(hardMax)} upload limit. Leave compression on (omit compress) to shrink it.`)
    return 'original'
  }
  if (!compressible) {
    if (compress === true) throw new Error('GIF and SVG images aren’t compressed (they may be animated or vector).')
    if (overHard) throw new Error(`That image is ${mb(size)} — over the ${mb(hardMax)} upload limit, and GIF/SVG images can’t be compressed.`)
    return 'original'
  }
  if (compress === true || overHard || size > threshold) return 'compress'
  return 'original'
}

export type ImageAlign = 'left' | 'center' | 'right'

export interface ImageNodeOptions {
  caption?: string
  /** Percent of the column, 10–100 (default 100). */
  width?: number
  align?: ImageAlign
}

/** The editor's imageBlock node (features/editor/imageBlock.ts) for a stored image. */
export function imageBlockNode(path: string, opts: ImageNodeOptions = {}): { type: 'imageBlock'; attrs: { path: string; width: number; align: ImageAlign; caption: string } } {
  let width = 100
  if (opts.width !== undefined && opts.width !== null) {
    const n = Number(opts.width)
    if (!Number.isFinite(n)) throw new Error('width must be a number (percent of the column, 10–100)')
    width = Math.round(Math.min(100, Math.max(10, n)))
  }
  const align = opts.align ?? 'center'
  if (align !== 'left' && align !== 'center' && align !== 'right') {
    throw new Error("align must be 'left', 'center' or 'right'")
  }
  const caption = opts.caption === undefined || opts.caption === null ? '' : String(opts.caption)
  return { type: 'imageBlock', attrs: { path, width, align, caption } }
}

/** A file name for the upload, with an extension matching `mime`. */
export function imageFileName(name: string | undefined, mime: string): string {
  const ext: Record<string, string> = {
    'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp',
    'image/svg+xml': 'svg', 'image/avif': 'avif', 'image/bmp': 'bmp',
  }
  const base = (name ?? '').replace(/[?#].*$/, '').split('/').pop()?.replace(/\.[^.]+$/, '').replace(/[^\w.-]+/g, '_') || 'image'
  return `${base.slice(0, 80)}.${ext[mime] ?? 'img'}`
}

/** A plugin name from its file URL: ".../tracker/plugin.html" -> "tracker", "dice_roller.html" -> "dice roller". */
export function pluginNameFromUrl(url: string): string {
  let parts: string[]
  try {
    parts = new URL(url).pathname.split('/').filter(Boolean).map((p) => {
      try { return decodeURIComponent(p) } catch { return p }
    })
  } catch {
    return 'Plugin'
  }
  let file = (parts.at(-1) ?? '').replace(/\.html?$/i, '')
  if ((/^(plugin|index|main)$/i.test(file) || !file) && parts.length > 1) file = parts.at(-2)!
  return file.replace(/[_-]+/g, ' ').trim().slice(0, 80) || 'Plugin'
}
