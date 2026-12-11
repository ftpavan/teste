// Injetado em cada tela de jogo. Permite ao app limitar o FPS das telas sem foco
// sem pausar o jogo: o requestAnimationFrame só libera um quadro a cada 1000/fps ms.
(() => {
  if (window.__bgsFps) return;
  const raf = window.requestAnimationFrame.bind(window);
  const caf = window.cancelAnimationFrame.bind(window);
  const pending = new Map();
  let cap = 0, gate = -Infinity, seq = 0;
  const allowed = t => {
    if (!cap || t === gate) return true;
    if (t - gate >= 1000 / cap - 2) { gate = t; return true; }
    return false;
  };
  window.requestAnimationFrame = cb => {
    if (!cap) return raf(cb);
    const id = 0x40000000 + (++seq);
    const tick = t => {
      if (!pending.has(id)) return;
      if (allowed(t)) { pending.delete(id); cb(t); } else pending.set(id, raf(tick));
    };
    pending.set(id, raf(tick));
    return id;
  };
  window.cancelAnimationFrame = id => {
    if (pending.has(id)) { caf(pending.get(id)); pending.delete(id); } else caf(id);
  };
  Object.defineProperty(window, '__bgsFps', { value: n => { cap = Math.max(0, n | 0); }, enumerable: false });
})();
