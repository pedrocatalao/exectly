// The API and who may do what: a person sees and changes only what GitHub lets them reach, and the
// answer GitHub gave is kept on the session for a few minutes.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { seal } from '../src/util.ts';
import { NOW, type World, account, schedule, signedIn, userCanSee, world } from './support/harness.ts';

/** Signed in as pat, who can read acme/site (10) and push to acme/app (11); acme/secret (12) is hidden. */
async function setup(t: { after(fn: () => void): void }): Promise<World & { cookie: string }> {
  const w = world();
  t.after(w.done);
  account(w);
  userCanSee(w, [
    { id: 10, name: 'site' },
    { id: 11, name: 'app', push: true },
    { id: 12, name: 'secret', pull: false },
  ]);
  return Object.assign(w, { cookie: await signedIn(w) });
}

/** acme/app's workflows on GitHub: deploy.yml, which can be dispatched with an optional input. */
function appWorkflows(w: World) {
  const yaml = 'on:\n  workflow_dispatch:\n    inputs:\n      env:\n        default: staging\njobs:\n  go:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo\n';
  w.github
    .on('GET /repos/acme/app/contents/.github/workflows', [{ type: 'file', name: 'deploy.yml', path: '.github/workflows/deploy.yml', sha: 'abc' }])
    .on('GET /repos/acme/app/actions/workflows', { total_count: 1, workflows: [{ id: 55, name: 'Deploy', path: '.github/workflows/deploy.yml', state: 'active', html_url: '' }] })
    .on('GET /repos/acme/app/git/blobs/abc', { content: Buffer.from(yaml).toString('base64'), encoding: 'base64' })
    .on('GET /repos/acme/app/actions/workflows/55/runs', { total_count: 0, workflow_runs: [] });
}

test('the repos are the ones GitHub lists for the person, with whether they can push', async (t) => {
  const w = await setup(t);
  const res = await w.request('/api/repos', { cookie: w.cookie });
  const { repos } = (await res.json()) as { repos: { id: number; can_write: boolean }[] };
  assert.deepEqual(repos.map((r) => [r.id, r.can_write]), [
    [10, false],
    [11, true],
  ]);
});

test('what GitHub said is reused for a few minutes, and asked again on ?refresh', async (t) => {
  const w = await setup(t);
  await w.request('/api/repos', { cookie: w.cookie });
  await w.request('/api/repos', { cookie: w.cookie });
  assert.equal(w.github.made('GET /user/installations').filter((s) => s.endsWith('/installations')).length, 1);
  await w.request('/api/repos?refresh', { cookie: w.cookie });
  assert.equal(w.github.made('GET /user/installations').filter((s) => s.endsWith('/installations')).length, 2);
});

test('a change from another site is refused, even with the session cookie', async (t) => {
  const w = await setup(t);
  const id = schedule(w, { repo_id: 11, repo: 'app' });
  for (const origin of ['https://evil.test', 'null']) {
    const res = await w.request(`/api/schedules/${id}`, { method: 'DELETE', cookie: w.cookie, headers: { origin } });
    assert.equal(res.status, 403);
  }
  assert.equal(w.db.rows(`SELECT * FROM schedules`).length, 1);
});

test('schedules in repos the person can’t see are neither listed nor reachable', async (t) => {
  const w = await setup(t);
  const seen = schedule(w);
  const hidden = schedule(w, { repo_id: 12, repo: 'secret' });
  const elsewhere = schedule(w, { repo_id: 99, repo: 'other' });

  const res = await w.request('/api/schedules', { cookie: w.cookie });
  const { schedules } = (await res.json()) as { schedules: { id: number }[] };
  assert.deepEqual(schedules.map((s) => s.id), [seen]);
  for (const id of [hidden, elsewhere]) {
    assert.equal((await w.request(`/api/schedules/${id}`, { cookie: w.cookie })).status, 404);
    assert.equal((await w.request(`/api/schedules/${id}`, { method: 'DELETE', cookie: w.cookie })).status, 404);
  }
  assert.equal(w.db.rows(`SELECT * FROM schedules`).length, 3);
});

