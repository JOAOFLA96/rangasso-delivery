import type { PoolClient } from 'pg';
import type { Db } from '../db/pool.js';
import { AppError, badRequest, conflict, notFound } from '../lib/errors.js';
import { getSettings } from './store.js';
import { addressLine, planTrip, tripPlannerEnabled, type Point, type TripLeg } from './google.js';
import { canTransition, changeStatus, type OrderStatus } from './orders.js';
import { pushStatusTo99 } from './food99.js';

// Saídas dos motoboys: junta pedidos de entrega, ordena as paradas (Google, saindo e voltando à loja) e acompanha cada entrega.
// Sem a chave do Google (ou se ele falhar), a ordem é pela distância de cada pedido até a loja e o motoboy ainda recebe o link.

export const MAX_STOPS = 10; // o link do Google Maps no celular aceita até 9 paradas intermediárias + o destino
const ACTIVE_RUN = `('planned','out')`;
// Pedido que pode entrar numa saída: entrega (não retirada), ainda não concluído/cancelado e fora de outra saída.
// Pedido do 99Food só entra quando a entrega é da loja (no 99: "entrega própria"); na entrega do 99, quem leva é o entregador do app.
export const AVAILABLE_SQL = `(o.channel = 'site' OR o.external_delivery = 'store') AND o.fulfillment = 'delivery' AND o.status NOT IN ('completed','cancelled') AND o.delivery_run_id IS NULL`;

export interface StopOrder {
  id: string; number: number; status: OrderStatus; street: string; street_number: string; neighborhood_name: string; city: string; cep: string;
  delivery_distance_km: string | null;
}
interface Planned { orderIds: string[]; legs: (TripLeg | null)[]; meters: number | null; seconds: number | null; polyline: string | null; by: 'google' | 'google_manual' | 'distance'; error: string | null }

// "Av. Itororó, 681 - Cidade Nova I, Indaiatuba - SP, 13334-050" → cidade e UF, para completar endereço de pedido sem cidade.
export function cityOf(storeAddress: string) {
  const m = /,\s*([^,]+?)\s*-\s*([A-Z]{2})\b/.exec(storeAddress ?? '');
  return m ? { city: m[1].trim(), state: m[2] } : { city: '', state: '' };
}

export function stopAddress(o: Pick<StopOrder, 'street' | 'street_number' | 'neighborhood_name' | 'city' | 'cep'>, storeAddress: string) {
  const def = cityOf(storeAddress);
  const city = o.city?.trim() || def.city;
  return addressLine({ street: o.street, number: o.street_number, neighborhood: o.neighborhood_name, city, state: city === def.city ? def.state : '', cep: o.cep });
}

// Link para o celular do motoboy: sai de onde ele estiver (a loja), passa pelas paradas na ordem e termina na última.
export function mapsUrl(addresses: string[]) {
  if (!addresses.length) return null;
  const u = new URL('https://www.google.com/maps/dir/');
  u.searchParams.set('api', '1');
  u.searchParams.set('destination', addresses[addresses.length - 1]);
  if (addresses.length > 1) u.searchParams.set('waypoints', addresses.slice(0, -1).join('|'));
  u.searchParams.set('travelmode', 'driving');
  return u.toString();
}

async function storeOrigin(db: Db, storeId: string): Promise<{ origin: Point | string | null; address: string }> {
  const s = await getSettings(db, storeId);
  const origin = s.store_lat != null && s.store_lng != null ? { lat: s.store_lat, lng: s.store_lng } : s.address?.trim() || null;
  return { origin, address: s.address ?? '' };
}

// Quanto os clientes esperam somados: chegada em cada parada contada da saída da loja (sem a volta).
function customerWait(legs: TripLeg[]) {
  let t = 0, sum = 0;
  for (const l of legs.slice(0, -1)) sum += (t += l.seconds);
  return sum;
}

