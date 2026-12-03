import test from 'node:test'
import assert from 'node:assert/strict'
import { findModelOption, optionValues } from '../model-catalog.js'

const model = {
  id: 'model', category: 'model', type: 'select', currentValue: 'gemini-4-neon',
  options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
}

test('finds only the native ACP model selector', () => {
  assert.equal(findModelOption([{ id: 'model', type: 'string' }, { id: 'thought_level', type: 'select' }, model]), model)
  assert.equal(findModelOption(undefined), undefined)
})

test('flattens ACP option groups, preserving first labels, exact ids, and order', () => {
  assert.deepEqual(optionValues({ options: [
    { value: 'model-a', name: 'First label' },
    { group: 'Other', options: [
      { value: 'model-a', name: 'Duplicate label' },
      { value: 'model-b', name: 'Second model' },
      { value: 'model-b-high' },
    ] },
  ] }), [
    { value: 'model-a', name: 'First label' },
    { value: 'model-b', name: 'Second model' },
    { value: 'model-b-high', name: 'model-b-high' },
  ])
})
