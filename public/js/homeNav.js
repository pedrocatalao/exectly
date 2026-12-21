// The main page's left pane: organizations and repositories, and the Forks filter.

import { syncRows } from './activity.js';
import { avatar, h, icon, state } from './core.js';
import { route } from './router.js';

/**
 * Builds this part of the main page into `page`, which renderHome (home.js) shares between its parts:
 * what's selected and the data, as properties (`page.sel`), and each part's elements and functions.
 */
export function buildNavPane(page) {
  const { allInOrg, hasWorkflows, inOrg, link, notifyLink, progress, search } = page;
  const orgList = h('div', { class: 'nav-list' });
  const repoList = h('div', { class: 'nav-list' });
  const toggles = h('span', { class: 'chips tight' }); // Forks
  const navPane = h(
    'section',
    { class: 'pane nav-pane', 'aria-label': 'Organizations and repositories' },
    // One title across both columns, from the pane's left edge, like the other panes'.
    h(
      'div',
      { class: 'col-title' },
      h('span', {}, 'Repositories'),
      h(
        'span',
        { class: 'chips tight' },
        h('a', { class: 'chip org-add', href: state.me.install_url, target: '_blank', rel: 'noopener', title: 'Add an organization or account: install the GitHub App on it' }, 'Add org'),
        toggles,
      ),
    ),
    h(
      'div',
      { class: 'nav-cols' },
      h('div', { class: 'col orgs', 'aria-label': 'Organizations' }, orgList),
      h('div', { class: 'col repos' }, repoList),
    ),
  );
  const searchBox = h('label', { class: 'search-box top-search' }, icon('search', 'glyph'), search);
  const drawNav = (animate = false) => {
    drawToggles(); // the forks count follows the organization
    notifyLink.href = page.sel.org ? `/notify?org=${encodeURIComponent(page.sel.org)}` : '/notify';
    // A row drawn the same as the one shown is kept as it is: replacing the row under the pointer
    // drops its hover, so it would blink on every refresh.
    const keyed = (list, key, el) => {
      el.dataset.key = key;
      const shown = [...list.children].find((c) => c.dataset.key === key);
      return shown && shown.outerHTML === el.outerHTML ? shown : el;
    };
    syncRows(
      orgList,
      [
        keyed(orgList, 'all', link({ org: null, repo: null, wf: null, chain: null }, null, `nav-item${page.sel.org ? '' : ' on'}`, icon('all'), h('span', { class: 'label' }, 'All'))),
        ...state.me.accounts.map((a) => keyed(orgList, String(a.id), link({ org: a.login, repo: null, wf: null, chain: null }, null, `nav-item${page.sel.org === a.login ? ' on' : ''}`, avatar(a.avatar_url), h('span', { class: 'label', title: a.login }, a.login)))),
      ],
      false,
    );
    if (search.value !== page.sel.q) search.value = page.sel.q;
    const repos = inOrg().filter(hasWorkflows);
    // Keyed, so a filter or another organization slides the list like the workflows and runs.
    syncRows(
      repoList,
      [
        keyed(repoList, 'all', link({ repo: null, wf: null, chain: null }, 'wfs', `nav-item${page.sel.repo ? '' : ' on'}`, h('span', { class: 'label' }, 'All repositories'))),
        ...repos.map((r) =>
          keyed(
            repoList,
            String(r.id),
            link({ repo: r.id, wf: null, chain: null }, 'wfs', `nav-item${page.sel.repo === r.id ? ' on' : ''}`, h('span', { class: 'label repo-name', title: r.full_name }, h('span', { class: 'owner' }, `${r.owner}/`), r.name)),
          ),
        ),
        ...(!repos.length
          ? [keyed(repoList, 'empty', h('p', { class: 'muted small pane-empty' }, progress.busy ? 'Looking for workflows…' : allInOrg().length ? 'No repositories with workflows here.' : 'No repositories here yet.'))]
          : []),
      ],
      animate,
    );
  };
  // Forks in the organization picked, shown or not.
  // Kept as they are when nothing about them changed, like the rows above (a hovered chip would blink).
  const drawToggles = () => {
    const chips = repoFilterToggles(page.filters, page.onToggle, { forks: allInOrg().filter((r) => r.fork).length });
    const html = (els) => els.map((el) => el.outerHTML).join('');
    if (html(chips) !== html([...toggles.children])) toggles.replaceChildren(...chips);
  };

  Object.assign(page, { navPane, searchBox, drawNav, drawToggles });
}

// Repo filters, remembered in this browser. A repo a filter hides isn't loaded.
const REPO_FILTERS = [{ key: 'forks', label: 'Forks', title: 'Repositories forked from another one', matches: (r) => r.fork, default: false }];

const FILTERS_KEY = 'exectly.filters';

function repoFilterState() {
  let saved = {};
  try {
    saved = JSON.parse(localStorage.getItem(FILTERS_KEY) || '{}');
  } catch {
    // defaults
  }
  return Object.fromEntries(REPO_FILTERS.map((f) => [f.key, typeof saved[f.key] === 'boolean' ? saved[f.key] : f.default]));
}

export function applyRepoFilters(repos) {
  const on = repoFilterState();
  const hidden = {};
  const shown = repos.filter((r) => {
    const f = REPO_FILTERS.find((f) => !on[f.key] && f.matches(r));
    if (f) hidden[f.key] = (hidden[f.key] || 0) + 1;
    return !f;
  });
  return { shown, hidden, on };
}

/** The repo filters as chips, each with how many repositories it covers (`counts`, by key), like Scheduled's. */
function repoFilterToggles({ on }, onChange = route, counts = {}) {
  return REPO_FILTERS.map((f) =>
    h(
      'button',
      {
        type: 'button',
        class: `chip toggle${on[f.key] ? ' on' : ''}`,
        'aria-pressed': String(on[f.key]),
        title: `${f.title}: ${on[f.key] ? 'shown' : 'hidden'}`,
        onclick: () => {
          try {
            localStorage.setItem(FILTERS_KEY, JSON.stringify({ ...on, [f.key]: !on[f.key] }));
          } catch {
            // not remembered, still applied below
          }
          onChange();
        },
      },
      f.label,
      counts[f.key] != null && h('span', { class: 'count' }, String(counts[f.key])),
    ),
  );
}