// Ordem das paradas. optimize = Google escolhe; senão mede a ordem recebida. Falhou ou sem Google: pela distância até a loja.
export async function planStops(db: Db, storeId: string, orders: StopOrder[], optimize: boolean): Promise<Planned> {
  const { origin, address } = await storeOrigin(db, storeId);
  let error: string | null = null;
  if (origin && tripPlannerEnabled()) {
    try {
      const addrs = orders.map((o) => stopAddress(o, address));
      let t = await planTrip(origin, addrs, optimize);
      if (t && t.legs.length === orders.length + 1) {
        // O Google acha o menor caminho de ida e volta, que tem dois sentidos quase iguais. Mede o sentido contrário e
        // fica com o que entrega mais cedo para os clientes (soma dos horários de chegada em cada parada).
        if (optimize && orders.length > 1) {
          const back = [...t.order].reverse();
          const r = await planTrip(origin, back.map((i) => addrs[i]), false).catch(() => null);
          if (r && r.legs.length === orders.length + 1 && customerWait(r.legs) < customerWait(t.legs)) t = { ...r, order: back };
        }
        return { orderIds: t.order.map((i) => orders[i].id), legs: t.legs.slice(0, -1), meters: t.meters, seconds: t.seconds, polyline: t.polyline ?? null, by: optimize ? 'google' : 'google_manual', error: null };
      }
      error = 'o Google não devolveu a rota';
    } catch (e) {
      error = (e as Error).message;
    }
  } else if (!origin) error = 'endereço da loja não cadastrado';
  else error = null; // sem chave do Google: ordem aproximada, sem aviso de erro
  const sorted = optimize
    ? [...orders].sort((a, b) => (Number(a.delivery_distance_km ?? 999) - Number(b.delivery_distance_km ?? 999)) || a.number - b.number)
    : orders;
  return { orderIds: sorted.map((o) => o.id), legs: sorted.map(() => null), meters: null, seconds: null, polyline: null, by: 'distance', error };
}

const ORDER_COLS = `o.id, o.number, o.status, o.street, o.street_number, o.neighborhood_name, o.city, o.cep, o.delivery_distance_km`;

async function loadOrders(db: Db, storeId: string, ids: string[], runId: string | null, lock = false): Promise<StopOrder[]> {
  const uniq = [...new Set(ids)];
  if (!uniq.length) throw badRequest('no_orders', 'Escolha pelo menos um pedido.');
  if (uniq.length > MAX_STOPS) throw badRequest('too_many_stops', `Uma saída leva no máximo ${MAX_STOPS} pedidos.`);
  const r = await db.query(
    `SELECT ${ORDER_COLS}, o.fulfillment, o.channel, o.external_delivery, o.delivery_run_id FROM orders o WHERE o.store_id = $1 AND o.id = ANY($2::uuid[]) ${lock ? 'FOR UPDATE' : ''}`,
    [storeId, uniq],
  );
  const byId = new Map(r.rows.map((o) => [o.id, o]));
  for (const id of uniq) {
    const o = byId.get(id);
    if (!o) throw notFound('Pedido');
    if (o.fulfillment !== 'delivery') throw badRequest('not_delivery', `O pedido #${o.number} é para retirar na loja.`);
    if (o.channel === '99food' && o.external_delivery !== 'store') throw badRequest('app_delivery', `O pedido #${o.number} é entregue pelo entregador do 99Food. Para usar nosso motoboy, a loja precisa estar com entrega própria no 99.`);
    if (o.status === 'completed' || o.status === 'cancelled') throw badRequest('order_closed', `O pedido #${o.number} já foi ${o.status === 'completed' ? 'concluído' : 'cancelado'}.`);
    if (o.delivery_run_id && o.delivery_run_id !== runId) throw conflict('order_in_run', `O pedido #${o.number} já está em outra saída.`);
  }
  return uniq.map((id) => byId.get(id));
}

