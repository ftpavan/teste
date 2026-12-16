import { initialConfig, normalizeConfig, validUrl, visibleTabs, tabsOf, residentMap, containerColor, toUrl, overviewTiles, defaultCap, escapeHtml as esc, modes, moveProfile, removeCategory, uid, MAX_ACCOUNTS, MAX_TABS } from './model.mjs';
import { createFramePool } from './frames.mjs';
import { createNativePool } from './native-pool.mjs';

const tauri = window.__TAURI__;
const native = !!tauri;
if (native) document.documentElement.classList.add('native');

const $ = s => document.querySelector(s);
const STORE = 'bgs-web';
const deviceCap = defaultCap(navigator.deviceMemory);

let config = load(), editing = null, draftAccounts = [], editingCategory = null, lastScreensKey = '';

// ---------- Persistência (localStorage, gravação adiada para o navegador ocioso) ----------
function load() {
  let raw = null;
  try { raw = JSON.parse(localStorage.getItem(STORE) || localStorage.getItem('bgs-preview') || 'null'); } catch {}
  const c = normalizeConfig(raw || initialConfig());
  if (!c.restore) c.profiles.forEach(p => p.running = false);
  return c;
}
let saveHandle = 0;
const idle = window.requestIdleCallback || (fn => setTimeout(fn, 200));
function persist() {
  if (native) { clearTimeout(saveHandle); saveHandle = setTimeout(() => { saveHandle = 0; tauri.core.invoke('save_config', { config }).catch(e => toast(`Não foi possível salvar os perfis: ${e}`, true)); }, 400); return; }
  if (saveHandle) return;
  saveHandle = idle(() => { saveHandle = 0; try { localStorage.setItem(STORE, JSON.stringify(config)); } catch (e) { toast('Não foi possível salvar: armazenamento cheio ou bloqueado.', true); } }, { timeout: 1000 });
}
// Grava imediatamente ao sair só se houver alteração pendente (não sobrescreve outra aba).
addEventListener('pagehide', () => { if (!saveHandle || native) return; (window.cancelIdleCallback || clearTimeout)(saveHandle); saveHandle = 0; try { localStorage.setItem(STORE, JSON.stringify(config)); } catch {} });

// ---------- Pool de telas ----------
const statusText = { queued: 'Na fila para carregar…', loading: 'Carregando…', live: 'Ativa', background: 'Ativa em segundo plano', parked: 'Congelada (sem renderizar)', unloaded: 'Descarregada (abre ao mostrar)', stopped: 'Parada' };
let badgeRaf = 0, usageText = '', applyOptions = () => {};
const onStatus = () => { if (!badgeRaf) badgeRaf = requestAnimationFrame(() => { badgeRaf = 0; updateBadges(); }); };
const pool = native
  ? createNativePool({ invoke: tauri.core.invoke, listen: tauri.event.listen, clipTo: $('#screens'), onStatus, onError: e => toast(String(e), true) })
  : createFramePool({ layer: $('#frame-layer'), clipTo: $('#screens'), onStatus });
const capValue = () => config.residentCap || deviceCap;

// Na visão geral, só os cartões que estão na área visível (rolagem) recebem iframe.
const inView = new Set();
const io = new IntersectionObserver(entries => {
  let changed = false;
  for (const en of entries) {
    const k = en.target.dataset.key;
    if (en.isIntersecting ? !inView.has(k) : inView.has(k)) { changed = true; en.isIntersecting ? inView.add(k) : inView.delete(k); }
    en.target.classList.toggle('webview-host', en.isIntersecting && en.target.dataset.live === '1');
  }
  if (changed) scheduleSync();
}, { root: $('#screens'), rootMargin: '120px 0px' });
let syncQueued = false;
function scheduleSync() { if (syncQueued) return; syncQueued = true; requestAnimationFrame(() => { syncQueued = false; syncFrames(); }); }

function syncFrames() {
  const visible = [...document.querySelectorAll('.screen-content[data-key]')]
    .filter(el => el.classList.contains('webview-host'))
    .map(el => ({ key: el.dataset.key, url: el.dataset.url, host: el }));
  const resident = residentMap(config);
  pool.sync({ visible, resident, mode: config.mode, cap: capValue() });
  updateBadges();
  markActive();
}

// Tela ativa: recebe som e FPS cheio; as outras ficam mudas e com FPS limitado (desktop).
function markActive() {
  if (!native) return;
  const visible = [...document.querySelectorAll('.screen-content.webview-host')].map(el => el.dataset.key);
  const act = visible.includes(pool.active) ? pool.active : visible[0];
  for (const el of document.querySelectorAll('.screen')) el.classList.toggle('active-screen', visible.length > 1 && el.querySelector('.screen-content')?.dataset.key === act);
}

// Avisos do vigia (tela parada / pedindo login), por chave de tela.
let health = new Map();
const healthText = h => h.login ? 'Pedindo login' : h.frozenMin ? `Parada há ${h.frozenMin} min` : '';
function applyHealth() {
  for (const el of document.querySelectorAll('.screen')) {
    const key = el.querySelector('.screen-content')?.dataset.key;
    const text = key && health.has(key) ? healthText(health.get(key)) : '';
    el.classList.toggle('has-alert', !!text);
    let b = el.querySelector('.screen-header .health');
    if (!text) { b?.remove(); continue; }
    if (!b) { b = document.createElement('b'); b.className = 'health'; el.querySelector('.screen-header > div')?.append(b); }
    b.textContent = '⚠ ' + text;
  }
}

function updateBadges() {
  for (const el of document.querySelectorAll('[data-status]')) {
    const st = pool.state(el.dataset.status);
    el.textContent = statusText[st] || '';
    el.closest('.screen-content')?.classList.toggle('is-loading', st === 'queued' || st === 'loading');
  }
  for (const el of document.querySelectorAll('[data-usage]')) {
    const prof = config.profiles.find(x => x.id === el.dataset.usage);
    if (!prof) continue;
    if (!prof.running) { el.textContent = 'Parado'; continue; }
    const keys = tabsOf(prof).filter(t => t.url).map(t => t.key);
    const loaded = keys.filter(k => pool.has(k)).length;
    const active = keys.filter(k => ['live', 'background', 'loading'].includes(pool.state(k))).length;
    const alerts = keys.filter(k => health.has(k)).length;
    el.closest('.profile')?.classList.toggle('has-alert', alerts > 0);
    el.textContent = alerts ? `⚠ ${alerts} com alerta · ${active} ativa${active === 1 ? '' : 's'}` : `${active} ativa${active === 1 ? '' : 's'} · ${loaded}/${keys.length} na memória`;
  }
  const running = config.profiles.filter(p => p.running);
  const total = running.reduce((n, p) => n + tabsOf(p).filter(t => t.url).length, 0);
  $('#overview-count').textContent = running.length ? `${running.length} ${running.length === 1 ? 'perfil' : 'perfis'} · ${total} tela${total === 1 ? '' : 's'}` : 'Nenhum perfil iniciado';
  if (native) { pushMonitorMeta(); applyHealth(); }
  if (native) $('#ext-status').textContent = 'Ctrl+T nova aba · Ctrl+L endereço · Ctrl+Alt+C compacto';
  updateDots();
  const n = pool.count();
  $('#resident-count').textContent = native && usageText ? `${n} tela${n === 1 ? '' : 's'} · ${usageText}` : `${n} tela${n === 1 ? '' : 's'} na memória`;
  if (!native) $('#ext-status').textContent = hasExt() ? 'Extensão ativa: sites bloqueados liberados' : 'Extensão não instalada';
  $('#ext-status').classList.toggle('on', hasExt());
}

