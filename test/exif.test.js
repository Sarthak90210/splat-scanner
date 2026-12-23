import assert from 'node:assert/strict'
import test from 'node:test'
import { focalLength } from '../src/exif.js'

// A JPEG header with the focal length where phones put it: first directory, details directory, then the fraction.
function jpeg(top, bottom, little) {
  const exif = new DataView(new ArrayBuffer(64))
  exif.setUint16(0, little ? 0x4949 : 0x4d4d)
  exif.setUint16(2, 42, little)
  exif.setUint32(4, 8, little)
  const entry = (at, tag, value) => { exif.setUint16(at, 1, little); exif.setUint16(at + 2, tag, little); exif.setUint16(at + 4, 4, little); exif.setUint32(at + 6, 1, little); exif.setUint32(at + 10, value, little) }
  entry(8, 0x8769, 26)
  entry(26, 0x920a, 44)
  exif.setUint32(44, top, little)
  exif.setUint32(48, bottom, little)
  const app0 = [0xff, 0xe0, 0, 4, 0, 0]
  return new Blob([new Uint8Array([0xff, 0xd8, ...app0, 0xff, 0xe1, 0, 72]), 'Exif\0\0', exif.buffer, new Uint8Array(40)])
}

test('photos from a wide and a normal lens are told apart', async () => {
  assert.equal(await focalLength(jpeg(676, 100, false)), '6.8')
  assert.equal(await focalLength(jpeg(222, 100, true)), '2.2')
})

test('a picture without those details is fine', async () => {
  assert.equal(await focalLength(new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xdb, 0, 4, 0, 0, 0xff, 0xd9])])), '')
  assert.equal(await focalLength(new Blob(['PNG'])), '')
})
