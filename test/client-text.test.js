// Text-quality guards that do not need a browser: both dictionaries carry the
// same keys, every key the UI asks for exists, and user-facing errors are not
// hard-coded in English inside components.

import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')

/** Keys of one language block of the inline DICT. */
function dictionaryKeys(language) {
  const start = source.indexOf(`      ${language}: {`)
  assert.ok(start >= 0, `the ${language} dictionary has to exist`)
  const end = source.indexOf('\n      },', start)
  assert.ok(end > start)
  return [...source.slice(start, end).matchAll(/^ {8}([A-Za-z][A-Za-z0-9]*):/gm)].map((match) => match[1])
}

/** Keys the bundle looks up through `t('…')`. */
function usedKeys() {
  return [...source.matchAll(/\bt\('([A-Za-z0-9_]+)'\)/g)].map((match) => match[1])
}

test('both languages define the same keys', () => {
  const en = dictionaryKeys('en')
  const zh = dictionaryKeys('zh')
  assert.ok(en.length > 80, 'sanity: the dictionaries were actually parsed')
  assert.deepEqual([...zh].sort(), [...en].sort(), 'a key present in one language has to exist in the other')
})

test('every key the interface asks for is defined', () => {
  const en = new Set(dictionaryKeys('en'))
  const zh = new Set(dictionaryKeys('zh'))
  const missing = [...new Set(usedKeys())].filter((key) => !en.has(key) || !zh.has(key))
  assert.deepEqual(missing, [], 'an undefined key renders as a raw identifier in the UI')
})

test('user-facing failures are translated rather than hard-coded inside components', () => {
  const enStart = source.indexOf('      en: {')
  const zhEnd = source.indexOf('\n    function normalizeLocale')
  const outsideDictionary = source.slice(0, enStart) + source.slice(zhEnd)
  assert.equal(/exceeds the 64 MiB limit/.test(outsideDictionary), false)
  assert.equal(/\}\s*failed\)/.test(outsideDictionary), false)
})
