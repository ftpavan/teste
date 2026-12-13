// Mantém players da Twitch tocando (inclusive os embutidos em outro site, como bônus
// por assistir). Roda em todos os frames, mas só age em páginas da Twitch.
(() => {
  if (!/(^|\.)twitch\.tv$/.test(location.hostname) || window.__bgsTwitch) return;
  window.__bgsTwitch = true;
  // Botões que a Twitch mostra quando o vídeo para: play, aviso de conteúdo, "ainda assistindo?".
  const BUTTONS = [
    '[data-a-target="player-overlay-play-button"]',
    '[data-a-target="player-overlay-mature-accept"]',
    '[data-a-target="content-classification-gate-overlay-start-watching-button"]',
    'button[data-a-target="player-play-pause-button"][data-a-player-state="paused"]',
  ];
  let pausedSince = 0;
  const check = () => {
    const video = document.querySelector('video');
    if (!video) return;
    if (!video.paused || video.ended) { pausedSince = 0; return; }
    // Espera alguns segundos: evita brigar com um carregamento ou troca de qualidade.
    if (!pausedSince) { pausedSince = Date.now(); return; }
    if (Date.now() - pausedSince < 4000) return;
    pausedSince = Date.now();
    video.play().catch(() => {});
    // Se continuar parado, clica nos botões da Twitch; em último caso, toca sem som
    // dentro da página (o som do app já é controlado pela tela ativa).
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
  setInterval(check, 2000);
})();
