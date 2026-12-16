/* VGC Project Hub — realce sutil do card sob o ponteiro (sem dependências). */
(() => {
  if (!document.body) return;
  document.documentElement.classList.add('js');
  if (!document.querySelector('.cards')) return;

  const reduceMotion =
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (reduceMotion) return;

  for (const card of document.querySelectorAll('a.card')) {
    card.addEventListener('pointermove', (event) => {
      const rect = card.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      const x = ((event.clientX - rect.left) / rect.width) * 100;
      const y = ((event.clientY - rect.top) / rect.height) * 100;
      card.style.setProperty('--pointer-x', `${Math.max(0, Math.min(100, x)).toFixed(0)}%`);
      card.style.setProperty('--pointer-y', `${Math.max(0, Math.min(100, y)).toFixed(0)}%`);
    });

    card.addEventListener('pointerleave', () => {
      card.style.removeProperty('--pointer-x');
      card.style.removeProperty('--pointer-y');
    });
  }
})();
