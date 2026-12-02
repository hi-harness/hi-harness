const opening = document.querySelector('.masthead');
const hero = opening.querySelector('.hero');
const demoStage = document.querySelector('.demo-stage');
const motion = matchMedia('(prefers-reduced-motion: no-preference)');
let scrollFrame = 0;
let lastProgress = -1;

function updateOpening() {
  scrollFrame = 0;
  const progress = Math.max(0, Math.min(1, window.scrollY / opening.offsetHeight));
  if (progress === lastProgress) return;
  lastProgress = progress;
  hero.style.setProperty('--hero-exit', progress);
  demoStage.style.setProperty('--demo-inset', Math.max(0, 1 - progress / 0.7));
}
function scheduleOpening() {
  if (!scrollFrame) scrollFrame = requestAnimationFrame(updateOpening);
}
function syncOpeningMotion() {
  if (motion.matches) {
    updateOpening();
    window.addEventListener('scroll', scheduleOpening, { passive: true });
    window.addEventListener('resize', scheduleOpening);
    window.addEventListener('pageshow', scheduleOpening);
  } else {
    window.removeEventListener('scroll', scheduleOpening);
    window.removeEventListener('resize', scheduleOpening);
    window.removeEventListener('pageshow', scheduleOpening);
    cancelAnimationFrame(scrollFrame);
    scrollFrame = 0;
  }
}
motion.addEventListener('change', syncOpeningMotion);
syncOpeningMotion();

let activeHint;
function hideHint() {
  if (activeHint) activeHint.textContent = '';
  activeHint = null;
}
for (const button of document.querySelectorAll('button[data-pending]')) {
  const note = document.getElementById(button.getAttribute('aria-describedby'));
  const showHint = () => {
    hideHint();
    activeHint = note;
    note.textContent = document.body.dataset.pendingHint;
  };
  button.addEventListener('pointerenter', showHint);
  button.addEventListener('focus', showHint);
  button.addEventListener('click', showHint);
  button.addEventListener('blur', hideHint);
  button.addEventListener('pointerleave', () => {
    if (activeHint === note && document.activeElement !== button) hideHint();
  });
}
document.addEventListener('pointerdown', (event) => {
  if (!event.target.closest('[data-pending]')) hideHint();
});
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') hideHint();
});

const imageView = document.getElementById('image-view');
for (const trigger of document.querySelectorAll('.enlarge')) {
  trigger.addEventListener('click', () => {
    const image = trigger.querySelector('img:not([hidden])');
    const preview = imageView.querySelector('img');
    preview.src = image.src;
    preview.alt = image.alt;
    document.getElementById('image-title').textContent = trigger
      .closest('article')
      .querySelector('h3').textContent;
    imageView.showModal();
    imageView.querySelector('.image-scroll').scrollLeft = 0;
  });
}
imageView.querySelector('button').addEventListener('click', () => imageView.close());

const quietToggle = document.getElementById('quiet-toggle');
quietToggle.addEventListener('click', () => {
  const quiet = quietToggle.getAttribute('aria-pressed') === 'false';
  quietToggle.setAttribute('aria-pressed', String(quiet));
  quietToggle.querySelector('span').textContent = quiet
    ? quietToggle.dataset.resume
    : quietToggle.dataset.pause;
  document.getElementById('companion-content').hidden = quiet;
  document.getElementById('quiet-content').hidden = !quiet;
});