// ---------- UI ----------
function toast(message, error = false) {
  const t = $('#toast'); t.textContent = message; t.classList.remove('hidden'); t.classList.toggle('error', error);
  clearTimeout(toast.timer); toast.timer = setTimeout(() => t.classList.add('hidden'), 6500);
}
// Envia nomes e estado das telas para o monitoramento web (só quando algo muda).
let lastMeta = '';
function pushMonitorMeta() {
  const meta = config.profiles.filter(p => p.running).flatMap(p => tabsOf(p).filter(t => t.url).map(t => {
    const key = t.key;
    return { key, profile: p.name, account: t.kind === 'main' ? t.account.name : `${t.account.name} · ${titleOf(t)}`, state: pool.state(key), active: key === pool.active };
  }));
  const sig = JSON.stringify(meta);
  if (sig === lastMeta) return;
  lastMeta = sig;
  tauri.core.invoke('set_monitor_meta', { meta }).catch(() => {});
}

const hasExt = () => document.documentElement.dataset.bgsExt === '1';
const current = () => config.profiles.find(p => p.id === config.selected);

function change(fn) {
  const previous = structuredClone(config);
  try { fn(); persist(); render(); }
  catch (e) { config = previous; render(); toast(String(e), true); }
}

// ---------- Abas (estilo navegador) ----------
const liveUrl = new Map(), liveTitle = new Map(), closedTabs = [];
const hostOf = u => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; } };
function titleOf(t) {
  const title = liveTitle.get(t.key) || t.tab?.title || '';
  if (t.kind === 'main') return t.account.name;
  return title || hostOf(liveUrl.get(t.key) || t.url) || 'Nova aba';
}
const subtitleOf = t => t.kind === 'main' ? (liveTitle.get(t.key) || hostOf(liveUrl.get(t.key) || t.url)) : t.account.name;
function findTab(key) {
  for (const p of config.profiles) { const t = tabsOf(p).find(x => x.key === key); if (t) return { profile: p, tab: t }; }
  return null;
}
// Aba "atual": a selecionada no modo individual, ou a ativa (com som) no mosaico.
function currentTab() {
  if (config.view === 'overview') return findTab(pool.active)?.tab || null;
  const tabs = tabsOf(current());
  // Mosaico: a mesma regra de markActive (a ativa, ou a primeira aba aberta).
  if (config.layout === 'grid') return tabs.find(t => t.key === pool.active && t.url) || tabs.find(t => t.url) || tabs[config.focused] || null;
  return tabs[config.focused] || tabs[0] || null;
}
function siteIcon(url, fallback) {
  let origin = '';
  try { origin = new URL(url).origin; } catch {}
  const text = esc(String(fallback || '?').slice(0, 2).toUpperCase());
  return origin ? `<img class="profile-icon" src="${esc(origin)}/favicon.ico" alt="" loading="lazy" decoding="async" draggable="false" referrerpolicy="no-referrer" data-fallback="${text}">` : text;
}

function render() {
  const overview = config.view === 'overview';
  const p = overview ? null : current();
  document.body.classList.toggle('compact', !!config.compact);
  $('#profile-count').textContent = String(config.profiles.length).padStart(2, '0');
  renderCategories();
  renderSpaces();
  $('#tabs-panel').classList.toggle('hidden', config.panel === 'spaces');
  $('#spaces-panel').classList.toggle('hidden', config.panel !== 'spaces');
  $('#spaces-toggle').classList.toggle('selected', config.panel === 'spaces');
  $('#overview').classList.toggle('selected', overview);
  $('#overview-mini').classList.toggle('selected', overview);
  const anyStopped = config.profiles.some(x => !x.running);
  $('#profile-title').textContent = overview ? 'Todas as telas' : (p?.name || 'Browser Gaming Suite');
  $('#profile-sub').textContent = overview ? 'Todos os espaços iniciados' : (p ? hostOf(p.url) : 'Crie um espaço para começar');
  $('#space-icon').innerHTML = overview ? '▦' : p ? siteIcon(p.url, p.name) : 'BG';
  document.title = overview ? 'Todas as telas · Browser Gaming Suite' : p ? `${p.name} · Browser Gaming Suite` : 'Browser Gaming Suite';
  $('#edit-profile').classList.toggle('hidden', !p);
  $('#run').classList.toggle('hidden', !p);
  $('#run-all').classList.toggle('hidden', !overview || !config.profiles.length);
  $('#run-all').textContent = anyStopped ? '▶ Iniciar todos' : '■ Parar todos';
  $('#grid').parentElement.querySelectorAll('#grid,#single').forEach(b => b.classList.toggle('hidden', overview));
  $('#run').textContent = p?.running ? '■' : '▶';
  $('#run').title = p?.running ? 'Parar espaço (fecha as abas da memória)' : 'Iniciar espaço';
  $('#run').classList.toggle('running', !!p?.running);
  $('#mode').value = config.mode; $('#mode').title = modes[config.mode];
  $('#visuals').textContent = config.visualsHidden ? '◉ Mostrar telas' : '◌ Sem visuais';
  $('#visuals').classList.toggle('active', !!config.visualsHidden);
  $('#visuals').setAttribute('aria-pressed', String(!!config.visualsHidden));
  $('#grid').classList.toggle('active', config.layout === 'grid');
  $('#single').classList.toggle('active', config.layout === 'single');
  $('#new-tab').classList.toggle('hidden', !p);
  $('#empty').classList.toggle('hidden', !!p || overview);
  overview ? renderOverview() : renderScreens(p);
  syncFrames();
  updateChrome();
}

