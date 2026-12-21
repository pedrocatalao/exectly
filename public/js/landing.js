// The landing page's motion: the hero's race once on load, and each chapter's scene once, as it scrolls
// into view. index.html draws every scene as it ends (what search engines, people without JavaScript and
// people who ask for reduced motion see); this rewinds a scene and plays it. Also keeps the sign-in in
// sight: the header shows its own button once the hero's has scrolled away.

const landing = document.querySelector('.landing');
const still = matchMedia('(prefers-reduced-motion: reduce)').matches;

/** @param {number} ms */
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Resolves the first time at least `share` of `el` is on screen, or in the part of it `margin` leaves.
 * @param {Element} el @param {number} share @param {string} [margin]
 */
const seen = (el, share, margin = '0px') =>
  new Promise((resolve) => {
    const io = new IntersectionObserver(
      (entries) => {
        if (!entries.some((e) => e.isIntersecting)) return;
        io.disconnect();
        resolve(undefined);
      },
      { threshold: share, rootMargin: margin },
    );
    io.observe(el);
  });

/**
 * The "scroll down" hint near the window's bottom: it fades while the page scrolls, and comes back once
 * scrolling has stopped for a moment, if there's still more than half a screen below. Once someone has
 * reached the end, they know what's there: it stays away. A click goes to the next chapter (or the
 * questions) below the header.
 */
function scrollHint() {
  const wrap = landing.querySelector('.lp-scroll-wrap');
  const hint = wrap?.querySelector('.lp-scroll');
  if (!(wrap instanceof HTMLElement) || !hint) return;
  wrap.hidden = false;

  const moreBelow = () => document.documentElement.scrollHeight - (scrollY + innerHeight) > innerHeight / 2;
  let reachedEnd = false;
  const settle = () => {
    reachedEnd ||= !moreBelow();
    landing.classList.toggle('scrolled', reachedEnd);
  };
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let quiet;
  addEventListener(
    'scroll',
    () => {
      landing.classList.add('scrolled');
      reachedEnd ||= !moreBelow();
      clearTimeout(quiet);
      quiet = setTimeout(settle, 2000);
    },
    { passive: true },
  );
  addEventListener('resize', settle);

  const stops = [...landing.querySelectorAll('.lp-chapter, .lp-faq')];
  hint.addEventListener('click', (e) => {
    const below = landing.querySelector('.lp-top')?.getBoundingClientRect().bottom ?? 0;
    const next = stops.find((s) => s.getBoundingClientRect().top > below + 24);
    if (!next) return;
    e.preventDefault();
    next.scrollIntoView({ behavior: still ? 'auto' : 'smooth', block: 'start' });
  });
  settle();
}

function keepSignInInSight() {
  const top = landing.querySelector('.lp-top');
  const cta = landing.querySelector('#lp-hero-cta');
  if (!top || !cta) return;
  const header = /** @type {HTMLElement} */ (top).offsetHeight;
  new IntersectionObserver(([e]) => top.classList.toggle('stuck', !e.isIntersecting), { rootMargin: `-${header}px 0px 0px 0px` }).observe(cta);
}

/** The header's logo is large at the very top; style.css swaps it for the header-sized one once the page scrolls. */
function bigLogoAtTop() {
  const top = landing.querySelector('.lp-top');
  if (!top) return;
  /** @type {boolean | undefined} */
  let was;
  const update = () => {
    const atTop = scrollY <= 24;
    if (atTop === was) return;
    if (was !== undefined) top.classList.add('ready'); // the first change plays; the page's first state doesn't
    was = atTop;
    top.classList.toggle('at-top', atTop);
  };
  addEventListener('scroll', update, { passive: true });
  update();
}

/** A link to a question in the FAQ (the hero's "Why is GitHub late?", or an address with #why-late) opens it. */
function openLinkedQuestions() {
  /** @param {string} hash */
  const open = (hash) => {
    const target = hash.length > 1 && document.getElementById(decodeURIComponent(hash.slice(1)));
    if (target instanceof HTMLDetailsElement) target.open = true;
  };
  // On the click, before the browser scrolls, so it scrolls to the question already open; again when the
  // address changes some other way (back, forward), and once for the address the page opened with.
  landing.addEventListener('click', (e) => {
    const link = e.target instanceof Element && e.target.closest('a[href^="#"]');
    if (link) open(link.getAttribute('href'));
  });
  addEventListener('hashchange', () => open(location.hash));
  open(location.hash);
}

