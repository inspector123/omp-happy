import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

const PROMPTS_PER_CHAT = 3;
const PROMPT_CHARS = 400;
const REPLY_CHARS = 1600;

/** What the router knows about one chat. */
export interface ChatSummary {
    /** OMP session id; the phone maps it to a Happy session through `metadata.ompSessionId`. */
    ompSessionId: string;
    title: string;
    lastActiveAt: number;
    /** Oldest first. */
    recentPrompts: string[];
    lastReply: string;
}

export interface FinishedReply {
    text: string;
    endedAt: number;
}

export interface RecentChatOptions {
    limit: number;
    /** Only use what existed before this time. The replay test sets it to a past prompt's time. */
    asOf?: number;
}

interface SessionRow {
    sid: number;
    id: string;
    title: string;
    last_at: number;
}

interface TurnRow {
    user_text: string;
    reply: string;
}

// Subagent runs carry an agent name. `parent` is also set on forked chats, so it does not tell them apart.
// Private threads keep their session row, so they are excluded here.
const VISIBLE_SESSION = `s.agent = '' AND s.missing = 0
    AND NOT EXISTS (SELECT 1 FROM private_threads p WHERE p.id = s.id OR (s.root_id <> '' AND p.id = s.root_id))`;

export function threadIndexPath(home: string = homedir()): string {
    return join(home, '.omp', 'agent', 'thread-memory', 'threads.db');
}

/** Read-only view of the OMP thread index that the thread-memory extension maintains. */
export class ChatIndex {
    private constructor(private readonly db: DatabaseSync) {}

    static async open(path: string = threadIndexPath()): Promise<ChatIndex | null> {
        if (!existsSync(path)) return null;
        // Loaded on demand: Node versions before 22.5 have no node:sqlite, and the rest of the CLI runs on them.
        const sqlite = await import('node:sqlite');
        return new ChatIndex(new sqlite.DatabaseSync(path, { readOnly: true }));
    }

    close(): void {
        this.db.close();
    }

    recentChats({ limit, asOf = Date.now() }: RecentChatOptions): ChatSummary[] {
        const rows = this.db.prepare(`
            SELECT s.sid, s.id, s.title, MIN(?, MAX(t.started_at, t.ended_at)) AS last_at, MAX(t.started_at) AS last_prompt_at
            FROM turns t JOIN sessions s ON s.sid = t.session_sid
            WHERE t.origin = 'user' AND t.started_at < ? AND s.created_at < ? AND ${VISIBLE_SESSION}
            GROUP BY s.sid ORDER BY last_prompt_at DESC LIMIT ?
        `).all(asOf, asOf, asOf, limit) as unknown as SessionRow[];
        return rows.map((row) => this.summarize(row, asOf));
    }

    /** Summaries for specific chats, in the order given. Unknown and private ids are left out. */
    chatsById(ompSessionIds: readonly string[], asOf: number = Date.now()): ChatSummary[] {
        const statement = this.db.prepare(`
            SELECT s.sid, s.id, s.title, s.updated_at AS last_at
            FROM sessions s WHERE s.id = ? AND ${VISIBLE_SESSION} LIMIT 1
        `);
        return ompSessionIds.flatMap((id) => {
            const row = statement.get(id) as unknown as SessionRow | undefined;
            return row ? [this.summarize(row, asOf)] : [];
        });
    }

    /** True when the index has the chat at all, including private ones. */
    has(ompSessionId: string): boolean {
        return this.db.prepare('SELECT 1 FROM sessions WHERE id = ? LIMIT 1').get(ompSessionId) !== undefined;
    }

    /** Path of the chat's OMP session file, which OMP also writes during a run. */
    sessionFile(ompSessionId: string): string | null {
        const row = this.db.prepare("SELECT file FROM sessions WHERE id = ? AND agent = '' AND missing = 0 LIMIT 1")
            .get(ompSessionId) as unknown as { file: string } | undefined;
        return row?.file ?? null;
    }

