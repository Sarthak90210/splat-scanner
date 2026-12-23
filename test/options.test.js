import assert from 'node:assert/strict'
import test from 'node:test'
import { checked, DETAIL, detailOf, starting } from '../src/options.js'

test('settings start out allowed, and count as normal detail', () => {
  assert.deepEqual(checked(starting()), starting())
  assert.equal(detailOf(starting()), 'normal')
  assert.equal(detailOf({ ...starting(), steps: 7000 }), null)
  for (const { steps, splats } of Object.values(DETAIL)) assert.ok(checked({ steps, splats }))
})

test('settings that make no sense are refused', () => {
  for (const wrong of [{ steps: 1e9 }, { steps: '5000' }, { steps: NaN }, { mode: 'car' }, { mode: 'constructor' }, { hide: ['person', '; rm'] }, { live: 1 }, { colour: 'red' }]) assert.equal(checked(wrong), null)
})