async function writeStops(db: PoolClient, runId: string, plan: Planned) {
  await db.query('DELETE FROM delivery_run_stops WHERE run_id = $1', [runId]);
  for (const [i, id] of plan.orderIds.entries()) {
    const leg = plan.legs[i];
    await db.query(
      `INSERT INTO delivery_run_stops (run_id, order_id, position, leg_distance_m, leg_duration_s, lat, lng) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [runId, id, i + 1, leg?.meters ?? null, leg?.seconds ?? null, leg?.end?.lat ?? null, leg?.end?.lng ?? null],
    );
  }
  await db.query(`UPDATE orders SET delivery_run_id = $1 WHERE id = ANY($2::uuid[])`, [runId, plan.orderIds]);
  await db.query(
    `UPDATE delivery_runs SET route_by = $2, route_error = $3, total_distance_m = $4, total_duration_s = $5, route_polyline = $6 WHERE id = $1`,
    [runId, plan.by, plan.error, plan.meters, plan.seconds, plan.polyline],
  );
}

async function checkCourier(db: Db, storeId: string, courierId: string | null) {
  if (!courierId) return;
  const c = await db.query('SELECT active FROM couriers WHERE id = $1 AND store_id = $2', [courierId, storeId]);
  if (!c.rows[0]) throw notFound('Motoboy');
  if (!c.rows[0].active) throw badRequest('courier_inactive', 'Esse motoboy está desativado.');
}

// O Google é chamado fora da transação (pode levar alguns segundos); dentro dela os pedidos são conferidos de novo.
export async function createRun(tx: <T>(fn: (db: PoolClient) => Promise<T>) => Promise<T>, db: Db, storeId: string, userId: string | null, input: { courierId: string | null; orderIds: string[]; optimize: boolean }) {
  await checkCourier(db, storeId, input.courierId);
  const orders = await loadOrders(db, storeId, input.orderIds, null);
  const plan = await planStops(db, storeId, orders, input.optimize);
  return tx(async (c) => {
    await loadOrders(c, storeId, input.orderIds, null, true);
    await c.query('SELECT 1 FROM store_settings WHERE store_id = $1 FOR UPDATE', [storeId]); // numeração sem repetir
    const n = (await c.query('SELECT coalesce(max(number),0)+1 AS n FROM delivery_runs WHERE store_id = $1', [storeId])).rows[0].n;
    const run = (await c.query(
      `INSERT INTO delivery_runs (store_id, number, courier_id, created_by) VALUES ($1,$2,$3,$4) RETURNING id, number`,
      [storeId, n, input.courierId, userId],
    )).rows[0];
    await writeStops(c, run.id, plan);
    return { id: run.id as string, number: run.number as number, routeBy: plan.by, routeError: plan.error };
  });
}

async function lockRun(db: PoolClient, storeId: string, runId: string) {
  const r = await db.query('SELECT * FROM delivery_runs WHERE id = $1 AND store_id = $2 FOR UPDATE', [runId, storeId]);
  if (!r.rows[0]) throw notFound('Saída');
  return r.rows[0];
}

// Troca as paradas de uma saída que ainda não saiu (incluir, tirar ou reordenar). optimize=false mantém a ordem recebida.
export async function updateRun(tx: <T>(fn: (db: PoolClient) => Promise<T>) => Promise<T>, db: Db, storeId: string, runId: string, input: { courierId?: string | null; orderIds?: string[]; optimize: boolean }, _manual = true) {
  if (input.courierId !== undefined) await checkCourier(db, storeId, input.courierId);
  const plan = input.orderIds ? await planStops(db, storeId, await loadOrders(db, storeId, input.orderIds, runId), input.optimize) : null;
  return tx(async (c) => {
    const run = await lockRun(c, storeId, runId);
    if (input.courierId !== undefined) {
      if (run.status !== 'planned' && run.status !== 'out') throw badRequest('run_closed', 'Essa saída já terminou.');
      await c.query('UPDATE delivery_runs SET courier_id = $2 WHERE id = $1', [runId, input.courierId]);
    }
    if (plan) {
      if (run.status !== 'planned') throw badRequest('run_started', 'O motoboy já saiu: não dá para mudar as paradas.');
      await loadOrders(c, storeId, input.orderIds!, runId, true);
      // Pedido tirado pelo operador fica com ele: a distribuição automática não coloca de volta.
      await c.query('UPDATE orders SET delivery_run_id = NULL, auto_dispatch_skip = true WHERE delivery_run_id = $1 AND NOT (id = ANY($2::uuid[]))', [runId, plan.orderIds]);
      await writeStops(c, runId, plan);
    }
    return { number: run.number as number, routeBy: plan?.by, routeError: plan?.error ?? null };
  });
}

export async function cancelRun(c: PoolClient, storeId: string, runId: string) {
  const run = await lockRun(c, storeId, runId);
  if (run.status !== 'planned') throw badRequest('run_started', 'Só dá para desfazer uma saída antes do motoboy sair.');
  await c.query(`UPDATE delivery_runs SET status = 'cancelled', finished_at = now() WHERE id = $1`, [runId]);
  await c.query('UPDATE orders SET delivery_run_id = NULL WHERE delivery_run_id = $1', [runId]);
  return { number: run.number as number };
}

// Motoboy saiu: cada pedido vai para "Saiu para entrega" (o cliente recebe o aviso). Pedido cancelado no meio fica de fora.
export async function departRun(c: PoolClient, storeId: string, runId: string, userId: string | null) {
  const run = await lockRun(c, storeId, runId);
  if (run.status !== 'planned') throw badRequest('run_started', 'Essa saída já foi registrada.');
  if (!run.courier_id) throw badRequest('courier_required', 'Escolha o motoboy antes de registrar a saída.');
  const stops = (await c.query(
    `SELECT s.order_id, o.number, o.status FROM delivery_run_stops s JOIN orders o ON o.id = s.order_id WHERE s.run_id = $1 ORDER BY s.position FOR UPDATE OF o`,
    [runId],
  )).rows;
  const changed: { orderId: string; number: number; from: OrderStatus }[] = [];
  const courier = (await c.query('SELECT name, phone FROM couriers WHERE id = $1', [run.courier_id])).rows[0] ?? null;
  let live = 0;
  for (const s of stops) {
    if (s.status === 'cancelled' || s.status === 'completed') {
      await c.query(`UPDATE delivery_run_stops SET outcome = 'not_delivered', outcome_note = $3, outcome_at = now() WHERE run_id = $1 AND order_id = $2`,
        [runId, s.order_id, s.status === 'cancelled' ? 'pedido cancelado antes da saída' : 'pedido já concluído antes da saída']);
      if (s.status === 'cancelled') await c.query('UPDATE orders SET delivery_run_id = NULL WHERE id = $1', [s.order_id]);
      continue;
    }
    live++;
    if (canTransition(s.status, 'out_for_delivery')) {
      await changeStatus(c, storeId, s.order_id, 'out_for_delivery', userId, `Saída #${run.number}`, (o) => pushStatusTo99(c, storeId, o, 'out_for_delivery', '', courier));
      changed.push({ orderId: s.order_id, number: s.number, from: s.status });
    }
  }
  if (!live) throw badRequest('no_orders', 'Nenhum pedido desta saída pode sair (todos cancelados ou concluídos).');
  await c.query(`UPDATE delivery_runs SET status = 'out', departed_at = now() WHERE id = $1`, [runId]);
  return { number: run.number as number, changed };
}

