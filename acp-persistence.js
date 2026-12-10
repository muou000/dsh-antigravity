import { mkdirSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { randomUUID } from 'node:crypto'

// DSH's JSON domain backend does not support cross-process consumption. Keep
// this derived index in the profile, using SQLite's writer lock across Hosts.
// An unclean exit leaves an empty reservation: replay from DSH on the next call.
export class AcpCursorStore {
  constructor(filename) { this.filename = filename }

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
    if (!owner) return
    try {
      this.db?.prepare('UPDATE cursor_v1 SET payload = ? WHERE key = ? AND owner = ?')
        .run(JSON.stringify(record), key, owner)
    } catch { /* replay from DSH on the next request */ }
  }

  clear() {
    try { this.open()?.exec('DELETE FROM cursor_v1') } catch { this.close() }
  }

  close() {
    this.closed = true
    this.db?.close()
    this.db = undefined
  }
}

export function profileCursorStore(profileDir) {
  if (profileDir && isAbsolute(profileDir)) return new AcpCursorStore(join(profileDir, 'data', 'dsh-antigravity', 'cursors.sqlite'))
}
