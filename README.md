# Exectly.at

**Execute your GitHub workflows exactly at the time you set.**

GitHub's `on: schedule` is best-effort: under load, runs start hours late or never start. Exectly is a small Cloudflare Worker that starts your workflows on the minute through `workflow_dispatch`, which GitHub runs right away. It can also chain workflows (run one when another finishes) and post runs to Slack or Google Chat. It comes with a web UI and "Sign in with GitHub". It fits in Cloudflare's free plan.

You host it on your own Cloudflare account, as your own GitHub App.

## How it works

```
Clock Durable Object: alarm at the next due run (backed up by a * * * * * cron)
  └─ tick ── D1: schedules due now? ──► GitHub App installation token
                                                 └─ POST /repos/{o}/{r}/actions/workflows/{id}/dispatches
GitHub ── workflow_run webhook ──► Worker ── D1: run status/conclusion; a chain's next step
                                      ├─ Slack / Google Chat, for schedules that post there
                                      └─ Durable Object (one per account) ──► open tabs, over WebSocket
Browser ── UI + JSON API ──► Worker ── GitHub (what can this user see?)
```

- **On the minute:** Cloudflare starts a Worker's `* * * * *` cron at a fixed second of its own choosing (about 21 seconds past the minute for exectly.at), so dispatching from the cron alone made every run about 20 seconds late. A single Durable Object, the Clock, keeps an alarm set for the next due schedule instead. Alarms fire within milliseconds of their time, so a run due at 09:00 is dispatched at 09:00:00. The cron still runs every minute: it dispatches anything the alarm missed and re-arms it.
- **A GitHub App** with Actions, Contents, Workflows and Pull requests read & write, installed on the accounts and repos you pick. The Worker signs a JWT with the App's private key and swaps it for a short-lived installation token for each dispatch. Nobody pastes a token anywhere.
- **Organizations are GitHub's.** An organization in Exectly is the GitHub account (org or user) the App is installed on, under the same name. Access is checked against GitHub when you sign in, and every minute while an Exectly page is open; changes show up on the page without a reload:
  - If you can read a repo on GitHub, you see its schedules and runs.
  - If you can push to it, you can create, edit, pause or delete them.
  - People who leave the org on GitHub lose access here too.