// Baixa de cada parada. Entregue conclui o pedido; não entregue devolve o pedido para montar outra saída.
export async function stopOutcome(c: PoolClient, storeId: string, runId: string, orderId: string, outcome: 'delivered' | 'not_delivered', note: string, userId: string | null, by: 'courier' | 'panel' = 'panel') {
  const run = await lockRun(c, storeId, runId);
  if (run.status !== 'out') throw badRequest('run_not_out', run.status === 'planned' ? 'Registre a saída do motoboy primeiro.' : 'Essa saída já terminou.');
  const s = (await c.query(
    `SELECT s.outcome, o.number, o.status FROM delivery_run_stops s JOIN orders o ON o.id = s.order_id WHERE s.run_id = $1 AND s.order_id = $2 FOR UPDATE OF s, o`,
    [runId, orderId],
  )).rows[0];
  if (!s) throw notFound('Parada');
  if (s.outcome) throw badRequest('stop_done', `O pedido #${s.number} já teve baixa nesta saída.`);
  if (outcome === 'not_delivered' && !note.trim()) throw badRequest('reason_required', 'Informe o motivo (ex.: cliente não atendeu).');
  let changed: { from: OrderStatus } | null = null;
  if (outcome === 'delivered') {
    if (s.status === 'cancelled') throw badRequest('order_closed', `O pedido #${s.number} foi cancelado.`);
    if (canTransition(s.status, 'completed')) {
      await changeStatus(c, storeId, orderId, 'completed', userId, `Entregue na saída #${run.number}`, (o) => pushStatusTo99(c, storeId, o, 'completed', ''));
      changed = { from: s.status };
    }
  } else {
    await c.query('UPDATE orders SET delivery_run_id = NULL, auto_dispatch_skip = true WHERE id = $1', [orderId]);
  }
  await c.query(`UPDATE delivery_run_stops SET outcome = $3, outcome_note = $4, outcome_at = now(), outcome_by = $5 WHERE run_id = $1 AND order_id = $2`, [runId, orderId, outcome, note.trim(), by]);
  return { number: s.number as number, changed };
}

