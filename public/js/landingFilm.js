// The landing page as a film, like promo/montage.html: the opening, where the name comes together from the
// headline, and five acts stacked on one screen that stays put while the page scrolls. Scrolling picks the
// act; the act then plays by the clock. Every act is a function of its time, `draw(t)`, so any moment can be
// drawn exactly, whatever came before. index.html draws each act as it ends, which is what stays on the
// page without this script, with reduced motion, or in a window too low for the acts to fit.

/** @param {number} v */
const cl = (v, a = 0, b = 1) => Math.min(b, Math.max(a, v));
/** @param {number} a @param {number} b @param {number} t */
const lerp = (a, b, t) => a + (b - a) * t;
/** @param {number} x */
const eo = (x) => ((x = cl(x)) >= 1 ? 1 : 1 - 2 ** (-10 * x)); // expo out
/** @param {number} x */
const ei = (x) => ((x = cl(x)) <= 0 ? 0 : 2 ** (10 * x - 10)); // expo in
/** @param {number} x */
const eio = (x) => ((x = cl(x)) < 0.5 ? 4 * x ** 3 : 1 - (-2 * x + 2) ** 3 / 2);
/** Overshoots a little. @param {number} x */
const back = (x) => 1 + 2.7 * (cl(x) - 1) ** 3 + 1.7 * (cl(x) - 1) ** 2;

/** @param {ParentNode} el @param {string} sel @returns {HTMLElement} */
const $ = (el, sel) => el.querySelector(sel);
/** @param {ParentNode} el @param {string} sel @returns {HTMLElement[]} */
const $$ = (el, sel) => [...el.querySelectorAll(/** @type {'div'} */ (sel))];

/** @param {HTMLElement} el @param {{ x?: number, y?: number, s?: number, o?: number, blur?: number }} at */
function place(el, { x = 0, y = 0, s = 1, o = 1, blur = 0 }) {
  el.style.transform = x || y || s !== 1 ? `translate(${x}px, ${y}px) scale(${s})` : '';
  el.style.opacity = String(o);
  el.style.filter = blur > 0.2 ? `blur(${blur}px)` : '';
}

/** Slams an element into place: from large and blurred, at `t` seconds after it starts. @param {HTMLElement} el @param {number} t */
function slam(el, t, from = 1.8, y = 0) {
  const p = eo(t / 0.4);
  place(el, { y, s: lerp(from, 1, p), o: cl(t / 0.12), blur: 20 * (1 - p) });
}

// ---- the opening

const GRAD = 'linear-gradient(90deg, #34d399, #2dd4bf 40%, #84adff 75%)';
const OPENING = 3;

/**
 * The headline slams in; then its exec and tly rise out of it, grow, and are the name, with .at sliding in.
 * @param {HTMLElement} hero
 */
