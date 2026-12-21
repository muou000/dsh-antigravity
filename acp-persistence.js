import { mkdirSync } from 'node:fs'
import { lstat, mkdir, rm } from 'node:fs/promises'
import { dirname, isAbsolute, join } from 'node:path'
import { randomUUID } from 'node:crypto'

const MAX_IDLE_MS = 7 * 24 * 60 * 60_000
const MAX_SNAPSHOTS = 32
const directoryId = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

// DSH's JSON domain backend does not support cross-process consumption. Keep
// this derived index in the profile, using SQLite's writer lock across Hosts.
// An unclean exit leaves an empty reservation: replay from DSH on the next call.
export class AcpCursorStore {
  constructor(filename) { this.filename = filename }

  // agy stores native sessions under --gemini-dir. A cursor without the same
  // private directory cannot resume, even when the session ID is correct.
  directory(id) {
    if (typeof id === 'string' && directoryId.test(id)) return join(dirname(this.filename), 'native', id)
  }

  async acquireDirectory(id, resume) {
    const path = this.directory(id)
    if (!path) return
    try {
      if (resume) return (await lstat(path)).isDirectory() ? path : undefined
      await mkdir(dirname(path), { recursive: true, mode: 0o700 })
      await mkdir(path, { mode: 0o700 })
      return path
    } catch { return undefined }
  }

  removals = new Set()

  discard(id) {
    const path = this.directory(id)
    if (!path) return
    const removal = rm(path, { recursive: true, force: true }).catch(() => {})
    this.removals.add(removal)
    void removal.then(() => this.removals.delete(removal))
  }

  // Only delete directories of atomically evicted *published* cursors. A
  // claimed cursor has NULL payload and may be in use by another process.
  sweep(all = false) {
    const db = this.open()
    if (!db) return
    const rows = all ? db.prepare('DELETE FROM cursor_v1 RETURNING payload').all()
      : db.prepare(`DELETE FROM cursor_v1 WHERE key IN (
          SELECT key FROM (SELECT key, json_extract(payload, '$.savedAt') AS saved,
            row_number() OVER (ORDER BY json_extract(payload, '$.savedAt') DESC, key DESC) AS rank
            FROM cursor_v1 WHERE payload IS NOT NULL AND json_valid(payload))
          WHERE saved < ? OR rank > ?) RETURNING payload`).all(Date.now() - MAX_IDLE_MS, MAX_SNAPSHOTS)
    for (const row of rows) {
      try { this.discard(JSON.parse(row.payload)?.directoryId) } catch {}
    }
  }

  open() {
    if (this.closed) return
    if (!this.db) {
      const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
      mkdirSync(dirname(this.filename), { recursive: true, mode: 0o700 })
      this.db = new DatabaseSync(this.filename)
      this.db.exec(`CREATE TABLE IF NOT EXISTS cursor_v1 (
        key TEXT PRIMARY KEY, owner TEXT NOT NULL, payload TEXT) WITHOUT ROWID`)
    }
    return this.db
  }

  // Replace the owner even on a miss. A late release from another Host can
  // then never publish over the newer call. No prompt text is stored here.
  claim(key) {
    let db, began = false
    try {
      db = this.open()
      if (!db) return
      this.sweep()
      db.exec('BEGIN IMMEDIATE')
      began = true
      const prior = db.prepare('SELECT payload FROM cursor_v1 WHERE key = ?').get(key)
      const owner = randomUUID()
      db.prepare('INSERT OR REPLACE INTO cursor_v1 VALUES (?, ?, NULL)').run(key, owner)
      db.exec('COMMIT')
      began = false
      return { owner, prior: prior?.payload && JSON.parse(prior.payload) }
    } catch {
      if (began) { try { db.exec('ROLLBACK') } catch {} }
      // Storage contention, incompatible runtimes and corrupt records are cache misses.
    }
  }

  publish(key, owner, record) {
    if (!owner) return false
    try {
      const result = this.db?.prepare('UPDATE cursor_v1 SET payload = ? WHERE key = ? AND owner = ?')
        .run(JSON.stringify(record.directoryId ? { ...record, savedAt: Date.now() } : record), key, owner)
      if (result?.changes !== 1) return false
      // The claim is now published. A failed housekeeping pass must not make
      // its owner delete a directory that another Host may already have taken.
      if (record.directoryId) {
        try { this.sweep() } catch {}
      }
      return true
    } catch { return false }
  }

  clear() {
    try { this.sweep(true) } catch { this.close() }
  }

  close() {
    this.closed = true
    this.db?.close()
    this.db = undefined
    return Promise.all(this.removals)
  }
}

export function profileCursorStore(profileDir) {
  if (profileDir && isAbsolute(profileDir)) return new AcpCursorStore(join(profileDir, 'data', 'dsh-antigravity', 'cursors.sqlite'))
}
