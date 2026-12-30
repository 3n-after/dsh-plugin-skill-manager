/**
 * Runs every test file inside one process.
 *
 * `node --test test/` spawns a child process per file, and a sandboxed host can
 * refuse that spawn (EPERM on the stdio pipe) even though the tests themselves
 * are fine. Importing the files directly keeps the same `node:test` semantics
 * without any child process, so the suite runs anywhere Node runs.
 */

const FILES = [
  './skills-scan.test.js',
  './skills-zip.test.js',
  './skills-config.test.js',
  './skills-check.test.js',
  './skills-api.test.js',
  './client-render.test.js',
  './client-text.test.js',
]

for (const file of FILES) {
  await import(file)
}
