// Cópia em memória do que o cardápio público precisa saber fora do horário.
// Com a loja fechada, /store, /menu, /quote e /orders respondem daqui, sem consultar o banco
// (o Neon grátis só conta horas enquanto acordado). Qualquer alteração feita no painel apaga a cópia.
import { pool } from '../db/pool.js';
import { config } from '../config.js';
import { computeOpenState, type OpenMode, type OpenState, type Shift } from './storeHours.js';

export interface StoreSnapshot {
  storeId: string;
  timezone: string;
  openMode: OpenMode;
  shifts: Shift[];
  closedDates: Set<string>;
  closedMessage: string | null;
  /** Resposta de /api/public/store sem os campos de aberto/fechado. */
  body: Record<string, unknown>;
  loadedAt: number;
}

// Segurança extra (ex.: banco alterado por fora do painel): recarrega no máximo a cada 6 h (CLOSED_CACHE_SECONDS).
const ttlMs = () => config.CLOSED_CACHE_SECONDS * 1000;

let snapshot: StoreSnapshot | null = null;
let generation = 0;

export function rememberSnapshot(s: Omit<StoreSnapshot, 'loadedAt'>, gen: number) {
  // Se o painel mudou algo enquanto a leitura acontecia, não guarda uma cópia velha.
  if (gen !== generation) return;
  snapshot = { ...s, loadedAt: Date.now() };
}

export function snapshotGeneration() {
  return generation;
}

export function invalidateStoreSnapshot() {
  generation++;
  snapshot = null;
}

export function freshSnapshot(now = Date.now()): StoreSnapshot | null {
  if (!snapshot || ttlMs() <= 0 || now - snapshot.loadedAt >= ttlMs()) return null;
  return snapshot;
}

export function snapshotOpenState(s: StoreSnapshot, now = new Date()): OpenState {
  return computeOpenState(now, s.timezone, s.openMode, s.shifts, s.closedDates);
}

/** Loja fechada segundo a cópia em memória (null = sem cópia válida; aí consulta o banco). */
export function closedFromSnapshot(now = new Date()): { snapshot: StoreSnapshot; state: OpenState } | null {
  const s = freshSnapshot(now.getTime());
  if (!s) return null;
  const state = snapshotOpenState(s, now);
  return state.open ? null : { snapshot: s, state };
}

/** Datas de folga a partir de anteontem (sem limite à frente, para a cópia valer vários dias). */
export async function loadClosedDates(storeId: string) {
  const r = await pool.query<{ date: string }>(
    `SELECT to_char(date,'YYYY-MM-DD') AS date FROM store_closures WHERE store_id = $1 AND date >= current_date - 2`,
    [storeId],
  );
  return new Set(r.rows.map((x) => x.date));
}

export function resetStoreSnapshot() {
  invalidateStoreSnapshot();
}
