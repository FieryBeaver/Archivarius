/*
 * The scripting API (API.md): a small, friendly layer over src/lib/db.ts for creating and
 * editing notes from the DevTools console, a bookmarklet or other scripts.
 *
 * Framework-free: no React, no zustand. Everything goes through the db.ts helpers, so
 * writes are exactly what the editor does (savePageTabs / updatePage + mention syncing,
 * RLS on the server, live-update broadcasts to other members). The host (browser.ts)
 * supplies the open world and is told about every successful write.
 */
import * as db from '../lib/db'
import { COMPRESS_MAX_EDGE, compressImage, compressedFile } from '../lib/imageCompress'
import { IMAGE_HARD_MAX_BYTES, imageWarnBytes, tooBigError } from '../lib/imageLimits'
import type { Page, PageTab, Plugin } from '../lib/types'
import { childrenOf, positionBetween } from '../state/pageTree'
import type * as PluginMarket from '../features/settings/pluginMarket'
import {
  EMPTY_DOC, docToMarkdown, markdownToBlocks, markdownToDoc,
  type JsonNode, type PageRef,
} from './markdown'
import {
  assertSourceSize, imageBlockNode, imageFileName, parseDataUrl, planCompression,
  pluginNameFromUrl, sniffImageType, type ImageAlign,
} from './media'

export type { JsonNode } from './markdown'

// ---------- public types ----------

export interface WorldInfo {
  id: string
  name: string
}

export interface CreateNoteOptions {
  title: string
  /** Initial body, in the Markdown subset (see API.md). */
  text?: string
  /** Parent page: its id or exact title. Omit for a top-level page. */
  parent?: string | null
  /** An emoji or icon name, as in the icon picker. */
  icon?: string | null
  /** Create it secret (hidden from players, with everything under it). */
  secret?: boolean
}

export interface ListNotesOptions {
  /** Only the direct children of this page (id or title); null = top-level pages. Omit for all. */
  parent?: string | null
}

export type Replacer = string | ((match: string, ...args: unknown[]) => string)

export interface Notes {
  /** Creates a note (a document page). */
  create(opts: CreateNoteOptions): Promise<Note>
  /** A note by id or exact title (case-insensitive if no exact match). */
  get(idOrTitle: string): Promise<Note>
  /** Notes whose title contains `query` (case-insensitive, up to 10). */
  find(query: string): Promise<Note[]>
  /** Every page you can see, or the children of `parent`, in sidebar order. */
  list(opts?: ListNotesOptions): Promise<Note[]>
}

export interface World {
  /** The world's id (resolves the name on first use). */
  id(): Promise<string>
  info(): Promise<WorldInfo>
  readonly notes: Notes
  /** The world's image library (document images). */
  readonly images: Images
  /** The world's installed plugins and the plugin market. */
  readonly plugins: Plugins
}

/** An image: a File/Blob, a data: URL, or an http(s) URL (downloaded with fetch; the site must allow CORS). */
export type ImageSource = Blob | string

export interface UploadImageOptions {
  /**
   * undefined (default) = compress when the image is over the world's size threshold
   * (Settings → General, default 1 MB) or the 10 MB upload limit; true = always compress;
   * false = never (the original is uploaded, up to 10 MB). GIF and SVG are never re-encoded.
   */
  compress?: boolean
}

export interface AddImageOptions extends UploadImageOptions {
  caption?: string
  /** Percent of the column width, 10–100 (default 100). */
  width?: number
  /** Default 'center'. */
  align?: ImageAlign
}

export interface StoredImage {
  /** Storage path, as kept in the document's image block. */
  path: string
  /** Public URL of the image. */
  url: string
  /** Size of what was uploaded. */
  bytes: number
  /** Whether the uploaded file is a compressed copy (WebP, or JPEG where WebP isn't available). */
  compressed: boolean
}

export interface LibraryImage {
  path: string
  url: string
  name: string
  createdAt: string
}

export interface Images {
  /** Uploads an image to the world's library (no note changes). */
  add(src: ImageSource, opts?: UploadImageOptions): Promise<StoredImage>
  /** The library's images, newest first. */
  list(): Promise<LibraryImage[]>
}

export interface InstalledPlugin {
  id: string
  name: string
  icon: string | null
  installedAt: string
}

export interface CatalogPlugin {
  slug: string
  name: string
  version: string
  author: string
  blurb: string
  tags: string[]
  license: string
  /** Declared size in bytes (0 when the provider doesn't say). */
  bytes: number
  icon: string | null
  /** Absolute URL of the plugin's HTML file. */
  url: string
}

export interface Catalog {
  /** The index.json URL the catalog came from. */
  provider: string
  name: string
  description: string
  homepage: string
  plugins: CatalogPlugin[]
}

export interface InstallPluginOptions {
  /** Look the slug up in this provider (an index.json https URL) instead of the world's providers. */
  provider?: string
  /** Install under this name instead of the catalog's (or the file's) name. */
  name?: string
}