test('changing a schedule needs push access to its repo', async (t) => {
  const w = await setup(t);
  const readOnly = schedule(w);
  const writable = schedule(w, { repo_id: 11, repo: 'app' });

  assert.equal((await w.request(`/api/schedules/${readOnly}`, { method: 'DELETE', cookie: w.cookie })).status, 403);
  assert.equal((await w.request(`/api/schedules/${readOnly}`, { method: 'PATCH', cookie: w.cookie, json: { enabled: false } })).status, 403);
  assert.equal((await w.request(`/api/schedules/${readOnly}/run`, { method: 'POST', cookie: w.cookie })).status, 403);
  assert.equal((await w.request(`/api/schedules/${writable}`, { method: 'DELETE', cookie: w.cookie })).status, 200);
  assert.deepEqual(w.db.rows(`SELECT id FROM schedules`), [{ id: readOnly }]);
  assert.deepEqual(w.github.made('/dispatches'), []);
});

test('a new schedule is checked against the workflow on GitHub, saved, and put on the clock', async (t) => {
  const w = await setup(t);
  appWorkflows(w);
  const base = { repo_id: 11, workflow_id: 55, cron: '30 6 * * 1-5', timezone: 'Europe/Lisbon' };

  assert.equal((await w.request('/api/schedules', { cookie: w.cookie, json: { ...base, repo_id: 10 } })).status, 403);
  assert.equal((await w.request('/api/schedules', { cookie: w.cookie, json: { ...base, repo_id: 12 } })).status, 404);
  assert.equal((await w.request('/api/schedules', { cookie: w.cookie, json: { ...base, workflow_id: 56 } })).status, 400);
  assert.equal((await w.request('/api/schedules', { cookie: w.cookie, json: { ...base, cron: 'every day' } })).status, 400);
  assert.equal(w.db.rows(`SELECT * FROM schedules`).length, 0);

  const res = await w.request('/api/schedules', { cookie: w.cookie, json: { ...base, inputs: { env: 'prod' }, tags: ['nightly'] } });
  assert.equal(res.status, 201);
  const [s] = w.db.rows<{ workflow_path: string; ref: string; inputs_json: string; tags_json: string; next_run_at: number; created_by: number }>(`SELECT * FROM schedules`);
  assert.equal(s.workflow_path, '.github/workflows/deploy.yml');
  assert.equal(s.ref, 'main');
  assert.deepEqual(JSON.parse(s.inputs_json), { env: 'prod' });
  assert.deepEqual(JSON.parse(s.tags_json), ['nightly']);
  assert.equal(s.created_by, 1);
  assert.ok(s.next_run_at > NOW);
  assert.deepEqual(w.alarms, [s.next_run_at]);
});

test('Run now dispatches as the person, with their own token', async (t) => {
  const w = await setup(t);
  const id = schedule(w, { repo_id: 11, repo: 'app', next_run_at: NOW + 3_600_000 });
  w.github.on('POST /repos/acme/app/actions/workflows/55/dispatches', (c) => {
    assert.equal(c.headers.get('authorization'), 'Bearer user-token');
    return { workflow_run_id: 8001, html_url: 'https://github.com/acme/app/actions/runs/8001' };
  });

  const res = await w.request(`/api/schedules/${id}/run`, { method: 'POST', cookie: w.cookie });

  assert.equal(res.status, 200);
  assert.deepEqual(w.db.rows(`SELECT kind, workflow_run_id FROM runs`), [{ kind: 'manual', workflow_run_id: 8001 }]);
  // Its schedule stays as it was.
  assert.deepEqual(w.db.rows(`SELECT next_run_at FROM schedules`), [{ next_run_at: NOW + 3_600_000 }]);
});

test('an account found reinstalled without its webhook is reconnected, and no longer due for deletion', async (t) => {
  const w = await setup(t);
  // Uninstalled 10 days ago; the reinstall's webhook never came.
  w.db.db.prepare(`UPDATE accounts SET installation_id = NULL, uninstalled_at = ?`).run(NOW - 10 * 86_400_000);
  const id = schedule(w, { enabled: 0, next_run_at: null, pause_kind: 'uninstalled' });

  await w.request('/api/repos', { cookie: w.cookie });

  assert.deepEqual(w.db.rows(`SELECT installation_id, uninstalled_at FROM accounts`), [{ installation_id: 900, uninstalled_at: null }]);
  assert.deepEqual(w.db.rows(`SELECT enabled, pause_kind FROM schedules WHERE id = ?`, id), [{ enabled: 1, pause_kind: null }]);
});

