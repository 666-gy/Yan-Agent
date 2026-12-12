'use strict';
// Movement is supplied by the system cursor. Click feedback uses small composited
// layers so an idle pointer never requires a full desktop canvas repaint.
const feedback = document.getElementById('pointer-feedback');
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
const active = new Set();
const lifetime = 480;
function clearFeedback() {
  for (const remove of active) remove();
}
window.controlPointerFeedback = event => {
  if (event?.type !== 'click' || !Number.isFinite(event.x) || !Number.isFinite(event.y) || document.hidden) return;
  const age = Number.isFinite(event.time) ? Math.max(0, Date.now() - event.time) : 0;
  if (age >= lifetime || event.x < 0 || event.y < 0 || event.x >= innerWidth || event.y >= innerHeight) return;
  while (active.size >= 8) active.values().next().value();
  const ring = document.createElement('div');
  ring.className = 'pointer-click';
  ring.style.left = `${event.x - 16}px`;
  ring.style.top = `${event.y - 16}px`;
  feedback.append(ring);
  const animation = ring.animate([
    { opacity: .8, transform: reducedMotion.matches ? 'scale(1)' : 'scale(.5)' },
    { opacity: 0, transform: reducedMotion.matches ? 'scale(1)' : 'scale(2)' }
  ], { duration: lifetime, fill: 'forwards', easing: 'ease-out' });
  animation.currentTime = age;
  let timer;
  const remove = () => {
    clearTimeout(timer);
    active.delete(remove);
    ring.remove();
    animation.cancel();
  };
  active.add(remove);
  animation.onfinish = remove;
  timer = setTimeout(remove, lifetime - age + 50);
};
addEventListener('pagehide', clearFeedback);
document.addEventListener('visibilitychange', () => { if (document.hidden) clearFeedback(); });
