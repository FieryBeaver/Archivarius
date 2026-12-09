import { MAP_IMAGE_MAX_BYTES } from './db'
import type { ProjectPrefs } from './types'

/*
 * Image size limits shared by the upload squeeze dialog (prepareImageUpload.tsx) and the
 * scripting API (src/api/archivarius.ts). No React here, so the API core can use it.
 */

export const DEFAULT_IMAGE_WARN_BYTES = 1024 * 1024
export const IMAGE_WARN_MIN_BYTES = 0.2 * 1024 * 1024
/** The bucket's server-side cap (same as map/cover/doc images). */
export const IMAGE_HARD_MAX_BYTES = MAP_IMAGE_MAX_BYTES

const MB = 1024 * 1024

/** "3.4 MB" / "0.4 MB" (one decimal, at least 0.1). */
export function formatMb(bytes: number): string {
  return `${Math.max(0.1, Math.round((bytes / MB) * 10) / 10).toFixed(1)} MB`
}

/** The effective warn threshold for a world's prefs (clamped to 0.2–10 MB). */
export function imageWarnBytes(prefs: ProjectPrefs | null | undefined): number {
  const n = Number(prefs?.imageWarnBytes)
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_IMAGE_WARN_BYTES
  return Math.min(IMAGE_HARD_MAX_BYTES, Math.max(IMAGE_WARN_MIN_BYTES, n))
}

/** The error for an image that is still over the hard cap after compressing. */
export function tooBigError(bytes: number): Error {
  return new Error(`That image is ${formatMb(bytes)} even after compressing — the limit is ${IMAGE_HARD_MAX_BYTES / MB} MB. Try a smaller image.`)
}