test('a chain run after an edit uses the edited steps, and the run before it is told apart', async (t) => {
  const w = await setup(t);
  appWorkflows(w);
  let runs = 7000;
  w.github
    .on('POST /app/installations/*/access_tokens', { token: 'installation-token', expires_at: new Date(NOW + 3_600_000).toISOString() })
    .on('POST /repos/acme/app/actions/workflows/55/dispatches', () => Response.json({ workflow_run_id: ++runs, run_url: '', html_url: '' }))
    .on('POST /repos/acme/app/actions/runs/7001/cancel', {});
  const send = async (method: string, path: string, json?: unknown) => {
    const res = await w.request(path, { method, cookie: w.cookie, json });
    assert.ok(res.ok, `${method} ${path}: ${res.status}`);
    return (await res.json()) as { chain: { id: number; runs: { latest: boolean }[] } };
  };
  const steps = (ref: string) => [{ repo_id: 11, workflow_id: 55, ref }];
  const latest = async (id: number) => (await send('GET', `/api/chains/${id}`)).chain.runs.map((r) => r.latest);

  const { chain } = await send('POST', '/api/chains', { account_id: 100, name: 'Release', steps: steps('main') });
  await send('POST', `/api/chains/${chain.id}/run`);
  await send('PATCH', `/api/chains/${chain.id}`, { name: 'Renamed', steps: steps('main') });
  assert.deepEqual(await latest(chain.id), [true]);
  await send('PATCH', `/api/chains/${chain.id}`, { steps: steps('next') });
  assert.deepEqual(await latest(chain.id), [false]);

  await send('POST', `/api/chains/${chain.id}/cancel`);
  await send('POST', `/api/chains/${chain.id}/run`);
  assert.deepEqual(await latest(chain.id), [true, false]);
  const sent = w.github.calls.filter((c) => c.url.pathname.endsWith('/dispatches')).map((c) => (c.body as { ref: string }).ref);
  assert.deepEqual(sent, ['main', 'next']);
});

test('a chain keeps no inputs for its trigger: starting it sends the ones given then', async (t) => {
  const w = await setup(t);
  appWorkflows(w);
  let runs = 7100;
  w.github
    .on('POST /app/installations/*/access_tokens', { token: 'installation-token', expires_at: new Date(NOW + 3_600_000).toISOString() })
    .on('POST /repos/acme/app/actions/workflows/55/dispatches', () => Response.json({ workflow_run_id: ++runs, run_url: '', html_url: '' }))
    .on('POST /repos/acme/app/actions/runs/*/cancel', {});
  const made = await w.request('/api/chains', { cookie: w.cookie, json: { account_id: 100, name: 'Release', steps: [{ repo_id: 11, workflow_id: 55, inputs: { env: 'staging' } }] } });
  assert.equal(made.status, 201);
  const { chain } = (await made.json()) as { chain: { id: number; steps: { inputs: object }[] } };
  assert.deepEqual(chain.steps[0].inputs, {});

  const start = async (json?: unknown) => {
    assert.equal((await w.request(`/api/chains/${chain.id}/run`, { method: 'POST', cookie: w.cookie, json })).status, 200);
    w.db.db.prepare(`UPDATE chain_runs SET status = 'succeeded'`).run();
  };
  await start({ inputs: { env: 'prod' } });
  // The run has them, and is still of the latest version.
  assert.equal(w.db.rows<{ env: string }>(`SELECT json_extract(steps_json, '$[0].inputs.env') AS env FROM chain_runs`)[0].env, 'prod');
  const now = (await (await w.request(`/api/chains/${chain.id}`, { cookie: w.cookie })).json()) as { chain: { runs: { latest: boolean }[] } };
  assert.deepEqual(now.chain.runs.map((r) => r.latest), [true]);

  // A chain saved when it kept them, started by a page that sends none.
  w.db.db.prepare(`UPDATE chains SET steps_json = json_set(steps_json, '$[0].inputs', json('{"env":"staging"}'))`).run();
  await start();
  const sent = w.github.calls.filter((c) => c.url.pathname.endsWith('/dispatches')).map((c) => (c.body as { inputs: object }).inputs);
  assert.deepEqual(sent, [{ env: 'prod' }, { env: 'staging' }]);
});