export function opening(hero) {
  const word = $(hero, '.lp-word');
  const [exec, tly, at] = $$(word, 'span');
  const from = [$(hero, 'h1 .exec > span'), $(hero, 'h1 em > span')];
  const parts = [$(hero, '.lp-l1'), $(hero, '.lp-l2'), $(hero, '.lp-owl'), $(hero, '.lp-sub'), $(hero, '.lp-actions')];

  // Where the letters are, and where they're from, read before anything moves.
  // As text, the letters are kerned across the three pieces; apart, each piece is a box of its own and they
  // aren't, so each is moved to where the text has it, and nothing jumps when it's text again.
  const pieces = [exec, tly, at];
  const asText = pieces.map((e) => e.getBoundingClientRect());
  word.classList.add('flying');
  document.documentElement.classList.remove('lp-intro');
  const apart = pieces.map((e) => e.getBoundingClientRect());
  pieces.forEach((e, i) => (e.style.left = `${asText[i].left - apart[i].left}px`));
  const [W, E, T, D] = [word, exec, tly, at].map((e) => e.getBoundingClientRect());
  const size = parseFloat(getComputedStyle(word).fontSize);
  const grow = parseFloat(getComputedStyle(from[0]).fontSize) / size;
  const moves = [E, T].map((to, i) => {
    const f = from[i].getBoundingClientRect();
    return [f.left - to.left, f.top + f.height / 2 - (to.top + to.height / 2)];
  });
  pieces.forEach((el, i) => {
    el.style.backgroundImage = GRAD; // one gradient across the whole name
    el.style.backgroundSize = `${W.width}px 100%`;
    el.style.backgroundPosition = `${W.left - [E, T, D][i].left}px 0`;
    el.style.transformOrigin = 'left center';
  });

  /** @param {number} t */
  const draw = (t) => {
    const [one, two, owl, sub, actions] = parts;
    slam(one, t);
    slam(two, t - 0.28, 2);
    for (const [el, start] of /** @type {[HTMLElement, number][]} */ ([[sub, 0.6], [actions, 0.7]])) {
      const p = eo((t - start) / 0.5);
      place(el, { y: 16 * (1 - p), o: p });
    }
    const m = eio((t - 0.95) / 0.8);
    exec.textContent = m < 0.5 ? 'exec' : 'Exec'; // the name's capital, halfway there
    const settle = eio((t - 1.7) / 0.5); // their blue and red fade into the name's gradient
    [exec, tly].forEach((el, i) => {
      const [x, y] = moves[i]; // they cross on the way: exec passes over, tly under
      const rgb = i ? '255 90 112' : '132 173 255';
      place(el, { x: x * (1 - m), y: y * (1 - m) + (i ? 0.25 : -0.65) * size * Math.sin(Math.PI * m), s: lerp(grow, 1, m), o: cl((t - 0.9) / 0.1) });
      el.style.setProperty('-webkit-text-fill-color', `rgb(${rgb} / ${1 - settle})`);
    });
    const p = eo((t - 1.75) / 0.45);
    place(at, { x: -40 * (1 - p), o: p });
    place(owl, { s: lerp(0.3, 1, back((t - 1.85) / 0.5)), o: cl((t - 1.85) / 0.12) });
  };

  draw(0);
  const start = performance.now();
  const frame = (/** @type {number} */ now) => {
    const t = (now - start) / 1000;
    if (t < OPENING) {
      draw(Math.max(0, t));
      requestAnimationFrame(frame);
      return;
    }
    for (const el of [...parts, ...pieces]) el.removeAttribute('style');
    word.classList.remove('flying');
  };
  requestAnimationFrame(frame);
}

// ---- workflow cards

/** A workflow's card as in the app. @param {string} name @param {string} file @param {string} when @param {string} next */
function card(name, file, when, next, dots = 'ggg') {
  const el = document.createElement('div');
  el.className = 'lp-wf';
  // Only this file's own words go in here.
  el.innerHTML = `<div class="lp-wf-top"><div><b>${name}</b><small>${file}</small></div><div class="lp-wf-dots">${[...dots].map((d) => `<i${d === 'b' ? ' class="bad"' : ''}></i>`).join('')}</div></div>
    <div class="lp-wf-line"><div><b>${when}</b> <span>${next}</span></div><i class="lp-switch"></i></div>`;
  return el;
}

