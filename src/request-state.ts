import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { isReal } from './config.js';
import { validDate } from './core.js';
import { HttpError } from './http.js';
import { classify, contradictoryTotals, missingCoverage, parseResponse } from './model.js';
import type { Pause, PauseStore, StoredDate } from './request-coordinator.js';

const pauseSchema = z.object({
  reason: z.enum(['rate_limit','protection','tls']),
  until: z.number().int().nonnegative(),
  last429: z.number().int().nonnegative(),
  gapAt: z.number().int().nonnegative().optional(),
  stopped: z.boolean().optional(),
  strikes: z.number().int().nonnegative(),
  successes: z.number().int().nonnegative(),
});

const time = z.number().int().min(0).max(8_640_000_000_000_000);
const status = z.number().int().min(0).max(599);
const failureSchema = z.object({
  retryAt: time, count: z.number().int().positive(), status,
  kind: z.enum(['rate_limit','unauthorized','forbidden','server','http','tls','timeout','network','html','content_type','json','validation']),
});
const snapshotSchema = z.object({version: z.literal(1), at: time, data: z.unknown(), status});
type SnapshotRow = {date: string; snapshot: string | null; last_attempt_at: number; completed_at: number; failure: string | null};

function readDate(row: SnapshotRow): StoredDate | undefined {
  if (!validDate(row.date)) return undefined;
  const entry: StoredDate = {date: row.date, attemptedAt: time.parse(row.last_attempt_at), completedAt: time.parse(row.completed_at)};
  if (row.failure !== null) {
    try {
      const f = failureSchema.parse(JSON.parse(row.failure));
      const message = f.status ? `Previous check failed (${f.kind}, HTTP ${f.status}).` : `Previous check failed (${f.kind}).`;
      entry.failure = {retryAt: f.retryAt, count: f.count, error: new HttpError(message,f.status,0,false,false,f.kind)};
    } catch { /* Corrupted failure payload: ignore so startup is not blocked. */ }
  }
  if (row.snapshot !== null) {
    try {
      const stored = snapshotSchema.parse(JSON.parse(row.snapshot));
      if (stored.at > entry.completedAt) throw new Error('Invalid snapshot timestamp');
      const data = {...parseResponse(stored.data,row.date), httpStatus: stored.status || undefined};
      entry.success = {data, at: stored.at, partial: missingCoverage(data) || contradictoryTotals(data) || data.dilimler.some(slot=>classify(slot)==='UNKNOWN')};
    } catch { /* Invalid or unsupported payload. Keep the independent attempt and retry deadline. */ }
  }
  return entry;
}

export class RequestStateError extends Error {}

export type OpenRequestStateOptions = {
  allowConcurrent?: boolean;
};