test('a chain that starts only with certain inputs: checked when saved, sent by its Run now, and matched to the workflow’s own', async (t) => {
  const w = await setup(t);
  appWorkflows(w);
  let runs = 7200;
  w.github
    .on('POST /app/installations/*/access_tokens', { token: 'installation-token', expires_at: new Date(NOW + 3_600_000).toISOString() })
    .on('POST /repos/acme/app/actions/workflows/55/dispatches', () => Response.json({ workflow_run_id: ++runs, run_url: '', html_url: '' }));
  const steps = [{ repo_id: 11, workflow_id: 55 }];
  const save = (trigger_inputs: unknown) => w.request('/api/chains', { cookie: w.cookie, json: { account_id: 100, name: 'Release', steps, trigger_inputs } });
  const wrong = await save({ nope: 'x' });
  assert.equal(wrong.status, 400);
  assert.match(await wrong.text(), /no input “nope”/);

  const made = await save({ env: 'prod' });
  assert.equal(made.status, 201);
  const { chain } = (await made.json()) as { chain: { id: number; trigger_inputs: object | null } };
  assert.deepEqual(chain.trigger_inputs, { env: 'prod' });
  const change = async (json: object) => {
    const res = await w.request(`/api/chains/${chain.id}`, { method: 'PATCH', cookie: w.cookie, json });
    return ((await res.json()) as { chain: { trigger_inputs: object | null } }).chain?.trigger_inputs;
  };
  // Left out (Pause, or an older page): it stays.
  assert.deepEqual(await change({ name: 'Renamed' }), { env: 'prod' });
  assert.deepEqual(await change({ steps }), { env: 'prod' });

  assert.equal((await w.request(`/api/chains/${chain.id}/run`, { method: 'POST', cookie: w.cookie, json: { inputs: { env: 'staging' } } })).status, 200);
  assert.deepEqual(w.github.calls.filter((c) => c.url.pathname.endsWith('/dispatches')).map((c) => (c.body as { inputs: object }).inputs), [{ env: 'prod' }]);

  // The workflow's own Run now writes down what it sent.
  assert.equal((await w.request('/api/repos/11/workflows/55/dispatch', { method: 'POST', cookie: w.cookie, json: { inputs: { env: 'staging' } } })).status, 200);
  assert.deepEqual(w.db.rows(`SELECT workflow_run_id, inputs_json FROM started_here`), [{ workflow_run_id: 7202, inputs_json: '{"env":"staging"}' }]);

  assert.deepEqual(await change({ steps, trigger_inputs: {} }), {});
  assert.equal(await change({ steps, trigger_inputs: null }), null);
});

test('a chain’s old runs in a repo it has since left show only to people who can see that repo', async (t) => {
  const w = await setup(t);
  const step = (repo_id: number, repo: string, workflow_id: number, parent: number | null) => ({
    repo_id, owner: 'acme', repo, workflow_id, workflow_path: '.github/workflows/x.yml', workflow_name: repo, ref: 'main', inputs: {}, parent, when: 'success',
  });
  const chain = (steps: unknown[]) =>
    (w.db.db
      .prepare(`INSERT INTO chains (account_id, name, steps_json, trigger_repo_id, trigger_workflow_id, trigger_branch, created_by, created_at, updated_at) VALUES (100, 'Release', ?, 10, 1, 'main', 1, ?, ?) RETURNING id`)
      .get(JSON.stringify(steps), NOW, NOW) as { id: number }).id;
  const ran = (chainId: number, steps: unknown[], githubRun: number) => {
    const { id } = w.db.db.prepare(`INSERT INTO chain_runs (chain_id, kind, started_at, steps_json, status) VALUES (?, 'manual', ?, ?, 'succeeded') RETURNING id`).get(chainId, NOW, JSON.stringify(steps)) as { id: number };
    w.db.db.prepare(`INSERT INTO chain_steps (run_id, step, dispatched_at, dispatch_status, workflow_run_id, status) VALUES (?, 0, ?, 200, ?, 'completed')`).run(id, NOW, githubRun);
    return id;
  };
  const open = [step(10, 'site', 1, null), step(11, 'app', 2, 0)];
  const withSecret = [step(10, 'site', 1, null), step(12, 'secret', 3, 0)];
  const edited = chain(open);
  ran(edited, withSecret, 501);
  const now = ran(edited, open, 502);
  const hidden = chain(withSecret);
  ran(hidden, withSecret, 503);

  const list = await (await w.request('/api/chains', { cookie: w.cookie })).text();
  assert.deepEqual((JSON.parse(list) as { chains: { id: number; runs: { id: number }[] }[] }).chains.map((c) => [c.id, c.runs.map((r) => r.id)]), [[edited, [now]]]);
  const one = await (await w.request(`/api/chains/${edited}`, { cookie: w.cookie })).text();
  assert.ok(!list.includes('secret') && !one.includes('secret'));
  assert.equal((await w.request(`/api/chains/${hidden}`, { cookie: w.cookie })).status, 404);
  const { chain_steps } = (await (await w.request('/api/runs', { cookie: w.cookie })).json()) as { chain_steps: { workflow_run_id: number }[] };
  assert.deepEqual(chain_steps.map((x) => x.workflow_run_id), [502]);
});

