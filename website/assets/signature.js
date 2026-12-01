(() => {
  const hero = document.querySelector('.hero');
  const word = hero.querySelector('.dot-type');
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const fields = [...hero.querySelectorAll('canvas')].map((canvas) => ({
    canvas,
    ctx: canvas.getContext('2d'),
    text: canvas.classList.contains('ink-type'),
    left: canvas.classList.contains('wave-left'),
    dots: [],
  }));
  if (fields.some((f) => !f.ctx)) return;
  const type = fields.find((f) => f.text);
  const clamp = (x, a = 0, b = 1) => Math.min(b, Math.max(a, x));
  const ease = (x) => x * x * (3 - 2 * x);
  let frame = 0,
    last = 0,
    visible = false,
    play = null,
    started = false;
  let aim = null,
    nib = null,
    tail = null,
    pressure = 0;

  // Centre lines and pen widths of the two gestures in the hi mark.
  const arch = [
    [48, 151, 54, 123, 63, 80, 70, 55, 11.6, 12],
    [56, 114, 61, 85, 85, 80, 92, 95, 11.4, 12],
    [92, 95, 101, 109, 77, 142, 98, 149, 12, 11.9],
    [98, 149, 109, 153, 116, 147, 120, 140, 11.9, 8.9],
  ];
  const exitStroke = [
    [134, 92, 133, 102, 125, 127, 126, 137, 12, 12.5],
    [126, 137, 126, 153, 142, 156, 157, 143, 12.5, 11],
  ];
  function sampleStroke(curves) {
    const path = [];
    for (const [i, c] of curves.entries()) {
      for (let n = 0; n <= 28; n++) {
        const t = n / 28,
          a = 1 - t;
        const x = a * a * a * c[0] + 3 * a * a * t * c[2] + 3 * a * t * t * c[4] + t * t * t * c[6];
        const y = a * a * a * c[1] + 3 * a * a * t * c[3] + 3 * a * t * t * c[5] + t * t * t * c[7];
        let tx = a * a * (c[2] - c[0]) + 2 * a * t * (c[4] - c[2]) + t * t * (c[6] - c[4]);
        let ty = a * a * (c[3] - c[1]) + 2 * a * t * (c[5] - c[3]) + t * t * (c[7] - c[5]);
        const len = Math.hypot(tx, ty);
        path.push({
          x,
          y,
          tx: tx / len,
          ty: ty / len,
          r: c[8] * a + c[9] * t,
          along: (i + t) / curves.length,
        });
      }
    }
    return path;
  }
  const leftPath = sampleStroke(arch);
  const rightPath = sampleStroke(exitStroke);
  const fullPath = [...leftPath, ...rightPath];

  function sampleMark({ w, h }, spine, scale, originX, originY) {
    const leftOnly = spine === leftPath;
    const pitch = clamp(scale * 1.1, 2.7, 4.7),
      dots = [];
    for (let y = pitch / 2; y < h; y += pitch) {
      for (let x = pitch / 2; x < w; x += pitch) {
        const sx = (x - originX) / scale,
          sy = (y - originY) / scale;
        let best = Infinity,
          near;
        for (const k of spine) {
          const d = ((sx - k.x) ** 2 + (sy - k.y) ** 2) / (k.r * k.r);
          if (d < best) {
            best = d;
            near = k;
          }
        }
        const isDot = !leftOnly && ((sx - 140) ** 2 + (sy - 57) ** 2) / 170 < best;
        if (isDot) {
          best = ((sx - 140) ** 2 + (sy - 57) ** 2) / 170;
        }
        if (best > 1.19) continue;
        const edge = clamp((1.09 - Math.sqrt(best)) / 0.2);
        const tx = isDot ? 0.9 : near.tx,
          ty = isDot ? -0.34 : near.ty;
        const cross = isDot
          ? (sx - 140) * 0.049 + (sy - 57) * 0.034
          : ((sx - near.x) * -ty + (sy - near.y) * tx) / near.r;
        const along = isDot ? 0.03 + (sy - 44) * 0.003 : near.along;
        // The ink is denser on one shoulder and softer along the opposite edge.
        const relief = clamp(0.53 + 0.31 * cross + 0.12 * Math.sin(along * 4.2));
        const radius = pitch * (0.23 + 0.14 * relief) * (0.32 + 0.68 * edge);
        dots.push({
          x,
          y,
          tx,
          ty,
          r: radius,
          tone: clamp(0.13 + 0.52 * relief + 0.12 * edge),
          along: leftOnly ? along * 0.3 : 0.72 + 0.28 * along,
        });
      }
    }
    return dots;
  }

  function sampleHeroMark(f) {
    // Keep the inner edge of each complete letter beside the headline.
    const scale = Math.min(f.h / 128, f.w / 99);
    const originX = f.left ? f.w - 131 * scale : -110 * scale;
    const originY = (f.h - 117 * scale) / 2 - 44 * scale;
    return sampleMark(f, f.left ? leftPath : rightPath, scale, originX, originY);
  }

  const downloadMark = document.querySelector('.download-mark');
  function drawDownloadMark() {
    const { width: w, height: h } = downloadMark.getBoundingClientRect();
    const ctx = downloadMark.getContext('2d');
    if (!ctx || !w || !h) return;
    const dpr = Math.min(devicePixelRatio, 2);
    downloadMark.width = Math.round(w * dpr);
    downloadMark.height = Math.round(h * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const scale = Math.min(w / 140, h / 132);
    const dots = sampleMark({ w, h }, fullPath, scale, w / 2 - 102 * scale, h / 2 - 103 * scale);
    ctx.fillStyle = getComputedStyle(downloadMark).color;
    for (const p of dots) {
      ctx.globalAlpha = 0.22 + 0.95 * p.tone;
      ctx.beginPath();
      ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  function sampleWord(f) {
    const mask = document.createElement('canvas'),
      res = 3;
    mask.width = Math.ceil(f.w * res);
    mask.height = Math.ceil(f.h * res);
    if (!mask.width || !mask.height) return [];
    const ctx = mask.getContext('2d', { willReadFrequently: true }),
      css = getComputedStyle(word);
    ctx.scale(res, res);
    ctx.font = css.fontWeight + ' ' + css.fontSize + ' ' + css.fontFamily;
    ctx.letterSpacing = css.letterSpacing;
    const baseline =
      word.querySelector('i').getBoundingClientRect().top - word.getBoundingClientRect().top;
    ctx.fillText(word.firstChild.data, parseFloat(css.paddingLeft), baseline);
    const data = ctx.getImageData(0, 0, mask.width, mask.height).data;
    const alpha = (x, y) =>
      data[(Math.floor(y * res) * mask.width + Math.floor(x * res)) * 4 + 3] / 255;
    const pitch = clamp(parseFloat(css.fontSize) / 28, 2.03, 2.85),
      dots = [];
    for (let y = pitch / 2; y < f.h - 1; y += pitch) {
      for (let x = pitch / 2; x < f.w - 1; x += pitch) {
        const coverage =
          (alpha(x - 0.47, y - 0.47) +
            alpha(x + 0.47, y - 0.47) +
            alpha(x - 0.47, y + 0.47) +
            alpha(x + 0.47, y + 0.47)) *
          0.25;
        if (coverage < 0.035) continue;
        dots.push({
          x,
          y,
          tx: 1,
          ty: 0,
          r: pitch * 0.455 * Math.sqrt(coverage),
          tone: 0.06,
          along: 0.3 + (0.42 * x) / f.w,
        });
      }
    }
    return dots;
  }

  function prepare() {
    const h = hero.getBoundingClientRect(),
      css = getComputedStyle(hero);
    const rgb = (name) =>
      css
        .getPropertyValue(name)
        .trim()
        .match(/[a-f\d]{2}/gi)
        .map((x) => parseInt(x, 16));
    const mix = (a, b, t) => a.map((v, i) => v + (b[i] - v) * t);
    const paper = rgb('--slate-1'),
      soft = mix(rgb('--slate-9'), rgb('--blue-8'), 0.72),
      deep = rgb('--blue-12'),
      ink = rgb('--blue-11');
    for (const f of fields) {
      const rect = f.canvas.getBoundingClientRect();
      f.w = rect.width;
      f.h = rect.height;
      f.x = rect.left - h.left;
      f.y = rect.top - h.top;
      const scale = Math.min(devicePixelRatio || 1, 2);
      f.canvas.width = Math.round(f.w * scale);
      f.canvas.height = Math.round(f.h * scale);
      f.ctx.setTransform(scale, 0, 0, scale, 0, 0);
      f.dots = f.text ? sampleWord(f) : sampleHeroMark(f);
      f.palette = Array.from({ length: 32 }, (_, i) => {
        const t = i / 31;
        const color = f.text
          ? mix(deep, ink, t * 0.8)
          : t < 0.62
            ? mix(paper, soft, (t / 0.62) * 0.84)
            : mix(mix(paper, soft, 0.84), mix(deep, ink, 0.44), (t - 0.62) / 0.38);
        return 'rgb(' + color.map(Math.round).join(',') + ')';
      });
    }
    word.classList.toggle('ink-ready', !!type.dots.length);
    render(performance.now());
  }

  function render(now) {
    if (!type.palette) return;
    const sweep = play === null ? -1 : ((now - play) / 1550) * 1.32 - 0.16;
    for (const f of fields) {
      const groups = f.palette.map(() => new Path2D());
      const scale = f.text ? clamp(f.w / 430, 0.66, 1) : clamp(f.w / 275, 0.52, 1);
      const radius = (f.text ? 65 : 97) * scale;
      for (const p of f.dots) {
        let bend = 0,
          load = 0,
          lift = 0;
        if (play !== null) {
          const band = Math.max(0, 1 - Math.abs(p.along - sweep) / 0.15);
          const k = ease(band);
          bend = k * (f.text ? 0.72 : 3.5) * scale;
          load = k * (f.text ? 0.24 : 0.13);
        }
        if (nib && pressure > 0.002) {
          const x = f.x + p.x,
            y = f.y + p.y,
            dx = x - nib.x,
            dy = y - nib.y;
          const brush = clamp(1 - (dx * dx + dy * dy) / (radius * radius)) ** 2;
          const ax = x - tail.x,
            ay = y - tail.y;
          const wake = clamp(1 - (ax * ax + ay * ay) / (radius * radius * 0.82)) ** 2;
          const dir = clamp(((nib.x - tail.x) * p.tx + (nib.y - tail.y) * p.ty) / 24, -1, 1);
          const halo = brush * pressure;
          load += pressure * (brush * 0.36 + wake * 0.43);
          if (!reduced.matches) {
            // Local pressure opens the grain. Drag sets its direction and the
            // delayed tail lets it close again, like a nib leaving the paper.
            bend +=
              scale * pressure * ((f.text ? 1.3 : 4.3) * brush + dir * (f.text ? 2.6 : 7) * wake);
            lift =
              clamp((-dx * p.ty + dy * p.tx) / radius, -1, 1) * halo * (f.text ? 3.5 : 11) * scale;
          }
        }
        const x = p.x + p.tx * bend - p.ty * lift,
          y = p.y + p.ty * bend + p.tx * lift;
        const r = p.r * (1 + Math.min(load, 1) * (f.text ? 0.055 : 0.14));
        const path = groups[Math.round(clamp(p.tone + load) * 31)];
        path.moveTo(x + r, y);
        path.arc(x, y, r, 0, Math.PI * 2);
      }
      f.ctx.clearRect(0, 0, f.w, f.h);
      groups.forEach((path, i) => {
        f.ctx.fillStyle = f.palette[i];
        f.ctx.fill(path);
      });
    }
  }
  function step(now) {
    frame = 0;
    if (!visible || document.hidden) return;
    const dt = clamp(now - last, 6, 50);
    last = now;
    if (play !== null && now - play > 1550) play = null;
    const target = aim || nib;
    if (target && nib) {
      const follow = 1 - Math.exp(-dt / 48),
        memory = 1 - Math.exp(-dt / 152);
      nib.x += (target.x - nib.x) * follow;
      nib.y += (target.y - nib.y) * follow;
      tail.x += (nib.x - tail.x) * memory;
      tail.y += (nib.y - tail.y) * memory;
      pressure += ((aim ? 1 : 0) - pressure) * (1 - Math.exp(-dt / (aim ? 88 : 190)));
      if (!aim && pressure < 0.003) {
        nib = null;
        tail = null;
        pressure = 0;
      }
    }
    render(now);
    const settling =
      nib &&
      (Math.abs(pressure - (aim ? 1 : 0)) > 0.002 ||
        Math.abs(tail.x - target.x) + Math.abs(tail.y - target.y) > 0.09);
    if (play !== null || settling) request();
  }
  function request() {
    if (!frame && visible && !document.hidden) frame = requestAnimationFrame(step);
  }
  function clear() {
    cancelAnimationFrame(frame);
    frame = 0;
    aim = null;
    nib = null;
    tail = null;
    pressure = 0;
    play = null;
  }
  function contact(event) {
    if (event.target.closest('button,a')) {
      release();
      return;
    }
    const rect = hero.getBoundingClientRect();
    const x = event.clientX - rect.left,
      y = event.clientY - rect.top;
    if (
      !fields.some((f) => x >= f.x - 8 && x <= f.x + f.w + 8 && y >= f.y - 8 && y <= f.y + f.h + 8)
    ) {
      release();
      return;
    }
    aim = { x, y };
    if (!nib || reduced.matches) {
      nib = { x, y };
      tail = { x, y };
    }
    if (event.type === 'pointerdown') {
      pressure = Math.max(pressure, 0.72);
      render(performance.now());
    }
    if (reduced.matches) {
      pressure = 1;
      render(performance.now());
    } else request();
  }
  function release() {
    aim = null;
    if (reduced.matches) {
      nib = null;
      tail = null;
      pressure = 0;
      render(performance.now());
    } else if (nib) request();
  }
  function enter() {
    if (!visible || document.hidden || !type.dots.length || started) return;
    started = true;
    if (!reduced.matches) {
      play = performance.now();
      request();
    }
  }
  hero.addEventListener('pointermove', contact, { passive: true });
  hero.addEventListener('pointerdown', contact, { passive: true });
  hero.addEventListener('pointerup', (e) => {
    if (e.pointerType !== 'mouse') release();
  });
  hero.addEventListener('pointerleave', release);
  hero.addEventListener('pointercancel', release);
  hero.querySelector('.primary').addEventListener('focus', () => {
    if (!reduced.matches) {
      play = performance.now();
      request();
    }
  });
  new ResizeObserver(() => {
    clear();
    prepare();
    enter();
  }).observe(hero);
  new ResizeObserver(drawDownloadMark).observe(downloadMark);
  new MutationObserver(() => {
    prepare();
    drawDownloadMark();
  }).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-theme'],
  });
  document.fonts.ready.then(() => {
    prepare();
    enter();
  });
  new IntersectionObserver(([e]) => {
    visible = e.isIntersecting;
    if (!visible) {
      clear();
      render(performance.now());
    } else enter();
  }).observe(hero);
  reduced.addEventListener('change', () => {
    clear();
    render(performance.now());
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      clear();
      render(performance.now());
    } else enter();
  });
})();