// SQLite releases the collector lock when the process exits, including after a crash.
export function openRequestState(dir = 'data', options?: OpenRequestStateOptions): PauseStore & {close(): void} {
  mkdirSync(dir,{recursive:true});
  const allowConcurrent = options?.allowConcurrent ?? !isReal(process.env);
  let lock: DatabaseSync | undefined;
  if (!allowConcurrent) {
    lock = new DatabaseSync(join(dir,'collector-lock.db'));
    try {
      lock.exec('BEGIN IMMEDIATE');
    } catch (error) {
      lock.close();
      if ((error as {errcode?: number}).errcode === 5) {
        throw new RequestStateError('Another TirParklari collector is already running in this directory. Stop it before starting another command.');
      }
      throw error;
    }
  }
  let db: DatabaseSync | undefined;
  try {
    const state = db = new DatabaseSync(join(dir,'request-state.db'));
    state.exec(`PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS tir_pause (id INTEGER PRIMARY KEY CHECK (id=1), value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS rate_events(at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS tir_request_guard (
        id INTEGER PRIMARY KEY CHECK (id=1), last_start INTEGER NOT NULL, in_flight INTEGER NOT NULL CHECK (in_flight IN (0,1))
      );
      CREATE TABLE IF NOT EXISTS availability_snapshots (
        park TEXT NOT NULL, date TEXT NOT NULL, snapshot TEXT, last_attempt_at INTEGER NOT NULL,
        completed_at INTEGER NOT NULL, failure TEXT, PRIMARY KEY (park,date)
      );`);
    const park = 'hamzabeyli';
    const prune = (today: string) => { state.prepare('DELETE FROM availability_snapshots WHERE park=? AND date<?').run(park,today); };
    return {
      recordLimit(at) {
        state.prepare('DELETE FROM rate_events WHERE at<?').run(at-86400000);
        state.prepare('INSERT INTO rate_events VALUES (?)').run(at);
        return Number(state.prepare('SELECT count(*) AS count FROM rate_events').get()!.count);
      },
      load() {
        const row = state.prepare('SELECT value FROM tir_pause WHERE id=1').get() as {value:string} | undefined;
        if (!row) return undefined;
        try { return pauseSchema.parse(JSON.parse(row.value)); }
        catch { throw new RequestStateError('TirParklari pause state is corrupted. Collector stopped.'); }
      },
      save(pause: Pause | undefined) {
        if (pause) state.prepare('INSERT INTO tir_pause VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET value=excluded.value').run(JSON.stringify(pause));
        else state.prepare('DELETE FROM tir_pause WHERE id=1').run();
      },
      journal: {
        load(today) {
          const guard = state.prepare('SELECT last_start,in_flight FROM tir_request_guard WHERE id=1').get();
          let recoveredInFlight = false;
          if (guard && guard.in_flight !== 0) {
            state.prepare('UPDATE tir_request_guard SET in_flight=0 WHERE id=1').run();
            recoveredInFlight = true;
          }
          prune(today);
          try {
            const rows = state.prepare('SELECT date,snapshot,last_attempt_at,completed_at,failure FROM availability_snapshots WHERE park=?').all(park) as SnapshotRow[];
            return {lastStart: guard ? time.parse(guard.last_start) : undefined, dates: rows.map(readDate).filter(row=>row!==undefined), recoveredInFlight};
          } catch {
            throw new RequestStateError('TirParklari: failed to restore request deadlines. Collector blocked.');
          }
        },
        begin(at) {
          if (allowConcurrent) {
            state.prepare(`INSERT INTO tir_request_guard VALUES (1,?,1)
              ON CONFLICT(id) DO UPDATE SET last_start=excluded.last_start,in_flight=1`).run(at);
            return;
          }
          const written = state.prepare(`INSERT INTO tir_request_guard VALUES (1,?,1)
            ON CONFLICT(id) DO UPDATE SET last_start=excluded.last_start,in_flight=1 WHERE tir_request_guard.in_flight=0`).run(at);
          if (written.changes !== 1) throw new Error('Previous request is still marked in flight');
        },
        finish(entry) {
          const {success,failure} = entry;
          const snapshot = success ? JSON.stringify({version:1,at:success.at,data:success.data,status:success.data.httpStatus ?? 0}) : null;
          const error = failure ? JSON.stringify({retryAt:failure.retryAt,count:failure.count,status:failure.error.status,kind:failure.error.kind}) : null;
          state.exec('BEGIN IMMEDIATE');
          try {
            state.prepare(`INSERT INTO availability_snapshots VALUES (?,?,?,?,?,?) ON CONFLICT(park,date) DO UPDATE SET
              snapshot=COALESCE(excluded.snapshot,availability_snapshots.snapshot), last_attempt_at=excluded.last_attempt_at,
              completed_at=excluded.completed_at, failure=excluded.failure`).run(park,entry.date,snapshot,entry.attemptedAt,entry.completedAt,error);
            state.prepare('UPDATE tir_request_guard SET in_flight=0 WHERE id=1').run();
            state.exec('COMMIT');
          } catch (e) {
            if (state.isTransaction) state.exec('ROLLBACK');
            throw e;
          }
        },
        prune,
      },
      close() {
        try { state.close(); } finally { lock?.close(); }
      },
    };
  } catch(error) {
    try { db?.close(); } finally { lock?.close(); }
    throw error;
  }
}
