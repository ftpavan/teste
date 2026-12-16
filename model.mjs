// Estado puro do aplicativo (sem DOM). Formato compatível com a versão desktop (version 1).
export const MAX_ACCOUNTS = 8;
export const MAX_TABS = 24; // abas extras por espaço
// Cores dos containers (uma por conta, na ordem), como os containers do Firefox/Zen.
export const CONTAINER_COLORS = ['#6bb7f5', '#f5a66b', '#c88bff', '#6bf5a3', '#f56b8f', '#f5e46b', '#6bf5ec', '#b0b8c4'];

export const modes = {
  performance: 'Desempenho: todas as abas dos espaços iniciados ficam carregadas e rodando em segundo plano, sem congelar, em resolução cheia. Usa mais memória.',
  balanced: 'Equilibrado: telas ocultas ficam congeladas (sem renderizar). Acima do limite de memória, as menos usadas são descarregadas.',
  fluid: 'Fluido: como um navegador comum. As últimas abas usadas continuam vivas (troca instantânea), sempre em resolução cheia; as antigas ficam congeladas. Usa um pouco mais de memória que o Equilibrado.',
  eco: 'Economia: só as telas visíveis ficam carregadas. Telas ocultas são descarregadas após alguns segundos e recarregam ao voltar.'
};

export function initialConfig() {
  return { version: 1, profiles: [], categories: [], selected: null, mode: 'fluid', fluidOffered: true, layout: 'grid', focused: 0, restore: true, visualsHidden: false, residentCap: 0, view: 'profile', inactiveFps: 30, inactiveQuality: 75, adBlock: true, watch: true, freezeMinutes: 10, autoReload: false, keepTwitch: true, ramLimitGb: 8, compact: false, panel: 'tabs' };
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
      .slice(0, MAX_ACCOUNTS).map(a => ({ id: String(a.id || uid()), name: String(a.name || 'Conta') })),
    tabs: Array.isArray(p.tabs) ? p.tabs.filter(t => t && t.id).slice(0, MAX_TABS).map(t => ({ id: String(t.id), account: String(t.account || ''), url: validUrl(t.url) ? String(t.url) : '', title: String(t.title || '') })) : []
  })) : [];
  // Aba extra sempre num container (conta) que existe.
  for (const p of c.profiles) for (const t of p.tabs) if (!p.accounts.some(a => a.id === t.account)) t.account = p.accounts[0].id;
  c.compact = c.compact === true;
  c.panel = c.panel === 'spaces' ? 'spaces' : 'tabs';
  if (!modes[c.mode]) c.mode = 'fluid';
  // 0.9.0: o modo Fluido passa a ser o padrão (uma vez; depois vale a escolha da pessoa).
  if (!raw.fluidOffered) { c.mode = 'fluid'; c.fluidOffered = true; }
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
// Aba extra: mesma conta (container) da chave, mais o id da aba depois do "~".
export const tabKey = (profile, tab) => `${profile.id}:${tab.account}~${tab.id}`;
export const containerColor = (profile, accountId) => CONTAINER_COLORS[Math.max(0, profile.accounts.findIndex(a => a.id === accountId)) % CONTAINER_COLORS.length];

/**
 * Abas de um espaço (perfil): primeiro a tela principal de cada conta (o jogo), depois as
 * abas extras. Cada uma: { key, kind: 'main'|'extra', account, url, tab?, index }.
 */
export function tabsOf(profile) {
  if (!profile) return [];
  const main = profile.accounts.map(a => ({ key: frameKey(profile, a), kind: 'main', account: a, url: profile.url }));
  const extra = (profile.tabs || []).map(t => ({ key: tabKey(profile, t), kind: 'extra', account: profile.accounts.find(a => a.id === t.account) || profile.accounts[0], url: t.url, tab: t }));
  return [...main, ...extra].map((t, index) => ({ ...t, index }));
}

// Abas que devem estar visíveis agora (mosaico = todas; individual = a selecionada).
export function visibleTabs(profile, config) {
  if (!profile?.running || config.visualsHidden) return [];
  const tabs = tabsOf(profile).filter(t => t.url);
  if (config.layout === 'grid') return tabs;
  const t = tabsOf(profile)[config.focused] || tabsOf(profile)[0];
  return t?.url ? [t] : [];
}

// Todas as abas de todos os perfis iniciados (visão geral).
export function overviewTiles(config) {
  return config.profiles.filter(p => p.running).flatMap(p => tabsOf(p).filter(t => t.url).map(t => ({ profile: p, account: t.account, index: t.index, tab: t })));
}

// Abas que podem permanecer residentes (perfis iniciados): key -> url.
export function residentMap(config) {
  const m = new Map();
  for (const p of config.profiles) if (p.running) for (const t of tabsOf(p)) if (t.url) m.set(t.key, t.url);
  return m;
}

// Texto da barra de endereço -> URL (endereço ou busca).
export function toUrl(text) {
  const s = String(text || '').trim();
  if (!s) return '';
  if (/^https?:\/\//i.test(s)) return validUrl(s) ? s : '';
  if (!/\s/.test(s) && (/^[^/]+\.[a-z]{2,}(?::\d+)?(\/.*)?$/i.test(s) || /^localhost(:\d+)?(\/.*)?$/i.test(s))) {
    const u = (/^localhost/i.test(s) ? 'http://' : 'https://') + s; return validUrl(u) ? u : '';
  }
  return 'https://www.google.com/search?q=' + encodeURIComponent(s);
}

// Limite padrão de telas residentes no modo Equilibrado, conforme a memória do aparelho.
export function defaultCap(deviceMemoryGb) {
  const gb = Number(deviceMemoryGb) || 4;
  return gb <= 2 ? 2 : gb <= 4 ? 4 : 8;
}

export function escapeHtml(value) { return String(value).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