    /** Keyword search over titles, prompts and replies, best match first. */
    search(keywords: string, { limit, asOf = Date.now() }: RecentChatOptions): ChatSummary[] {
        const terms = keywords.match(/[\p{L}\p{N}]+/gu) ?? [];
        if (terms.length === 0) return [];
        const query = terms.map((term) => `"${term}"`).join(' OR ');
        const rows = this.db.prepare(`
            SELECT s.sid, s.id, s.title, MAX(t.started_at) AS last_at, MIN(m.score) AS best
            FROM (
                SELECT t2.session_sid AS sid, bm25(turns_fts, 4.0, 1.0, 0.2, 0.1) AS score
                FROM turns_fts JOIN turns t2 ON t2.id = turns_fts.rowid
                WHERE turns_fts MATCH ? AND t2.started_at < ?
                UNION ALL
                SELECT rowid AS sid, bm25(sessions_fts, 8.0, 1.0) * 2 AS score
                FROM sessions_fts WHERE sessions_fts MATCH ?
            ) m
            JOIN sessions s ON s.sid = m.sid
            JOIN turns t ON t.session_sid = s.sid AND t.started_at < ?
            WHERE s.created_at < ? AND ${VISIBLE_SESSION}
            GROUP BY s.sid ORDER BY best ASC LIMIT ?
        `).all(query, asOf, query, asOf, asOf, limit) as unknown as SessionRow[];
        return rows.map((row) => this.summarize(row, asOf));
    }

    /**
     * The chat's reply to a message sent at `sentAt`, or null while there is none.
     * A message sent during a run is stored inside that run's turn, so this
     * matches on the text and on the turn ending after the message was sent.
     * Turns that ended after `endedBy` are left out.
     */
    replyTo(ompSessionId: string, message: string, sentAt: number, endedBy: number): FinishedReply | null {
        const row = this.db.prepare(`
            SELECT t.reply AS text, t.ended_at AS endedAt FROM turns t JOIN sessions s ON s.sid = t.session_sid
            WHERE s.id = ? AND t.ended_at > ? AND t.ended_at <= ? AND instr(t.user_text, ?) > 0 AND t.reply <> ''
            ORDER BY t.seq DESC LIMIT 1
        `).get(ompSessionId, sentAt, endedBy, message.trim().slice(0, 80)) as unknown as FinishedReply | undefined;
        return row ?? null;
    }

    /** The chat's newest reply. Turns that ended after `endedBy` are left out. */
    lastReply(ompSessionId: string, endedBy: number): FinishedReply | null {
        const row = this.db.prepare(`
            SELECT t.reply AS text, t.ended_at AS endedAt FROM turns t JOIN sessions s ON s.sid = t.session_sid
            WHERE s.id = ? AND t.origin = 'user' AND t.ended_at <= ? AND t.reply <> '' AND ${VISIBLE_SESSION}
            ORDER BY t.seq DESC LIMIT 1
        `).get(ompSessionId, endedBy) as unknown as FinishedReply | undefined;
        return row ?? null;
    }

    private summarize(row: SessionRow, asOf: number): ChatSummary {
        const turns = this.db.prepare(`
            SELECT user_text, reply FROM turns
            WHERE session_sid = ? AND origin = 'user' AND started_at < ?
            ORDER BY seq DESC LIMIT ?
        `).all(row.sid, asOf, PROMPTS_PER_CHAT) as unknown as TurnRow[];
        return {
            ompSessionId: row.id,
            title: row.title || '(untitled)',
            lastActiveAt: row.last_at,
            recentPrompts: turns.map((turn) => clip(turn.user_text, PROMPT_CHARS)).reverse(),
            lastReply: clip(turns[0]?.reply ?? '', REPLY_CHARS),
        };
    }
}

function clip(text: string, max: number): string {
    const flat = text.replace(/\s+/g, ' ').trim();
    return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}