// Partes que mudam com a navegação (títulos, endereço): sem recriar as telas.
function updateChrome() {
  renderTabs();
  const t = currentTab();
  const url = $('#url');
  if (document.activeElement !== url) url.value = t ? (liveUrl.get(t.key) || t.url || '') : '';
  url.placeholder = t ? `Pesquisar ou digitar endereço · ${t.account.name}` : 'Pesquisar ou digitar endereço';
  url.style.setProperty('--c', t ? containerColor(findTab(t.key)?.profile || current(), t.account.id) : 'transparent');
  for (const el of document.querySelectorAll('[data-title-key]')) {
    const f = findTab(el.dataset.titleKey); if (f) el.textContent = titleOf(f.tab);
  }
  for (const el of document.querySelectorAll('[data-sub-key]')) {
    const f = findTab(el.dataset.subKey); if (f) el.textContent = subtitleOf(f.tab);
  }
  for (const el of document.querySelectorAll('[data-icon-key]')) {
    const f = findTab(el.dataset.iconKey); if (!f) continue;
    const u = liveUrl.get(f.tab.key) || f.tab.url;
    if (el.dataset.origin !== hostOf(u)) { el.dataset.origin = hostOf(u); el.innerHTML = siteIcon(u, titleOf(f.tab)); }
  }
}

function renderTabs() {
  const p = config.view === 'overview' ? null : current();
  const tabs = tabsOf(p), cur = currentTab();
  const visible = new Set(config.view !== 'overview' && config.layout === 'grid' ? tabs.map(t => t.key) : []);
  const html = !p ? '' : tabs.map(t => {
    const color = containerColor(p, t.account.id);
    const sel = cur?.key === t.key;
    return `<div class="tab ${sel ? 'selected' : ''} ${visible.has(t.key) && !sel ? 'in-split' : ''} ${t.kind}" data-tab="${t.index}" style="--c:${color}" title="${esc(titleOf(t))}&#10;${esc(t.account.name)}">`
      + `<span class="tab-icon">${siteIcon(liveUrl.get(t.key) || t.url, titleOf(t))}</span>`
      + `<span class="tab-text"><span class="tab-title">${esc(titleOf(t))}</span><small class="tab-sub">${esc(subtitleOf(t) || '')}</small></span>`
      + `<i class="tab-dot" data-dot="${esc(t.key)}"></i>`
      + (t.kind === 'extra' ? `<button class="tab-close" data-close-tab="${t.index}" title="Fechar aba (Ctrl+W)">✕</button>` : '')
      + `</div>`;
  }).join('');
  const el = $('#tabs');
  if (el.dataset.html !== html) { el.dataset.html = html; el.innerHTML = html; updateDots(); }
  const containers = p ? p.accounts.map(a => `<button data-new-in="${esc(a.id)}" style="--c:${containerColor(p, a.id)}"><i></i>${esc(a.name)}</button>`).join('') : '';
  if ($('#container-menu').dataset.html !== containers) { $('#container-menu').dataset.html = containers; $('#container-menu').innerHTML = `<small>Abrir no container</small>${containers}`; }
}

// Pontinho de estado de cada aba (ativa, carregando, congelada, alerta).
function updateDots() {
  for (const el of document.querySelectorAll('[data-dot]')) {
    const k = el.dataset.dot, st = pool.state(k);
    el.className = `tab-dot ${health.has(k) ? 'alert' : ['live', 'background'].includes(st) ? 'on' : st === 'loading' || st === 'queued' ? 'loading' : ''}`;
    el.title = health.has(k) ? healthText(health.get(k)) : statusText[st] || '';
  }
}

// Seletor de espaços (perfis) no rodapé, como os workspaces do Zen.
function renderSpaces() {
  const order = [...config.categories.map(c => c.id), null];
  const list = order.flatMap(cid => config.profiles.filter(p => (p.category || null) === cid));
  const html = list.map((p, i) => `<button class="space ${p.id === config.selected && config.view !== 'overview' ? 'selected' : ''} ${p.running ? 'running' : ''}" data-space="${esc(p.id)}" title="${esc(p.name)}${i < 9 ? ` (Alt+${i + 1})` : ''}">${siteIcon(p.url, p.name)}</button>`).join('');
  if ($('#space-list').dataset.html !== html) { $('#space-list').dataset.html = html; $('#space-list').innerHTML = html; }
}
const spacesInOrder = () => [...config.categories.map(c => c.id), null].flatMap(cid => config.profiles.filter(p => (p.category || null) === cid));

// Os hosts só são recriados quando a estrutura muda; as telas nunca são recriadas por isso.
function renderScreens(p) {
  const all = tabsOf(p);
  const tabs = p ? (config.layout === 'grid' ? all : [all[config.focused] || all[0]]) : [];
  const live = new Set(visibleTabs(p, config).map(t => t.key));
  const key = JSON.stringify([p?.id, p?.running, config.visualsHidden, config.layout, tabs.map(t => [t.key, t.url, t.account.name, native ? '' : t.url])]);
  if (key === lastScreensKey) return;
  lastScreensKey = key;
  io.disconnect(); inView.clear();
  const n = tabs.length;
  $('#screens').className = `screens count-${n}${n >= 10 ? ' cols-4' : n >= 5 ? ' cols-3' : ''}`;
  $('#screens').innerHTML = tabs.map(t => {
    const k = esc(t.key), on = live.has(t.key), color = containerColor(p, t.account.id);
    if (!t.url) return newTabPage(p, t, color);
    const home = t.kind === 'main' ? p.url : t.url;
    const actions = p.running && native ? `<button data-action="back" data-key="${k}" title="Voltar">←</button><button data-action="forward" data-key="${k}" title="Avançar">→</button><button data-action="reload" data-key="${k}" title="Recarregar">↻</button>${t.kind === 'main' ? `<button data-action="home" data-key="${k}" data-url="${esc(home)}" title="Voltar à URL do jogo">⌂</button>` : ''}` : p.running ? `<button data-action="reload" data-key="${k}" title="Recarregar">↻</button><button data-action="window" data-key="${k}" data-url="${esc(t.url)}" title="Abrir numa janela própria (para sites que bloqueiam incorporação)">↗</button><button data-action="fullscreen" data-key="${k}" title="Tela cheia">⤢</button>` : '';
    const close = t.kind === 'extra' ? `<button data-close-tab="${t.index}" title="Fechar aba">✕</button>` : '';
    return `<article class="screen" style="--c:${color}"><div class="screen-header"><div><i class="${p.running ? 'online' : ''}"></i><strong data-title-key="${k}">${esc(titleOf(t))}</strong>${t.kind === 'main' ? `<span data-sub-key="${k}">${esc(subtitleOf(t))}</span>` : `<span class="container-tag">${esc(t.account.name)}</span>`}</div><div class="screen-actions">${actions}${config.layout === 'grid' && n > 1 ? `<button data-focus="${t.index}" title="Ver individualmente">⛶</button>` : ''}${close}</div></div>`
      + `<div class="screen-content ${on ? 'webview-host' : ''}" data-key="${k}" data-url="${esc(t.url)}"><div class="screen-placeholder"><div class="screen-number">${String(t.index + 1).padStart(2, '0')}</div>`
      + `<h3>${p.running ? (config.visualsHidden ? 'Tela oculta' : '<span data-status="' + k + '"></span>') : 'Aba pronta'}</h3>`
      + `<p>${p.running ? (config.visualsHidden ? 'Clique em Mostrar telas para voltar.' : (native ? 'A página aparece aqui assim que carregar.' : hasExt() ? 'Se a tela ficar em branco, use ↗ para abrir numa janela.' : 'Se o site "recusar a conexão", instale a extensão Liberar telas (Preferências) ou use ↗.')) : 'Inicie o espaço (▶ na barra lateral) para abrir.'}</p></div></div></article>`;
  }).join('');
}

