// The page frame (top bar, footer), the signed-out page, and permission banners.

import { api, app, landing, avatar, h, listWords, logo, state } from './core.js';
import { forgetActions, reconnectLive } from './data.js';
import { accountDialog } from './dialogs.js';
import { rememberSignedIn, route } from './router.js';

/**
 * Page frame: the top bar, with `status` (when the page last updated, and its
 * refresh button) next to the account, and the content below.
 *
 * @param {{ status?: Node, search?: Node }} parts
 * @param {...any} content
 */
export function shell({ status, search } = {}, ...content) {
  const quiet = state.quietSeq === state.renderSeq && app.querySelector('main');
  if (quiet && content.length === 1 && content[0]?.classList?.contains('loading')) return;
  const me = state.me;
  const scrollY = window.scrollY;
  app.replaceChildren(
    h(
      'header',
      { class: `top${search ? ' with-search' : ''}` },
      h('a', { class: 'brand', href: '#/' }, logo(), h('span', { class: 'brand-name' }, 'Exectly.at')),
      search || h('div', { class: 'spacer' }),
      h(
        'div',
        { class: 'top-right' },
        status,
        h(
          'button',
          { class: 'user', type: 'button', title: 'Your account', onclick: () => accountDialog(me.user) },
          avatar(me.user.avatar_url),
          h('span', {}, me.user.login),
        ),
        h('form', { method: 'post', action: '/auth/logout', onsubmit: forgetActions }, h('button', { class: 'btn ghost small' }, 'Sign out')),
      ),
    ),
    h('div', { class: 'layout' }, h('main', {}, permissionBanners(null), content)),
  );
  if (quiet) window.scrollTo(0, scrollY);
}

// The landing page is plain HTML in index.html, so search engines and AI
// crawlers read it without running this script. It's kept here to show again
// whenever nobody is signed in.
export function renderSignedOut() {
  rememberSignedIn(false);
  document.documentElement.classList.remove('signed-in');
  if (landing) app.replaceChildren(landing);
}

export function onboarding() {
  return h(
    'div',
    { class: 'card empty' },
    h('h1', {}, 'Install Exectly.at on GitHub'),
    h('p', { class: 'muted' }, 'Pick your account or an organization, and the repositories whose workflows you want to schedule.'),
    h('a', { class: 'btn primary', href: state.me.install_url, target: '_blank', rel: 'noopener' }, 'Install the App'),
    h('p', { class: 'hint' }, 'Back here afterwards? ', h('a', { href: '#/', onclick: refreshAccess }, 'Reload your accounts'), '.'),
  );
}

async function refreshAccess(ev) {
  ev?.preventDefault();
  state.me = await api('/me?refresh=1');
  state.repos = null;
  route({ quiet: true });
  reconnectLive();
}

export function workflowsHref(repo, w) {
  return `https://github.com/${repo.owner}/${repo.name}/actions/workflows/${w.path.split('/').pop()}`;
}

export function noReposCard(all) {
  return all.length
    ? h('div', { class: 'card empty' }, h('p', { class: 'muted' }, 'Every repository here is hidden by the filters above.'))
    : h('div', { class: 'card empty' }, h('p', { class: 'muted' }, 'No repositories here yet.'), h('a', { class: 'btn primary', href: state.me.install_url, target: '_blank', rel: 'noopener' }, 'Add repositories'));
}

const PERMISSION_LABELS = { contents: 'Contents', workflows: 'Workflows', pull_requests: 'Pull requests' };

/** Why Exectly can't change workflow files on this account yet, and the link that fixes it. */
export function editPermissionBanner(acct) {
  if (!acct?.missing_permissions?.length || !acct.fix) return null;
  const perms = listWords(acct.missing_permissions.map((p) => PERMISSION_LABELS[p] || p));
  const link = (label) => h('a', { class: 'btn small', href: acct.fix.url, target: '_blank', rel: 'noopener', onclick: () => (state.recheckAccess = true) }, label);
  if (acct.fix.kind === 'app') {
    return h(
      'div',
      { class: 'banner warn perm' },
      h('div', {}, h('strong', {}, 'Changing workflow files is off. '), `Exectly’s GitHub App doesn’t ask for ${perms} (read and write) yet. Its owner adds them in the App’s settings, then ${acct.login} accepts them.`),
      link('Open the App’s permissions'),
    );
  }
  const who = acct.type === 'Organization' ? `An owner of ${acct.login} accepts this on GitHub.` : 'You accept this on GitHub.';
  return h(
    'div',
    { class: 'banner warn perm' },
    h('div', {}, h('strong', {}, `Exectly needs new permissions on ${acct.login} `), `to change workflow files: ${perms} (read and write). ${who} This page updates when you’re back.`),
    link('Review and accept'),
  );
}

/**
 * On every page: accounts whose installation is missing what changing
 * workflow files needs, for people who could make such changes there.
 */
function permissionBanners(login) {
  return state.me.accounts
    .filter((a) => (!login || a.login === login) && (!state.repos || state.repos.some((r) => r.account_id === a.id && r.can_write)))
    .map(editPermissionBanner);
}