// Motoboy voltou à loja. Toda parada precisa de baixa, para o tempo e o resultado de cada entrega ficarem certos.
export async function finishRun(c: PoolClient, storeId: string, runId: string) {
  const run = await lockRun(c, storeId, runId);
  if (run.status !== 'out') throw badRequest('run_not_out', run.status === 'planned' ? 'Registre a saída do motoboy primeiro.' : 'Essa saída já terminou.');
  const open = (await c.query(
    `SELECT o.number FROM delivery_run_stops s JOIN orders o ON o.id = s.order_id WHERE s.run_id = $1 AND s.outcome IS NULL ORDER BY s.position`,
    [runId],
  )).rows;
  if (open.length) throw badRequest('stops_open', `Dê baixa antes nos pedidos ${open.map((o) => '#' + o.number).join(', ')} (entregue ou não entregue).`);
  await c.query(`UPDATE delivery_runs SET status = 'done', finished_at = now() WHERE id = $1`, [runId]);
  return { number: run.number as number };
}

// Saídas com paradas e dados do pedido para a tela e para a mensagem do motoboy.
export async function listRuns(db: Db, storeId: string, where: string, params: unknown[]) {
  const { address } = await storeOrigin(db, storeId);
  const runs = (await db.query(
    `SELECT r.*, c.name AS courier_name, c.phone AS courier_phone,
            CASE WHEN r.status = 'out' AND c.last_location_run_id = r.id THEN json_build_object('lat', c.last_lat, 'lng', c.last_lng, 'accuracyM', c.last_accuracy_m, 'at', c.last_location_at) END AS courier_location
       FROM delivery_runs r LEFT JOIN couriers c ON c.id = r.courier_id
      WHERE r.store_id = $1 AND ${where} ORDER BY r.created_at DESC LIMIT 100`,
    [storeId, ...params],
  )).rows;
  if (!runs.length) return [];
  const stops = (await db.query(
    `SELECT s.run_id, s.position, s.lat, s.lng, s.arriving_at, s.outcome_by, s.leg_distance_m, s.leg_duration_s, s.outcome, s.outcome_note, s.outcome_at,
            o.id AS order_id, o.number, o.status, o.customer_name, o.customer_phone, o.street, o.street_number, o.complement, o.reference,
            o.neighborhood_name, o.city, o.cep, o.payment_method, o.change_for_cents, o.total_cents, o.delivery_fee_cents, o.created_at AS order_created_at
       FROM delivery_run_stops s JOIN orders o ON o.id = s.order_id WHERE s.run_id = ANY($1::uuid[]) ORDER BY s.position`,
    [runs.map((r) => r.id)],
  )).rows;
  return runs.map((r) => {
    const own = stops.filter((s) => s.run_id === r.id);
    // Previsão de chegada a cada parada: soma dos trechos desde a saída (sem o tempo parado em cada entrega).
    let acc = 0;
    const st = own.map((s) => {
      acc += s.leg_duration_s ?? 0;
      return {
        orderId: s.order_id, number: s.number, status: s.status, position: s.position, customerName: s.customer_name, customerPhone: s.customer_phone,
        street: s.street, streetNumber: s.street_number, complement: s.complement, reference: s.reference, neighborhood: s.neighborhood_name,
        paymentMethod: s.payment_method, changeForCents: s.change_for_cents, totalCents: s.total_cents, deliveryFeeCents: s.delivery_fee_cents,
        legDistanceM: s.leg_distance_m, legDurationS: s.leg_duration_s, etaOffsetS: s.leg_duration_s != null ? acc : null,
        outcome: s.outcome, outcomeNote: s.outcome_note, outcomeAt: s.outcome_at, orderCreatedAt: s.order_created_at,
        address: stopAddress(s, address), lat: s.lat, lng: s.lng, arrivingAt: s.arriving_at, outcomeBy: s.outcome_by,
      };
    });
    const pending = st.filter((s) => !s.outcome && s.status !== 'cancelled');
    return {
      id: r.id, number: r.number, status: r.status, auto: r.auto, courierId: r.courier_id, courierName: r.courier_name, courierPhone: r.courier_phone,
      routeBy: r.route_by, routeError: r.route_error, polyline: r.route_polyline, totalDistanceM: r.total_distance_m, totalDurationS: r.total_duration_s,
      createdAt: r.created_at, departedAt: r.departed_at, finishedAt: r.finished_at, stops: st,
      courierLocation: r.courier_location as { lat: number; lng: number; accuracyM: number | null; at: string } | null,
      // Depois da saída, o link leva só às paradas que faltam.
      mapsUrl: mapsUrl((r.status === 'out' ? pending : st.filter((s) => s.status !== 'cancelled')).map((s) => s.address)),
    };
  });
}