// Página de "nova aba": ainda sem site, então nada é carregado.
function newTabPage(p, t, color) {
  return `<article class="screen new-tab-page" style="--c:${color}"><div class="screen-header"><div><i></i><strong>Nova aba</strong><span class="container-tag">${esc(t.account.name)}</span></div><div class="screen-actions"><button data-close-tab="${t.index}" title="Fechar aba">✕</button></div></div>`
    + `<div class="screen-content"><form class="ntp" data-ntp="${t.index}"><div class="ntp-brand">BG</div><input name="q" placeholder="Pesquisar ou digitar endereço" autocomplete="off" spellcheck="false"><small>Container <b style="color:${color}">${esc(t.account.name)}</b>: login separado das outras contas deste espaço.</small></form></div></article>`;
}

function renderOverview() {
  const tiles = overviewTiles(config);
  const key = JSON.stringify(['overview', config.visualsHidden, tiles.map(t => [t.tab.key, t.profile.url, t.tab.url, t.account.name, t.profile.name])]);
  if (key === lastScreensKey) return;
  lastScreensKey = key;
  io.disconnect(); inView.clear();
  const el = $('#screens');
  el.className = `screens overview count-${Math.min(tiles.length, 4)}`;
  if (!tiles.length) {
    el.className = 'screens overview count-1';
    el.innerHTML = `<div class="overview-empty"><div class="orb small">▦</div><h3>Nenhum espaço iniciado</h3><p>Inicie espaços para ver todas as telas aqui, lado a lado.</p>${config.profiles.length ? '<button class="primary" data-start-all>▶ Iniciar todos</button>' : ''}</div>`;
    return;
  }
  const live = config.visualsHidden ? '0' : '1';
  el.innerHTML = tiles.map(({ profile: p, account: a, index: i, tab: t }) => {
    const k = esc(t.key);
    return `<article class="screen" style="--c:${containerColor(p, a.id)}"><div class="screen-header"><div><span class="profile-symbol mini">${favicon(p)}</span><strong>${esc(p.name)}</strong><span data-title-key="${k}">${esc(t.kind === 'main' ? a.name : titleOf(t))}</span></div><div class="screen-actions"><button data-action="reload" data-key="${k}" title="Recarregar">↻</button><button data-action="window" data-key="${k}" data-url="${esc(t.url)}" title="Abrir numa janela própria">↗</button><button data-action="fullscreen" data-key="${k}" title="Tela cheia">⤢</button><button data-open-profile="${esc(p.id)}" data-index="${i}" title="Abrir no espaço">⛶</button></div></div>`
      + `<div class="screen-content" data-key="${k}" data-url="${esc(t.url)}" data-live="${live}"><div class="screen-placeholder"><div class="screen-number">${String(i + 1).padStart(2, '0')}</div><h3>${live === '1' ? `<span data-status="${k}"></span>` : 'Tela oculta'}</h3></div></div></article>`;
  }).join('');
  el.querySelectorAll('.screen-content').forEach(c => io.observe(c));
}

function renderCategories() {
  const groups = [...config.categories, { id: null, name: 'Sem categoria' }];
  $('#profiles').innerHTML = groups.map(category => {
    const profiles = config.profiles.filter(p => (p.category || null) === category.id);
    return `<section class="category-group" data-category="${esc(category.id || '')}"><div class="category-heading"><strong>${esc(category.name)}</strong><span>${profiles.length}</span>${category.id ? `<button class="category-edit" data-edit-category="${esc(category.id)}" aria-label="Editar categoria ${esc(category.name)}" title="Editar categoria">⋯</button>` : ''}</div><div class="category-profiles">${profiles.map(p => `<button draggable="true" class="profile ${p.id === config.selected ? 'selected' : ''}" data-profile="${esc(p.id)}"><span class="profile-symbol">${favicon(p)}</span><span class="profile-text"><span class="profile-name">${esc(p.name)}</span><small class="profile-usage" data-usage="${esc(p.id)}"></small></span><i class="${p.running ? 'online' : ''}"></i></button>`).join('') || '<div class="drop-hint">Arraste um perfil aqui</div>'}</div></section>`;
  }).join('');
}

// Ícone do site sem baixar a página: /favicon.ico com fallback para as iniciais.
function favicon(p) {
  const initials = esc(p.name.slice(0, 2).toUpperCase());
  let origin = '';
  try { origin = new URL(p.url).origin; } catch {}
  return `<img class="profile-icon" src="${esc(origin)}/favicon.ico" alt="" loading="lazy" decoding="async" draggable="false" referrerpolicy="no-referrer" data-fallback="${initials}">`;
}

// Ícone indisponível: troca pelas iniciais (sem handler inline, compatível com CSP).
document.addEventListener('error', e => { const img = e.target; if (img instanceof HTMLImageElement && img.dataset.fallback) img.replaceWith(document.createTextNode(img.dataset.fallback)); }, true);

// ---------- Eventos (delegação: poucos listeners, nada a recriar a cada render) ----------
$('#profiles').addEventListener('click', e => {
  const edit = e.target.closest('[data-edit-category]');
  if (edit) return editCategory(config.categories.find(c => c.id === edit.dataset.editCategory));
  const b = e.target.closest('[data-profile]');
  if (b) change(() => { config.selected = b.dataset.profile; config.focused = 0; config.view = 'profile'; });
});
$('#profiles').addEventListener('dragstart', e => {
  const b = e.target.closest('[data-profile]'); if (!b) return;
  e.dataTransfer.setData('application/x-bgs-profile', b.dataset.profile); e.dataTransfer.effectAllowed = 'move'; b.classList.add('dragging');
});
$('#profiles').addEventListener('dragend', e => { e.target.closest?.('[data-profile]')?.classList.remove('dragging'); document.querySelectorAll('.drop-active').forEach(g => g.classList.remove('drop-active')); });
$('#profiles').addEventListener('dragover', e => {
  const g = e.target.closest('[data-category]'); if (!g || !e.dataTransfer.types.includes('application/x-bgs-profile')) return;
  e.preventDefault(); e.dataTransfer.dropEffect = 'move'; g.classList.add('drop-active');
});
$('#profiles').addEventListener('dragleave', e => { const g = e.target.closest('[data-category]'); if (g && !g.contains(e.relatedTarget)) g.classList.remove('drop-active'); });
$('#profiles').addEventListener('drop', e => {
  const g = e.target.closest('[data-category]'); if (!g) return;
  e.preventDefault(); g.classList.remove('drop-active');
  const id = e.dataTransfer.getData('application/x-bgs-profile');
  if (config.profiles.some(p => p.id === id)) change(() => moveProfile(config, id, g.dataset.category || null));
});