- **Sign-in uses the App's user authorization.** The user token is kept encrypted (AES-GCM) in the session row. It is used to ask GitHub what you can access, for changes to workflow files, and when you start a run by hand (**Run now**). Those commits, pull requests and runs are yours, and GitHub applies your rights and the branch's rules. Scheduled dispatches never use it: they go out as the App.
- **Telling runs apart on GitHub:** every run Exectly starts is a `workflow_dispatch`, which GitHub lists as "Manually run by …". Scheduled runs show **exectly-at[bot]** (your App's bot); runs someone started by hand from Exectly show that person, like runs started on GitHub itself.
- **Run results:** each dispatch records how late it was. When the run finishes, the `workflow_run` webhook adds success or failure, duration and a link.
- **One page:** the figures on top (runs, success rate, what's up next, Exectly's delay against GitHub's own cron), then three panes: your organizations and repos, their workflows (all, scheduled or chained, or by tag), and Activity, every recent run of what's selected, whatever started it. Under Activity, a workflow's jobs, a run's progress job by job, or a chain's steps. Workflows and runs are live from GitHub (cached 30 seconds per repo). From there you can run any workflow once (**Run now**), schedule it, chain it, or turn its GitHub `on: schedule` into an Exectly schedule. A schedule, a chain and the notification channels open in a window over the page, with their own address.
- **Chains:** a workflow (the trigger) and what runs after it, up to 10 steps in all. Each step runs when the one before it succeeds, fails, or either way, so a run follows one path. A chain starts when its trigger's run finishes in its own repo (optionally also runs from forks' pull requests), or from **Run now**. Its steps go out as the App. A run can be cancelled; one still going after 3 days is given up.
- **Notifications:** each account keeps its Slack and Google Chat channels (incoming webhooks, stored encrypted). A schedule picks its channels and what it posts: started, succeeded, failed. A dispatch GitHub refuses is posted as failed, with GitHub's reason. A webhook GitHub delivers twice posts once.
- **Live updates:** GitHub's `workflow_run` webhooks (queued, running, finished) are passed on to open Exectly tabs over a WebSocket, so a run's status changes on screen a second or two after GitHub reports it. One Durable Object per GitHub account holds the connections and sends each change only to people who can see that repo; connections re-check access every 30 minutes. While connected, the page still asks GitHub once a minute for active runs, in case a webhook went missing. Without a connection (or locally, where webhooks can't arrive) it asks every 3 seconds while a run is queued or just started, then every 10 seconds.
- **Workflow file changes:** **Run now** and **Schedule** need `workflow_dispatch`; on a workflow that lacks it, they ask to add it first (only the first time), then carry on. Exectly can also remove a workflow's GitHub `schedule:` once Exectly runs it. Every change shows the diff first; you pick a commit to the default branch or a pull request (protected branches always get a pull request). Only the `on:` block changes; comments and formatting elsewhere stay byte for byte.
- **Time zones:** schedules run in the IANA time zone you pick. If a run falls in the hour skipped by a daylight-saving change, it moves forward to the next valid time. If it falls in the repeated hour, it runs once.
- **Missed ticks aren't replayed.** If the Worker was down, a late schedule runs once, then continues normally.
- **Schedules belong to the org, not to a person.** Each one is attached to the GitHub account's permanent id and the repo; who created it is only recorded. People can leave and the App can be reinstalled (which gives it a new installation id), and the schedules stay put.
- **Auto-pause:** after 10 dispatch failures in a row, or when the App is uninstalled or suspended, the schedule pauses and says why. Reinstalling or unsuspending resumes what that pause stopped. Schedules someone paused by hand stay paused.
- **Old data is deleted** every hour: runs after 30 days, people who haven't signed in for a year, and an account's schedules, chains and channels 30 days after the App is uninstalled from it (reinstalling before then keeps them). Anyone can delete their own: their name in the top bar opens **Delete my data**. `public/privacy.html` says the same; `src/retention.ts` does it.

Only workflows with `on: workflow_dispatch` on their default branch can be scheduled. `workflow_call` can't be triggered from outside GitHub.

## Free-tier budget

These are Cloudflare Workers Free limits, checked against Cloudflare's docs in December 2026:

| Limit | Free plan | How Exectly uses it |
|---|---|---|
| Requests | 100,000 / day | 1,440 ticks, plus UI traffic, plus webhooks |
| CPU per invocation | 10 ms | Signing, HMAC and AES all run natively in WebCrypto. Workflow YAML is parsed once per file version and cached. |
| Subrequests per invocation | 50 | Each tick dispatches up to **20** schedules (`MAX_DISPATCHES_PER_TICK`). That's at most 20 token fetches plus 20 dispatches. Anything beyond waits for the next minute. |
| D1 queries per invocation | 50 | Each tick uses 1 select, then 1 claim and 1 insert per schedule: 41 at most |
| D1 rows read / written | 5M / 100k per day | Each dispatch writes about 3–5 rows (claim, run, trigger, indexes). That's roughly 20k+ dispatches a day before you hit the write cap. |
| Cron triggers | 5 per account | Uses 1 |
| Durable Objects requests | 100,000 / day | One per minute that has a due schedule (the Clock's alarm, 1,440 a day at most), one per `workflow_run` webhook (about 3 per run), one per connection, and a keep-alive per open tab each minute (1,440 a day for a tab open all day). Tabs hidden for 5 minutes disconnect. Between events connections hibernate, which costs no duration. |

In practice that covers hundreds of schedules, including a few that run every minute. Each tick holds at most 20 dispatches. If many schedules land on the same minute (for example 50 at `0 * * * *`), the rest go out a minute or two later.

`workflow_run` webhooks arrive for **every** run in the installed repos, not only the ones Exectly started. Each costs one Worker request and an indexed lookup that writes nothing. Install the App only on the repos you schedule.

## Setup

You need a Cloudflare account (the free plan is enough), Node 26 (the tests run TypeScript directly, and use Node's built-in SQLite), and a GitHub account.

### 1. Install and create the database

```bash
npm install
```

```bash
npx wrangler login
```

```bash
npx wrangler d1 create exectly
```

Copy the `database_id` it prints into `wrangler.jsonc`, replacing `00000000-…`.

```bash
npm run db:migrate:remote
```

### 2. Pick the URL

The first deploy gives you `https://exectly.<your-subdomain>.workers.dev`. You can also add a custom domain later. Set it as `APP_URL` in `wrangler.jsonc`. The GitHub App needs this URL in the next step, so if you don't know your workers.dev subdomain yet, run `npx wrangler deploy` once now. It will deploy without secrets, which is fine.

### 3. Create the GitHub App

On GitHub, go to **Settings → Developer settings → GitHub Apps → New GitHub App**. For an org-owned App, use the org's settings instead.

| Field | Value |
|---|---|
| GitHub App name | e.g. `Exectly` (it must be unique on GitHub). Its URL slug is `GITHUB_APP_SLUG`. |
| Homepage URL | your `APP_URL` |
| Callback URL | `APP_URL/auth/callback`. Add `http://localhost:8787/auth/callback` as a second one for local development. |
| Expire user authorization tokens | ✅ on |
| Request user authorization (OAuth) during installation | off |
| Setup URL (optional) | `APP_URL/`, with ✅ Redirect on update |
| Webhook → Active | ✅ |
| Webhook URL | `APP_URL/webhooks/github` |
| Webhook secret | the output of `openssl rand -hex 32` (keep it for step 4) |

**Repository permissions:**
- Actions: **Read and write**, to dispatch workflows and receive `workflow_run`.
- Contents: **Read and write**, to read workflow files and their inputs, and commit changes to them.
- Workflows: **Read and write**, which GitHub requires for any change under `.github/workflows`.
- Pull requests: **Read and write**, to open a pull request instead of committing.
- Metadata: Read-only (GitHub requires it).

With Contents read-only and no Workflows permission, everything works except changing workflow files.

No organization or account permissions are needed.

**Subscribe to events:** ✅ **Workflow run**. Installation events are always sent.

**Where can this GitHub App be installed:**
- **Only on this account** if it's just for you and your orgs.
- **Any account** if you want other people or orgs to use your instance.

Click **Create GitHub App**, then on the App's page:
1. Note the **Client ID** (it starts with `Iv`). It goes in `wrangler.jsonc` as `GITHUB_CLIENT_ID`.
2. Click **Generate a new client secret** and copy it.
3. Under **Private keys**, click **Generate a private key**. A `.pem` file downloads.

### 4. Secrets and config

Set `GITHUB_CLIENT_ID`, `GITHUB_APP_SLUG` and `APP_URL` in `wrangler.jsonc`, then add the secrets:

```bash
npx wrangler secret put GITHUB_CLIENT_SECRET
```

```bash
npx wrangler secret put GITHUB_APP_PRIVATE_KEY < ~/Downloads/your-app.private-key.pem
```

```bash
npx wrangler secret put GITHUB_WEBHOOK_SECRET
```

```bash
openssl rand -base64 32 | npx wrangler secret put SESSION_SECRET
```

The `.pem` can stay in the PKCS#1 format GitHub gives you, because the Worker converts it. Delete the downloaded file once it's stored.

Changing `SESSION_SECRET` signs everyone out.

### 5. Deploy

```bash
npm run deploy
```

When you update Exectly later and a new file appeared in `migrations/`, run `npm run db:migrate:remote` before deploying.

### 6. Install the App and schedule something

1. Open `https://github.com/apps/<GITHUB_APP_SLUG>/installations/new`, choose your account or an org, and pick the repos.
2. The workflow you want to run needs `workflow_dispatch` (you can keep the other triggers). On the Workflows page, **Schedule** or **Run now** adds it for you, or add it by hand:

   ```yaml
   on:
     workflow_dispatch:
       inputs:            # optional; Exectly shows these as a form
         theme:
           type: choice
           options: [dark, light]
   ```

3. Open `APP_URL`, sign in with GitHub, click **New schedule**, and pick the repo, workflow, cron and time zone.
4. If the workflow also has a GitHub `schedule:`, remove it so it doesn't run twice. **Move cron here** offers this right after creating the schedule, and **Remove GitHub cron** does it later.

## Local development

```bash
cp .dev.vars.example .dev.vars
```

Fill in `.dev.vars`. A second "dev" GitHub App with the localhost callback keeps production untouched. Then:

```bash
npm run db:migrate:local
```

```bash
npm run dev
```

The UI is at http://localhost:8787. Use `localhost`, not `127.0.0.1`, because the sign-in cookie and Origin check follow `APP_URL`. To fire a tick by hand:

```bash
curl "http://localhost:8787/__scheduled?cron=*+*+*+*+*"
```

GitHub can't deliver webhooks to localhost. To test run results locally, put a tunnel in front, such as `cloudflared tunnel --url http://localhost:8787`, and set the dev App's webhook URL to it.

```bash
npm test
```

```bash
npm run typecheck
```

The tests use Node's built-in test runner, which runs TypeScript directly. Most call the Worker itself (its `fetch`, or the tick) against a real SQLite database built from `migrations/`, with GitHub and the chat webhooks faked (`test/support/harness.ts`):

- dispatching: due schedules go out once each, as the App; refusals are recorded and posted; bad crons and ten failures pause;
- webhooks: signatures, installs and uninstalls pausing and resuming schedules, finished runs updating records and posting once;
- sign-in: the state check, sessions, signing out, deleting one's data;
- the API and access: only repos GitHub lists for the person, push access to change anything, no cross-site changes.

Plus cron parsing and time zones (including DST), `workflow_dispatch` inputs from YAML, workflow file edits, chains, RS256 signing, and the security headers. `npm run typecheck` checks the tests too. GitHub Actions runs both, and bundles the Worker, on every push and pull request (`.github/workflows/ci.yml`).

## Layout

```
wrangler.jsonc            Worker, cron trigger, D1 binding, static assets
migrations/               D1 schema
src/index.ts              fetch + scheduled entry points, routing
src/env.ts                bindings, secrets and limits
src/dispatcher.ts         the tick: find due schedules, claim, dispatch, record
src/clock.ts              alarm that runs the tick on the minute
src/cron.ts               cron parser, next-run in a time zone, descriptions
src/githubCron.ts         how late GitHub's own cron runs were
src/github.ts             App JWT, installation tokens, dispatch
src/auth.ts               sign-in, sessions, token refresh, deleting one's data
src/access.ts             what a user can see/edit, from GitHub
src/workflows.ts          find dispatchable workflows and their inputs
src/workflowEdit.ts       add workflow_dispatch / remove schedule: in a workflow file
src/chains.ts             chains as plain functions: the next step, checks
src/chainRunner.ts        chain runs: start, dispatch each step, finish
src/notify.ts             Slack and Google Chat posts
src/scheduleLabels.ts     a schedule's tags, and the inputs that tell it apart
src/webhooks.ts           installation + workflow_run events
src/live.ts               live updates: one Durable Object per account, WebSockets to open tabs
src/retention.ts          deleting old data, hourly
src/headers.ts            security headers (public/_headers has the same)
src/util.ts               HTTP helpers, encoding, sealing, HMAC
src/api/                  JSON API for the UI: index.ts routes; one file per area
public/                   UI: plain HTML/CSS/JS and native ES modules, no build step
public/app.js             the page's entry point
public/js/                the page, one module per area (home.js is the main page)
public/shared/rules.js    limits and rules the Worker and the page share
test/                     node:test; test/support/ has the harness
```

## Not yet

- Fan-out through Cloudflare Queues, for when one minute has more than 20 dispatches. The free plan's Queues allow about 3,300 messages a day.
- Notifications by email or as a GitHub issue. Slack and Google Chat work today.
- Handling repo renames and transfers automatically. Today, edit or recreate the schedule.
- A "catch up missed runs" option per schedule.
