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
