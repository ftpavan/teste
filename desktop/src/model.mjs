// Estado puro do aplicativo (sem DOM). Formato compatível com a versão desktop (version 1).
export const MAX_ACCOUNTS = 4;

export const modes = {
  performance: 'Desempenho: todas as telas iniciadas ficam carregadas e ativas em segundo plano. Usa mais memória.',
  balanced: 'Equilibrado: telas ocultas ficam congeladas (sem renderizar). Acima do limite de memória, as menos usadas são descarregadas.',
  eco: 'Economia: só as telas visíveis ficam carregadas. Telas ocultas são descarregadas após alguns segundos e recarregam ao voltar.'
};

export function initialConfig() {
  return { version: 1, profiles: [], categories: [], selected: null, mode: 'balanced', layout: 'grid', focused: 0, restore: true, visualsHidden: false, residentCap: 0, view: 'profile', inactiveFps: 30, inactiveQuality: 75, adBlock: true, watch: true, freezeMinutes: 10, autoReload: false, keepTwitch: true, ramLimitGb: 8 };
}

export function normalizeConfig(raw) {
  const base = initialConfig();
  if (!raw || typeof raw !== 'object') return base;
  const c = { ...base, ...raw };
  c.categories = Array.isArray(c.categories) ? c.categories.filter(x => x && x.id && x.name).map(x => ({ id: String(x.id), name: String(x.name) })) : [];
  const catIds = new Set(c.categories.map(x => x.id));
  c.profiles = Array.isArray(c.profiles) ? c.profiles.filter(p => p && p.id && validUrl(p.url)).map(p => ({
    id: String(p.id), name: String(p.name || 'Jogo'), url: String(p.url),
    category: catIds.has(p.category) ? p.category : null,
    running: !!p.running,
    accounts: (Array.isArray(p.accounts) && p.accounts.length ? p.accounts : [{ id: uid(), name: 'Conta principal' }])
      .slice(0, MAX_ACCOUNTS).map(a => ({ id: String(a.id || uid()), name: String(a.name || 'Conta') }))
  })) : [];
  if (!modes[c.mode]) c.mode = 'balanced';
  if (!['grid', 'single'].includes(c.layout)) c.layout = 'grid';
  if (!['profile', 'overview'].includes(c.view)) c.view = 'profile';
  if (!c.profiles.some(p => p.id === c.selected)) c.selected = c.profiles[0]?.id || null;
  c.focused = Number.isInteger(c.focused) && c.focused >= 0 ? c.focused : 0;
  c.inactiveFps = [0, 5, 15, 30, 60].includes(c.inactiveFps) ? c.inactiveFps : 30;
  c.inactiveQuality = [100, 75, 50].includes(c.inactiveQuality) ? c.inactiveQuality : 75;
  c.adBlock = c.adBlock !== false;
  c.watch = c.watch !== false;
  c.freezeMinutes = [0, 5, 10, 20, 30].includes(c.freezeMinutes) ? c.freezeMinutes : 10;
  c.autoReload = c.autoReload === true;
  c.keepTwitch = c.keepTwitch !== false;
  c.ramLimitGb = [0, 4, 6, 8, 10, 12, 16].includes(c.ramLimitGb) ? c.ramLimitGb : 8;
  c.residentCap = Number.isInteger(c.residentCap) && c.residentCap >= 0 ? Math.min(c.residentCap, 32) : 0;
  return c;
}

export const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));

export function moveProfile(config, profileId, categoryId) {
  if (categoryId !== null && !config.categories.some(c => c.id === categoryId)) return false;
  const profile = config.profiles.find(p => p.id === profileId);
  if (!profile) return false;
  profile.category = categoryId;
  return true;
}

export function removeCategory(config, categoryId) {
  config.categories = config.categories.filter(c => c.id !== categoryId);
  config.profiles.forEach(p => { if (p.category === categoryId) p.category = null; });
}

export function validUrl(raw) {
  try { const u = new URL(raw); return ['https:', 'http:'].includes(u.protocol) && !!u.hostname && !u.username && !u.password; } catch { return false; }
}

export const frameKey = (profile, account) => `${profile.id}:${account.id}`;

// Telas que devem estar visíveis agora.
export function visibleAccounts(profile, config) {
  if (!profile?.running || config.visualsHidden) return [];
  return config.layout === 'grid' ? profile.accounts : [profile.accounts[config.focused] || profile.accounts[0]];
}

// Todas as telas de todos os perfis iniciados (visão geral).
export function overviewTiles(config) {
  return config.profiles.filter(p => p.running).flatMap(p => p.accounts.map((a, i) => ({ profile: p, account: a, index: i })));
}

// Telas que podem permanecer residentes (perfis iniciados).
export function residentKeys(config) {
  return config.profiles.filter(p => p.running).flatMap(p => p.accounts.map(a => frameKey(p, a)));
}

// Limite padrão de telas residentes no modo Equilibrado, conforme a memória do aparelho.
export function defaultCap(deviceMemoryGb) {
  const gb = Number(deviceMemoryGb) || 4;
  return gb <= 2 ? 2 : gb <= 4 ? 4 : 8;
}

export function escapeHtml(value) { return String(value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
