// Estado do agente de impressão guardado em memória, para o banco poder "dormir".
//
// O agente fica ligado 24 h e pergunta por trabalhos a cada ~25 s. Se cada pergunta consultasse o banco,
// o Postgres grátis (Neon, dorme após 5 min sem consulta) ficaria acordado o tempo todo e estouraria as
// horas do mês (foi o que pausou o banco em 12/2026). Com este estado, um agente sem trabalho não toca no banco:
//   - a credencial do agente é conferida uma vez e lembrada (revogar limpa a lembrança);
//   - "visto por último" e o estado da impressora ficam em memória e só vão ao banco quando mudam;
//   - a fila só é consultada quando algo pode ter mudado (trabalho criado, retentativa vencendo, lease vencendo).
// O sistema roda em uma instância só (ver lib/events.ts). Ao reiniciar, a memória começa vazia e o
// primeiro pedido de cada agente consulta o banco normalmente.

export interface CachedDevice { id: string; storeId: string; name: string }

const devicesByHash = new Map<string, CachedDevice>();
const presence = new Map<string, { lastSeenAt: Date; ip: string }>();
const lastStateKey = new Map<string, string>();
const printerConfig = new Map<string, Record<string, unknown>>();

// Fila: até quando o banco precisa ser consultado de novo por loja.
// Ausente = consultar já. Infinity = nada pendente até alguém criar ou mudar um trabalho.
const queueNextCheck = new Map<string, number>();
const queueDirtyUntil = new Map<string, number>();
// Um trabalho criado dentro de uma transação ainda não está visível no instante em que é marcado;
// por isso a loja fica "suja" por alguns segundos e a fila é consultada a cada pergunta nesse intervalo.
const DIRTY_WINDOW_MS = 30_000;

export function cachedDevice(tokenHash: string) {
  return devicesByHash.get(tokenHash);
}
export function rememberDevice(tokenHash: string, d: CachedDevice) {
  devicesByHash.set(tokenHash, d);
}
export function forgetDevice(deviceId: string) {
  for (const [h, d] of devicesByHash) if (d.id === deviceId) devicesByHash.delete(h);
  presence.delete(deviceId);
  lastStateKey.delete(deviceId);
}

export function touchPresence(deviceId: string, ip: string) {
  presence.set(deviceId, { lastSeenAt: new Date(), ip });
}
export function getPresence(deviceId: string) {
  return presence.get(deviceId);
}

// Devolve true quando o estado mudou desde o último heartbeat gravado (então vale gravar no banco).
export function printerStateChanged(deviceId: string, key: string) {
  if (lastStateKey.get(deviceId) === key) return false;
  lastStateKey.set(deviceId, key);
  return true;
}
export function forgetPrinterState(deviceId: string) {
  lastStateKey.delete(deviceId);
}

export function cachedPrinterConfig(storeId: string) {
  return printerConfig.get(storeId);
}
export function rememberPrinterConfig(storeId: string, cfg: Record<string, unknown>) {
  printerConfig.set(storeId, cfg);
}
export function invalidatePrinterConfig(storeId: string) {
  printerConfig.delete(storeId);
}

export function markQueueDirty(storeId: string) {
  queueNextCheck.delete(storeId);
  queueDirtyUntil.set(storeId, Date.now() + DIRTY_WINDOW_MS);
}
export function queueNeedsCheck(storeId: string, now = Date.now()) {
  if ((queueDirtyUntil.get(storeId) ?? 0) > now) return true;
  const next = queueNextCheck.get(storeId);
  return next === undefined || now >= next;
}
// Próxima consulta obrigatória da fila (ms desde a época), ou Infinity se não há nada agendado.
export function setQueueNextCheck(storeId: string, at: number) {
  queueNextCheck.set(storeId, at);
}
export function msUntilQueueCheck(storeId: string, now = Date.now()) {
  const next = queueNextCheck.get(storeId);
  return next === undefined ? 0 : Math.max(0, next - now);
}

export function resetAgentState() {
  devicesByHash.clear();
  presence.clear();
  lastStateKey.clear();
  printerConfig.clear();
  queueNextCheck.clear();
  queueDirtyUntil.clear();
}
