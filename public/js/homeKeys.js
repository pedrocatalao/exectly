// The main page's keyboard and pointer: Tab between panes, arrows within them, Enter and Escape, typing to search, and the entry a click picked.

import { RUN_FILTERS } from './activity.js';
import { h, icon, state } from './core.js';
import { ENTRY, showWhole } from './data.js';
import { narrowScreen } from './home.js';
import { here, navigate } from './router.js';

/**
 * Builds this part of the main page into `page`, which renderHome (home.js) shares between its parts:
 * what's selected and the data, as properties (`page.sel`), and each part's elements and functions.
 */
export function buildKeyboard(page) {
  const { alive, hasWorkflows, inOrg, needle, quietSelect, setLevel } = page;
  let activePane = null; // 'nav' | 'wfs' | 'runs', once a key picks one
  let navCol = 'orgs'; // the left pane's column the arrows move in
  page.runKey = null; // the run picked in the activity table, by the arrows or a click (it waves like a selection)
  page.clicked = null; // { el, key, pane }: the entry a click landed on, shown whole once the click is done
  let hereAtDown = ''; // the address when it was pressed: a click that changes it picks through the router, later
  /** Select from a key: no history entry. */
  const kbSelect = (next) => {
    page.armed = false;
    if ('wf' in next) page.autoWf = null;
    quietSelect({ ...page.sel, ...next });
    requestAnimationFrame(() => showCursor());
  };
  const paneEls = () => ({ nav: page.navPane, wfs: page.wfPane, runs: page.runPane });
  /** Draw the active pane and its cursor; from a key, also scroll the cursor into view. */
  const showCursor = (scroll = true) => {
    for (const [name, el] of Object.entries(paneEls())) el.classList.toggle('kbd-active', name === activePane);
    for (const col of page.navPane.querySelectorAll('.col')) col.classList.toggle('kbd-col', col.classList.contains(navCol));
    for (const tr of page.tbody.children) tr.classList.toggle('kbd-cursor', tr.dataset.key === page.runKey);
    page.runFlow.update();
    const el =
      activePane === 'nav' ? page.navPane.querySelector(`.col.${navCol} .nav-item.on`) : activePane === 'wfs' ? page.wfList.querySelector('.wf-item.on') : activePane === 'runs' ? page.tbody.querySelector('tr.kbd-cursor') : null;
    if (!scroll) return;
    // At once, not smoothly: a held arrow key moves the cursor faster than a smooth scroll can follow.
    if (el) showWhole(el);
  };
  const entryKey = (el) => el.dataset.key || el.getAttribute('href') || '';
  /** The entry a click landed on, shown whole: its list scrolls up or down just enough, nothing else moves. */
  const showClicked = () => {
    const c = page.clicked;
    page.clicked = null;
    if (!c) return;
    showCursor(false);
    // Drawn again since the click? The same entry, by its key.
    const el = c.el.isConnected ? c.el : [...c.pane.querySelectorAll(ENTRY)].find((x) => entryKey(x) === c.key);
    if (el) showWhole(el);
  };
  const activate = (pane) => {
    page.root.classList.add('kbd');
    if (pane === 'nav' && activePane !== 'nav') navCol = page.sel.repo ? 'repos' : 'orgs';
    activePane = pane;
    if (narrowScreen.matches) setLevel(pane);
    showCursor();
  };
  const step = (list, current, d) => {
    const i = list.indexOf(current);
    return list[i < 0 ? (d > 0 ? 0 : list.length - 1) : Math.min(list.length - 1, Math.max(0, i + d))];
  };
  const arrow = (key) => {
    const d = key === 'ArrowDown' || key === 'ArrowRight' ? 1 : -1;
    const across = key === 'ArrowLeft' || key === 'ArrowRight';
    if (activePane === 'nav') {
      if (across) return ((navCol = d > 0 ? 'repos' : 'orgs'), showCursor());
      if (navCol === 'orgs') {
        const org = step([null, ...state.me.accounts.map((a) => a.login)], page.sel.org, d);
        if (org !== page.sel.org) kbSelect({ org, repo: null, wf: null, chain: null });
      } else {
        const repo = step([null, ...inOrg().filter(hasWorkflows).map((r) => r.id)], page.sel.repo, d);
        if (repo !== page.sel.repo) kbSelect({ repo, wf: null, chain: null });
      }
    } else if (activePane === 'wfs') {
      if (across) return page.setShow(step(['', 'scheduled', 'chained'], page.sel.show, d));
      // Each workflow is a stop, and so is each chain on a line under it (its flow opens below).
      const stops = [...page.wfList.children].flatMap((it) => {
        const wf = Number(it.dataset.wf);
        return [`${wf}:`, ...[...it.querySelectorAll('.sched-line [data-chain]')].map((c) => `${wf}:${c.dataset.chain}`)];
      });
      const onLine = page.sel.chain && page.wfList.querySelector(`.sched-line [data-chain="${page.sel.chain}"]`);
      const next = step(stops, `${page.sel.wf}:${onLine ? page.sel.chain : ''}`, d);
      if (next) {
        const [wf, chain] = next.split(':').map((x) => Number(x) || null);
        if (wf !== page.sel.wf || chain !== (onLine ? page.sel.chain : null)) kbSelect({ wf, chain });
      }
    } else if (activePane === 'runs') {
      if (across) return page.setStatus(step(RUN_FILTERS.map(([k]) => k), page.sel.status, d));
      const key = step([...page.tbody.children].map((tr) => tr.dataset.key), page.runKey, d);
      if (key) ((page.runKey = key), showCursor());
    }
  };
  const enter = () => {
    if (activePane === 'wfs') {
      // Its schedule, or a new one (as its Schedule button would).
      const item = page.wfList.querySelector('.wf-item.on');
      const a = item?.querySelector('a[href^="/s/"]') || item?.querySelector('a[href^="/new"]');
      if (a) navigate(a.getAttribute('href'));
    } else if (activePane === 'runs') {
      const tr = page.tbody.querySelector('tr.kbd-cursor');
      const gh = tr?.querySelector('a[target="_blank"]');
      const ours = tr?.querySelector('a[href^="/s/"]');
      if (gh) window.open(gh.href, '_blank', 'noopener');
      else if (ours) navigate(ours.getAttribute('href'));
    }
  };
  /** Esc: the search, then the chain, then the workflow, then the repo. */
  const back = () => {
    if (page.runFlow.stepsOpen) return page.runFlow.closeSteps();
    if (search.value) {
      search.value = '';
      search.dispatchEvent(new Event('input'));
    } else if (page.sel.chain) kbSelect({ chain: null });
    else if (page.sel.wf) kbSelect({ wf: null });
    else if (page.sel.repo) kbSelect({ repo: null });
  };
  const onKey = (ev) => {
    if (ev.defaultPrevented || ev.target === search || ev.metaKey || ev.ctrlKey || ev.altKey) return;
    if (ev.target.closest?.('input, textarea, select, [contenteditable]')) return;
    const k = ev.key;
    if (k === 'Tab') {
      ev.preventDefault();
      const order = ['nav', 'wfs', 'runs'];
      return activate(activePane ? order[(order.indexOf(activePane) + (ev.shiftKey ? 2 : 1)) % 3] : 'wfs');
    }
    if (k.startsWith('Arrow')) {
      ev.preventDefault();
      if (!activePane) return activate('wfs');
      page.root.classList.add('kbd');
      return arrow(k);
    }
    if (k === 'Escape') return void (ev.preventDefault(), back());
    if (k === 'Enter') {
      if (!activePane || ev.target.closest('a, button')) return;
      return void (ev.preventDefault(), enter());
    }
    if (k === '/') return void (ev.preventDefault(), search.focus());
    // Typing anywhere goes to the search, the first letter included.
    if (k.length === 1 && k !== ' ') {
      ev.preventDefault();
      search.focus();
      search.value += k;
      search.dispatchEvent(new Event('input'));
    }
  };
  // A click makes its pane the active one, shown as the keyboard shows it, with the cursor
  // where it landed: the arrows go on from there.
  const onPointer = (ev) => {
    const pane = ev.target.closest?.('.pane');
    if (!pane) return;
    page.root.classList.add('kbd');
    activePane = pane === page.navPane ? 'nav' : pane === page.wfPane ? 'wfs' : 'runs';
    if (activePane === 'nav') navCol = ev.target.closest('.col.repos') ? 'repos' : 'orgs';
    const tr = activePane === 'runs' && ev.target.closest('tbody tr[data-key]');
    if (tr) page.runKey = tr.dataset.key;
    // No scrolling here: the old cursor scrolled into view would move the list under the pointer
    // before the click lands, and the click would pick whatever moved there. Once it has landed and
    // picked an entry, that entry scrolls fully into view (a switch, a button or a link scrolls nothing).
    const control = ev.target.closest('a:not(.nav-item), button, input, select, label');
    const entry = !control && ev.target.closest(ENTRY);
    page.clicked = entry ? { el: entry, key: entryKey(entry), pane } : null;
    hereAtDown = here();
    showCursor(false);
  };
  const onClickDone = () => {
    // A click that changed the address is picked a moment later, and select() reveals it then: scrolling
    // now would go to the old cursor. One that didn't (a run row, or what was picked already) is here now.
    if (!page.clicked || here() !== hereAtDown) return;
    requestAnimationFrame(showClicked);
  };
  const autoPick = (items) => {
    if (!page.armed || !needle()) return;
    const only = items.length === 1 ? Number(items[0].dataset.wf) || null : null;
    let wf = page.sel.wf;
    if (only && (!page.sel.wf || page.sel.wf === page.autoWf)) wf = only;
    else if (!only && page.sel.wf && page.sel.wf === page.autoWf) wf = null;
    if (wf === page.sel.wf) return;
    page.autoWf = wf;
    queueMicrotask(() => alive() && quietSelect({ ...page.sel, wf }));
  };
  const search = h('input', { type: 'search', class: 'search', placeholder: 'Search workflows', 'aria-label': 'Search workflows by name, organization, repository or file', autocomplete: 'off', spellcheck: 'false' });
  search.addEventListener('input', () => {
    page.armed = true;
    // The search's own pick goes; it comes back if the new search still leaves one workflow.
    const wf = page.sel.wf && page.sel.wf === page.autoWf ? null : page.sel.wf;
    page.autoWf = null;
    quietSelect({ ...page.sel, q: search.value, wf });
    // On a narrow screen, show the workflows it filters.
    if (narrowScreen.matches && page.level === 'nav') setLevel('wfs');
  });
  search.addEventListener('keydown', (ev) => {
    if (ev.key === 'Tab') {
      ev.preventDefault();
      search.blur();
      return activate(activePane || 'wfs');
    }
    if (ev.key !== 'Escape') return;
    ev.preventDefault();
    if (!search.value) return search.blur();
    search.value = '';
    search.dispatchEvent(new Event('input'));
  });
  const backTo = (lvl, label) => h('button', { class: 'btn icon-btn back', type: 'button', 'aria-label': label, title: label, onclick: () => setLevel(lvl) }, icon('back', 'glyph'));

  Object.assign(page, { showClicked, onKey, onPointer, onClickDone, autoPick, search, backTo });
}
