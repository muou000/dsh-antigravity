import test from 'node:test'
import assert from 'node:assert/strict'
import {
  findModelOption,
  findReasoningOption,
  modelFromOption,
  optionValues,
  resolveCatalogModel,
  resolveDefaultAlias,
} from '../model-catalog.js'

const configOptions = [
  {
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    currentValue: 'gemini-4-neon',
    options: [
      { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
      { value: 'claude-4-opus', name: 'Claude 4 Opus' },
    ],
  },
  {
    id: 'thought_level',
    name: 'Thinking level',
    category: 'thought_level',
    type: 'select',
    currentValue: 'medium',
    options: [
      { value: 'xhigh', name: 'Extra high' },
      { value: 'high', name: 'High' },
      { value: 'medium', name: 'Medium' },
      { value: 'low', name: 'Low' },
    ],
  },
]

test('finds native model and thought-level selectors', () => {
  assert.equal(findModelOption(configOptions).id, 'model')
  assert.equal(findReasoningOption(configOptions).id, 'thought_level')
  assert.deepEqual(optionValues(configOptions[0]).map(option => option.value), [
    'gemini-4-neon',
    'claude-4-opus',
  ])
})

test('exposes supported reasoning levels from ACP, sorted low to high', () => {
  assert.deepEqual(modelFromOption(configOptions[0].options[0], configOptions), {
    id: 'gemini-4-neon',
    name: 'Gemini 4 Neon',
    reasoning: {
      efforts: [
        { id: 'low', name: 'Low' },
        { id: 'medium', name: 'Medium' },
        { id: 'high', name: 'High' },
        { id: 'xhigh', name: 'Extra high' },
      ],
      defaultEffort: 'medium',
    },
  })
})

test('does not invent reasoning metadata without an ACP thought-level option', () => {
  assert.deepEqual(modelFromOption(configOptions[0].options[1], configOptions.slice(0, 1)), {
    id: 'claude-4-opus',
    name: 'Claude 4 Opus',
  })
})

test('matches only exact native model ids and does not infer effort from suffixes', () => {
  const model = modelFromOption(configOptions[0].options[0], configOptions)
  assert.deepEqual(resolveCatalogModel([model], 'gemini-4-neon'), { model })
  assert.equal(resolveCatalogModel([model], 'gemini-4-neon-high'), undefined)
  assert.equal(resolveCatalogModel([model], 'gemini-4-neon-max'), undefined)
})

test('maps the built-in default alias only to the ACP current model', () => {
  const model = modelFromOption(configOptions[0].options[0], configOptions)
  assert.equal(resolveDefaultAlias([model], 'gemini-4-neon-high', 'gemini-4-neon-high', 'gemini-4-neon'), model)
  assert.equal(resolveDefaultAlias([model], 'gemini-4-neon-max', 'gemini-4-neon-high', 'gemini-4-neon'), undefined)
  assert.equal(resolveDefaultAlias([model], 'gemini-4-neon-high', 'gemini-4-neon-high', 'missing-model'), undefined)
})

test('deduplicates repeated ACP option values while preserving order', () => {
  assert.deepEqual(optionValues({
    options: [
      { value: 'model-a', name: 'First label' },
      { value: 'model-a', name: 'Duplicate label' },
      { value: 'model-b', name: 'Second model' },
    ],
  }), [
    { value: 'model-a', name: 'First label' },
    { value: 'model-b', name: 'Second model' },
  ])
})