// ---------- Abas, endereço, espaços ----------
function selectTab(index) {
  const p = current(); if (!p) return;
  const tabs = tabsOf(p); if (!tabs.length) return;
  const i = ((index % tabs.length) + tabs.length) % tabs.length;
  if (config.layout === 'grid' && config.view !== 'overview') {
    // No mosaico, clicar numa aba só a torna a ativa (som e FPS cheio).
    config.focused = i; pool.setActive?.(tabs[i].key); markActive(); updateChrome(); persist(); return;
  }
  change(() => { config.view = 'profile'; config.layout = 'single'; config.focused = i; });
}
function openTab(p, accountId, url = '') {
  if (!p) { toast('Crie um espaço primeiro (＋ no rodapé da barra lateral).', true); return; }
  if ((p.tabs || []).length >= MAX_TABS) { toast(`Limite de ${MAX_TABS} abas extras por espaço.`, true); return; }
  const account = p.accounts.find(a => a.id === accountId) || p.accounts[0];
  change(() => {
    p.tabs = p.tabs || [];
    p.tabs.push({ id: uid(), account: account.id, url, title: '' });
    if (url) p.running = true;
    config.view = 'profile'; config.selected = p.id; config.layout = 'single'; config.focused = tabsOf(p).length - 1;
  });
  if (!url) requestAnimationFrame(() => document.querySelector('.ntp input')?.focus());
}
function closeTab(p, index) {
  const t = tabsOf(p)[index];
  if (!t) return;
  if (t.kind !== 'extra') { toast('A aba principal de cada conta não fecha. Use ■ para parar o espaço.'); return; }
  closedTabs.push({ profile: p.id, tab: structuredClone(t.tab) });
  if (closedTabs.length > 20) closedTabs.shift();
  change(() => {
    p.tabs = p.tabs.filter(x => x.id !== t.tab.id);
    if (config.focused >= index && config.focused > 0) config.focused--;
  });
}
function reopenTab() {
  const last = closedTabs.pop(); if (!last) return;
  const p = config.profiles.find(x => x.id === last.profile); if (!p) return;
  openTab(p, last.tab.account, last.tab.url);
}
function navigateTab(t, url) {
  if (!t || !url) return;
  const f = findTab(t.key); if (!f) return;
  const { profile: p } = f;
  liveUrl.set(t.key, url);
  if (t.kind === 'extra' && (!t.url || !p.running)) { change(() => { t.tab.url = url; p.running = true; }); return; }
  if (t.kind === 'extra') t.tab.url = url;
  if (!p.running) { change(() => { p.running = true; }); return; }
  if (native) pool.action(t.key, 'navigate', url).catch(e => toast(String(e), true));
  else pool.navigate?.(t.key, url);
  persist(); updateChrome();
}
$('#urlbar').addEventListener('submit', e => {
  e.preventDefault();
  const url = toUrl($('#url').value);
  if (!url) { toast('Endereço inválido.', true); return; }
  const t = currentTab();
  if (!t) { openTab(current(), null, url); return; }
  navigateTab(t, url); $('#url').blur();
});
$('#url').addEventListener('focus', () => $('#url').select());
$('#url').addEventListener('keydown', e => { if (e.key === 'Escape') { $('#url').blur(); updateChrome(); } });
$('#tabs').addEventListener('click', e => {
  const c = e.target.closest('[data-close-tab]');
  if (c) { e.stopPropagation(); closeTab(current(), Number(c.dataset.closeTab)); return; }
  const t = e.target.closest('[data-tab]'); if (t) selectTab(Number(t.dataset.tab));
});
$('#tabs').addEventListener('auxclick', e => { const t = e.target.closest('[data-tab]'); if (e.button === 1 && t) closeTab(current(), Number(t.dataset.tab)); });
$('#new-tab').addEventListener('click', e => {
  const p = current(); if (!p) return;
  if (p.accounts.length === 1) return openTab(p, p.accounts[0].id);
  $('#container-menu').classList.toggle('hidden');
});
$('#container-menu').addEventListener('click', e => {
  const b = e.target.closest('[data-new-in]'); if (!b) return;
  $('#container-menu').classList.add('hidden'); openTab(current(), b.dataset.newIn);
});
document.addEventListener('click', e => { if (!e.target.closest('#new-tab,#container-menu')) $('#container-menu').classList.add('hidden'); });
$('#space-list').addEventListener('click', e => {
  const b = e.target.closest('[data-space]');
  if (b) change(() => { config.selected = b.dataset.space; config.focused = 0; config.view = 'profile'; config.panel = 'tabs'; });
});
$('#overview-mini').onclick = () => change(() => { config.view = 'overview'; });
$('#spaces-toggle').onclick = () => change(() => { config.panel = config.panel === 'spaces' ? 'tabs' : 'spaces'; });
$('#new-space').onclick = () => edit();
$('#compact').onclick = () => change(() => { config.compact = !config.compact; });
$('#nav-back').onclick = () => { const t = currentTab(); if (t) pool.action?.(t.key, 'back')?.catch(() => {}); };
$('#nav-forward').onclick = () => { const t = currentTab(); if (t) pool.action?.(t.key, 'forward')?.catch(() => {}); };
$('#nav-reload').onclick = () => { const t = currentTab(); if (t) pool.reload(t.key); };