/** The schedule's preview lists the next three weekdays, as the form would. */
function nextWeekdays() {
  const items = landing.querySelectorAll('.lp-next li');
  const day = new Date();
  day.setHours(9, 0, 0, 0);
  for (const li of items) {
    do day.setDate(day.getDate() + 1);
    while (day.getDay() === 0 || day.getDay() === 6);
    li.textContent = `${day.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' })}, 09:00`;
  }
}

/** A run due at 09:00: GitHub's bar crawls to +47 min while Exectly's fires at once. */
async function race() {
  const fig = /** @type {HTMLElement} */ (landing.querySelector('#lp-race'));
  const clock = /** @type {HTMLElement} */ (fig?.querySelector('.lp-clock'));
  const late = fig?.querySelector('.is-late .lp-delta');
  if (!fig || !clock || !late) return;
  const now = clock.querySelector('strong');
  const final = late.textContent;
  fig.classList.add('armed');
  late.textContent = '+0 min';
  now.textContent = '09:00';
  clock.hidden = false;
  await seen(fig, 0.5);
  await wait(300);
  fig.classList.add('play');
  void fig.offsetWidth; // the bars start from nothing
  fig.classList.remove('armed');
  for (let m = 1; m <= 47; m++) {
    await wait(2400 / 47);
    now.textContent = `09:${String(m).padStart(2, '0')}`;
    late.textContent = `+${m} min`;
  }
  late.textContent = final;
}

/** @param {Element} chapter */
async function story(chapter) {
  const scene = chapter.querySelector('.lp-scene');
  const play = SCENES[/** @type {HTMLElement} */ (chapter).dataset.scene]?.(scene);
  if (!scene || !play) return;
  chapter.classList.add('armed');
  // Once most of the scene is clear of the screen's bottom edge, so it doesn't play out of sight below.
  await seen(scene, 0.6, '0px 0px -15% 0px');
  chapter.classList.remove('armed');
  await play();
}

/** Each scene rewinds when set up, and returns what plays it. @type {Record<string, (scene: Element) => () => Promise<void>>} */
const SCENES = {
  schedule(scene) {
    const typed = scene.querySelector('.lp-typed');
    const cron = typed.textContent;
    scene.classList.add('rewound');
    typed.textContent = '';
    return async () => {
      await wait(500);
      scene.classList.add('typing');
      for (const ch of cron) {
        typed.textContent += ch;
        await wait(110);
      }
      scene.classList.remove('typing');
      await wait(250);
      scene.classList.remove('rewound');
    };
  },

  chain(scene) {
    const status = scene.querySelector('.lp-chain-status');
    const done = status.innerHTML;
    const steps = [...scene.querySelectorAll('.lp-dot.lp-done')].map((dot) => ({ dot, name: dot.parentElement.querySelector('text').textContent }));
    scene.classList.add('rewound');
    for (const { dot } of steps) dot.classList.remove('lp-done');
    status.textContent = 'ready';
    return async () => {
      await wait(300);
      scene.classList.remove('rewound');
      await wait(1300);
      for (const { dot, name } of steps) {
        dot.classList.add('lp-running');
        status.replaceChildren('running ', Object.assign(document.createElement('b'), { textContent: name }));
        await wait(900);
        dot.classList.replace('lp-running', 'lp-done');
      }
      status.innerHTML = done;
    };
  },

  activity(scene) {
    const rows = [...scene.querySelectorAll('.lp-run')].reverse(); // the oldest arrives first, the newest lands on top
    const first = scene.querySelector('.lp-first');
    const [cls, text] = [first.className, first.textContent];
    scene.classList.add('rewound');
    first.className = 'pill warn lp-first';
    first.textContent = 'running';
    return async () => {
      await wait(300);
      for (const row of rows) {
        row.classList.add('in');
        await wait(220);
      }
      await wait(1600);
      first.className = cls;
      first.textContent = text;
      scene.classList.remove('rewound');
      for (const row of rows) row.classList.remove('in');
    };
  },
};

if (landing) {
  keepSignInInSight();
  bigLogoAtTop();
  scrollHint();
  openLinkedQuestions();
  nextWeekdays();
  if (!still) {
    race();
    for (const chapter of landing.querySelectorAll('.lp-chapter')) story(chapter);
  }
}