test('a chain’s channels are saved, must be its account’s, and lock for people who can’t push to all its repos', async (t) => {
  const w = await setup(t);
  appWorkflows(w);
  const destination = (accountId: number) =>
    (w.db.db
      .prepare(`INSERT INTO destinations (account_id, kind, name, url_sealed, url_hint, created_by, created_at, updated_by, updated_at) VALUES (?, 'slack', 'x', 'x', 'x', 1, 0, 1, 0) RETURNING id`)
      .get(accountId) as { id: number }).id;
  const mine = destination(100);
  w.db.db.prepare(`INSERT INTO accounts (id, login, type, created_at, updated_at) VALUES (555, 'other', 'Organization', 0, 0)`).run();
  const theirs = destination(555);
  const steps = [{ repo_id: 11, workflow_id: 55 }, { repo_id: 11, workflow_id: 55, parent: 0, when: 'success' }];
  const body = { account_id: 100, name: 'Release', steps };

  const refused = await w.request('/api/chains', { cookie: w.cookie, json: { ...body, notify: [{ destination_id: theirs, events: ['failed'] }] } });
  assert.equal(refused.status, 400);
  assert.equal(w.db.rows(`SELECT * FROM chains`).length, 0);

  const notify = [{ destination_id: mine, events: ['started', 'failed'] }];
  const res = await w.request('/api/chains', { cookie: w.cookie, json: { ...body, notify } });
  assert.equal(res.status, 201);
  const { chain } = (await res.json()) as { chain: { id: number; notify: unknown } };
  assert.deepEqual(chain.notify, notify);

  // A change that says nothing about channels keeps them.
  const renamed = await w.request(`/api/chains/${chain.id}`, { method: 'PATCH', cookie: w.cookie, json: { name: 'Renamed' } });
  assert.deepEqual(((await renamed.json()) as { chain: { notify: unknown } }).chain.notify, notify);

  // Taking the last channel off saves none; putting it back works too.
  const emptied = await w.request(`/api/chains/${chain.id}`, { method: 'PATCH', cookie: w.cookie, json: { name: 'Release', steps, tags: [], trigger_outside: false, notify: [] } });
  assert.equal(emptied.status, 200);
  assert.deepEqual(((await (await w.request(`/api/chains/${chain.id}`, { cookie: w.cookie })).json()) as { chain: { notify: unknown } }).chain.notify, []);
  assert.deepEqual(w.db.rows(`SELECT * FROM chain_notify`), []);
  await w.request(`/api/chains/${chain.id}`, { method: 'PATCH', cookie: w.cookie, json: { notify } });

  const listed = async () => ((await (await w.request('/api/destinations', { cookie: w.cookie })).json()) as { destinations: { id: number; chains: number; can_change: boolean }[] }).destinations.find((d) => d.id === mine)!;
  assert.deepEqual([(await listed()).chains, (await listed()).can_change], [1, true]);
  // Now one of its steps is in a repo this person can only read.
  w.db.db.prepare(`UPDATE chains SET steps_json = json_set(steps_json, '$[1].repo_id', 10)`).run();
  assert.equal((await listed()).can_change, false);
  assert.equal((await w.request(`/api/destinations/${mine}`, { method: 'DELETE', cookie: w.cookie })).status, 403);
  w.db.db.prepare(`UPDATE chains SET steps_json = json_set(steps_json, '$[1].repo_id', 11)`).run();
  assert.equal((await w.request(`/api/destinations/${mine}`, { method: 'DELETE', cookie: w.cookie })).status, 200);
  assert.deepEqual(w.db.rows(`SELECT * FROM chain_notify`), []);
});

