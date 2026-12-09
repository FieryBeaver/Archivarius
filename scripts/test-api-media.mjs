// Tests for src/api/media.ts (the scripting API's image sniffing, data: URLs, compression
// decision, imageBlock nodes and plugin names).
// Run: node scripts/test-api-media.mjs   (Node >= 22.18: .ts type stripping is built in)
import assert from 'node:assert/strict'
import {
  MAX_SOURCE_BYTES, imageBlockNode, imageFileName, parseDataUrl, planCompression, pluginNameFromUrl, sniffImageType,
} from '../src/api/media.ts'

let passed = 0
const test = (name, fn) => { fn(); passed++; console.log(`ok - ${name}`) }
const bytes = (...parts) => new Uint8Array(parts.flatMap((p) => (typeof p === 'string' ? [...p].map((c) => c.charCodeAt(0)) : p)))
const pad = (u8, n = 32) => { const out = new Uint8Array(Math.max(n, u8.length)); out.set(u8); return out }

// ---- sniffing ----
test('png', () => assert.equal(sniffImageType(pad(bytes([0x89], 'PNG', [0x0d, 0x0a, 0x1a, 0x0a]))), 'image/png'))
test('jpeg', () => assert.equal(sniffImageType(pad(bytes([0xff, 0xd8, 0xff, 0xe0]))), 'image/jpeg'))
test('gif87a / gif89a', () => {
  assert.equal(sniffImageType(pad(bytes('GIF87a'))), 'image/gif')
  assert.equal(sniffImageType(pad(bytes('GIF89a'))), 'image/gif')
})
test('webp', () => assert.equal(sniffImageType(pad(bytes('RIFF', [1, 2, 3, 4], 'WEBPVP8 '))), 'image/webp'))
test('riff that is not webp (wav) is rejected', () => assert.equal(sniffImageType(pad(bytes('RIFF', [1, 2, 3, 4], 'WAVEfmt '))), null))
test('avif (major brand and compatible brand)', () => {
  assert.equal(sniffImageType(pad(bytes([0, 0, 0, 0x1c], 'ftypavif', [0, 0, 0, 0], 'mif1miaf'))), 'image/avif')
  assert.equal(sniffImageType(pad(bytes([0, 0, 0, 0x1c], 'ftypmif1', [0, 0, 0, 0], 'avifmiaf'))), 'image/avif')
})
test('mp4 (ftyp without avif) is rejected', () => assert.equal(sniffImageType(pad(bytes([0, 0, 0, 0x18], 'ftypisom', [0, 0, 0, 0], 'isomiso2'))), null))
test('bmp needs a real DIB header', () => {
  assert.equal(sniffImageType(pad(bytes('BM', [0, 0, 0, 0, 0, 0, 0, 0, 0x36, 0, 0, 0, 40, 0, 0, 0]))), 'image/bmp')
  assert.equal(sniffImageType(pad(bytes('BMW is a car brand, not a bitmap at all'))), null)
})
test('svg (plain, with xml prolog, with BOM and comment)', () => {
  const enc = (s) => new TextEncoder().encode(s)
  assert.equal(sniffImageType(enc('<svg xmlns="http://www.w3.org/2000/svg"></svg>')), 'image/svg+xml')
  assert.equal(sniffImageType(enc('<?xml version="1.0"?>\n<!-- hi -->\n<svg viewBox="0 0 1 1"/>')), 'image/svg+xml')
  assert.equal(sniffImageType(enc('﻿  <svg>')), 'image/svg+xml')
})
test('html (even with inline svg), text, pdf, empty are rejected', () => {
  const enc = (s) => new TextEncoder().encode(s)
  assert.equal(sniffImageType(enc('<!doctype html><html><body><svg></svg></body></html>')), null)
  assert.equal(sniffImageType(enc('just some text')), null)
  assert.equal(sniffImageType(enc('%PDF-1.7')), null)
  assert.equal(sniffImageType(new Uint8Array(0)), null)
})

