// Versão desktop (Tauri) do pool de telas: mesma interface de frames.mjs, mas cada tela é uma
// webview nativa do WebView2 posicionada sobre o espaço reservado na interface.
// Aqui fica a política (o que mostrar, congelar, suspender ou fechar); o Rust só aplica.

const MAX_LOADING = 2;          // telas novas carregando ao mesmo tempo
const ECO_CLOSE_MS = 15000;     // Economia: fecha telas ocultas há mais tempo que isso
const FLUID_ALIVE = 4;          // Fluido: abas ocultas mais recentes que continuam vivas (troca instantânea)

export function createNativePool({ invoke, listen, clipTo, onStatus = () => {}, onError = () => {} }) {
  const status = new Map();     // key -> estado informado pelo Rust
  const loading = new Set();    // telas carregando uma página
  const hiddenSince = new Map();
  const lastSeen = new Map();
  let hosts = [], resident = new Map(), mode = 'balanced', cap = 4, overlay = false, active = null;
  let raf = 0, lastSent = '', busy = false, again = false, ecoTimer = 0;

  listen('frame-status', ({ payload: { key, state } }) => {
    if (state === 'loading') loading.add(key); else { loading.delete(key); schedule(); }
    onStatus(key);
  });

  function schedule() { if (!raf) raf = requestAnimationFrame(() => { raf = 0; flush(); }); }

  function targets() {
    const clip = clipTo.getBoundingClientRect();
    const shown = new Map();
    if (!overlay) {
      for (const h of hosts) {
        const r = h.host.getBoundingClientRect();
        // Webviews nativas não podem ser recortadas: só mostra cartões inteiros na área visível.
        if (r.width < 2 || r.height < 2 || r.top < clip.top - 1 || r.bottom > clip.bottom + 1) continue;
        shown.set(h.key, { x: r.left, y: r.top, width: r.width, height: r.height });
      }
    }
    const act = shown.has(active) ? active : shown.keys().next().value;
    const now = performance.now();
    let newLoads = Math.max(0, MAX_LOADING - loading.size);
    const list = [];
    for (const [key, url] of resident) {
      // Chave: perfil:conta (aba principal) ou perfil:conta~aba (aba extra, mesmo container).
      const account = key.slice(key.indexOf(':') + 1).split('~')[0];
      const loaded = status.has(key) && status.get(key) !== 'unloaded';
      const rect = shown.get(key);
      if (rect) {
        lastSeen.set(key, now); hiddenSince.delete(key);
        if (!loaded && newLoads-- <= 0) { list.push({ key, url, account, state: 'hide', queued: true }); continue; }
        list.push({ key, url, account, state: 'show', rect, active: key === act });
        continue;
      }
      if (!hiddenSince.has(key)) hiddenSince.set(key, now);
      let state = 'hide';
      // Com um diálogo aberto as telas saem da frente; no Desempenho e no Fluido continuam rodando.
      if (overlay) state = loaded && (mode === 'performance' || mode === 'fluid') ? 'background' : 'hide';
      else if (mode === 'performance') state = loaded || newLoads-- > 0 ? 'background' : 'hide';
      else if (mode === 'eco') state = now - hiddenSince.get(key) > ECO_CLOSE_MS ? 'close' : 'suspend';
      list.push({ key, url, account, state });
    }
    // Fluido: as últimas abas usadas seguem desenhando fora da tela, então voltar a elas é
    // instantâneo (como no Zen); as mais antigas ficam congeladas.
    if (mode === 'fluid' && !overlay) {
      const alive = list.filter(t => t.state === 'hide' && status.has(t.key) && !['unloaded', 'queued'].includes(status.get(t.key)))
        .sort((a, b) => (lastSeen.get(b.key) || 0) - (lastSeen.get(a.key) || 0)).slice(0, FLUID_ALIVE);
      for (const t of alive) t.state = 'background';
    }
    if ((mode === 'balanced' || mode === 'fluid') && !overlay) {
      const hidden = list.filter(t => ['hide', 'background'].includes(t.state) && !list.find(x => x.key === t.key && x.state === 'show') && status.has(t.key) && status.get(t.key) !== 'unloaded')
        .sort((a, b) => (lastSeen.get(a.key) || 0) - (lastSeen.get(b.key) || 0));
      let over = hidden.length + shown.size - Math.max(cap, shown.size);
      for (const t of hidden) { if (over-- <= 0) break; t.state = 'close'; }
    }
    clearTimeout(ecoTimer);
    if (mode === 'eco' && list.some(t => t.state === 'suspend')) ecoTimer = setTimeout(schedule, ECO_CLOSE_MS + 500);
    return list;
  }

  async function flush() {
    if (busy) { again = true; return; }
    const list = targets();
    const payload = list.map(({ queued, ...t }) => t);
    const sig = JSON.stringify(payload);
    for (const t of list) if (t.queued) status.set(t.key, status.get(t.key) === 'unloaded' || !status.has(t.key) ? 'queued' : status.get(t.key));
    if (sig === lastSent) return;
    busy = true;
    try {
      const out = await invoke('sync_views', { targets: payload });
      lastSent = sig;
      for (const key of [...status.keys()]) if (!resident.has(key)) status.delete(key);
      for (const t of list) if (t.state === 'close') { status.set(t.key, 'unloaded'); loading.delete(t.key); }
      for (const s of out) if (!(s.state === 'unloaded' && list.find(t => t.key === s.key)?.queued)) status.set(s.key, s.state);
      onStatus();
    } catch (e) { onError(e); }
    finally { busy = false; if (again) { again = false; schedule(); } }
  }

  addEventListener('resize', schedule, { passive: true });
  addEventListener('scroll', schedule, { passive: true, capture: true });
  new ResizeObserver(schedule).observe(clipTo);

  return {
    // Chamado logo depois de a interface mudar: envia na hora (no mesmo quadro), sem esperar o próximo.
    sync({ visible, resident: r, mode: m, cap: c }) { hosts = visible; resident = r; mode = m; cap = c; cancelAnimationFrame(raf); raf = 0; flush(); },
    setOverlay(v) { overlay = v; if (v) { cancelAnimationFrame(raf); raf = 0; flush(); } else schedule(); },
    force() { lastSent = ''; schedule(); },
    setActive(key) { active = key; schedule(); },
    get active() { return active; },
    reload(key) { return invoke('browser_action', { key, action: 'reload' }); },
    action(key, action, url) { return invoke('browser_action', { key, action, url }); },
    fullscreen() { return Promise.reject(new Error('indisponível')); },
    has: key => status.has(key) && !['unloaded', 'queued'].includes(status.get(key)),
    state: key => loading.has(key) && status.get(key) === 'live' ? 'loading' : status.get(key) || (resident.has(key) ? 'unloaded' : 'stopped'),
    count: () => [...status.values()].filter(s => !['unloaded', 'queued'].includes(s)).length,
    place: schedule,
    trim() { for (const k of hiddenSince.keys()) hiddenSince.set(k, -Infinity); schedule(); }
  };
}
