import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { CustomerPatch, Tier } from "../tools/mockDb.js";

export type Modality = "text" | "voice";

export interface Message {
  role: "user" | "assistant";
  content: string;
  modality: Modality;
  turnId: string;
  ts: number;
  interrupted?: boolean;
  escalated?: boolean;
  citations?: string[];
}

export interface Ticket {
  id: string;
  reason: string;
  summary: string;
  priority: "low" | "normal" | "high";
  createdAt: number;
}

export interface Session {
  id: string;
  createdAt: number;
  messages: Message[];
  customerId: string | null;
  customerName: string | null;
  tier: Tier | null;
  contractStatus: string | null;
  /** Account read tools completed since identity verification; execute_action requires them. */
  fetched: string[];
  failedVerifications: number;
  locked: boolean;
  /** Per-session overlay on the mock DB so every demo visitor starts from a clean world. */
  dbPatch: Record<string, CustomerPatch>;
  tickets: Ticket[];
  lastEvidence: string[];
}

export function newSession(id: string = randomUUID()): Session {
  return {
    id,
    createdAt: Date.now(),
    messages: [],
    customerId: null,
    customerName: null,
    tier: null,
    contractStatus: null,
    fetched: [],
    failedVerifications: 0,
    locked: false,
    dbPatch: {},
    tickets: [],
    lastEvidence: [],
  };
}

export class SessionStore {
  private readonly db: DatabaseSync;
  private readonly cache = new Map<string, Session>();

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS traces (
        turn_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, data TEXT NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS traces_session ON traces(session_id, created_at);
    `);
  }

  get(id: string): Session | null {
    const cached = this.cache.get(id);
    if (cached) return cached;
    const row = this.db.prepare("SELECT data FROM sessions WHERE id = ?").get(id) as { data: string } | undefined;
    if (!row) return null;
    const session = { ...newSession(id), ...(JSON.parse(row.data) as Session) };
    this.cache.set(id, session);
    return session;
  }

  getOrCreate(id?: string | null): Session {
    if (id) {
      const existing = this.get(id);
      if (existing) return existing;
    }
    const session = newSession(id ?? undefined);
    this.save(session);
    return session;
  }

  save(session: Session): void {
    this.cache.set(session.id, session);
    this.db
      .prepare(
        `INSERT INTO sessions (id, data, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`,
      )
      .run(session.id, JSON.stringify(session), Date.now());
  }

  saveTrace(sessionId: string, turnId: string, trace: unknown): void {
    this.db
      .prepare("INSERT OR REPLACE INTO traces (turn_id, session_id, data, created_at) VALUES (?, ?, ?, ?)")
      .run(turnId, sessionId, JSON.stringify(trace), Date.now());
  }

  listTraces(sessionId: string): unknown[] {
    const rows = this.db
      .prepare("SELECT data FROM traces WHERE session_id = ? ORDER BY created_at")
      .all(sessionId) as { data: string }[];
    return rows.map((r) => JSON.parse(r.data));
  }
}
