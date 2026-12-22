import { useEffect, useRef, useState } from 'react';

// Modo econômico do painel: o banco grátis (Neon) só "dorme" depois de 5 min sem consulta, e cada atualização
// automática o acorda. Com a tela escondida ou sem ninguém mexer há 15 min, as atualizações automáticas param.
// Pedido novo continua chegando pelo tempo real (SSE, que não consulta o banco) e acorda o painel na hora.
const IDLE_MS = 15 * 60_000;
let lastActivity = Date.now();
const wakeListeners = new Set<() => void>();
function wasQuiet() { return document.visibilityState === 'hidden' || Date.now() - lastActivity > IDLE_MS; }
export function isQuiet() { return wasQuiet(); }
export function markActivity() {
  const quiet = wasQuiet();
  lastActivity = Date.now();
  if (quiet && document.visibilityState === 'visible') for (const fn of [...wakeListeners]) fn();
}
if (typeof window !== 'undefined') {
  let lastMove = 0;
  for (const e of ['pointerdown', 'keydown', 'wheel', 'touchstart'] as const) window.addEventListener(e, markActivity, { passive: true });
  window.addEventListener('mousemove', () => { if (Date.now() - lastMove > 5000) { lastMove = Date.now(); markActivity(); } }, { passive: true });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') { lastActivity = Date.now(); for (const fn of [...wakeListeners]) fn(); }
  });
}

// Atualização automática a cada `ms`, pausada no modo econômico; ao voltar (mexeu no painel ou chegou
// pedido), atualiza na hora se alguma atualização foi pulada.
export function useAutoRefresh(fn: () => unknown, ms: number) {
  const ref = useRef(fn);
  ref.current = fn;
  useEffect(() => {
    let skipped = false;
    const t = setInterval(() => {
      if (wasQuiet()) { skipped = true; return; }
      ref.current();
    }, ms);
    const wake = () => { if (skipped) { skipped = false; ref.current(); } };
    wakeListeners.add(wake);
    return () => { clearInterval(t); wakeListeners.delete(wake); };
  }, [ms]);
}

export type LiveState = 'connecting' | 'live' | 'reconnecting';

// Conexão SSE do painel. O navegador reconecta sozinho; a cada (re)conexão chamamos onSync para recarregar
// tudo e não perder eventos que ocorreram enquanto a conexão estava fora.
export function useLiveEvents(onEvent: (type: string, data: any) => void, onSync: () => void) {
  const [state, setState] = useState<LiveState>('connecting');
  const ev = useRef(onEvent);
  const sync = useRef(onSync);
  ev.current = onEvent;
  sync.current = onSync;

  useEffect(() => {
    let es: EventSource | null = null;
    let retry: ReturnType<typeof setTimeout> | null = null;
    let closed = false;
    let pendingSync = false;
    const onWake = () => { if (pendingSync) { pendingSync = false; sync.current(); } };
    wakeListeners.add(onWake);
    const types = ['order.created', 'order.updated', 'print.updated', 'print.queued', 'agent.updated', 'run.updated'];

    function connect() {
      es = new EventSource('/api/admin/events');
      es.addEventListener('hello', () => {
        setState('live');
        // Reconexão no modo econômico: recarrega quando alguém voltar a usar o painel.
        if (wasQuiet()) pendingSync = true;
        else sync.current();
      });
      for (const t of types) es.addEventListener(t, (m) => {
        // Pedido ou entrega é movimento de verdade: tira o painel do modo econômico.
        if (t.startsWith('order.') || t === 'run.updated') markActivity();
        ev.current(t, JSON.parse((m as MessageEvent).data));
      });
      es.onerror = () => {
        setState('reconnecting');
        if (es?.readyState === EventSource.CLOSED && !closed) {
          // Fechado de vez (ex.: servidor reiniciou com erro): tenta de novo manualmente.
          es.close();
          retry = setTimeout(connect, 5000);
        }
      };
    }
    connect();
    const onOnline = () => {
      if (es?.readyState !== EventSource.OPEN) {
        es?.close();
        connect();
      }
    };
    window.addEventListener('online', onOnline);
    return () => {
      closed = true;
      wakeListeners.delete(onWake);
      es?.close();
      if (retry) clearTimeout(retry);
      window.removeEventListener('online', onOnline);
    };
  }, []);
  return state;
}

// Alerta sonoro de pedido novo (precisa de um toque do usuário antes, por regra dos navegadores).
let ctx: AudioContext | null = null;
export function enableSound() {
  ctx ??= new AudioContext();
  return ctx.resume();
}
export function beep() {
  if (!ctx || ctx.state !== 'running') return;
  const now = ctx.currentTime;
  for (const [i, f] of [880, 1320, 880].entries()) {
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    o.frequency.value = f;
    g.gain.setValueAtTime(0.0001, now + i * 0.22);
    g.gain.exponentialRampToValueAtTime(0.3, now + i * 0.22 + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, now + i * 0.22 + 0.2);
    o.connect(g).connect(ctx.destination);
    o.start(now + i * 0.22);
    o.stop(now + i * 0.22 + 0.21);
  }
}
