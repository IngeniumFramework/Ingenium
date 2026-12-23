// Notes CRUD. All endpoints are user-scoped: a note belonging to user B is
// invisible to user A — we return 404 rather than 403 to avoid leaking
// existence.

import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import {
  ingenium,
  IngeniumNotFoundError,
  IngeniumValidationError,
  type Router,
} from 'ingenium'
import { hasFts5, prepared, type DB } from '../db.ts'

interface NoteRow {
  id: string
  user_id: string
  title: string
  body: string
  created_at: number
  updated_at: number
}

interface NoteDto {
  id: string
  title: string
  body: string
  tags: string[]
  created_at: number
  updated_at: number
}

const TagListSchema = z
  .array(z.string().trim().min(1).max(40))
  .max(20)
  .transform((arr) => Array.from(new Set(arr)))

const CreateNoteSchema = z.object({
  title: z.string().trim().min(1).max(200),
  body: z.string().max(50_000).default(''),
  tags: TagListSchema.default([]),
})

const PatchNoteSchema = z
  .object({
    title: z.string().trim().min(1).max(200).optional(),
    body: z.string().max(50_000).optional(),
    tags: TagListSchema.optional(),
  })
  .refine((v) => v.title !== undefined || v.body !== undefined || v.tags !== undefined, {
    message: 'At least one of title, body, or tags must be provided',
    path: ['_'],
  })

const ListQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  // SQLite rejects an OFFSET beyond 64 bits, which would surface as a 500.
  offset: z.coerce.number().int().min(0).max(1_000_000).default(0),
  tag: z.string().min(1).max(40).optional(),
  // FTS5 stops reading at a NUL and then sees an unterminated string.
  q: z.string().min(1).max(200).regex(/^[^\0]*$/, 'Must not contain NUL').optional(),
})

export function notesRouter(db: DB): Router {
  const router = ingenium.Router()
  const stmts = prepared(db)
  const ftsEnabled = hasFts5(db)

  // GET /api/notes — list (paginated, filterable, searchable).
  router.get('/', (ctx) => {
    const user = ctx.requireAuth()
    const parsed = ListQuerySchema.safeParse(Object.fromEntries(ctx.query))
    if (!parsed.success) {
      // Surface zod issues through the framework's validation error path.
      const fields: Record<string, string> = {}
      for (const i of parsed.error.issues) fields[i.path.join('.') || '_'] = i.message
      throw new IngeniumValidationError(fields)
    }
    const { limit, offset, tag, q } = parsed.data

    let rows: NoteRow[]
    if (q) {
      rows = searchNotes(db, user.id, { q, tag, limit, offset }, ftsEnabled)
    } else if (tag) {
      rows = stmts.listNotesByUserAndTag.all(user.id, tag, limit, offset) as NoteRow[]
    } else {
      rows = stmts.listNotesByUser.all(user.id, limit, offset) as NoteRow[]
    }

    return {
      items: rows.map((n) => toDto(db, n)),
      limit,
      offset,
      count: rows.length,
    }
  })

  // POST /api/notes — create.
  router.post('/', async (ctx) => {
    const user = ctx.requireAuth()
    const input = await ctx.body.json(CreateNoteSchema)
    const now = Date.now()
    const id = `note_${randomUUID()}`

    const tx = db.transaction(() => {
      stmts.insertNote.run(id, user.id, input.title, input.body, now, now)
      attachTags(db, user.id, id, input.tags)
    })
    tx()

    const row = stmts.findNoteById.get(id) as NoteRow
    ctx.json(toDto(db, row), 201)
  })

  // GET /api/notes/:id — single note. 404 if not yours or doesn't exist.
  router.get('/:id', (ctx) => {
    const user = ctx.requireAuth()
    const row = stmts.findNoteById.get(ctx.params.id) as NoteRow | undefined
    if (!row || row.user_id !== user.id) throw new IngeniumNotFoundError('Note not found')
    return toDto(db, row)
  })

  // PATCH /api/notes/:id — partial update.
  router.patch('/:id', async (ctx) => {
    const user = ctx.requireAuth()
    const existing = stmts.findNoteById.get(ctx.params.id) as NoteRow | undefined
    if (!existing || existing.user_id !== user.id) throw new IngeniumNotFoundError('Note not found')

    const patch = await ctx.body.json(PatchNoteSchema)

    const tx = db.transaction(() => {
      stmts.updateNote.run({
        id: existing.id,
        title: patch.title ?? existing.title,
        body: patch.body ?? existing.body,
        updated_at: Date.now(),
      })
      if (patch.tags !== undefined) {
        stmts.detachTagsForNote.run(existing.id)
        attachTags(db, user.id, existing.id, patch.tags)
      }
    })
    tx()

    const updated = stmts.findNoteById.get(existing.id) as NoteRow
    return toDto(db, updated)
  })

  // DELETE /api/notes/:id — soft 404 if it isn't theirs (don't leak existence).
  router.delete('/:id', (ctx) => {
    const user = ctx.requireAuth()
    const existing = stmts.findNoteById.get(ctx.params.id) as NoteRow | undefined
    if (!existing || existing.user_id !== user.id) throw new IngeniumNotFoundError('Note not found')
    stmts.deleteNote.run(existing.id)
    ctx.status(204)
    // Returning undefined here triggers the framework's 204-no-content rule.
  })

  return router
}

