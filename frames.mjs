// Pool de iframes com gerenciamento de memória.
//
// Regras principais:
// 1. Um iframe NUNCA é movido no DOM (mover recarrega o jogo). Todos vivem numa camada fixa
//    e são posicionados por cima do "host" (o espaço reservado na tela) via transform.
// 2. Carregamento preguiçoso: nada é criado até a tela precisar aparecer (ou, no modo
//    Desempenho, em segundo plano quando o navegador está ocioso).
// 3. Fila de carregamento com concorrência limitada, para não travar a CPU ao abrir 4 telas.
// 4. Telas ocultas: Desempenho = vivas; Equilibrado = congeladas (display:none, o navegador
//    para de renderizar) com limite LRU; Economia = descarregadas após um curto período.

const ALLOW = 'fullscreen; gamepad; autoplay; pointer-lock; clipboard-read; clipboard-write; encrypted-media; screen-wake-lock; web-share';
const LOAD_CONCURRENCY = 2;
const LOAD_TIMEOUT_MS = 15000;
const ECO_GRACE_MS = 15000;

export function createFramePool({ layer, clipTo = null, onStatus = () => {} }) {
  const frames = new Map();   // key -> { el, url, state, lastSeen, evictTimer, title }
  let hosts = new Map();      // key -> elemento host visível
  let mode = 'balanced', cap = 4, allowed = new Set();
  const queue = [];           // chaves aguardando carregamento
  let loading = 0, raf = 0;

  const ro = new ResizeObserver(schedulePlace);
  addEventListener('resize', schedulePlace, { passive: true });
  addEventListener('scroll', schedulePlace, { passive: true, capture: true }); // rolagem da página ou da visão geral

  function setState(key, state) {
    const f = frames.get(key);
    if (f && f.state === state) return;
    if (f) f.state = state;
    onStatus(key, state);
  }

  function schedulePlace() {
    if (raf) return;
    raf = requestAnimationFrame(() => { raf = 0; place(); });
  }

  function place() {
    // Uma leitura de layout por host, depois só escritas (evita layout thrashing).
    const rects = [];
    for (const [key, host] of hosts) rects.push([key, host.getBoundingClientRect()]);
    // Recorta a camada à área das telas, para iframes de cartões rolados não cobrirem o cabeçalho.
    const c = clipTo?.getBoundingClientRect();
    if (c) layer.style.clipPath = `inset(${Math.max(0, c.top)}px ${Math.max(0, innerWidth - c.right)}px ${Math.max(0, innerHeight - c.bottom)}px ${Math.max(0, c.left)}px)`;
    for (const [key, r] of rects) {
      const f = frames.get(key);
      if (!f) continue;
      const s = f.el.style;
      s.transform = `translate3d(${Math.round(r.left)}px,${Math.round(r.top)}px,0)`;
      s.width = `${Math.max(1, Math.round(r.width))}px`;
      s.height = `${Math.max(1, Math.round(r.height))}px`;
    }
  }

  function create(key, url, priority) {
    const el = document.createElement('iframe');
    el.className = 'game-frame';
    el.allow = ALLOW;
    el.allowFullscreen = true;
    el.referrerPolicy = 'strict-origin-when-cross-origin';
    el.setAttribute('fetchpriority', priority);
    el.dataset.key = key;
    el.style.display = 'none';
    const f = { el, url, state: 'queued', lastSeen: performance.now(), evictTimer: 0, loadTimer: 0 };
    frames.set(key, f);
    layer.append(el);
    setState(key, 'queued');
    enqueue(key, priority === 'high');
    return f;
  }

  function enqueue(key, front) {
    const i = queue.indexOf(key);
    if (i >= 0) queue.splice(i, 1);
    front ? queue.unshift(key) : queue.push(key);
    pump();
  }

  function pump() {
    while (loading < LOAD_CONCURRENCY && queue.length) {
      const key = queue.shift();
      const f = frames.get(key);
      if (!f || f.state !== 'queued') continue;
      loading++;
      setState(key, 'loading');
      let done = false;
      const finish = () => {
        if (done) return; done = true;
        clearTimeout(f.loadTimer); loading--;
        if (frames.get(key) === f && f.state === 'loading') setState(key, 'live');
        pump();
      };
      f.el.addEventListener('load', finish, { once: true });
      f.loadTimer = setTimeout(finish, LOAD_TIMEOUT_MS);
      f.finish = finish;
      f.el.src = f.url;
    }
  }

  function destroy(key) {
    const f = frames.get(key);
    if (!f) return;
    clearTimeout(f.evictTimer); clearTimeout(f.loadTimer);
    const qi = queue.indexOf(key); if (qi >= 0) queue.splice(qi, 1);
    if (f.state === 'loading') f.finish?.();
    // about:blank antes de remover libera o documento do jogo mais rápido em alguns motores.
    try { f.el.src = 'about:blank'; } catch {}
    f.el.remove();
    frames.delete(key);
    onStatus(key, allowed.has(key) ? 'unloaded' : 'stopped');
  }

  function show(key, f) {
    clearTimeout(f.evictTimer); f.evictTimer = 0;
    f.lastSeen = performance.now();
    const s = f.el.style;
    s.display = ''; s.visibility = ''; s.pointerEvents = '';
    f.el.inert = false;
    f.el.setAttribute('fetchpriority', 'high');
    if (f.state === 'parked' || f.state === 'background') setState(key, 'live');
  }

  function hide(key, f) {
    f.el.inert = true;
    if (mode === 'performance') {
      // Mantém layout e timers do jogo; apenas invisível e sem receber eventos.
      f.el.style.visibility = 'hidden'; f.el.style.pointerEvents = 'none'; f.el.style.display = '';
      if (f.state === 'live') setState(key, 'background');
    } else {
      // display:none faz o navegador parar de pintar/compor o iframe e limitar rAF.
      f.el.style.display = 'none';
      if (f.state === 'live' || f.state === 'background') setState(key, 'parked');
      if (mode === 'eco' && !f.evictTimer) f.evictTimer = setTimeout(() => { if (!hosts.has(key)) destroy(key); }, ECO_GRACE_MS);
    }
  }

  function enforceCap() {
    if (mode !== 'balanced' || !cap) return;
    const hidden = [...frames].filter(([k]) => !hosts.has(k)).sort((a, b) => a[1].lastSeen - b[1].lastSeen);
    let over = frames.size - Math.max(cap, hosts.size);
    for (const [k] of hidden) { if (over-- <= 0) break; destroy(k); }
  }

  // Pré-carregamento ocioso para o modo Desempenho (não compete com as telas visíveis).
  function idlePreload(urls) {
    const run = () => {
      for (const [key, url] of urls) if (!frames.has(key) && allowed.has(key) && mode === 'performance') { const f = create(key, url, 'low'); hide(key, f); }
    };
    (window.requestIdleCallback || (fn => setTimeout(fn, 800)))(run, { timeout: 4000 });
  }

  return {
    /**
     * visible: [{key, url, host}] telas que devem aparecer agora.
     * resident: Map key->url das telas de perfis iniciados.
     */
    sync({ visible, resident, mode: m, cap: c }) {
      if (m === 'fluid') m = 'balanced'; // web: iframes ocultos já ficam vivos, Fluido = Equilibrado
      const modeChanged = m !== mode;
      mode = m; cap = c; allowed = new Set(resident.keys());
      for (const h of hosts.values()) ro.unobserve(h);
      hosts = new Map(visible.map(v => [v.key, v.host]));
      for (const h of hosts.values()) ro.observe(h);

      // Perfis parados: libera tudo.
      for (const key of [...frames.keys()]) if (!allowed.has(key)) destroy(key);

      for (const v of visible) {
        let f = frames.get(v.key);
        if (f && f.url !== v.url) { destroy(v.key); f = null; }
        if (!f) f = create(v.key, v.url, 'high');
        else if (f.state === 'queued') enqueue(v.key, true);
        show(v.key, f);
      }
      for (const [key, f] of frames) {
        if (hosts.has(key)) continue;
        if (modeChanged) { clearTimeout(f.evictTimer); f.evictTimer = 0; }
        hide(key, f);
      }
      enforceCap();
      if (mode === 'performance') idlePreload(resident);
      // Telas que já foram descarregadas aparecem como tal no painel.
      for (const key of allowed) if (!frames.has(key)) onStatus(key, 'unloaded');
      place();
    },
    // Recarrega na URL do jogo (a URL interna de um site de outra origem não é legível).
    reload(key) { const f = frames.get(key); return f ? this.navigate(key, f.url) : false; },
    navigate(key, url) {
      const f = frames.get(key); if (!f) return false;
      f.url = url;
      if (f.state === 'queued') return true;
      setState(key, 'loading');
      f.el.addEventListener('load', () => frames.get(key) === f && setState(key, hosts.has(key) ? 'live' : 'parked'), { once: true });
      f.el.src = url;
      return true;
    },
    fullscreen(key) { return frames.get(key)?.el.requestFullscreen?.(); },
    focus(key) { frames.get(key)?.el.focus(); },
    has: key => frames.has(key),
    state: key => frames.get(key)?.state || (allowed.has(key) ? 'unloaded' : 'stopped'),
    count: () => frames.size,
    liveCount: () => [...frames.values()].filter(f => f.state === 'live' || f.state === 'background' || f.state === 'loading').length,
    place: schedulePlace,
    // Libera tudo o que não está visível (usado quando a aba fica oculta por muito tempo no modo Economia).
    trim() { for (const key of [...frames.keys()]) if (!hosts.has(key)) destroy(key); }
  };
}
