// Confirm dialogs, and the account dialog.

import { api, avatar, h, toast } from './core.js';
import { forgetActions } from './data.js';
import { rememberSignedIn } from './router.js';

/**
 * Ask in a dialog, with a button per answer; resolves to the key of the one picked, or null.
 * `buttons`: [{ key, label, cls }], the last one first in reading order of importance (it's on the right).
 */
export function ask({ title, body, buttons, dismiss = 'Cancel' }) {
  return new Promise((resolve) => {
    let answer = null;
    const dialog = h(
      'dialog',
      { class: 'dialog ask' },
      h(
        'form',
        { method: 'dialog', onsubmit: (ev) => ev.preventDefault() },
        h('h2', {}, title),
        body,
        h(
          'div',
          { class: 'form-foot' },
          h('button', { class: 'btn ghost', type: 'button', onclick: () => dialog.close() }, dismiss),
          buttons.map((b) => h('button', { class: `btn ${b.cls || ''}`, type: 'button', onclick: () => ((answer = b.key), dialog.close()) }, b.label)),
        ),
      ),
    );
    dialog.addEventListener('close', () => {
      dialog.remove();
      resolve(answer);
    });
    document.body.append(dialog);
    dialog.showModal();
  });
}

/** Who's signed in: their GitHub profile, what Exectly keeps about them, and "Delete my data". */
export async function accountDialog(user) {
  const answer = await ask({
    title: 'Your account',
    body: [
      h('p', { class: 'account-who' }, avatar(user.avatar_url), h('strong', {}, user.login), ' · ', h('a', { href: `https://github.com/${user.login}`, target: '_blank', rel: 'noopener' }, 'GitHub profile ↗')),
      h('p', { class: 'muted' }, 'Exectly keeps your GitHub login, name and avatar, and your sign-in while it lasts. ', h('a', { href: '/privacy' }, 'What Exectly keeps, and for how long'), '.'),
    ],
    buttons: [{ key: 'delete', label: 'Delete my data', cls: 'danger' }],
    dismiss: 'Close',
  });
  if (answer !== 'delete') return;
  const sure = await ask({
    title: 'Delete your data?',
    body: [
      h('p', {}, 'Exectly forgets you and signs you out everywhere, and takes back the access you gave it on GitHub.'),
      h('p', { class: 'muted' }, 'Schedules, chains and channels belong to their GitHub account, not to you, so they stay. To delete those, uninstall the App from the account: they go 30 days later.'),
    ],
    buttons: [{ key: 'delete', label: 'Delete my data', cls: 'danger' }],
  });
  if (sure !== 'delete') return;
  try {
    await api('/me', { method: 'DELETE' });
  } catch (e) {
    toast(e.message, 'bad');
    return;
  }
  forgetActions();
  rememberSignedIn(false);
  location.href = '/';
}