export interface Plugins {
  /** The world's installed plugins. */
  installed(): Promise<InstalledPlugin[]>
  /** Provider URLs the world uses: Official first, then the ones added in Settings → Plugins. */
  providers(): Promise<string[]>
  /** A provider's catalog; no argument = the Official registry. */
  catalog(provider?: string): Promise<Catalog>
  /** Installs a catalog plugin (slug or name) or a plugin HTML file URL (https). Owners only. */
  install(slugOrUrl: string, opts?: InstallPluginOptions): Promise<InstalledPlugin>
  /** Uninstalls a plugin (id or name). Tabs and blocks using it keep their data. Owners only. */
  remove(idOrName: string): Promise<void>
}

/** addMapTab's target: an existing map page (id or title), or { new: title } to create one under the note. */
export type MapTarget = string | { new: string | true }

export interface Note {
  readonly id: string
  readonly worldId: string
  readonly title: string
  readonly icon: string | null
  readonly parentId: string | null
  readonly kind: Page['kind']
  /** The page's own secret flag (a secret ancestor hides it too). */
  readonly secret: boolean
  readonly updatedAt: string
  /** App path of the page, e.g. /project/<world>/page/<id>. */
  readonly path: string

  /** The note's body as Markdown (fetched fresh). */
  text(): Promise<string>
  /** The note's body as the editor's ProseMirror JSON (fetched fresh). */
  json(): Promise<JsonNode>
  /** Adds Markdown blocks at the end. */
  append(markdown: string): Promise<Note>
  /** Adds Markdown blocks at the start. */
  prepend(markdown: string): Promise<Note>
  /** Replaces the whole body. */
  setText(markdown: string): Promise<Note>
  /** Find-and-replace on the Markdown rendering (string = every occurrence), then saves. */
  replace(find: string | RegExp, replaceWith: Replacer): Promise<Note>
  rename(title: string): Promise<Note>
  /** Moves under another page (id or title), or to the top level with null. */
  move(parent: string | null): Promise<Note>
  /** Marks the page secret. */
  hide(): Promise<Note>
  /** Clears the page's secret flag. */
  show(): Promise<Note>
  /** Copies the page AND everything under it, next to it; resolves to the copy ("<title> copy"). */
  duplicate(): Promise<Note>
  /** Deletes the page AND everything under it. */
  delete(): Promise<void>
  /** Re-reads the page's metadata. */
  refresh(): Promise<Note>
  /** Uploads an image (auto-compressed when large) and adds it at the end of the note. */
  addImage(src: ImageSource, opts?: AddImageOptions): Promise<StoredImage>
  /** Adds a tab hosting an installed plugin (id or name); resolves to the new tab's id. */
  addPluginTab(plugin: string, tabTitle?: string): Promise<string>
  /** Adds a tab showing a map page; `{ new: 'Title' }` creates the map under this note first. Resolves to the tab id. */
  addMapTab(map: MapTarget, tabTitle?: string): Promise<string>
}

export interface Archivarius {
  /** A world by name or id; no argument = the world open in the app. */
  world(nameOrId?: string): World
  /** Worlds you can access. */
  worlds(): Promise<WorldInfo[]>
  /** Shortcut for world().notes (the open world). */
  readonly notes: Notes
  /** Shortcut for world().images (the open world). */
  readonly images: Images
  /** Shortcut for world().plugins (the open world). */
  readonly plugins: Plugins
  /** The Markdown converters, for scripts that work with raw JSON. */
  readonly markdown: {
    toJson(markdown: string): JsonNode
    fromJson(doc: unknown): string
  }
}

/** A successful write, reported to the host so it can refresh its views. */
export interface ApiChange {
  worldId: string
  /** 'content' = only the body of `pages` changed; 'pages' = structure / metadata; 'plugins' = installed plugins. */
  kind: 'pages' | 'content' | 'plugins'
  pageIds: string[]
  /** The saved rows, when the write returned them. */
  pages: Page[]
}

export interface ArchivariusHost {
  /** The world open in the app, or null. */
  currentWorldId(): string | null
  /** Called after every successful write (errors thrown here are ignored). */
  onChange?(change: ApiChange): void | Promise<void>
  /**
   * The plugin market (src/features/settings/pluginMarket.ts). Passed in rather than imported
   * so this core stays free of React (the market validates icons against the icon set).
   * Without it, plugins.catalog() / install() / providers() throw.
   */
  market?: PluginMarketApi
  /** Image compressor; defaults to the app's canvas one (lib/imageCompress.ts, browser only). */
  compressImage?: typeof compressImage
}

export type PluginMarketApi = Pick<typeof PluginMarket,
  'OFFICIAL_PROVIDER_URL' | 'loadIndex' | 'downloadPlugin' | 'providerUrlProblem' | 'normalizeProviderUrl' | 'customProviders'>

// ---------- errors ----------

const PERMISSION = /row-level security|permission denied|42501|violates.*polic|JSON object requested|multiple \(or no\) rows|coerce the result to a single JSON object/i

