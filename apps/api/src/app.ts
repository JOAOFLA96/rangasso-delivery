import { invalidateStoreSnapshot } from './services/publicSnapshot.js';
import Fastify, { type FastifyError } from 'fastify';
import cookie from '@fastify/cookie';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import multipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { config, isProd } from './config.js';
import { pool } from './db/pool.js';
import { AppError } from './lib/errors.js';
import { loadImage } from './lib/uploads.js';
import { probeProviders } from './services/geocode.js';
import { probeRouting } from './services/routing.js';
import { probeGoogle } from './services/google.js';
import { registerAdminGuard } from './auth.js';
import { publicRoutes } from './routes/public.js';
import { authRoutes } from './routes/auth.js';
import { agentRoutes } from './routes/agent.js';
import { adminOrderRoutes } from './routes/admin/orders.js';
import { adminMenuRoutes } from './routes/admin/menu.js';
import { adminSettingsRoutes } from './routes/admin/settings.js';
import { adminPrinterRoutes } from './routes/admin/printer.js';
import { adminUserRoutes } from './routes/admin/users.js';
import { adminLabelRoutes } from './routes/admin/labels.js';
import { adminDeliveryRoutes } from './routes/admin/deliveries.js';
import { adminCouponRoutes } from './routes/admin/coupons.js';
import { adminMapRoutes } from './routes/admin/map.js';
import { courierRoutes } from './routes/courier.js';

export async function buildApp(opts: { logger?: boolean } = {}) {
  const app = Fastify({
    logger: opts.logger === false ? false : {
      level: config.LOG_LEVEL,
      // Não registrar cookies, tokens nem corpo das requisições (dados pessoais).
      redact: ['req.headers.cookie', 'req.headers.authorization'],
    },
    trustProxy: config.TRUST_PROXY === 'true',
    bodyLimit: 256 * 1024,
  });

  await app.register(helmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        // Mapa da tela de Entregas: Google Maps (Maps JavaScript API) e o OpenStreetMap de reserva.
        imgSrc: ["'self'", 'data:', 'blob:', 'https://tile.openstreetmap.org', 'https://*.googleapis.com', 'https://*.gstatic.com', 'https://*.google.com'],
        styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
        fontSrc: ["'self'", 'data:', 'https://fonts.gstatic.com'],
        scriptSrc: ["'self'", 'https://maps.googleapis.com'],
        connectSrc: ["'self'", 'https://viacep.com.br', 'https://maps.googleapis.com'],
        workerSrc: ["'self'", 'blob:'],
        frameAncestors: ["'none'"],
        upgradeInsecureRequests: isProd ? [] : null,
      },
    },
    hsts: isProd ? { maxAge: 31536000 } : false,
    // O OpenStreetMap bloqueia (403) pedidos de mapa sem Referer; manda só a origem do site para fora, nunca o caminho.
    referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
  });
  await app.register(cookie);
  await app.register(rateLimit, { max: config.GLOBAL_RATE_LIMIT, timeWindow: '1 minute' });
  await app.register(multipart);

  app.setErrorHandler((err: FastifyError | AppError, req, reply) => {
    // O erro pode surgir depois que outro tipo (ex.: imagem) já foi definido na resposta.
    reply.type('application/json; charset=utf-8');
    if (err instanceof AppError) {
      return reply.code(err.statusCode).send({ error: { code: err.code, message: err.message, details: err.details } });
    }
    if ((err as FastifyError).statusCode === 429) {
      return reply.code(429).send({ error: { code: 'rate_limited', message: 'Muitas requisições. Aguarde um pouco e tente novamente.' } });
    }
    if ((err as FastifyError).statusCode && (err as FastifyError).statusCode! < 500) {
      return reply.code((err as FastifyError).statusCode!).send({ error: { code: 'bad_request', message: 'Requisição inválida.' } });
    }
    req.log.error(err);
    return reply.code(500).send({ error: { code: 'internal', message: 'Erro interno. Tente novamente.' } });
  });

  // Sinal de vida sem consultar o banco: usado pelo health check do Render e pelo "acordador" externo.
  // Assim o site fica acordado sem manter o banco (Neon grátis, horas de uso limitadas) ligado o tempo todo.
  app.get('/api/ping', { config: { rateLimit: false } }, async () => ({ ok: true }));

  app.get('/api/health', async () => {
    await pool.query('SELECT 1');
    return { ok: true };
  });

  // Situação dos serviços de mapas da taxa por km (sem dados de clientes): só contagens das buscas das últimas 24 h.
  app.get('/api/health/maps', { config: { rateLimit: { max: 6, timeWindow: '1 minute' } } }, async () => {
    const [providers, routing, google] = await Promise.all([probeProviders(), probeRouting(), probeGoogle()]);
    const r = await pool.query(`SELECT count(*) FILTER (WHERE lat IS NOT NULL)::int AS found, count(*) FILTER (WHERE lat IS NULL)::int AS not_found
                                  FROM geocode_cache WHERE created_at > now() - interval '24 hours'`);
    return { google, providers, routing, last24h: r.rows[0] };
  });

  await app.register(publicRoutes, { prefix: '/api/public' });
  await app.register(authRoutes, { prefix: '/api/auth' });
  await app.register(agentRoutes, { prefix: '/api/agent' });
  await app.register(courierRoutes, { prefix: '/api/courier' });
  await app.register(
    async (admin) => {
      registerAdminGuard(admin);
      // Qualquer alteração feita pelo painel (horário, abrir/fechar, dados da loja...) vale na hora no cardápio.
      admin.addHook('onSend', async (req, reply, payload) => {
        if (req.method !== 'GET' && req.method !== 'HEAD' && reply.statusCode < 400) invalidateStoreSnapshot();
        return payload;
      });
      await admin.register(adminOrderRoutes);
      await admin.register(adminMenuRoutes);
      await admin.register(adminSettingsRoutes);
      await admin.register(adminPrinterRoutes);
      await admin.register(adminUserRoutes);
      await admin.register(adminLabelRoutes);
      await admin.register(adminDeliveryRoutes);
      await admin.register(adminCouponRoutes);
      await admin.register(adminMapRoutes);
    },
    { prefix: '/api/admin' },
  );

  // Imagens enviadas (cardápio, logo, fotos das avaliações). O nome é aleatório e nunca muda: cache longo.
  app.get<{ Params: { '*': string } }>('/uploads/*', async (req, reply) => {
    const img = await loadImage(req.params['*']);
    if (!img) return reply.code(404).send({ error: { code: 'not_found', message: 'Imagem não encontrada.' } });
    return reply.header('content-type', img.contentType).header('cache-control', 'public, max-age=2592000, immutable').header('x-content-type-options', 'nosniff').send(img.content);
  });

  // Frontend compilado (cardápio + painel). Rotas do SPA caem no index.html.
  const webDist = path.resolve(config.WEB_DIST_DIR);
  if (existsSync(webDist)) {
    await app.register(fastifyStatic, { root: webDist, prefix: '/', wildcard: false, index: false });
    app.get('/', (_req, reply) => reply.redirect('/cardapio'));
    const spa = (_req: any, reply: any) => reply.header('cache-control', 'no-cache').sendFile('index.html', webDist);
    app.get('/cardapio', spa);
    app.get('/cardapio/*', spa);
    app.get('/motoboy/*', spa);
    app.get('/admin', spa);
    app.get('/admin/*', spa);
  }

  app.setNotFoundHandler((req, reply) => {
    reply.code(404).send({ error: { code: 'not_found', message: 'Não encontrado.' } });
  });

  return app;
}