// ---- data: URLs ----
test('base64 data url', () => {
  const { mime, bytes: b } = parseDataUrl('data:image/png;base64,iVBORw0KGgo=')
  assert.equal(mime, 'image/png')
  assert.deepEqual([...b], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
})
test('percent-encoded data url (svg)', () => {
  const { mime, bytes: b } = parseDataUrl('data:image/svg+xml,%3Csvg%20xmlns%3D%22x%22%2F%3E')
  assert.equal(mime, 'image/svg+xml')
  assert.equal(new TextDecoder().decode(b), '<svg xmlns="x"/>')
})
test('base64 with whitespace and extra params', () => {
  const { bytes: b } = parseDataUrl('data:image/png;name=a.png;base64,iVBO Rw0K\nGgo=')
  assert.equal(b.length, 8)
})
test('malformed data urls throw readable errors', () => {
  assert.throws(() => parseDataUrl('data:image/png;base64'), /malformed/)
  assert.throws(() => parseDataUrl('data:image/png;base64,@@@'), /invalid base64/)
})

// ---- compression decision ----
const MB = 1024 * 1024
const plan = (size, extra = {}) => planCompression({ size, mime: 'image/png', threshold: MB, hardMax: 10 * MB, ...extra })
test('auto: under threshold = original, over = compress', () => {
  assert.equal(plan(MB), 'original')
  assert.equal(plan(MB + 1), 'compress')
  assert.equal(plan(20 * MB), 'compress')
})
test('compress:true forces, compress:false skips', () => {
  assert.equal(plan(1000, { compress: true }), 'compress')
  assert.equal(plan(5 * MB, { compress: false }), 'original')
})
test('compress:false over the hard cap throws', () => assert.throws(() => plan(11 * MB, { compress: false }), /over the 10\.0 MB upload limit/))
test('gif/svg: never compressed; forcing throws; over the cap throws', () => {
  assert.equal(plan(5 * MB, { mime: 'image/gif' }), 'original')
  assert.equal(plan(5 * MB, { mime: 'image/svg+xml' }), 'original')
  assert.throws(() => plan(100, { mime: 'image/gif', compress: true }), /aren’t compressed/)
  assert.throws(() => plan(11 * MB, { mime: 'image/gif' }), /can’t be compressed/)
})
test('absurd sizes are refused whatever the options', () => {
  assert.throws(() => plan(MAX_SOURCE_BYTES + 1), /too large to upload or compress/)
  assert.throws(() => plan(MAX_SOURCE_BYTES + 1, { compress: false }), /too large/)
})

// ---- imageBlock node ----
test('image node defaults', () => assert.deepEqual(imageBlockNode('w/images/a.png'),
  { type: 'imageBlock', attrs: { path: 'w/images/a.png', width: 100, align: 'center', caption: '' } }))
test('image node options; width clamped and rounded', () => {
  assert.deepEqual(imageBlockNode('p', { caption: 'The keep', width: 49.6, align: 'left' }).attrs,
    { path: 'p', width: 50, align: 'left', caption: 'The keep' })
  assert.equal(imageBlockNode('p', { width: 3 }).attrs.width, 10)
  assert.equal(imageBlockNode('p', { width: 400 }).attrs.width, 100)
})
test('image node rejects bad align / width', () => {
  assert.throws(() => imageBlockNode('p', { align: 'middle' }), /align must be/)
  assert.throws(() => imageBlockNode('p', { width: 'wide' }), /width must be a number/)
})

// ---- names ----
test('image file names get the sniffed extension', () => {
  assert.equal(imageFileName('castle.jpeg', 'image/png'), 'castle.png')
  assert.equal(imageFileName(undefined, 'image/webp'), 'image.webp')
  assert.equal(imageFileName('my map (v2).PNG', 'image/png'), 'my_map_v2_.png')
})
test('plugin names from URLs', () => {
  assert.equal(pluginNameFromUrl('https://cdn.example/gh/x/y@main/plugins/tracker/plugin.html'), 'tracker')
  assert.equal(pluginNameFromUrl('https://example.com/dice_roller.html'), 'dice roller')
  assert.equal(pluginNameFromUrl('https://example.com/My%20Sheet.htm'), 'My Sheet')
  assert.equal(pluginNameFromUrl('not a url'), 'Plugin')
})

console.log(`\n${passed} passed`)
