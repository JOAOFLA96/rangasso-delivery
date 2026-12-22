import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetDb, seed, makeApp, orderBody, loginAs, pool, type Fixture } from './helpers.js';

let app: Awaited<ReturnType<typeof makeApp>>;
let f: Fixture;

beforeEach(async () => {
  await resetDb();
  f = await seed();
  app ??= await makeApp();
});
afterAll(async () => {
  await app.close();
});

const get = (url: string) => app.inject({ method: 'GET', url });

describe('cardápio fora do horário', () => {
  it('fechado: loja, cardápio, prévia e pedido respondem sem consultar o banco', async () => {
    await pool.query(`UPDATE store_settings SET open_mode = 'force_closed', closed_message = 'Voltamos amanhã'`);
    await pool.query(`INSERT INTO opening_hours (store_id, weekday, opens_at, closes_at) SELECT store_id, 1, '10:30', '14:00' FROM store_settings`);
    const first = (await get('/api/public/store')).json();
    expect(first.open).toBe(false);

    const q = vi.spyOn(pool, 'query');
    const c = vi.spyOn(pool, 'connect');
    try {
      const store = await get('/api/public/store');
      expect(store.statusCode).toBe(200);
      expect(store.json()).toMatchObject({ open: false, closedMessage: 'Voltamos amanhã', name: first.name });
      expect(store.json().hours).toEqual([expect.objectContaining({ day: 'segunda', opensAt: '10:30', closesAt: '14:00' })]);
      const menu = await get('/api/public/menu');
      expect(menu.json()).toEqual({ categories: [], closed: true });
      const quote = await app.inject({ method: 'POST', url: '/api/public/quote', payload: { items: orderBody(f).items } });
      expect(quote.statusCode).toBe(409);
      expect(quote.json().error.code).toBe('store_closed');
      const order = await app.inject({ method: 'POST', url: '/api/public/orders', payload: orderBody(f) });
      expect(order.statusCode).toBe(409);
      expect(order.json().error.message).toBe('Voltamos amanhã');
      expect(q).not.toHaveBeenCalled();
      expect(c).not.toHaveBeenCalled();
    } finally {
      q.mockRestore();
      c.mockRestore();
    }
  });

  it('abrir pelo painel vale na hora: cardápio volta e pedido entra', async () => {
    await pool.query(`UPDATE store_settings SET open_mode = 'force_closed'`);
    expect((await get('/api/public/store')).json().open).toBe(false);
    expect((await get('/api/public/menu')).json().categories).toHaveLength(0);

    const h = await loginAs(app, 'gerente@t.local');
    const s = (await app.inject({ method: 'GET', url: '/api/admin/settings', headers: h })).json().settings;
    const put = await app.inject({
      method: 'PUT', url: '/api/admin/settings/delivery', headers: h,
      payload: { minOrderCents: s.minOrderCents, etaMinMinutes: s.etaMinMinutes, etaMaxMinutes: s.etaMaxMinutes, openMode: 'force_open' },
    });
    expect(put.statusCode).toBe(200);

    expect((await get('/api/public/store')).json().open).toBe(true);
    expect((await get('/api/public/menu')).json().categories.length).toBeGreaterThan(0);
    const order = await app.inject({ method: 'POST', url: '/api/public/orders', payload: orderBody(f) });
    expect(order.statusCode).toBe(201);
  });

  it('mudar o horário pelo painel apaga a cópia guardada', async () => {
    await pool.query(`UPDATE store_settings SET open_mode = 'auto'`);
    // Sem horário cadastrado: fechado.
    expect((await get('/api/public/store')).json().open).toBe(false);
    const h = await loginAs(app, 'gerente@t.local');
    const shifts = [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, opensAt: '00:00', closesAt: '23:59' }));
    expect((await app.inject({ method: 'PUT', url: '/api/admin/settings/hours', headers: h, payload: { shifts } })).statusCode).toBe(200);
    const store = (await get('/api/public/store')).json();
    expect(store.hours).toHaveLength(7);
    // 23:59 em diante ainda conta como fechado; no resto do dia, aberto.
    const now = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date());
    if (now !== '23:59') expect(store.open).toBe(true);
  });

  it('acompanhar pedido continua funcionando depois que a loja fecha', async () => {
    const created = (await app.inject({ method: 'POST', url: '/api/public/orders', payload: orderBody(f) })).json();
    await pool.query(`UPDATE store_settings SET open_mode = 'force_closed'`);
    expect((await get('/api/public/store')).json().open).toBe(false);
    const status = await get(`/api/public/orders/${created.token}`);
    expect(status.statusCode).toBe(200);
  });
});
