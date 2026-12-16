// Mantém players da Twitch tocando (inclusive os embutidos em outro site, como bônus
// por assistir). Roda em todos os frames, mas só age em páginas da Twitch.
//  - Vídeo pausado por ~4 s: dá play de novo (ou clica nos botões da Twitch).
//  - Vídeo "tocando" mas sem avançar (carregando eterno) por ~15 s: pausa e dá play;
//    se continuar travado mais ~15 s, recarrega só o player (no máximo 1 vez a cada 2 min).
//  - A cada 2 horas recarrega o player: players de vídeo abertos por horas acumulam memória.
(() => {
  if (!/(^|\.)twitch\.tv$/.test(location.hostname) || window.__bgsTwitch) return;
  window.__bgsTwitch = true;
  const BUTTONS = [
    '[data-a-target="player-overlay-play-button"]',
    '[data-a-target="player-overlay-mature-accept"]',
    '[data-a-target="content-classification-gate-overlay-start-watching-button"]',
    'button[data-a-target="player-play-pause-button"][data-a-player-state="paused"]',
  ];
  const FRESH_MS = 2 * 3600 * 1000, STALL_MS = 15000, RELOAD_GAP_MS = 120000, KEY = '__bgsTwitchReload';
  let pausedSince = 0, lastTime = -1, stuckSince = 0, nudged = false;

  const resume = video => {
    video.play().catch(() => {});
    setTimeout(() => {
      if (!video.paused) return;
      for (const sel of BUTTONS) {
        const b = document.querySelector(sel);
        if (b) { b.click(); return; }
      }
      video.muted = true;
      video.play().catch(() => {});
    }, 1200);
  };

  const reloadPlayer = () => {
    let last = 0;
    try { last = Number(sessionStorage.getItem(KEY)) || 0; } catch {}
    if (Date.now() - last < RELOAD_GAP_MS) return false;
    try { sessionStorage.setItem(KEY, String(Date.now())); } catch {}
    location.reload();
    return true;
  };

  const check = () => {
    const video = document.querySelector('video');
    if (!video) return;
    if (video.ended) { pausedSince = stuckSince = 0; return; }
    if (performance.now() > FRESH_MS) { location.reload(); return; }

    if (video.paused) {
      stuckSince = 0;
      if (!pausedSince) { pausedSince = Date.now(); return; }
      if (Date.now() - pausedSince < 4000) return;
      pausedSince = Date.now();
      resume(video);
      return;
    }
    pausedSince = 0;

    // Tocando: confere se o tempo do vídeo anda.
    const t = video.currentTime;
    if (t !== lastTime) { lastTime = t; stuckSince = 0; nudged = false; return; }
    if (!stuckSince) { stuckSince = Date.now(); return; }
    const stuck = Date.now() - stuckSince;
    if (stuck >= STALL_MS && !nudged) {
      // 1º passo: pausar e dar play costuma destravar o carregamento.
      nudged = true;
      video.pause();
      setTimeout(() => resume(video), 500);
    } else if (stuck >= STALL_MS * 2) {
      // 2º passo: recarregar só o player (o jogo continua como está).
      if (!reloadPlayer()) { stuckSince = Date.now(); nudged = false; }
    }
  };
  setInterval(check, 2000);
})();