test('a run started from Exectly posts to the channels of its workflow’s schedules, once each', async (t) => {
  const w = await setup(t);
  appWorkflows(w);
  const channel = async (id: number) => {
    w.db.db
      .prepare(`INSERT INTO destinations (id, account_id, kind, name, url_sealed, url_hint, created_by, created_at, updated_by, updated_at) VALUES (?, 100, 'slack', 'c', ?, '', 1, 0, 1, 0)`)
      .run(id, await seal('session-secret', `https://hooks.slack.com/services/T/B/${id}`));
    w.github.on(`POST https://hooks.slack.com/services/T/B/${id}`, (c) => (posts.push(`${id} ${(c.body as { text: string }).text.split('\n')[0]}`), new Response('ok')));
  };
  const posts: string[] = [];
  await channel(1);
  await channel(2);
  const notify = (scheduleId: number, destination: number, started: number, succeeded: number, failed: number) =>
    w.db.db.prepare(`INSERT INTO schedule_notify (schedule_id, destination_id, on_started, on_succeeded, on_failed) VALUES (?, ?, ?, ?, ?)`).run(scheduleId, destination, started, succeeded, failed);
  const app = { repo_id: 11, repo: 'app', next_run_at: NOW + 3_600_000 };
  const [morning, evening, other] = [schedule(w, app), schedule(w, app), schedule(w, { ...app, workflow_id: 99 })];
  notify(morning, 1, 1, 0, 0);
  notify(evening, 1, 1, 1, 0); // the same channel: what either has it get, once
  notify(other, 2, 1, 1, 1); // another workflow's

  let run = 9000;
  w.github
    .on('POST /app/installations/*/access_tokens', { token: 'installation-token', expires_at: new Date(NOW + 3_600_000).toISOString() })
    .on('POST /repos/acme/app/actions/workflows/55/dispatches', () => Response.json({ workflow_run_id: ++run, run_url: '', html_url: '' }));
  const event = (id: number, action: string, conclusion: string | null = null) =>
    w.webhook('workflow_run', {
      action,
      repository: { id: 11, full_name: 'acme/app', owner: { id: 100 } },
      workflow_run: {
        id, workflow_id: 55, name: 'Deploy', display_title: 'Deploy', event: 'workflow_dispatch', status: action, conclusion, head_branch: 'main', html_url: 'https://github.com/x', run_number: 7, run_attempt: 1,
        created_at: new Date(NOW).toISOString(), run_started_at: new Date(NOW).toISOString(), updated_at: new Date(NOW + 60_000).toISOString(), head_repository: { id: 11 },
      },
    });
  const login = w.db.rows<{ login: string }>(`SELECT login FROM users WHERE id = 1`)[0].login;
  const play = async () => {
    assert.equal((await w.request('/api/repos/11/workflows/55/dispatch', { cookie: w.cookie, json: { inputs: {} } })).status, 200);
    return run;
  };

  // The workflow's own Run now.
  const first = await play();
  for (const action of ['in_progress', 'in_progress']) await event(first, action);
  for (const action of ['completed', 'completed']) await event(first, action, 'success');
  assert.deepEqual(posts.splice(0), [`1 ▶️ *Deploy* started by ${login}`, '1 ✅ *Deploy* succeeded']);

  // Its in_progress never came; and the failure isn't ticked.
  await event(await play(), 'completed', 'failure');
  assert.deepEqual(posts.splice(0), [`1 ▶️ *Deploy* started by ${login}`]);

  // The same workflow run from GitHub posts nothing.
  await event(8888, 'in_progress');
  await event(8888, 'completed', 'success');
  assert.deepEqual(posts, []);

  // A chain's Run now: its trigger posts to the schedules' channels, though the chain itself never posts it.
  const res = await w.request('/api/chains', { cookie: w.cookie, json: { account_id: 100, name: 'C', steps: [{ repo_id: 11, workflow_id: 55 }, { repo_id: 11, workflow_id: 55, parent: 0, when: 'failure' }], notify: [{ destination_id: 2, events: ['started', 'succeeded', 'failed'] }] } });
  const { chain } = (await res.json()) as { chain: { id: number } };
  assert.equal((await w.request(`/api/chains/${chain.id}/run`, { method: 'POST', cookie: w.cookie })).status, 200);
  await event(run, 'in_progress');
  await event(run, 'completed', 'success');
  assert.deepEqual(posts.splice(0), [`1 ▶️ *Deploy* started by ${login}`, '1 ✅ *Deploy* succeeded']);
  assert.deepEqual(w.db.rows(`SELECT * FROM runs_by_hand`), []);

  // Without a channel on any of its schedules, there's nothing to remember.
  w.db.db.prepare(`DELETE FROM schedule_notify`).run();
  await play();
  assert.deepEqual(w.db.rows(`SELECT * FROM runs_by_hand`), []);
});