export const ACTIVE_RUNS_WHERE = `r.status IN ${ACTIVE_RUN}`;

// ---------------------------------------------------------------------------------------------------------------------
// Distribuição automática. Pedido de entrega aceito (confirmado, em preparo ou saiu) e fora de saída entra na saída aberta
// (ainda não saiu) mais antiga que tenha vaga até o limite; sem vaga, abre uma saída nova com o motoboy livre que fez menos
// saídas hoje (ou sem motoboy, se todos estiverem na rua). Depois o Google reordena cada saída mexida.
// O limite vale só para o automático: o operador pode colocar mais pedidos à mão (até MAX_STOPS).

type Tx = <T>(fn: (db: PoolClient) => Promise<T>) => Promise<T>;

export async function autoDispatch(tx: Tx, db: Db, storeId: string, force = false) {
  const touched = await tx(async (c) => {
    await c.query('SELECT pg_advisory_xact_lock(727101, hashtext($1))', [storeId]);
    const s = (await c.query('SELECT auto_dispatch, auto_dispatch_max, timezone FROM store_settings WHERE store_id = $1', [storeId])).rows[0];
    if (!s || (!s.auto_dispatch && !force)) return [] as string[];
    const max = Math.min(s.auto_dispatch_max as number, MAX_STOPS);
    const orders = (await c.query(
      `SELECT o.id FROM orders o WHERE o.store_id = $1 AND ${AVAILABLE_SQL} AND o.status IN ('confirmed','preparing','out_for_delivery')
          AND NOT o.auto_dispatch_skip ORDER BY o.created_at FOR UPDATE`,
      [storeId],
    )).rows as { id: string }[];
    if (!orders.length) return [];
    const runs = (await c.query(
      `SELECT r.id, (SELECT count(*) FROM delivery_run_stops s WHERE s.run_id = r.id)::int AS n
         FROM delivery_runs r WHERE r.store_id = $1 AND r.status = 'planned' ORDER BY r.created_at FOR UPDATE`,
      [storeId],
    )).rows as { id: string; n: number }[];
    const touchedIds = new Set<string>();
    for (const o of orders) {
      let run = runs.find((r) => r.n < max);
      if (!run) {
        const courier = (await c.query(
          `SELECT c.id FROM couriers c WHERE c.store_id = $1 AND c.active
              AND NOT EXISTS (SELECT 1 FROM delivery_runs r WHERE r.courier_id = c.id AND r.status IN ('planned','out'))
            ORDER BY (SELECT count(*) FROM delivery_runs r WHERE r.courier_id = c.id
                       AND (r.created_at AT TIME ZONE $2)::date = (now() AT TIME ZONE $2)::date), lower(c.name) LIMIT 1`,
          [storeId, s.timezone],
        )).rows[0];
        const n = (await c.query('SELECT coalesce(max(number),0)+1 AS n FROM delivery_runs WHERE store_id = $1', [storeId])).rows[0].n;
        const id = (await c.query(
          `INSERT INTO delivery_runs (store_id, number, courier_id, auto) VALUES ($1,$2,$3,true) RETURNING id`, [storeId, n, courier?.id ?? null],
        )).rows[0].id;
        run = { id, n: 0 };
        runs.push(run);
      }
      run.n++;
      await c.query(`INSERT INTO delivery_run_stops (run_id, order_id, position) VALUES ($1,$2,$3)`, [run.id, o.id, run.n]);
      await c.query('UPDATE orders SET delivery_run_id = $1 WHERE id = $2', [run.id, o.id]);
      touchedIds.add(run.id);
    }
    return [...touchedIds];
  });
  // Rota de cada saída mexida (fora da transação: o Google pode levar alguns segundos).
  for (const runId of touched) {
    const ids = (await db.query('SELECT order_id FROM delivery_run_stops WHERE run_id = $1 ORDER BY position', [runId])).rows.map((r) => r.order_id);
    try {
      await updateRun(tx, db, storeId, runId, { orderIds: ids, optimize: true }, false);
    } catch {
      /* a saída mudou nesse meio tempo (saiu, foi desfeita): fica como está */
    }
  }
  return touched;
}