/** Cards adrift around the hero, nearer ones moving more with the pointer and the scroll. @param {HTMLElement} hero */
export function floats(hero) {
  const box = document.createElement('div');
  box.className = 'lp-floats';
  box.setAttribute('aria-hidden', 'true');
  /** Each card, its place (from the centre, in shares of the window), its tilt and its depth. @type {[HTMLElement, number, number, number, number][]} */
  const all = [
    [card('Nightly backup', 'site · backup.yml', 'At 02:00', 'next in 9 hours'), -0.4, -0.3, -9, 1],
    [card('Publish site', 'site · publish.yml', 'Release chain', 'succeeded 2 minutes ago', 'gbg'), 0.41, -0.33, 8, 0.7],
    [card('Weekly digest', 'notes · digest.yml', 'At 09:00, on Monday', 'next in 2 days'), -0.43, 0.33, 7, 0.75],
    [card('Smoke tests', 'api · smoke.yml', 'Every 15 minutes', 'next in 4 minutes', 'ggb'), 0.4, 0.31, -7, 1.1],
  ];
  for (const [el] of all) {
    el.classList.add('lp-float');
    box.append(el);
  }
  hero.prepend(box);
  requestAnimationFrame(() => box.classList.add('in'));

  let [mx, my, x, y, on] = [0, 0, 0, 0, false];
  addEventListener('pointermove', (e) => ([mx, my] = [e.clientX / innerWidth - 0.5, e.clientY / innerHeight - 0.5]), { passive: true });
  const frame = (/** @type {number} */ now) => {
    if (!on) return;
    [x, y] = [lerp(x, mx, 0.06), lerp(y, my, 0.06)];
    const away = cl(scrollY / innerHeight);
    all.forEach(([el, cx, cy, tilt, depth], i) => {
      const drift = Math.sin(now / 2600 + i * 1.7) * 12 * depth;
      const out = 1 + away * 0.9 * depth;
      el.style.transform = `translate(-50%, -50%) translate(${cx * innerWidth * out - x * 70 * depth}px, ${cy * innerHeight * out - y * 50 * depth + drift}px) rotate(${tilt + drift / 14}deg) scale(${(1 + away * 0.5) * (0.8 + depth * 0.25)})`;
    });
    requestAnimationFrame(frame);
  };
  new IntersectionObserver(([e]) => {
    const was = on;
    on = e.isIntersecting;
    if (on && !was) requestAnimationFrame(frame);
  }).observe(hero);
}

/**
 * The hero leaves through the camera as the page scrolls, after a first bit where it only scrolls, so a
 * nudge doesn't leave it half gone. @param {HTMLElement} hero
 */
export function heroLeaves(hero) {
  const inner = $(hero, '.lp-hero-in');
  const update = () => {
    // A refresh on the first screen starts over, from the top; further down, it stays where it was.
    const keep = hero.offsetHeight && scrollY < innerHeight * 0.8 ? 'manual' : 'auto';
    if (history.scrollRestoration !== keep) history.scrollRestoration = keep;
    if (scrollY > innerHeight * 1.2) return;
    const p = cl((scrollY / innerHeight - 0.18) / 0.6);
    place(inner, { y: p * innerHeight * 0.18, s: 1 + p * 0.35, o: 1 - p ** 1.6, blur: 12 * p ** 2 });
  };
  addEventListener('scroll', update, { passive: true });
  update();
}

// ---- the acts

/** The heading has the screen to itself for this long before it makes way for its scene. */
const LEAD = 0.75;

/** What an element's centre is, in its stage's own pixels, whatever scales the stage. @param {HTMLElement} stage @param {HTMLElement} el */
function spot(stage, el) {
  const s = stage.getBoundingClientRect();
  const r = el.getBoundingClientRect();
  const k = s.width / stage.offsetWidth || 1;
  return [(r.left + r.width / 2 - s.left) / k, (r.top + r.height / 2 - s.top) / k];
}

/**
 * The pointer for a stage: `draw(t, stops, clicks)` moves it through the stops ([time, target]) and presses
 * and rings at the clicks. A target is an element, or a place in shares of the stage.
 * @typedef {[number, HTMLElement | [number, number]]} Stop
 * @param {HTMLElement} stage
 */
