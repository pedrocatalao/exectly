// The landing page: its motion (js/landingFilm.js), the header, the scroll hint and the questions. index.html
// draws everything as it ends, which is what search engines, people without JavaScript and people who ask for
// reduced motion see.

import { film, floats, heroLeaves, opening } from './landingFilm.js';

const landing = document.querySelector('.landing');
const still = matchMedia('(prefers-reduced-motion: reduce)').matches;

/**
 * The "scroll down" hint near the window's bottom: it fades while the page scrolls, and comes back once
 * scrolling has stopped for a moment, if there's still more than half a screen below. Once someone has
 * reached the end, they know what's there: it stays away. A click goes to the next act, or the questions.
 * @param {() => number[]} [acts] where the page stops for each act
 */
function scrollHint(acts) {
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

  hint.addEventListener('click', (e) => {
    const faq = landing.querySelector('.lp-faq').getBoundingClientRect().top + scrollY;
    const next = [...(acts?.() ?? [...landing.querySelectorAll('.lp-act')].map((a) => a.getBoundingClientRect().top + scrollY)), faq].find((y) => y > scrollY + 24);
    if (next === undefined) return;
    e.preventDefault();
    scrollTo({ top: next, behavior: still ? 'auto' : 'smooth' });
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

/** At the very top the header is empty, as the big name is right below; style.css brings its logo in once the page scrolls. */
function emptyHeaderAtTop() {
  const top = landing.querySelector('.lp-top');
  if (!top) return;
  /** @type {boolean | undefined} */
  let was;
  const update = () => {
    const atTop = scrollY <= 24;
    if (atTop === was) return;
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
    li.querySelector('b').textContent = day.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
  }
}

if (landing instanceof HTMLElement) {
  const hero = /** @type {HTMLElement} */ (landing.querySelector('.lp-hero'));
  keepSignInInSight();
  emptyHeaderAtTop();
  openLinkedQuestions();
  nextWeekdays();
  if (still) scrollHint();
  else {
    floats(hero);
    heroLeaves(hero);
    scrollHint(film(landing));
    // Its letters are measured, so once their font is there.
    if (document.documentElement.classList.contains('lp-intro')) document.fonts.ready.then(() => (scrollY < 10 ? opening(hero) : document.documentElement.classList.remove('lp-intro')));
  }
}
