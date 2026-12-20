import { DatabaseSync } from "node:sqlite";
import { isState, TRANSITIONS, type State } from "./states.js";

export interface LedgerItem {
  id: number;
  repo: string;
  file: string;
  state: State;
  updatedAt: string;
}

export interface LedgerEvent {
  itemId: number;
  from: State | null;
  to: State;
  at: string;
}

export class TransitionError extends Error {}

interface ItemRow {
  id: number;
  repo: string;
  file: string;
  state: string;
  updated_at: string;
}

export class Ledger {
  private readonly db: DatabaseSync;

  constructor(path = ":memory:", private readonly now: () => Date = () => new Date()) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS items (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        repo TEXT NOT NULL,
        file TEXT NOT NULL,
        state TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (repo, file)
      );
      CREATE TABLE IF NOT EXISTS transitions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        item_id INTEGER NOT NULL REFERENCES items(id),
        from_state TEXT,
        to_state TEXT NOT NULL,
        at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS baselines (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        repo TEXT NOT NULL,
        total INTEGER NOT NULL,
        at TEXT NOT NULL
      );
    `);
  }

  private toItem(row: ItemRow): LedgerItem {
    if (!isState(row.state)) throw new TransitionError(`Corrupt state: ${row.state}`);
    return { id: row.id, repo: row.repo, file: row.file, state: row.state, updatedAt: row.updated_at };
  }

  /** Adds an item in `queued`. Committed before returning. */
  enqueue(repo: string, file: string): LedgerItem {
    const at = this.now().toISOString();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const res = this.db
        .prepare("INSERT INTO items (repo, file, state, updated_at) VALUES (?, ?, 'queued', ?)")
        .run(repo, file, at);
      const id = Number(res.lastInsertRowid);
      this.db
        .prepare("INSERT INTO transitions (item_id, from_state, to_state, at) VALUES (?, NULL, 'queued', ?)")
        .run(id, at);
      this.db.exec("COMMIT");
      return this.get(id);
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  get(id: number): LedgerItem {
    const row = this.db.prepare("SELECT * FROM items WHERE id = ?").get(id) as ItemRow | undefined;
    if (!row) throw new TransitionError(`No such item: ${id}`);
    return this.toItem(row);
  }

  list(state?: State): LedgerItem[] {
    const rows = (
      state
        ? this.db.prepare("SELECT * FROM items WHERE state = ? ORDER BY id").all(state)
        : this.db.prepare("SELECT * FROM items ORDER BY id").all()
    ) as unknown as ItemRow[];
    return rows.map((r) => this.toItem(r));
  }

  /**
   * Validates and records a transition. The change is committed when this
   * returns, so callers perform the side effect only afterwards.
   */
  transition(id: number, to: State): LedgerItem {
    const current = this.get(id);
    if (!TRANSITIONS[current.state].includes(to)) {
      throw new TransitionError(`Illegal transition ${current.state} -> ${to}`);
    }
    const at = this.now().toISOString();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("UPDATE items SET state = ?, updated_at = ? WHERE id = ?").run(to, at, id);
      this.db
        .prepare("INSERT INTO transitions (item_id, from_state, to_state, at) VALUES (?, ?, ?, ?)")
        .run(id, current.state, to, at);
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    return this.get(id);
  }

  /** Records the strict-only error total of a repo's default branch, as harvested at `at` (default: now). */
  addBaseline(repo: string, total: number, at: string = this.now().toISOString()): void {
    this.db.prepare("INSERT INTO baselines (repo, total, at) VALUES (?, ?, ?)").run(repo, total, at);
  }

  /** A repo's recorded baselines, oldest first. */
  baselines(repo?: string): { repo: string; total: number; at: string }[] {
    const rows = (repo
      ? this.db.prepare("SELECT repo, total, at FROM baselines WHERE repo = ? ORDER BY id").all(repo)
      : this.db.prepare("SELECT repo, total, at FROM baselines ORDER BY id").all()) as unknown as { repo: string; total: number; at: string }[];
    return rows;
  }

  history(id: number): LedgerEvent[] {
    const rows = this.db
      .prepare("SELECT item_id, from_state, to_state, at FROM transitions WHERE item_id = ? ORDER BY id")
      .all(id) as unknown as { item_id: number; from_state: string | null; to_state: string; at: string }[];
    return rows.map((r) => {
      if (!isState(r.to_state) || (r.from_state !== null && !isState(r.from_state))) {
        throw new TransitionError("Corrupt history");
      }
      return { itemId: r.item_id, from: r.from_state as State | null, to: r.to_state, at: r.at };
    });
  }

  close(): void {
    this.db.close();
  }
}