function pointer(stage) {
  stage.insertAdjacentHTML('beforeend', '<i class="lp-ripple"></i><svg class="lp-pointer" viewBox="0 0 24 24"><path d="M5 3l14 8-6 1.6L9.8 19z" fill="#fff" stroke="#0e1213" stroke-width="1.4" stroke-linejoin="round"/></svg>');
  const [ring, arrow] = [$(stage, '.lp-ripple'), $(stage, '.lp-pointer')];
  /** @param {Stop[1]} to */
  const at = (to) => (Array.isArray(to) ? [to[0] * stage.offsetWidth, to[1] * stage.offsetHeight] : spot(stage, to));
  /** @param {number} t @param {Stop[]} stops */
  const where = (t, stops) => {
    const i = stops.findIndex(([when]) => t <= when);
    if (i === 0) return at(stops[0][1]);
    if (i < 0) return at(stops[stops.length - 1][1]);
    const [[t0, a], [t1, b]] = [stops[i - 1], stops[i]];
    const [p, q, k] = [at(a), at(b), eio((t - t0) / (t1 - t0))];
    return [lerp(p[0], q[0], k), lerp(p[1], q[1], k)];
  };
  return (/** @type {number} */ t, /** @type {Stop[]} */ stops, /** @type {[number, HTMLElement][]} */ clicks) => {
    const [first, last] = [stops[0][0], stops[stops.length - 1][0]];
    const shown = cl((t - first) / 0.15) * (1 - cl((t - last + 0.2) / 0.2));
    arrow.style.opacity = String(shown);
    const [x, y] = shown ? where(t, stops) : [0, 0];
    arrow.style.transform = `translate(${x}px, ${y}px) scale(${clicks.some(([c]) => t > c && t < c + 0.13) ? 0.85 : 1})`;
    const click = clicks.filter(([c]) => t > c).pop();
    const since = click ? cl((t - click[0]) / 0.45) : 1;
    ring.style.opacity = String(1 - since);
    if (since < 1) {
      const [cx, cy] = spot(stage, click[1]);
      ring.style.transform = `translate(${cx}px, ${cy}px) scale(${lerp(0.4, 1.6, since)})`;
    }
  };
}

/** Types `text` into a field between `t0` and `t0 + took`. @param {HTMLElement} field @param {string} text @param {number} t @param {number} t0 @param {number} took @param {number} until */
function type(field, text, t, t0, took, until) {
  const typed = $(field, '.lp-typed');
  const now = text.slice(0, Math.floor(cl((t - t0) / took) * text.length));
  if (typed.textContent !== now) typed.textContent = now;
  field.classList.toggle('focus', t > t0 - 0.15 && t < until);
}

/** @param {HTMLElement} el @param {number} t @param {number} at */
const press = (el, t, at) => el.classList.toggle('down', t > at && t < at + 0.14);

/**
 * Each act is set up from its stage once, and returns how long it takes and what draws it at `t` seconds
 * (after its heading's moment); `u` is how far the page has scrolled through it, 0 to 1.
 * @type {Record<string, (stage: HTMLElement) => { took: number, draw: (t: number, u: number) => void }>}
 */