$('#screens').addEventListener('click', async e => {
  const o = e.target.closest('[data-open-profile]');
  if (o) return change(() => { config.view = 'profile'; config.selected = o.dataset.openProfile; config.layout = 'single'; config.focused = Number(o.dataset.index); });
  if (e.target.closest('[data-start-all]')) return change(() => config.profiles.forEach(p => p.running = true));
  const ct = e.target.closest('[data-close-tab]');
  if (ct) return closeTab(current(), Number(ct.dataset.closeTab));
  if (e.target.closest('.ntp')) return;
  const f = e.target.closest('[data-focus]');
  if (f) return change(() => { config.layout = 'single'; config.focused = Number(f.dataset.focus); });
  const b = e.target.closest('[data-action]');
  if (!b) {
    const head = e.target.closest('.screen-header');
    const k = head?.parentElement.querySelector('.screen-content')?.dataset.key;
    if (native && k) { pool.setActive(k); markActive(); pool.action(k, 'focus').catch(() => {}); }
    return;
  }
  const key = b.dataset.key, p = current();
  if (native && b.dataset.action !== 'reload') { pool.action(key, b.dataset.action, b.dataset.url).catch(e => toast(String(e), true)); return; }
  if (b.dataset.action === 'reload') pool.reload(key);
  if (b.dataset.action === 'fullscreen') { try { await pool.fullscreen(key); } catch { toast('Tela cheia indisponível para esta tela.', true); } }
  const url = b.dataset.url || p?.url;
  if (b.dataset.action === 'window' && url) {
    const w = window.open(url, `bgs-${key}`, 'popup,width=1280,height=800');
    if (!w) toast('O navegador bloqueou a janela. Permita pop-ups para este site.', true);
  }
});

$('#screens').addEventListener('submit', e => {
  const form = e.target.closest('[data-ntp]'); if (!form) return;
  e.preventDefault();
  const url = toUrl(form.elements.q.value);
  if (!url) { toast('Endereço inválido.', true); return; }
  navigateTab(tabsOf(current())[Number(form.dataset.ntp)], url);
});

// Atalhos de navegador. Também chegam de dentro das telas (o app recebe a tecla antes da página).
function shortcut(combo) {
  if (document.querySelector('dialog[open]')) return false;
  const p = current(), tabs = tabsOf(p);
  const digit = /^(ctrl|alt)\+([1-9])$/.exec(combo);
  switch (combo) {
    case 'ctrl+t': openTab(p, currentTab()?.account.id); return true;
    case 'ctrl+w': { const t = currentTab(); if (t && p) closeTab(p, t.index); return true; }
    case 'ctrl+shift+t': reopenTab(); return true;
    case 'ctrl+l':
      if (native) tauri.core.invoke('focus_ui').catch(() => {});
      setTimeout(() => { $('#url').focus(); $('#url').select(); }, 30); return true;
    case 'ctrl+tab': case 'ctrl+shift+tab':
      if (tabs.length) selectTab((currentTab()?.index ?? 0) + (combo === 'ctrl+tab' ? 1 : -1)); return true;
    case 'ctrl+alt+c': change(() => { config.compact = !config.compact; }); return true;
    case 'alt+o': change(() => { config.view = 'overview'; }); return true;
    case 'alt+g': change(() => { config.view = 'profile'; config.layout = 'grid'; }); return true;
  }
  if (digit && digit[1] === 'ctrl') { const n = Number(digit[2]) - 1; if (n < tabs.length) selectTab(n); return true; }
  if (digit && digit[1] === 'alt') {
    const sp = spacesInOrder()[Number(digit[2]) - 1];
    if (sp) change(() => { config.selected = sp.id; config.focused = 0; config.view = 'profile'; });
    return true;
  }
  return false;
}
addEventListener('keydown', e => {
  if (e.metaKey) return;
  const k = e.key === 'Tab' ? 'tab' : e.key.length === 1 ? e.key.toLowerCase() : '';
  if (!k || !(e.ctrlKey || e.altKey)) return;
  const combo = `${e.ctrlKey ? 'ctrl+' : ''}${e.altKey ? 'alt+' : ''}${e.shiftKey ? 'shift+' : ''}${k}`;
  if (shortcut(combo)) e.preventDefault();
});

// ---------- Diálogos ----------
// No desktop, as telas nativas ficam por cima da interface: são escondidas enquanto um diálogo está aberto.
function openDialog(d) { d.showModal(); pool.setOverlay?.(true); }
function closeDialog(d) { d.close(); }
document.querySelectorAll('dialog').forEach(d => d.addEventListener('close', () => { if (!document.querySelector('dialog[open]')) pool.setOverlay?.(false); }));
document.querySelectorAll('[data-close]').forEach(b => b.onclick = () => closeDialog(b.closest('dialog')));

function accountFields() {
  $('#account-fields').innerHTML = draftAccounts.map((a, i) => `<div class="account-field"><span>0${i + 1}</span><input required maxlength="120" value="${esc(a.name)}" data-id="${esc(a.id)}" aria-label="Nome da tela ${i + 1}"><button type="button" data-remove="${i}" class="icon-button" title="Remover tela" ${draftAccounts.length === 1 ? 'disabled' : ''}>✕</button></div>`).join('');
  $('#add-account').disabled = draftAccounts.length >= MAX_ACCOUNTS;
}
$('#account-fields').addEventListener('input', e => { const a = draftAccounts.find(a => a.id === e.target.dataset.id); if (a) a.name = e.target.value; });
$('#account-fields').addEventListener('click', e => { const b = e.target.closest('[data-remove]'); if (b) { draftAccounts.splice(Number(b.dataset.remove), 1); accountFields(); } });

function edit(p) {
  editing = p?.id || null;
  draftAccounts = p ? structuredClone(p.accounts) : [{ id: uid(), name: 'Conta principal' }];
  const form = $('#profile-form');
  form.elements.name.value = p?.name || ''; form.elements.url.value = p?.url || '';
  $('#profile-category').innerHTML = '<option value="">Sem categoria</option>' + config.categories.map(c => `<option value="${esc(c.id)}">${esc(c.name)}</option>`).join('');
  $('#profile-category').value = p?.category || '';
  $('#dialog-title').textContent = p ? 'Editar espaço' : 'Novo espaço';
  $('#delete-profile').classList.toggle('hidden', !p);
  accountFields(); openDialog($('#profile-dialog'));
}
$('#new-profile').onclick = $('#empty-create').onclick = () => edit();
$('#edit-profile').onclick = () => edit(current());
$('#add-account').onclick = () => { if (draftAccounts.length < MAX_ACCOUNTS) { draftAccounts.push({ id: uid(), name: `Conta ${draftAccounts.length + 1}` }); accountFields(); } };
$('#profile-form').onsubmit = e => {
  e.preventDefault();
  const form = e.currentTarget, name = form.elements.name.value.trim(), url = form.elements.url.value.trim();
  if (!name || !validUrl(url) || draftAccounts.some(a => !a.name.trim())) { toast('Preencha os nomes e uma URL HTTP(S) válida, sem credenciais.', true); return; }
  if (location.protocol === 'https:' && url.startsWith('http:')) toast('Aviso: sites http:// não abrem dentro de uma página https://. Use ↗ para abrir numa janela.', true);
  const old = config.profiles.find(p => p.id === editing);
  const accounts = draftAccounts.map(a => ({ ...a, name: a.name.trim() }));
  const p = { id: editing || uid(), name, url, category: $('#profile-category').value || null, accounts, running: old?.running || false,
    tabs: (old?.tabs || []).map(t => accounts.some(a => a.id === t.account) ? t : { ...t, account: accounts[0].id }) };
  // A URL do jogo mudou: leva as abas principais (já abertas) para a nova URL.
  if (old && old.url !== url && old.running) for (const a of accounts) if (old.accounts.some(o => o.id === a.id)) { const k = `${p.id}:${a.id}`; native ? pool.action(k, 'navigate', url).catch(() => {}) : pool.navigate?.(k, url); }
  change(() => { if (old) config.profiles[config.profiles.indexOf(old)] = p; else config.profiles.push(p); config.selected = p.id; config.focused = 0; config.view = 'profile'; });
  closeDialog($('#profile-dialog')); toast('Espaço salvo.');
};

