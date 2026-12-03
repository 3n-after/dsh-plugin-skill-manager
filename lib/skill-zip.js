/**
 * Dependency-free ZIP reader and the skill import pipeline.
 *
 * Only the parts of ZIP the import actually needs are implemented: the central
 * directory, `store` and `deflate` entries with CRC32 verification, and a
 * bounded extraction that refuses traversal, absolute paths, symlinks and
 * bombs before a single byte is written.
 */

import { createHash } from 'node:crypto'
import { crc32, deflateRawSync, inflateRawSync } from 'node:zlib'
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, join, posix } from 'node:path'
import { DISABLED_SUFFIX, isInside, parseFrontmatter } from './skill-files.js'

export const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024
export const MAX_ENTRIES = 4_000
export const MAX_TOTAL_UNCOMPRESSED = 256 * 1024 * 1024
export const MAX_ENTRY_UNCOMPRESSED = 32 * 1024 * 1024
export const MAX_RATIO = 200

const EOCD_SIGNATURE = 0x06054b50
const CENTRAL_SIGNATURE = 0x02014b50
const LOCAL_SIGNATURE = 0x04034b50

function fail(message, code) {
  const error = new Error(message)
  error.code = code
  return error
}

async function pathExists(path) {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

/** Find the end-of-central-directory record, scanning back over the comment. */
function findEocd(buffer) {
  const min = Math.max(0, buffer.length - 0xffff - 22)
  for (let offset = buffer.length - 22; offset >= min; offset--) {
    if (buffer.readUInt32LE(offset) === EOCD_SIGNATURE) return offset
  }
  return -1
}

/**
 * Parse a ZIP archive's central directory.
 *
 * Returns the entry list without decompressing anything, so a caller can refuse
 * an archive on its name list alone.
 */
export function readZipDirectory(buffer) {
  if (buffer.length < 22) throw fail('archive is too small to be a ZIP file', 'ZIP_TRUNCATED')
  const eocd = findEocd(buffer)
  if (eocd === -1) throw fail('no end-of-central-directory record; not a ZIP file', 'ZIP_INVALID')

  const entryCount = buffer.readUInt16LE(eocd + 10)
  const directorySize = buffer.readUInt32LE(eocd + 12)
  const directoryOffset = buffer.readUInt32LE(eocd + 16)

  if (entryCount === 0xffff || directoryOffset === 0xffffffff) {
    throw fail('ZIP64 archives are not supported', 'ZIP_UNSUPPORTED')
  }
  if (directoryOffset + directorySize > buffer.length) {
    throw fail('central directory points past the end of the file', 'ZIP_INVALID')
  }
  if (entryCount > MAX_ENTRIES) {
    throw fail(`archive contains ${entryCount} entries; the limit is ${MAX_ENTRIES}`, 'ZIP_TOO_MANY_ENTRIES')
  }

  const entries = []
  let cursor = directoryOffset
  for (let i = 0; i < entryCount; i++) {
    if (cursor + 46 > buffer.length) throw fail('central directory is truncated', 'ZIP_TRUNCATED')
    if (buffer.readUInt32LE(cursor) !== CENTRAL_SIGNATURE) {
      throw fail(`bad central-directory signature at entry ${i}`, 'ZIP_INVALID')
    }
    const flags = buffer.readUInt16LE(cursor + 8)
    const method = buffer.readUInt16LE(cursor + 10)
    const crc = buffer.readUInt32LE(cursor + 16)
    const compressedSize = buffer.readUInt32LE(cursor + 20)
    const uncompressedSize = buffer.readUInt32LE(cursor + 24)
    const nameLength = buffer.readUInt16LE(cursor + 28)
    const extraLength = buffer.readUInt16LE(cursor + 30)
    const commentLength = buffer.readUInt16LE(cursor + 32)
    const externalAttributes = buffer.readUInt32LE(cursor + 38)
    const localOffset = buffer.readUInt32LE(cursor + 42)
    const rawName = buffer.subarray(cursor + 46, cursor + 46 + nameLength)
    const name = rawName.toString(flags & 0x800 ? 'utf8' : 'latin1')

    entries.push({
      name,
      method,
      flags,
      crc,
      compressedSize,
      uncompressedSize,
      localOffset,
      externalAttributes,
      isDirectory: name.endsWith('/'),
      isSymlink: (externalAttributes >>> 16 & 0o170000) === 0o120000,
      encrypted: (flags & 0x1) === 1,
    })
    cursor += 46 + nameLength + extraLength + commentLength
  }

  return { entries, entryCount }
}

/**
 * Validate an entry name and return its normalized relative path.
 *
 * Rejects anything that could escape the destination: absolute paths, drive
 * letters, `..` segments, backslashes, NUL bytes and Windows reserved names.
 */
export function normalizeEntryPath(name) {
  if (typeof name !== 'string' || name.length === 0) return { ok: false, reason: 'empty entry name' }
  if (name.includes('\0')) return { ok: false, reason: 'NUL byte in entry name' }
  if (name.includes('\\')) return { ok: false, reason: 'backslash separator in entry name' }
  if (name.startsWith('/')) return { ok: false, reason: 'absolute entry path' }
  if (/^[A-Za-z]:/.test(name)) return { ok: false, reason: 'drive-letter entry path' }
  if (name.startsWith('~')) return { ok: false, reason: 'home-relative entry path' }

  const trimmed = name.replace(/\/+$/, '')
  if (trimmed.length === 0) return { ok: false, reason: 'entry names only the archive root' }
  const segments = trimmed.split('/')
  for (const segment of segments) {
    if (segment === '' ) return { ok: false, reason: 'empty path segment' }
    if (segment === '.') return { ok: false, reason: 'current-directory segment' }
    if (segment === '..') return { ok: false, reason: 'parent-directory segment' }
    if (/[\u0000-\u001f<>:"|?*]/.test(segment)) return { ok: false, reason: `illegal character in "${segment}"` }
  }
  const normalized = posix.normalize(trimmed)
  if (normalized.startsWith('..') || posix.isAbsolute(normalized)) {
    return { ok: false, reason: 'normalized path escapes the archive root' }
  }
  return { ok: true, path: normalized }
}

/** Decompress one entry, verifying its CRC32 and declared size. */
export function extractEntry(buffer, entry, name) {
  if (entry.encrypted) throw fail(`${name} is encrypted`, 'ZIP_ENCRYPTED')
  if (entry.isDirectory) return Buffer.alloc(0)
  if (entry.uncompressedSize > MAX_ENTRY_UNCOMPRESSED) {
    throw fail(`${name} expands to ${entry.uncompressedSize} bytes; the per-file limit is ${MAX_ENTRY_UNCOMPRESSED}`, 'ZIP_ENTRY_TOO_LARGE')
  }
  if (entry.compressedSize > 0 && entry.uncompressedSize / entry.compressedSize > MAX_RATIO) {
    throw fail(`${name} has a ${Math.round(entry.uncompressedSize / entry.compressedSize)}x compression ratio`, 'ZIP_BOMB')
  }

  const local = entry.localOffset
  if (local + 30 > buffer.length) throw fail(`${name} has a truncated local header`, 'ZIP_TRUNCATED')
  if (buffer.readUInt32LE(local) !== LOCAL_SIGNATURE) {
    throw fail(`${name} has a bad local-file signature`, 'ZIP_INVALID')
  }
  const localNameLength = buffer.readUInt16LE(local + 26)
  const localExtraLength = buffer.readUInt16LE(local + 28)
  const dataStart = local + 30 + localNameLength + localExtraLength
  const dataEnd = dataStart + entry.compressedSize
  if (dataEnd > buffer.length) throw fail(`${name} has a truncated data run`, 'ZIP_TRUNCATED')
  const raw = buffer.subarray(dataStart, dataEnd)

  let data
  if (entry.method === 0) data = Buffer.from(raw)
  else if (entry.method === 8) data = inflateRawSync(raw, { maxOutputLength: MAX_ENTRY_UNCOMPRESSED })
  else throw fail(`${name} uses compression method ${entry.method}; only store and deflate are supported`, 'ZIP_METHOD')

  if (data.length !== entry.uncompressedSize) {
    throw fail(`${name} expanded to ${data.length} bytes, expected ${entry.uncompressedSize}`, 'ZIP_SIZE_MISMATCH')
  }
  const actual = crc32(data) >>> 0
  if (actual !== entry.crc) {
    throw fail(`${name} failed CRC32 verification`, 'ZIP_CRC')
  }
  return data
}

/**
 * Parse an archive into skill candidates, reading each skill's frontmatter.
 *
 * This is the single place an archive buffer becomes skill metadata, so the ZIP
 * upload route and the GitHub installer share one preview implementation.
 */
export function planArchive(buffer, { origin } = {}) {
  if (buffer.length > MAX_ARCHIVE_BYTES) {
    throw fail(`archive is ${buffer.length} bytes; the limit is ${MAX_ARCHIVE_BYTES}`, 'ZIP_TOO_LARGE')
  }
  const { entries } = readZipDirectory(buffer)
  const problems = []
  const accepted = []
  let totalUncompressed = 0

  // An archive is judged as a whole: one hostile name condemns the package.
  // Skipping just the offending entry would import a partially-sabotaged skill
  // tree, which is worse than refusing to install anything.
  for (const entry of entries) {
    if (entry.isDirectory) continue
    if (entry.isSymlink) {
      throw fail(`"${entry.name}" is a symbolic link; links can point outside the destination`, 'ZIP_SYMLINK')
    }
    const check = normalizeEntryPath(entry.name)
    if (!check.ok) throw fail(`"${entry.name}": ${check.reason}`, 'ZIP_UNSAFE_PATH')
    if (entry.encrypted) throw fail(`"${entry.name}" is encrypted`, 'ZIP_ENCRYPTED')
    if (entry.uncompressedSize > MAX_ENTRY_UNCOMPRESSED) {
      throw fail(
        `"${entry.name}" expands to ${entry.uncompressedSize} bytes; the per-file limit is ${MAX_ENTRY_UNCOMPRESSED}`,
        'ZIP_ENTRY_TOO_LARGE',
      )
    }
    if (entry.compressedSize > 0 && entry.uncompressedSize / entry.compressedSize > MAX_RATIO) {
      throw fail(
        `"${entry.name}" has a ${Math.round(entry.uncompressedSize / entry.compressedSize)}x compression ratio; it is not worth unpacking`,
        'ZIP_BOMB',
      )
    }
    totalUncompressed += entry.uncompressedSize
    if (totalUncompressed > MAX_TOTAL_UNCOMPRESSED) {
      throw fail(`archive expands past ${MAX_TOTAL_UNCOMPRESSED} bytes`, 'ZIP_BOMB')
    }
    accepted.push({ ...entry, path: check.path })
  }

  const byBundle = new Map()
  const flats = []

  // Two passes, because a ZIP is ordered by whoever built it: a resource file
  // may well be stored before the `SKILL.md` that owns it. Registering every
  // skill file first makes the grouping independent of the entry order.
  const skillEntries = []
  for (const entry of accepted) {
    const segments = entry.path.split('/')
    const leaf = segments[segments.length - 1]
    if (leaf !== 'SKILL.md' && leaf !== `SKILL.md${DISABLED_SUFFIX}`) continue
    // A `SKILL.md` at the archive root is a skill that owns the whole archive:
    // that is exactly the shape of a single-skill repository, and of a GitHub
    // archive after its `repo-branch/` wrapper is removed.
    const dir = segments.length === 1 ? '' : segments.slice(0, -1).join('/')
    byBundle.set(dir, {
      dir,
      files: [entry],
      disabled: leaf === `SKILL.md${DISABLED_SUFFIX}`,
      skillFile: entry,
    })
    skillEntries.push(entry)
  }

  const taken = new Set(skillEntries.map((entry) => entry.name))
  for (const entry of accepted) {
    if (taken.has(entry.name)) continue
    const leaf = entry.path.split('/').pop() ?? entry.path
    const owner = [...byBundle.keys()]
      .filter((dir) => dir === '' || entry.path.startsWith(`${dir}/`))
      .sort((a, b) => b.length - a.length)[0]
    if (owner !== undefined) byBundle.get(owner).files.push(entry)
    else if (leaf.toLowerCase().endsWith('.md') && !leaf.startsWith('.')) flats.push(entry)
    else problems.push({ name: entry.name, reason: 'file is not inside a skill directory' })
  }

  // A wrapper folder (`repo-main/`) is common in GitHub archives; a flat `.md`
  // inside one still counts, so `dir` only feeds the display path.
  const skills = []
  for (const bundle of byBundle.values()) {
    if (bundle.skillFile === undefined) continue
    const text = extractEntry(buffer, bundle.skillFile, bundle.skillFile.name).toString('utf8')
    const { data, error } = parseFrontmatter(text)
    const declaredName = typeof data.name === 'string' && data.name.trim().length > 0 ? data.name.trim() : undefined
    // A skill that owns the archive root has no directory to borrow a name from,
    // so its declared name is the only naming authority available.
    const folder = bundle.dir === '' ? (declaredName ?? 'skill') : (bundle.dir.split('/').pop() ?? bundle.dir)
    const name = declaredName ?? folder
    skills.push({
      name,
      folder,
      kind: 'bundle',
      dir: bundle.dir,
      disabled: bundle.disabled,
      description: typeof data.description === 'string' ? data.description.trim() : '',
      whenToUse: typeof data.whenToUse === 'string' ? data.whenToUse.trim() : '',
      fileCount: bundle.files.length,
      files: bundle.files,
      frontmatterError: error,
      origin,
    })
  }
  for (const flat of flats) {
    const text = extractEntry(buffer, flat, flat.name).toString('utf8')
    const { data, error } = parseFrontmatter(text)
    const folder = basename(flat.path).replace(/\.md$/, '')
    const name = typeof data.name === 'string' && data.name.trim().length > 0 ? data.name.trim() : folder
    skills.push({
      name,
      folder,
      kind: 'flat',
      dir: flat.path.split('/').slice(0, -1).join('/'),
      disabled: flat.path.endsWith(DISABLED_SUFFIX),
      description: typeof data.description === 'string' ? data.description.trim() : '',
      whenToUse: typeof data.whenToUse === 'string' ? data.whenToUse.trim() : '',
      fileCount: 1,
      files: [flat],
      frontmatterError: error,
      origin,
    })
  }

  skills.sort((a, b) => a.name.localeCompare(b.name))
  return { skills, problems, entries: accepted.length }
}

/** Compare an archive plan against what is already installed. */
export function diffPlan(plan, existingSkills) {
  const existingByName = new Map(existingSkills.map((skill) => [skill.name, skill]))
  return plan.skills.map((skill) => {
    const conflict = existingByName.get(skill.name)
    return {
      name: skill.name,
      folder: skill.folder,
      kind: skill.kind,
      description: skill.description,
      whenToUse: skill.whenToUse,
      fileCount: skill.fileCount,
      disabled: skill.disabled,
      frontmatterError: skill.frontmatterError,
      status: conflict === undefined ? 'new' : 'duplicate',
      existingPath: conflict?.path,
      existingRoot: conflict?.rootLabel,
      existingRootId: conflict?.rootId,
      action: conflict === undefined ? 'install' : 'skip',
    }
  })
}

/**
 * Write one planned skill under `destination`, atomically.
 *
 * Placement follows what a DSH skill provider actually discovers, not what the
 * archive happened to look like:
 *
 * - a bundle becomes `<destination>/<folder>/SKILL.md` plus its resources,
 * - a flat `.md` becomes `<destination>/<name>.md` (a directory holding one
 *   `.md` is invisible to the scanner, so it must not be used),
 * - a parked `*.disabled` entry is installed as its live name, because an
 *   import is meant to produce a usable skill.
 *
 * The write goes to a staging directory and is renamed into place, so a failure
 * halfway through leaves the previous version intact.
 */
export async function installSkill({ buffer, skill, destination }) {
  const stagingRoot = join(destination, `.staging-${createHash('sha1').update(skill.folder).digest('hex').slice(0, 8)}-${Date.now()}`)
  await mkdir(destination, { recursive: true })

  try {
    if (skill.kind === 'flat') {
      const file = skill.files[0]
      const liveName = `${skill.folder}.md`
      const outPath = join(destination, liveName)
      if (!isInside(destination, outPath)) {
        throw fail(`refusing to install "${skill.name}" outside ${destination}`, 'IMPORT_ESCAPE')
      }
      // Still staged, so a failed write cannot leave a half-replaced document.
      await mkdir(stagingRoot, { recursive: true })
      await writeFile(join(stagingRoot, liveName), extractEntry(buffer, file, file.name))
      await rm(outPath, { force: true })
      await rename(join(stagingRoot, liveName), outPath)
      return { installed: true, path: outPath, name: skill.name }
    }

    const targetDir = join(destination, skill.folder)
    if (!isInside(destination, targetDir)) {
      throw fail(`refusing to install "${skill.name}" outside ${destination}`, 'IMPORT_ESCAPE')
    }
    await mkdir(stagingRoot, { recursive: true })
    for (const file of skill.files) {
      // `dir === ''` means the skill owns the archive root (a GitHub repository
      // whose `SKILL.md` sits at top level). Its resources keep their relative
      // paths there: flattening them would collide `parsers/pdf.py` and
      // `remote/reader.py` into the same directory.
      const relativePath = skill.dir === '' ? file.path : file.path.slice(skill.dir.length + 1)
      // An import exists to produce a skill the model can load.
      const livePath = relativePath.endsWith(DISABLED_SUFFIX)
        ? relativePath.slice(0, -DISABLED_SUFFIX.length)
        : relativePath
      const outPath = join(stagingRoot, livePath)
      if (!isInside(stagingRoot, outPath)) {
        throw fail(`refusing to write "${file.name}" outside the staging directory`, 'IMPORT_ESCAPE')
      }
      await mkdir(dirname(outPath), { recursive: true })
      await writeFile(outPath, extractEntry(buffer, file, file.name))
    }
    if (!(await pathExists(join(stagingRoot, 'SKILL.md')))) {
      throw fail(`"${skill.name}" produced no SKILL.md`, 'IMPORT_INCOMPLETE')
    }
    await rm(targetDir, { recursive: true, force: true })
    await rename(stagingRoot, targetDir)
    return { installed: true, path: targetDir, name: skill.name }
  } finally {
    // A rename that succeeded already consumed the staging tree; one that did
    // not must not be left behind for the next install to trip over.
    await rm(stagingRoot, { recursive: true, force: true }).catch(() => {})
  }
}

/** Build a ZIP in memory. Used by the tests and by nothing in production. */
export function createZip(files) {
  const locals = []
  const centrals = []
  let offset = 0
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8')
    const deflated = deflateRawSync(data)
    const useDeflate = deflated.length < data.length
    const body = useDeflate ? deflated : data
    const crc = crc32(data) >>> 0
    const nameBytes = Buffer.from(name, 'utf8')

    const local = Buffer.alloc(30)
    local.writeUInt32LE(LOCAL_SIGNATURE, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x800, 6)
    local.writeUInt16LE(useDeflate ? 8 : 0, 8)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(body.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(nameBytes.length, 26)
    local.writeUInt16LE(0, 28)
    locals.push(local, nameBytes, body)

    const central = Buffer.alloc(46)
    central.writeUInt32LE(CENTRAL_SIGNATURE, 0)
    central.writeUInt16LE(20, 4)
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(0x800, 8)
    central.writeUInt16LE(useDeflate ? 8 : 0, 10)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(body.length, 20)
    central.writeUInt32LE(data.length, 24)
    central.writeUInt16LE(nameBytes.length, 28)
    central.writeUInt32LE(offset, 42)
    centrals.push(central, nameBytes)

    offset += local.length + nameBytes.length + body.length
  }
  const centralBuffer = Buffer.concat(centrals)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(EOCD_SIGNATURE, 0)
  eocd.writeUInt16LE(Object.keys(files).length, 8)
  eocd.writeUInt16LE(Object.keys(files).length, 10)
  eocd.writeUInt32LE(centralBuffer.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, centralBuffer, eocd])
}

/**
 * Read an uploaded ZIP from disk with the size ceiling applied first.
 *
 * The directory is parsed here as well, so a caller can never mistake arbitrary
 * bytes for an archive: a file that is not a valid ZIP is refused on the spot
 * instead of failing later with a confusing message.
 */
export async function readArchiveFile(path) {
  const info = await stat(path)
  if (!info.isFile()) throw fail(`${path} is not a regular file`, 'ZIP_NOT_A_FILE')
  if (info.size > MAX_ARCHIVE_BYTES) {
    throw fail(`archive is ${info.size} bytes; the limit is ${MAX_ARCHIVE_BYTES}`, 'ZIP_TOO_LARGE')
  }
  const buffer = await readFile(path)
  readZipDirectory(buffer)
  return buffer
}