// Operador move um pedido de uma saída que ainda não saiu para outra (ou para uma nova). Aqui não há limite de 5.
export async function moveStop(tx: Tx, db: Db, storeId: string, userId: string | null, fromRunId: string, orderId: string, to: { runId?: string; courierId?: string | null }) {
  const res = await tx(async (c) => {
    const from = await lockRun(c, storeId, fromRunId);
    if (from.status !== 'planned') throw badRequest('run_started', 'O motoboy já saiu: não dá para mudar as paradas.');
    const stop = (await c.query('SELECT 1 FROM delivery_run_stops WHERE run_id = $1 AND order_id = $2', [fromRunId, orderId])).rows[0];
    if (!stop) throw notFound('Parada');
    let toId = to.runId;
    if (toId) {
      if (toId === fromRunId) throw badRequest('same_run', 'O pedido já está nessa saída.');
      const dest = await lockRun(c, storeId, toId);
      if (dest.status !== 'planned') throw badRequest('run_started', 'Essa saída já saiu: escolha outra.');
      const n = (await c.query('SELECT count(*)::int AS n FROM delivery_run_stops WHERE run_id = $1', [toId])).rows[0].n;
      if (n >= MAX_STOPS) throw badRequest('too_many_stops', `Uma saída leva no máximo ${MAX_STOPS} pedidos.`);
    } else {
      await checkCourier(c, storeId, to.courierId ?? null);
      await c.query('SELECT 1 FROM store_settings WHERE store_id = $1 FOR UPDATE', [storeId]);
      const n = (await c.query('SELECT coalesce(max(number),0)+1 AS n FROM delivery_runs WHERE store_id = $1', [storeId])).rows[0].n;
      toId = (await c.query(`INSERT INTO delivery_runs (store_id, number, courier_id, created_by) VALUES ($1,$2,$3,$4) RETURNING id`,
        [storeId, n, to.courierId ?? null, userId])).rows[0].id as string;
    }
    await c.query('DELETE FROM delivery_run_stops WHERE run_id = $1 AND order_id = $2', [fromRunId, orderId]);
    const pos = (await c.query('SELECT coalesce(max(position),0)+1 AS p FROM delivery_run_stops WHERE run_id = $1', [toId])).rows[0].p;
    await c.query('INSERT INTO delivery_run_stops (run_id, order_id, position) VALUES ($1,$2,$3)', [toId, orderId, pos]);
    await c.query('UPDATE orders SET delivery_run_id = $1, auto_dispatch_skip = true WHERE id = $2', [toId, orderId]);
    const left = (await c.query('SELECT count(*)::int AS n FROM delivery_run_stops WHERE run_id = $1', [fromRunId])).rows[0].n;
    if (!left) await c.query(`UPDATE delivery_runs SET status = 'cancelled', finished_at = now() WHERE id = $1`, [fromRunId]);
    return { toId: toId!, fromEmpty: !left };
  });
  for (const runId of res.fromEmpty ? [res.toId] : [fromRunId, res.toId]) {
    const ids = (await db.query('SELECT order_id FROM delivery_run_stops WHERE run_id = $1 ORDER BY position', [runId])).rows.map((r) => r.order_id);
    await updateRun(tx, db, storeId, runId, { orderIds: ids, optimize: true }, false).catch(() => undefined);
  }
  return res;
}