const ACTS = {
  late(stage) {
    const [gh, ours] = $$(stage, '.lp-track');
    const clock = $(stage, '.lp-clock');
    /** @param {HTMLElement} track @param {number} shown */
    const show = (track, shown) => {
      $(track, 'i').style.opacity = String(shown);
      const b = $(track, 'b');
      b.style.opacity = String(shown);
      b.style.scale = String(lerp(1.8, 1, eo(shown)));
    };
    return {
      took: 3,
      draw(t) {
        const mins = 47 * eio((t - 0.5) / 1.8);
        gh.style.setProperty('--at', `${(mins / 60) * 100}%`);
        show(gh, cl((t - 2.25) / 0.15));
        show(ours, cl((t - 0.5) / 0.12));
        const mm = Math.floor(mins);
        clock.textContent = `09:${String(mm).padStart(2, '0')}:${String(Math.floor((mins - mm) * 60)).padStart(2, '0')}`;
      },
    };
  },

  schedule(stage) {
    const [dlg, saved, cron, says, save] = ['.lp-dlg', '.lp-saved', '.lp-cron', '.lp-says', '.lp-save'].map((s) => $(stage, s));
    const text = $(cron, '.lp-typed').textContent;
    const rows = $$(stage, '.lp-next li');
    saved.append(card('Build notes', 'acme-labs/notes · build.yml', says.textContent, `next ${$(rows[0], 'b').textContent}`, 'gbg'));
    const line = $(saved, '.lp-wf-line');
    const move = pointer(stage);
    const SAVE = 3;
    return {
      took: 5,
      draw(t) {
        const out = ei((t - 3.25) / 0.35);
        place(dlg, { y: -50 * out, s: lerp(1, 0.7, out), o: 1 - out, blur: 10 * out });
        type(cron, text, t, 0.6, 1, 2.6);
        says.style.opacity = String(cl((t - 1.65) / 0.2));
        rows.forEach((r, i) => {
          const p = eo((t - 1.8 - i * 0.12) / 0.35);
          r.style.opacity = String(p);
          r.style.transform = `translateY(${14 * (1 - p)}px)`;
        });
        press(save, t, SAVE);
        move(t, [[0.05, [1.1, 1.05]], [0.45, cron], [2.1, cron], [2.85, save], [3.2, save], [3.6, [1.05, 1.1]]], [[0.46, cron], [SAVE, save]]);
        // Then its workflow's card, whose new line opens and switches on.
        const c = eo((t - 3.4) / 0.5);
        place(saved, { y: 60 * (1 - c), s: lerp(0.8, 1, c), o: cl((t - 3.4) / 0.15), blur: 12 * (1 - c) });
        const open = eo((t - 3.85) / 0.45);
        line.style.maxHeight = `${4 * open}em`;
        line.style.opacity = String(open);
        line.style.marginTop = line.style.paddingTop = `${0.8 * open}em`;
        $(line, '.lp-switch').style.setProperty('--on', String(eo((t - 4.3) / 0.3)));
      },
    };
  },

  chain(stage) {
    const nodes = $$(stage, '.lp-node');
    const plus = $$(stage, '.lp-plus');
    const [name, status, save, run, label] = ['.lp-name', '.lp-status', '.lp-save', '.lp-run', '.lp-elabel'].map((s) => $(stage, s));
    const text = $(name, '.lp-typed').textContent;
    const move = pointer(stage);
    const POP = [0.3, 1.45, 2.15, 2.85];
    const CLICK = [1.25, 1.95, 2.65];
    const [SAVE, RUN] = [3.3, 3.8];
    const [START, DONE] = [[4, 4.9, 5.8], [4.7, 5.6, 6.5]];
    /** @param {string} sel @param {number} p how much of the line is drawn */
    const line = (sel, p) => $$(stage, sel).forEach((l) => ((l.style.strokeDashoffset = String(1 - p)), (l.style.visibility = p ? '' : 'hidden')));
    return {
      took: 6.8,
      draw(t) {
        type(name, text, t, 0.2, 0.8, 1.15);
        nodes.forEach((n, i) => {
          n.style.transform = `scale(${lerp(0.6, 1, back((t - POP[i]) / 0.35))})`;
          n.style.opacity = t < 6.6 || i < 3 ? String(cl((t - POP[i]) / 0.1)) : '';
          n.dataset.state = i === 3 ? (t > 6.6 ? 'skip' : 'idle') : t > DONE[i] ? 'ok' : t > START[i] ? 'run' : 'idle';
        });
        plus.forEach((p, i) => {
          p.style.opacity = String(cl((t - CLICK[i] + 0.4) / 0.15) * (1 - cl((t - CLICK[i] - 0.1) / 0.12)));
          press(p, t, CLICK[i]);
        });
        [0, 1].forEach((i) => {
          line(`.base.e${i}`, eio((t - CLICK[i] - 0.05) / 0.3));
          line(`.ran.e${i}`, eio((t - DONE[i]) / 0.25));
        });
        const fails = cl((t - CLICK[2] - 0.1) / 0.25);
        for (const l of [...$$(stage, '.fail'), label]) l.style.opacity = String(fails * 0.85);
        press(save, t, SAVE);
        press(run, t, RUN);
        const [word, state] = t > DONE[2] ? ['succeeded', 'ok'] : t > RUN ? ['running', 'run'] : t > SAVE ? ['saved', ''] : ['draft', ''];
        if (status.textContent !== word) status.textContent = word;
        status.dataset.state = state;
        // Phones have no room for Save.
        const saves = save.offsetWidth > 0;
        /** @type {Stop[]} */
        const stops = [[0.85, [0.5, 1.15]], [1.2, plus[0]], [1.4, plus[0]], [1.9, plus[1]], [2.1, plus[1]], [2.6, plus[2]], [2.8, plus[2]]];
        if (saves) stops.push([3.25, save], [3.45, save]);
        stops.push([3.75, run], [4.05, run], [4.6, [1.05, 0.6]]);
        /** @type {[number, HTMLElement][]} */
        const clicks = [[CLICK[0], plus[0]], [CLICK[1], plus[1]], [CLICK[2], plus[2]]];
        if (saves) clicks.push([SAVE, save]);
        clicks.push([RUN, run]);
        move(t, stops, clicks);
      },
    };
  },

  activity(stage) {
    const rows = $$(stage, '.lp-arow'); // newest on top; the oldest two are there from the start
    const AT = [2.1, 1.35, 0.6, -1, -1];
    return {
      took: 3.6,
      draw(t) {
        const here = AT.map((at) => eo((t - at) / 0.45));
        const h = rows[0].offsetHeight;
        rows.forEach((r, i) => {
          // It sits below the rows above it that have arrived.
          const missing = here.slice(0, i).reduce((n, p) => n + 1 - p, 0);
          r.style.transform = `translateY(${-h * (missing + (1 - here[i]) * 0.7)}px)`;
          r.style.opacity = String(here[i]);
          const lit = i < 3 && t > AT[i] ? 0.16 * (1 - cl((t - AT[i] - 0.4) / 1)) : 0;
          r.style.backgroundColor = lit ? `rgb(52 211 153 / ${lit})` : '';
        });
      },
    };
  },

  page(stage) {
    const img = $(stage, 'img');
    let glide = 0;
    return {
      took: Infinity, // it follows the scroll, catching up smoothly
      draw(t, u) {
        glide = lerp(glide, u, 0.08);
        const k = eio(glide * 0.75 + cl(t / 6) * 0.25);
        const near = lerp(1.35, 1, eo(t / 1.6));
        img.style.transform = `perspective(1900px) rotateX(${lerp(34, 20, k)}deg) rotateZ(${lerp(-13, -7, k)}deg) scale(${near * lerp(1.15, 0.92, k)}) translate(${lerp(15, -15, k)}%, ${lerp(5, -10, k)}%)`;
        img.style.opacity = String(cl(t / 0.4));
      },
    };
  },
};