// ───── helpers ────────────────────────────────────────────────────────────

function toDto(db: DB, row: NoteRow): NoteDto {
  const tags = (prepared(db).listTagsForNote.all(row.id) as { name: string }[]).map((t) => t.name)
  return {
    id: row.id,
    title: row.title,
    body: row.body,
    tags,
    created_at: row.created_at,
    updated_at: row.updated_at,
  }
}

function attachTags(db: DB, userId: string, noteId: string, names: readonly string[]): void {
  const stmts = prepared(db)
  for (const name of names) {
    const tagId = `tag_${randomUUID()}`
    stmts.upsertTag.run(tagId, userId, name)
    const existing = stmts.findTagByName.get(userId, name) as { id: string } | undefined
    if (existing) stmts.attachTag.run(noteId, existing.id)
  }
}

/**
 * Turn user input into an FTS5 query: every word becomes a quoted string, and
 * the last one matches as a prefix. Unquoted, input such as `semi-skimmed`,
 * `title:x`, `(` or `AND` is FTS5 syntax and makes the query throw.
 */
function toFtsQuery(q: string): string {
  // Only letters and digits are indexed. A word without any would be an empty
  // phrase, so drop it.
  const words = q.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w))
  if (words.length === 0) return ''
  return words.map((w) => `"${w.replace(/"/g, '""')}"`).join(' ') + '*'
}

interface SearchOptions {
  q: string
  tag: string | undefined
  limit: number
  offset: number
}

const TAG_FILTER = `
  AND (@tag IS NULL OR EXISTS (
    SELECT 1 FROM note_tags nt JOIN tags t ON t.id = nt.tag_id
     WHERE nt.note_id = n.id AND t.name = @tag))`

function searchNotes(db: DB, userId: string, opts: SearchOptions, fts: boolean): NoteRow[] {
  const common = { userId, tag: opts.tag ?? null, limit: opts.limit, offset: opts.offset }

  if (fts) {
    const match = toFtsQuery(opts.q)
    if (!match) return []
    const sql = `
      SELECT n.id, n.user_id, n.title, n.body, n.created_at, n.updated_at
        FROM notes_fts f
        JOIN notes n ON n.rowid = f.rowid
       WHERE notes_fts MATCH @match AND n.user_id = @userId ${TAG_FILTER}
       ORDER BY n.updated_at DESC
       LIMIT @limit OFFSET @offset`
    return db.prepare(sql).all({ ...common, match }) as NoteRow[]
  }

  // The escape character itself needs escaping too, or a trailing `\` would
  // swallow the closing `%`.
  const like = `%${opts.q.replace(/[\\%_]/g, (c) => '\\' + c)}%`
  const sql = `
    SELECT n.id, n.user_id, n.title, n.body, n.created_at, n.updated_at
      FROM notes n
     WHERE n.user_id = @userId
       AND (n.title LIKE @like ESCAPE '\\' OR n.body LIKE @like ESCAPE '\\') ${TAG_FILTER}
     ORDER BY n.updated_at DESC
     LIMIT @limit OFFSET @offset`
  return db.prepare(sql).all({ ...common, like }) as NoteRow[]
}