/** Runs a db.ts write; RLS refusals become a clear "Permission denied" error. */
async function write<T>(what: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    if (PERMISSION.test(msg)) throw new Error(`Permission denied by the server: you can't ${what}`)
    throw new Error(`Couldn't ${what}: ${msg}`)
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function quote(s: string): string {
  return `'${s}'`
}

// ---------- implementation ----------

export function createArchivarius(host: ArchivariusHost): Archivarius {
  async function report(change: ApiChange): Promise<void> {
    try {
      await host.onChange?.(change)
    } catch {
      /* view refresh is best-effort */
    }
  }

  async function resolveWorld(nameOrId: string | undefined): Promise<WorldInfo> {
    const projects = await db.listProjects()
    if (nameOrId === undefined) {
      const id = host.currentWorldId()
      if (!id) throw new Error("No world is open. Open one in the app, or use archivarius.world('World name').")
      const p = projects.find((x) => x.id === id)
      if (!p) throw new Error('The open world is not accessible to you')
      return { id: p.id, name: p.name }
    }
    const key = String(nameOrId).trim()
    const byId = projects.find((p) => p.id === key)
    if (byId) return { id: byId.id, name: byId.name }
    let hits = projects.filter((p) => p.name === key)
    if (hits.length === 0) hits = projects.filter((p) => p.name.toLowerCase() === key.toLowerCase())
    if (hits.length === 1) return { id: hits[0].id, name: hits[0].name }
    if (hits.length > 1) {
      throw new Error(`Several worlds are named ${quote(key)}; use the id instead: ${hits.map((p) => p.id).join(', ')}`)
    }
    throw new Error(`No world named ${quote(key)} that you can access`)
  }

  function makeWorld(nameOrId: string | undefined): World {
    // A named world is resolved once; the default one follows whatever world is open.
    let cached: Promise<WorldInfo> | null = null
    const info = () => {
      if (nameOrId === undefined) return resolveWorld(undefined)
      cached ??= resolveWorld(nameOrId).catch((e) => { cached = null; throw e })
      return cached
    }
    const worldId = async () => (await info()).id
    return {
      id: worldId,
      info,
      notes: makeNotes(worldId),
      images: makeImages(worldId),
      plugins: makePlugins(worldId),
    }
  }

  // ----- images -----

  /** Downloads / decodes an image source to bytes (no type checks yet). */
  async function readImageSource(src: ImageSource): Promise<{ bytes: Uint8Array; name?: string }> {
    const usage = 'addImage(src): src must be a File/Blob, a data: URL or an http(s) URL'
    if (typeof Blob !== 'undefined' && src instanceof Blob) {
      assertSourceSize(src.size)
      return { bytes: new Uint8Array(await src.arrayBuffer()), name: (src as File).name }
    }
    if (typeof src !== 'string') throw new Error(usage)
    const s = src.trim()
    if (/^data:/i.test(s)) return { bytes: parseDataUrl(s).bytes }
    if (!/^https?:\/\//i.test(s)) throw new Error(usage)
    let res: Response
    try {
      res = await fetch(s, { credentials: 'omit', referrerPolicy: 'no-referrer' })
    } catch {
      throw new Error(`Couldn't download ${s}: the site doesn't let other sites read its files (CORS), or it is unreachable. `
        + 'Download the image and pass the file instead — e.g. pick it with an <input type="file"> or drag it in, '
        + 'or paste it as a data: URL.')
    }
    if (!res.ok) throw new Error(`Couldn't download ${s}: the server answered ${res.status}${res.statusText ? ` ${res.statusText}` : ''}`)
    const declared = Number(res.headers.get('content-length'))
    if (Number.isFinite(declared)) assertSourceSize(declared)
    const bytes = new Uint8Array(await res.arrayBuffer())
    assertSourceSize(bytes.length)
    let name: string | undefined
    try { name = decodeURIComponent(new URL(res.url || s).pathname.split('/').pop() ?? '') } catch { /* no name */ }
    return { bytes, name }
  }

  /** Checks, compresses when due (never asks), and uploads an image to `wid`'s library. */
  async function uploadImage(wid: string, src: ImageSource, opts: UploadImageOptions = {}): Promise<StoredImage> {
    if (opts.compress !== undefined && typeof opts.compress !== 'boolean') {
      throw new Error('compress must be true, false or left out (automatic)')
    }
    const { bytes, name } = await readImageSource(src)
    if (bytes.length === 0) throw new Error('That image is empty (0 bytes).')
    const mime = sniffImageType(bytes)
    if (!mime) throw new Error('That is not an image the editor can show (PNG, JPEG, GIF, WebP, AVIF, BMP or SVG).')
    const original = new File([bytes as BlobPart], imageFileName(name, mime), { type: mime })
    const project = await db.getProject(wid)
    const threshold = imageWarnBytes(project.prefs)
    const plan = planCompression({ size: original.size, mime, threshold, hardMax: IMAGE_HARD_MAX_BYTES, compress: opts.compress })
    let file = original
    let compressed = false
    if (plan === 'compress') {
      const overHard = original.size > IMAGE_HARD_MAX_BYTES
      try {
        const compress = host.compressImage ?? compressImage
        const out = await compress(original, threshold, { maxEdge: COMPRESS_MAX_EDGE, hardLimitBytes: IMAGE_HARD_MAX_BYTES })
        if (out.blob.size < original.size) {
          if (out.blob.size > IMAGE_HARD_MAX_BYTES) throw tooBigError(out.blob.size)
          file = compressedFile(original, out)
          compressed = true
        } else if (overHard) {
          throw tooBigError(original.size)
        }
      } catch (e) {
        // Automatic and under the cap: upload the original, like the app's auto-compress.
        if (overHard || opts.compress === true) {
          const msg = e instanceof Error ? e.message : String(e)
          throw new Error(msg.startsWith('That image is') ? msg : `Couldn't compress the image: ${msg}`)
        }
      }
    }
    const up = await write('upload images to this world', () => db.uploadDocImage(wid, file))
    return { path: up.path, url: up.url, bytes: file.size, compressed }
  }

  function makeImages(worldId: () => Promise<string>): Images {
    return {
      async add(src, opts) {
        return uploadImage(await worldId(), src, opts)
      },
      async list() {
        const rows = await db.listProjectImages(await worldId())
        return rows.map((r) => ({ path: r.path, url: r.url, name: r.name, createdAt: r.created_at }))
      },
    }
  }

  // ----- plugins -----

  function market(): PluginMarketApi {
    if (!host.market) throw new Error('The plugin market is not available here')
    return host.market
  }

  function toInstalled(p: Plugin): InstalledPlugin {
    return { id: p.id, name: p.name, icon: p.icon, installedAt: p.created_at }
  }

  function findPlugin(list: Plugin[], idOrName: string): Plugin {
    const key = String(idOrName ?? '').trim()
    if (!key) throw new Error('A plugin id or name is required')
    const byId = list.find((p) => p.id === key)
    if (byId) return byId
    let hits = list.filter((p) => p.name === key)
    if (hits.length === 0) hits = list.filter((p) => p.name.trim().toLowerCase() === key.toLowerCase())
    if (hits.length === 1) return hits[0]
    if (hits.length > 1) {
      throw new Error(`Several plugins are named ${quote(key)}; use the id instead: ${hits.map((p) => p.id).join(', ')}`)
    }
    const names = list.map((p) => quote(p.name)).join(', ')
    throw new Error(`No plugin ${quote(key)} is installed in this world${names ? ` (installed: ${names})` : ' (none are installed)'}`)
  }

  /** Same rule as Settings → Plugins: only owners add or remove plugins. */
  async function requireOwner(wid: string, what: string): Promise<void> {
    const role = await db.getMyRole(wid)
    if (role !== 'owner') {
      throw new Error(`Permission denied by the server: only owners can ${what}${role ? ` (you are ${role === 'editor' ? 'an' : 'a'} ${role})` : ''}`)
    }
  }

  function checkedProvider(url: string): string {
    const m = market()
    const problem = m.providerUrlProblem(String(url ?? ''))
    if (problem) throw new Error(`Provider ${quote(String(url))}: ${problem}`)
    return m.normalizeProviderUrl(url)
  }

  function makePlugins(worldId: () => Promise<string>): Plugins {
    async function providerList(wid: string): Promise<string[]> {
      const m = market()
      const project = await db.getProject(wid)
      return [m.OFFICIAL_PROVIDER_URL, ...m.customProviders(project.prefs)]
    }

    return {
      async installed() {
        return (await db.listPlugins(await worldId())).map(toInstalled)
      },

      async providers() {
        return providerList(await worldId())
      },

      async catalog(provider) {
        const m = market()
        const url = provider === undefined || provider === null ? m.OFFICIAL_PROVIDER_URL : checkedProvider(provider)
        const index = await m.loadIndex(url)
        return {
          provider: url,
          name: index.name,
          description: index.description,
          homepage: index.homepage,
          plugins: index.plugins.map((e) => {
            let abs = ''
            try { abs = new URL(e.file, index.baseUrl).href } catch { /* invalid path: install reports it */ }
            return {
              slug: e.slug, name: e.name, version: e.version, author: e.author, blurb: e.blurb,
              tags: [...e.tags], license: e.license, bytes: e.bytes, icon: e.icon, url: abs,
            }
          }),
        }
      },

      async install(slugOrUrl, opts = {}) {
        const m = market()
        const key = String(slugOrUrl ?? '').trim()
        if (!key) throw new Error("install() needs a catalog slug or a plugin file URL, e.g. install('tracker')")
        const wid = await worldId()
        await requireOwner(wid, 'install plugins')
        const existing = await db.listPlugins(wid)
        const ensureNew = (name: string) => {
          const dup = existing.find((p) => p.name.trim().toLowerCase() === name.trim().toLowerCase())
          if (dup) {
            throw new Error(`A plugin named ${quote(dup.name)} is already installed in this world (id ${dup.id}). `
              + 'Remove it first, or pass { name } to install it under another name.')
          }
        }
        const customName = opts.name === undefined ? '' : String(opts.name).trim().slice(0, 80)
        let file: File
        let name: string
        let icon: string | null = null
        if (/^[a-z][a-z0-9+.-]*:/i.test(key)) {
          // A direct plugin file URL: same download checks as the market (https, ≤ 256 KB, HTML).
          name = customName || pluginNameFromUrl(key)
          ensureNew(name)
          const index = { name: '', description: '', homepage: '', plugins: [], skipped: 0, baseUrl: key }
          file = await m.downloadPlugin(index, {
            slug: name, name, file: key, bytes: 0, version: '', author: '', blurb: '', tags: [], license: '', icon: null,
          })
        } else {
          const urls = opts.provider !== undefined ? [checkedProvider(opts.provider)] : await providerList(wid)
          let found: { index: Awaited<ReturnType<PluginMarketApi['loadIndex']>>; entry: PluginMarket.MarketEntry } | null = null
          let failure: unknown = null
          for (const url of urls) {
            let index
            try {
              index = await m.loadIndex(url)
            } catch (e) {
              failure ??= e
              continue
            }
            const lower = key.toLowerCase()
            const entry = index.plugins.find((p) => p.slug === key)
              ?? index.plugins.find((p) => p.slug.toLowerCase() === lower)
              ?? index.plugins.find((p) => p.name.trim().toLowerCase() === lower)
            if (entry) { found = { index, entry }; break }
          }
          if (!found) {
            const where = opts.provider !== undefined ? 'that provider' : urls.length > 1 ? "the world's providers" : 'the Official catalog'
            const why = failure ? ` (a provider couldn't be read: ${failure instanceof Error ? failure.message : String(failure)})` : ''
            throw new Error(`No plugin ${quote(key)} in ${where}${why}. See await archivarius.plugins.catalog()`)
          }
          name = customName || found.entry.name
          icon = found.entry.icon
          ensureNew(name)
          file = await m.downloadPlugin(found.index, found.entry)
        }
        const plugin = await write('install plugins in this world', () => db.createPlugin(wid, { name, icon, file }))
        await report({ worldId: wid, kind: 'plugins', pageIds: [], pages: [] })
        return toInstalled(plugin)
      },

      async remove(idOrName) {
        const wid = await worldId()
        await requireOwner(wid, 'remove plugins')
        const plugin = findPlugin(await db.listPlugins(wid), idOrName)
        await write(`remove the plugin ${quote(plugin.name)}`, () => db.deletePlugin(plugin))
        if ((await db.listPlugins(wid)).some((p) => p.id === plugin.id)) {
          throw new Error(`Permission denied by the server: you can't remove the plugin ${quote(plugin.name)}`)
        }
        await report({ worldId: wid, kind: 'plugins', pageIds: [], pages: [] })
      },
    }
  }

  // ----- page lookup -----

  function findPage(pages: Page[], idOrTitle: string): Page {
    const key = String(idOrTitle ?? '').trim()
    if (!key) throw new Error('A page id or title is required')
    const byId = pages.find((p) => p.id === key)
    if (byId) return byId
    let hits = pages.filter((p) => p.title === key)
    if (hits.length === 0) hits = pages.filter((p) => p.title.trim().toLowerCase() === key.toLowerCase())
    if (hits.length === 1) return hits[0]
    if (hits.length > 1) {
      throw new Error(`Several pages are titled ${quote(key)}; use the id instead: ${hits.map((p) => p.id).join(', ')}`)
    }
    if (UUID.test(key)) throw new Error(`No page with id ${key} in this world (or it is hidden from you)`)
    throw new Error(`No page titled ${quote(key)} in this world`)
  }

  /** [[Title]] -> page: exact title first, then case-insensitive; null when none. */
  function pageResolver(pages: Page[]): (title: string) => PageRef | null {
    return (title) => {
      const t = title.trim()
      const hit = pages.find((p) => p.title === t)
        ?? pages.find((p) => p.title.trim().toLowerCase() === t.toLowerCase())
      return hit ? { id: hit.id, title: hit.title } : null
    }
  }

  function titleLookup(pages: Page[]): (id: string) => string | undefined {
    const byId = new Map(pages.map((p) => [p.id, p.title]))
    return (id) => byId.get(id)
  }

  // ----- document access -----

  /** Index of the tab the API reads/writes: the first document (not plugin/map) tab; -1 = legacy single doc. */
  function docTabIndex(page: Page): number {
    if (!page.tabs?.length) return -1
    const i = page.tabs.findIndex((t) => !t.plugin && !t.map)
    if (i < 0) throw new Error(`${quote(page.title)} has no document tab`)
    return i
  }

  function asDoc(content: unknown): JsonNode {
    if (content && typeof content === 'object' && (content as JsonNode).type === 'doc') {
      return structuredClone(content as JsonNode)
    }
    return structuredClone(EMPTY_DOC)
  }

  function readDoc(page: Page): JsonNode {
    const i = docTabIndex(page)
    return asDoc(i < 0 ? page.content : page.tabs![i].content)
  }

  /** Drops empty paragraphs at the edges (a fresh page is one empty paragraph). */
  function trimEmpty(blocks: JsonNode[]): JsonNode[] {
    const empty = (b: JsonNode) => b.type === 'paragraph' && !(b.content?.length)
    let s = 0
    let e = blocks.length
    while (s < e && empty(blocks[s])) s++
    while (e > s && empty(blocks[e - 1])) e--
    return blocks.slice(s, e)
  }

  // ----- notes -----

  function makeNotes(worldId: () => Promise<string>): Notes {
    return {
      async create(opts) {
        if (!opts || typeof opts !== 'object') throw new Error("create() takes an object, e.g. { title: 'Ravenholm' }")
        const wid = await worldId()
        const title = String(opts.title ?? '').trim() || 'Untitled'
        const pages = await db.listPages(wid)
        const parent = opts.parent ? findPage(pages, opts.parent) : null
        const content = opts.text
          ? markdownToDoc(opts.text, { resolvePage: pageResolver(pages) })
          : undefined
        const page = await write(`create a page in this world`, () => db.createPage(wid, {
          title,
          kind: 'doc',
          parent_id: parent?.id ?? null,
          position: positionBetween(childrenOf(pages, parent?.id ?? null).at(-1)),
          ...(opts.icon ? { icon: opts.icon } : {}),
          ...(opts.secret ? { is_secret: true } : {}),
          ...(content ? { content } : {}),
        }))
        if (content) {
          // Same as an editor save of a fresh page: record its outgoing [[links]].
          await write(`save the links of ${quote(title)}`, () => db.syncMentions(page.id, [content]))
        }
        await report({ worldId: wid, kind: 'pages', pageIds: [page.id], pages: [page] })
        return new NoteImpl(page)
      },

      async get(idOrTitle) {
        const wid = await worldId()
        return new NoteImpl(findPage(await db.listPages(wid), idOrTitle))
      },

      async find(query) {
        const wid = await worldId()
        const rows = await db.searchPages(wid, String(query ?? ''))
        if (rows.length === 0) return []
        const full = await db.getPagesByIds(rows.map((r) => r.id))
        const byId = new Map(full.map((p) => [p.id, p]))
        return rows.map((r) => byId.get(r.id)).filter((p): p is Page => !!p).map((p) => new NoteImpl(p))
      },

      async list(opts) {
        const wid = await worldId()
        const pages = await db.listPages(wid)
        if (!opts || opts.parent === undefined) return pages.map((p) => new NoteImpl(p))
        const parentId = opts.parent === null ? null : findPage(pages, opts.parent).id
        return childrenOf(pages, parentId).map((p) => new NoteImpl(p))
      },
    }
  }

  class NoteImpl implements Note {
    id!: string
    worldId!: string
    title!: string
    icon!: string | null
    parentId!: string | null
    kind!: Page['kind']
    secret!: boolean
    updatedAt!: string
    path!: string

    constructor(page: Page) {
      this.sync(page)
    }

    private sync(page: Page): this {
      this.id = page.id
      this.worldId = page.project_id
      this.title = page.title
      this.icon = page.icon
      this.parentId = page.parent_id
      this.kind = page.kind
      this.secret = page.is_secret
      this.updatedAt = page.updated_at
      this.path = `/project/${page.project_id}/page/${page.id}`
      return this
    }

    private async fresh(): Promise<Page> {
      const [row] = await db.getPagesByIds([this.id])
      if (!row) throw new Error(`${quote(this.title)} no longer exists (or is hidden from you)`)
      return row
    }

    async refresh(): Promise<Note> {
      return this.sync(await this.fresh())
    }

    async json(): Promise<JsonNode> {
      const page = await this.fresh()
      this.sync(page)
      return readDoc(page)
    }

    async text(): Promise<string> {
      const page = await this.fresh()
      this.sync(page)
      const pages = await db.listPages(page.project_id)
      return docToMarkdown(readDoc(page), { pageTitle: titleLookup(pages) })
    }

    /** The page, fresh, when it is a note (document page). */
    private async freshDoc(what = 'have text'): Promise<Page> {
      const page = await this.fresh()
      if (page.kind !== 'doc') {
        throw new Error(`${quote(page.title)} is a ${page.kind} page; only notes (document pages) ${what}`)
      }
      return page
    }

    /** Reads the body, applies `edit`, and saves it the way the editor does. */
    private async editDoc(edit: (doc: JsonNode, pages: Page[]) => JsonNode | null): Promise<Note> {
      const page = await this.freshDoc()
      const pages = await db.listPages(page.project_id)
      const next = edit(readDoc(page), pages)
      if (!next) return this.sync(page)
      const i = docTabIndex(page)
      let saved: Page
      if (i < 0) {
        // Legacy single doc (tabs = null): what useAutosave's 'doc' save does.
        saved = await write(`edit ${quote(page.title)}`, () => db.updatePage(page.id, { content: next }))
        await write(`save the links of ${quote(page.title)}`, () => db.syncMentions(page.id, [next]))
      } else {
        const tabs: PageTab[] = page.tabs!.map((t, k) => (k === i ? { ...t, content: next } : t))
        // Also mirrors tabs[0] into content and re-syncs mentions across every tab.
        saved = await write(`edit ${quote(page.title)}`, () => db.savePageTabs(page.id, tabs))
      }
      await report({ worldId: saved.project_id, kind: 'content', pageIds: [saved.id], pages: [saved] })
      return this.sync(saved)
    }

    append(markdown: string): Promise<Note> {
      return this.editDoc((doc, pages) => {
        const blocks = markdownToBlocks(String(markdown ?? ''), { resolvePage: pageResolver(pages) })
        if (blocks.length === 0) return null
        return { ...doc, content: [...trimEmpty(doc.content ?? []), ...blocks] }
      })
    }

    prepend(markdown: string): Promise<Note> {
      return this.editDoc((doc, pages) => {
        const blocks = markdownToBlocks(String(markdown ?? ''), { resolvePage: pageResolver(pages) })
        if (blocks.length === 0) return null
        return { ...doc, content: [...blocks, ...trimEmpty(doc.content ?? [])] }
      })
    }

    setText(markdown: string): Promise<Note> {
      return this.editDoc((doc, pages) => ({
        ...doc,
        content: markdownToDoc(String(markdown ?? ''), { resolvePage: pageResolver(pages) }).content,
      }))
    }

    replace(find: string | RegExp, replaceWith: Replacer): Promise<Note> {
      if (typeof find !== 'string' && !(find instanceof RegExp)) {
        throw new Error('replace(find, replaceWith): find must be a string or a RegExp')
      }
      if (find === '') throw new Error('replace(): the text to find is empty')
      return this.editDoc((doc, pages) => {
        // Blocks outside the Markdown subset (images, plugins, callouts…) ride along as placeholders.
        const embeds: JsonNode[] = []
        const md = docToMarkdown(doc, { pageTitle: titleLookup(pages), embeds })
        let out: string
        if (typeof find === 'string') {
          // a string replaces every occurrence, literally (no $-patterns)
          out = typeof replaceWith === 'function'
            ? md.replaceAll(find, (m) => replaceWith(m))
            : md.split(find).join(String(replaceWith))
        } else {
          out = md.replace(find, replaceWith as never)
        }
        if (out === md) return null
        return { ...doc, content: markdownToDoc(out, { resolvePage: pageResolver(pages), embeds }).content }
      })
    }

    async addImage(src: ImageSource, opts: AddImageOptions = {}): Promise<StoredImage> {
      if (!opts || typeof opts !== 'object') throw new Error("addImage(src, opts): opts must be an object, e.g. { caption: 'The keep' }")
      const node = imageBlockNode('', opts) // validates caption/width/align before uploading
      const page = await this.freshDoc()
      docTabIndex(page) // throws when there is no document tab
      const stored = await uploadImage(page.project_id, src, opts)
      node.attrs.path = stored.path
      try {
        await this.editDoc((doc) => ({ ...doc, content: [...trimEmpty(doc.content ?? []), node as JsonNode] }))
      } catch (e) {
        // Don't leave an unused upload behind when the note can't be saved.
        await db.deleteProjectImage(stored.path).catch(() => undefined)
        throw e
      }
      return stored
    }

    /** Appends `tab` the way the tab strip does (a legacy single doc becomes tab "Main" first). */
    private async addTab(page: Page, tab: PageTab): Promise<Page> {
      const base: PageTab[] = page.tabs?.length
        ? page.tabs
        : [{ id: crypto.randomUUID(), title: 'Main', content: asDoc(page.content) }]
      // savePageTabs mirrors tabs[0] into content, so a non-doc tab never becomes the body.
      return write(`add a tab to ${quote(page.title)}`, () => db.savePageTabs(page.id, [...base, tab]))
    }

    async addPluginTab(plugin: string, tabTitle?: string): Promise<string> {
      const page = await this.freshDoc('have tabs')
      const p = findPlugin(await db.listPlugins(page.project_id), plugin)
      const tab: PageTab = {
        id: crypto.randomUUID(),
        title: String(tabTitle ?? '').trim() || p.name,
        content: structuredClone(EMPTY_DOC),
        plugin: { pluginId: p.id, data: null },
      }
      const saved = await this.addTab(page, tab)
      await report({ worldId: saved.project_id, kind: 'content', pageIds: [saved.id], pages: [saved] })
      this.sync(saved)
      return tab.id
    }

    async addMapTab(map: MapTarget, tabTitle?: string): Promise<string> {
      const page = await this.freshDoc('have tabs')
      const pages = await db.listPages(page.project_id)
      let target: Page
      let created: Page | null = null
      if (map && typeof map === 'object' && 'new' in map) {
        // Like the tab strip's "New map": a map page under this note.
        const title = (map.new === true ? '' : String(map.new ?? '').trim()) || `${page.title.trim() || 'Untitled'} map`
        created = await write(`create a map under ${quote(page.title)}`, () => db.createPage(page.project_id, {
          title,
          kind: 'map',
          parent_id: page.id,
          position: positionBetween(childrenOf(pages, page.id).at(-1)),
        }))
        target = created
      } else if (typeof map === 'string') {
        const maps = pages.filter((p) => p.kind === 'map')
        try {
          target = findPage(maps, map)
        } catch (e) {
          const other = pages.find((p) => p.id === map.trim() || p.title.trim().toLowerCase() === map.trim().toLowerCase())
          if (other && other.kind !== 'map') throw new Error(`${quote(other.title)} is a ${other.kind} page, not a map`)
          throw e
        }
      } else {
        throw new Error("addMapTab(map): pass a map page's id or title, or { new: 'Map title' }")
      }
      const tab: PageTab = {
        id: crypto.randomUUID(),
        title: String(tabTitle ?? '').trim() || (created ? 'Map' : target.title || 'Map'),
        content: structuredClone(EMPTY_DOC),
        map: { mapPageId: target.id },
      }
      let saved: Page
      try {
        saved = await this.addTab(page, tab)
      } catch (e) {
        if (created) await db.deletePage(created.id).catch(() => undefined)
        throw e
      }
      await report(created
        ? { worldId: saved.project_id, kind: 'pages', pageIds: [created.id, saved.id], pages: [created] }
        : { worldId: saved.project_id, kind: 'content', pageIds: [saved.id], pages: [saved] })
      this.sync(saved)
      return tab.id
    }

    private async patch(what: string, attrs: Partial<Page>): Promise<Note> {
      const saved = await write(what, () => db.updatePage(this.id, attrs))
      await report({ worldId: saved.project_id, kind: 'pages', pageIds: [saved.id], pages: [saved] })
      return this.sync(saved)
    }

    rename(title: string): Promise<Note> {
      const clean = String(title ?? '').trim()
      if (!clean) return Promise.reject(new Error('rename(): the new title is empty'))
      return this.patch(`rename ${quote(this.title)}`, { title: clean })
    }

    async move(parent: string | null): Promise<Note> {
      const pages = await db.listPages(this.worldId)
      const target = parent === null || parent === undefined ? null : findPage(pages, parent)
      if (target) {
        // Refuse cycles: the target may not be this page or one of its descendants.
        const byId = new Map(pages.map((p) => [p.id, p]))
        for (let cur: Page | undefined = target, n = 0; cur && n < 1000; cur = cur.parent_id ? byId.get(cur.parent_id) : undefined, n++) {
          if (cur.id === this.id) throw new Error(`Can't move ${quote(this.title)} into itself or one of its subpages`)
        }
      }
      const siblings = childrenOf(pages, target?.id ?? null).filter((p) => p.id !== this.id)
      return this.patch(`move ${quote(this.title)}`, {
        parent_id: target?.id ?? null,
        position: positionBetween(siblings.at(-1)),
      })
    }

    hide(): Promise<Note> {
      return this.patch(`hide ${quote(this.title)}`, { is_secret: true })
    }

    show(): Promise<Note> {
      return this.patch(`show ${quote(this.title)}`, { is_secret: false })
    }

    async duplicate(): Promise<Note> {
      const copies = await write(`duplicate ${quote(this.title)}`, () => db.duplicatePage(this.id))
      await report({ worldId: this.worldId, kind: 'pages', pageIds: copies.map((p) => p.id), pages: copies })
      return new NoteImpl(copies[0])
    }

    async delete(): Promise<void> {
      // deletePage reports success even when RLS silently matched no row: check it is gone.
      await write(`delete ${quote(this.title)}`, () => db.deletePage(this.id))
      const [still] = await db.getPagesByIds([this.id])
      if (still) throw new Error(`Permission denied by the server: you can't delete ${quote(this.title)}`)
      await report({ worldId: this.worldId, kind: 'pages', pageIds: [this.id], pages: [] })
    }
  }

  return {
    world: (nameOrId?: string) => makeWorld(nameOrId),
    worlds: async () => (await db.listProjects()).map((p) => ({ id: p.id, name: p.name })),
    get notes() { return makeWorld(undefined).notes },
    get images() { return makeWorld(undefined).images },
    get plugins() { return makeWorld(undefined).plugins },
    markdown: {
      toJson: (markdown: string) => markdownToDoc(String(markdown ?? '')),
      fromJson: (doc: unknown) => docToMarkdown(doc),
    },
  }
}