function confirmDelete(title, message) {
  return new Promise(resolve => {
    $('#confirm-title').textContent = title; $('#confirm-message').textContent = message;
    const d = $('#confirm-dialog'); openDialog(d);
    const done = v => { d.onclose = null; closeDialog(d); resolve(v); };
    $('#confirm-no').onclick = () => done(false);
    $('#confirm-yes').onclick = () => done(true);
    d.onclose = () => resolve(false);
  });
}
$('#delete-profile').onclick = async () => {
  const id = editing; closeDialog($('#profile-dialog'));
  if (!await confirmDelete('Excluir este perfil?', 'O perfil será removido da lista e suas telas serão fechadas. Os logins guardados pelo navegador para o site não são apagados.')) return;
  change(() => { config.profiles = config.profiles.filter(p => p.id !== id); config.selected = config.profiles[0]?.id || null; config.focused = 0; });
};

function editCategory(category) {
  editingCategory = category?.id || null;
  $('#category-title').textContent = category ? 'Editar categoria' : 'Nova categoria';
  $('#category-name').value = category?.name || '';
  $('#delete-category').classList.toggle('hidden', !category);
  openDialog($('#category-dialog'));
}
$('#new-category').onclick = () => editCategory();
$('#category-form').onsubmit = e => {
  e.preventDefault();
  const name = $('#category-name').value.trim(); if (!name) return;
  change(() => { const c = config.categories.find(c => c.id === editingCategory); if (c) c.name = name; else config.categories.push({ id: uid(), name }); });
  closeDialog($('#category-dialog'));
};
$('#delete-category').onclick = () => { const id = editingCategory; change(() => removeCategory(config, id)); closeDialog($('#category-dialog')); };

$('#grid').onclick = () => change(() => { config.layout = 'grid'; });
$('#single').onclick = () => change(() => { config.layout = 'single'; });
$('#visuals').onclick = () => change(() => { config.visualsHidden = !config.visualsHidden; });
$('#mode').onchange = e => { const mode = e.target.value; change(() => { config.mode = mode; }); toast(modes[mode]); if (native) { applyOptions(); pool.force?.(); } };
$('#overview').onclick = () => change(() => { config.view = 'overview'; });
$('#run-all').onclick = () => change(() => { const start = config.profiles.some(p => !p.running); config.profiles.forEach(p => p.running = start); });
$('#run').onclick = () => change(() => { const p = current(); if (p) p.running = !p.running; });

async function loadMonitor() {
  if (!native) return;
  try { showMonitor(await tauri.core.invoke('get_monitor')); } catch {}
}
function showMonitor(m, error) {
  $('#mon-enabled').checked = m.enabled;
  $('#mon-port').value = m.port;
  $('#mon-password').value = '';
  $('#mon-pass-hint').textContent = m.hasPassword ? 'Deixe em branco para manter a senha atual.' : 'Defina uma senha para ligar.';
  const url = m.urls[0];
  $('#mon-status').innerHTML = error || m.error ? `<span style="color:var(--danger)">${esc(error || m.error)}</span>`
    : m.running ? `Ligado. No celular, abra <b>${esc(url)}</b> (mesma rede Wi-Fi). Se o Windows perguntar, permita o acesso em redes privadas.`
    : 'Desligado.';
}

$('#settings').onclick = () => {
  loadMonitor();
  if ($('#fps')) $('#fps').value = String(config.inactiveFps ?? 30);
  if ($('#quality')) $('#quality').value = String(config.inactiveQuality ?? 75);
  if ($('#adblock')) $('#adblock').checked = config.adBlock !== false;
  if ($('#keep-twitch')) $('#keep-twitch').checked = config.keepTwitch !== false;
  if ($('#ram-limit')) $('#ram-limit').value = String(config.ramLimitGb ?? 8);
  if ($('#watch')) { $('#watch').checked = config.watch !== false; $('#freeze').value = String(config.freezeMinutes ?? 10); $('#auto-reload').checked = !!config.autoReload; }
  $('#restore').checked = config.restore;
  $('#cap').value = config.residentCap || '';
  $('#cap').placeholder = String(deviceCap);
  $('#cap-hint').textContent = `Vazio usa o padrão deste aparelho (${deviceCap}). Telas visíveis nunca são descarregadas.`;
  $('#mode-hint').textContent = Object.values(modes).join(' ');
  openDialog($('#settings-dialog'));
};
$('#save-settings').onclick = async () => {
  if (native) {
    try {
      const m = await tauri.core.invoke('set_monitor', { settings: { enabled: $('#mon-enabled').checked, port: Number($('#mon-port').value) || 8787, password: $('#mon-password').value || null } });
      if (m.error) { showMonitor(m); toast(m.error, true); return; }
      if (m.running) toast(`Monitoramento ligado: ${m.urls[0]}`);
    } catch (e) { toast(String(e), true); return; }
  }
  const cap = Number($('#cap').value);
  const fps = Number($('#fps')?.value ?? 30), quality = Number($('#quality')?.value ?? 75), adBlock = $('#adblock')?.checked ?? true;
  const keepTwitch = $('#keep-twitch')?.checked ?? true;
  if (native && (adBlock !== config.adBlock || keepTwitch !== config.keepTwitch)) toast('Essa opção vale para telas abertas a partir de agora. Pare e inicie o perfil para aplicar.');
  const watch = $('#watch')?.checked ?? true, freezeMinutes = Number($('#freeze')?.value ?? 10), autoReload = $('#auto-reload')?.checked ?? false;
  change(() => { config.inactiveFps = fps; config.inactiveQuality = quality; config.adBlock = adBlock; config.watch = watch; config.freezeMinutes = freezeMinutes; config.autoReload = autoReload; config.keepTwitch = keepTwitch; config.ramLimitGb = Number($('#ram-limit')?.value ?? 8); config.restore = $('#restore').checked; config.residentCap = Number.isInteger(cap) && cap > 0 ? Math.min(cap, 32) : 0; });
  closeDialog($('#settings-dialog'));
};
$('#export').onclick = () => {
  const data = { ...structuredClone(config) };
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
  const a = Object.assign(document.createElement('a'), { href: url, download: 'browser-gaming-suite-perfis.json' });
  a.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
};
$('#import').onclick = () => $('#import-file').click();
$('#import-file').onchange = async e => {
  const file = e.target.files[0]; e.target.value = ''; if (!file) return;
  try {
    const next = normalizeConfig(JSON.parse(await file.text()));
    next.profiles.forEach(p => p.running = false);
    change(() => { config = next; });
    closeDialog($('#settings-dialog'));
    toast(`${next.profiles.length} perfis importados.`);
  } catch { toast('Arquivo inválido.', true); }
};