/** The heading: alone in the middle and large, then up to its place as the scene zooms in under it. @param {HTMLElement} act @param {number} t */
function lead(act, t) {
  const copy = $(act, '.lp-act-copy');
  const [title, sub] = [$(copy, 'h2'), $(copy, 'p')];
  const stage = $(act, '.lp-stage');
  if (act.dataset.scene === 'page') {
    slam(title, t - 0.35, 1.6);
    slam(sub, t - 0.6, 1.4);
    return;
  }
  const up = eio((t - LEAD + 0.15) / 0.5);
  const middle = act.offsetHeight / 2 - (copy.offsetTop + title.offsetHeight / 2);
  slam(title, t, 1.9);
  copy.style.transform = up < 1 ? `translateY(${middle * (1 - up)}px) scale(${lerp(1.25, 1, up)})` : '';
  sub.style.opacity = String(cl((t - LEAD - 0.2) / 0.3));
  const p = eo((t - LEAD) / 0.55);
  place(stage, { y: 40 * (1 - p), s: lerp(1.22, 1, p), o: cl((t - LEAD) / 0.15), blur: 16 * (1 - p) });
}

/**
 * Runs the film while the window has room for it, and returns what finds where each act starts.
 * @param {HTMLElement} landing
 */
export function film(landing) {
  const strip = $(landing, '.lp-film');
  const reel = $(strip, '.lp-reel');
  const room = matchMedia('(min-height: 520px)');
  /** @type {{ el: HTMLElement, clock: number, took: number, draw: (t: number, u: number) => void, asDrawn: string }[] | null} */
  let acts = null;
  let [raf, last, drawn] = [0, 0, ''];

  const frame = (/** @type {number} */ now) => {
    raf = requestAnimationFrame(frame);
    const dt = Math.min(0.1, (now - last) / 1000); // a hidden tab doesn't skip ahead
    last = now;
    const box = strip.getBoundingClientRect();
    const each = (strip.offsetHeight - reel.offsetHeight) / acts.length;
    if (each <= 0) return; // signed in: the landing isn't on the page
    const s = -box.top / each;
    const on = s < -0.45 ? -1 : cl(Math.floor(s), 0, acts.length - 1);
    // Acts scrolled past have ended, for whoever scrolls back up; those still to come start over.
    acts.forEach((a, i) => {
      if (i < on) a.clock = a.took + LEAD;
      else if (i > on) a.clock = 0;
      else a.clock = Math.min(a.clock + dt, a.took + LEAD);
    });
    const u = on < 0 ? 0 : cl(s - on);
    const size = `${innerWidth}x${innerHeight}`;
    const key = on < 0 ? 'none' : `${on} ${acts[on].clock} ${u} ${size}`;
    if (key === drawn && on !== acts.length - 1) return;
    drawn = key;
    landing.dataset.act = on < 0 ? '' : acts[on].el.dataset.scene;
    acts.forEach((a, i) => {
      a.el.classList.toggle('live', i === on);
      if (i !== on) a.el.removeAttribute('style'); // however far out it was
    });
    if (on < 0) return;
    const { el, clock, draw } = acts[on];
    lead(el, clock);
    draw(Math.max(0, clock - LEAD), u);
    // It leaves through the camera, as the scroll takes it; the last one just scrolls away.
    const out = on < acts.length - 1 ? cl((u - 0.8) / 0.2) : 0;
    el.style.transform = out ? `scale(${1 + 0.9 * out ** 2})` : '';
    el.style.opacity = out ? String(1 - out) : '';
    el.style.filter = out ? `blur(${14 * out}px)` : '';
  };

  const start = () => {
    strip.classList.add('on');
    acts = $$(strip, '.lp-act').map((el) => {
      const stage = $(el, '.lp-stage');
      const asDrawn = stage.innerHTML;
      return { el, clock: 0, asDrawn, ...ACTS[el.dataset.scene](stage) };
    });
  };
  // Back to the acts as index.html has them, one after another.
  const stop = () => {
    cancelAnimationFrame(raf);
    raf = 0;
    strip.classList.remove('on');
    for (const { el, asDrawn } of acts) {
      $(el, '.lp-stage').innerHTML = asDrawn;
      el.classList.remove('live');
      for (const e of [el, ...$$(el, '.lp-act-copy, .lp-act-copy *, .lp-stage')]) e.removeAttribute('style');
    }
    acts = null;
    drawn = '';
  };

  let near = false;
  const update = () => {
    if (room.matches && !acts) start();
    else if (!room.matches && acts) stop();
    if (acts && near && !raf) {
      last = performance.now();
      raf = requestAnimationFrame(frame);
    } else if (raf && !near) {
      cancelAnimationFrame(raf);
      raf = 0;
    }
  };
  room.addEventListener('change', update);
  new IntersectionObserver(([e]) => ((near = e.isIntersecting), update())).observe(strip);
  update();

  // Where the page stops for each act, for the scroll hint.
  return () => {
    const top = strip.getBoundingClientRect().top + scrollY;
    if (!acts) return $$(strip, '.lp-act').map((a) => a.getBoundingClientRect().top + scrollY);
    const each = (strip.offsetHeight - reel.offsetHeight) / acts.length;
    return acts.map((_, i) => top + i * each + 2);
  };
}