// Motoboy leu o QR do cupom (ou digitou o número): o pedido entra na saída dele que ainda não saiu,
// e a rota é recalculada. Pedido na saída planejada de outro motoboy só troca com confirm=true.
export async function claimOrder(tx: Tx, db: Db, storeId: string, courierId: string, ref: { orderId?: string; number?: number }, confirm: boolean) {
  const o = (await db.query(
    `SELECT o.id, o.number, o.status, o.fulfillment, o.delivery_run_id, r.status AS run_status, r.courier_id AS run_courier, c.name AS run_courier_name
       FROM orders o LEFT JOIN delivery_runs r ON r.id = o.delivery_run_id LEFT JOIN couriers c ON c.id = r.courier_id
      WHERE o.store_id = $1 AND ${ref.orderId ? 'o.id = $2' : 'o.number = $2'}
      ORDER BY o.created_at DESC LIMIT 1`,
    [storeId, ref.orderId ?? ref.number],
  )).rows[0];
  if (!o) throw notFound('Pedido');
  if (o.fulfillment !== 'delivery') throw badRequest('not_delivery', `O pedido #${o.number} é para retirar na loja.`);
  if (o.status === 'completed' || o.status === 'cancelled') throw badRequest('order_closed', `O pedido #${o.number} já foi ${o.status === 'completed' ? 'concluído' : 'cancelado'}.`);
  if (o.delivery_run_id && o.run_courier === courierId) return { orderId: o.id as string, number: o.number as number, runId: o.delivery_run_id as string, already: true, from: null };
  if (o.delivery_run_id && o.run_status !== 'planned') throw conflict('order_out', `O pedido #${o.number} já saiu com ${o.run_courier_name ?? 'outra saída'}.`);
  const from = o.delivery_run_id && o.run_courier ? (o.run_courier_name as string) : null;
  if (from && !confirm) throw new AppError(409, 'confirm_swap', `O pedido #${o.number} estava com ${from}. Quer pegar para você?`, { from, number: o.number });
  const mine = (await db.query(
    `SELECT r.id, (SELECT count(*) FROM delivery_run_stops s WHERE s.run_id = r.id)::int AS n
       FROM delivery_runs r WHERE r.store_id = $1 AND r.courier_id = $2 AND r.status = 'planned' ORDER BY r.created_at LIMIT 1`,
    [storeId, courierId],
  )).rows[0] as { id: string; n: number } | undefined;
  if (mine && mine.n >= MAX_STOPS) throw badRequest('too_many_stops', `Sua saída já tem ${MAX_STOPS} pedidos, o máximo. Saia com esses primeiro.`);
  let runId: string;
  if (o.delivery_run_id) {
    runId = (await moveStop(tx, db, storeId, null, o.delivery_run_id, o.id, mine ? { runId: mine.id } : { courierId })).toId;
  } else if (mine) {
    const ids = (await db.query('SELECT order_id FROM delivery_run_stops WHERE run_id = $1 ORDER BY position', [mine.id])).rows.map((r) => r.order_id as string);
    await updateRun(tx, db, storeId, mine.id, { orderIds: [...ids, o.id], optimize: true }, false);
    runId = mine.id;
  } else {
    runId = (await createRun(tx, db, storeId, null, { courierId, orderIds: [o.id], optimize: true })).id;
  }
  // Pedido na mão do motoboy: a distribuição automática não mexe mais nele.
  await db.query('UPDATE orders SET auto_dispatch_skip = true WHERE id = $1', [o.id]);
  return { orderId: o.id as string, number: o.number as number, runId, already: false, from };
}