// ---------- Ciclo de vida ----------
// No modo Economia, se a aba ficar oculta por mais de 2 minutos, libera telas não visíveis.
let hiddenTimer = 0;
document.addEventListener('visibilitychange', () => {
  clearTimeout(hiddenTimer);
  if (document.hidden && config.mode === 'eco') hiddenTimer = setTimeout(() => { pool.trim(); updateBadges(); }, 120000);
});

if (!native && 'serviceWorker' in navigator && location.protocol !== 'file:') {
  addEventListener('load', () => navigator.serviceWorker.register('sw.js').catch(() => {}));
}

// ---------- Desktop: perfis em arquivo, uso de RAM/CPU, FPS das telas sem foco ----------
if (native) {
  $('.brand > div > span').textContent = 'SUITE / DESKTOP';
  $('#app-version').textContent = 'v0.9.1 desktop';
  $('#accounts-hint').textContent = 'Cada container tem login próprio (perfil isolado do WebView2): abas no mesmo container dividem o login; containers diferentes, não. Todos dividem o mesmo processo do navegador, o que economiza memória.';
  try {
    const saved = await tauri.core.invoke('get_config');
    if (saved) { config = normalizeConfig(saved); if (!config.restore) config.profiles.forEach(p => p.running = false); }
    else persist(); // primeira execução: grava o que veio do armazenamento local
  } catch (e) { toast(`Não foi possível ler os perfis: ${e}`, true); }
  applyOptions = () => tauri.core.invoke('set_options', { options: { inactiveFps: config.inactiveFps, inactiveQuality: config.inactiveQuality, adBlock: config.adBlock, watch: config.watch, freezeMinutes: config.freezeMinutes, autoReload: config.autoReload, keepTwitch: config.keepTwitch, ramLimitGb: config.ramLimitGb, smooth: config.mode === 'fluid' || config.mode === 'performance' } }).catch(() => {});
  applyOptions();
  $('#save-settings').addEventListener('click', () => { applyOptions(); pool.force?.(); });
  // "Silenciar tudo" na bandeja: reaplica o som de todas as telas.
  tauri.event.listen('resync', ({ payload }) => { pool.force?.(); toast(payload ? 'Todas as telas silenciadas.' : 'Som reativado na tela ativa.'); });
  // Vigia: avisos novos viram um aviso na tela; o celular também mostra.
  const nameOf = key => { const f = findTab(key); return f ? `${titleOf(f.tab)} (${f.profile.name})` : 'Uma tela'; };
  const onHealth = list => {
    const next = new Map(list.map(h => [h.key, h]));
    for (const [k, h] of next) {
      const before = health.get(k);
      if (!before || (h.login && !before.login)) toast(`⚠ ${nameOf(k)}: ${h.login ? 'voltou para a tela de login' : `imagem parada há ${h.frozenMin} min`}`, true);
    }
    health = next; updateBadges();
  };
  tauri.event.listen('health', ({ payload }) => onHealth(payload));
  tauri.core.invoke('get_health').then(onHealth).catch(() => {});
  tauri.event.listen('health-reload', ({ payload }) => toast(`↻ ${nameOf(payload)} estava parada e foi recarregada.`));
  // Limite de RAM: telas sendo recarregadas uma por vez.
  tauri.event.listen('ram-recycle', ({ payload: r }) => {
    const gb = v => (v / 1024).toFixed(1).replace('.', ',') + ' GB';
    toast(r.left ? `RAM em ${gb(r.ramMb)} (limite ${gb(r.limitMb)}): recarregando as telas uma por vez, faltam ${r.left}.` : `Reciclagem concluída: RAM em ${gb(r.ramMb)}.`);
  });
  // Navegador: endereço e título de cada aba, links "nova aba", foco e atalhos vindos das telas.
  let chromeRaf = 0;
  const chrome = () => { if (!chromeRaf) chromeRaf = requestAnimationFrame(() => { chromeRaf = 0; updateChrome(); }); };
  tauri.event.listen('frame-url', ({ payload: { key, url } }) => {
    if (!url || url === 'about:blank') return;
    liveUrl.set(key, url);
    const f = findTab(key);
    if (f?.tab.kind === 'extra' && validUrl(url) && f.tab.tab.url !== url) { f.tab.tab.url = url; persist(); }
    chrome();
  });
  tauri.event.listen('frame-title', ({ payload: { key, title } }) => {
    liveTitle.set(key, title);
    const f = findTab(key);
    if (f?.tab.kind === 'extra' && f.tab.tab.title !== title) { f.tab.tab.title = title; persist(); }
    chrome();
  });
  tauri.event.listen('open-tab', ({ payload: { key, url } }) => {
    const f = findTab(key); if (f && url) openTab(f.profile, f.tab.account.id, url);
  });
  tauri.event.listen('frame-focus', ({ payload: key }) => {
    if (pool.active === key) return;
    pool.setActive(key); markActive();
    const f = findTab(key);
    if (f && config.view !== 'overview' && f.profile.id === config.selected) config.focused = f.tab.index;
    chrome();
  });
  tauri.event.listen('shortcut', ({ payload: { combo } }) => shortcut(combo));
  // Celular: "Tornar ativa".
  tauri.event.listen('remote-active', ({ payload }) => { pool.setActive(payload); markActive(); updateBadges(); });
  const usage = async () => {
    if (document.hidden) return;
    try {
      const u = await tauri.core.invoke('get_usage');
      const ram = u.ramMb >= 1024 ? (u.ramMb / 1024).toFixed(1) + ' GB' : Math.round(u.ramMb) + ' MB';
      usageText = `RAM ${ram} · CPU ${u.cpuPercent.toFixed(0)}%`;
      updateBadges();
      $('#engine').title = `App inteiro, incluindo ${u.processes} processos do WebView2`;
    } catch {}
  };
  setInterval(usage, 4000); usage();
}

render();
