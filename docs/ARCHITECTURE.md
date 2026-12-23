# How Exectly works

What's behind the [README](../README.md): how a schedule goes out on the minute, who can see and change what, how the page stays live, what fits in Cloudflare's free plan, and where the code is.

## The parts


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
- **Chains:** a workflow (the trigger) and what runs after it, up to 10 steps in all. Each step runs when the one before it succeeds, fails, or either way, so a run follows one path. A chain starts when its trigger's run finishes in its own repo (optionally also runs from forks' pull requests), or from **Run now**, which runs the trigger with the inputs you give it then. It can also start only from runs Exectly started (a schedule or **Run now**), and only with certain inputs: GitHub doesn't tell a run's inputs, so Exectly keeps what it sent (`started_here`, 30 days), and an input it didn't send counts as the workflow's default. Its steps go out as the App. A run can be cancelled; one still going after 3 days is given up.
- **Notifications:** each account keeps its Slack and Google Chat channels (incoming webhooks, stored encrypted). A schedule picks its channels and what it posts: started, succeeded, failed. A dispatch GitHub refuses is posted as failed, with GitHub's reason. A webhook GitHub delivers twice posts once.
- **Live updates:** GitHub's `workflow_run` webhooks (queued, running, finished) are passed on to open Exectly tabs over a WebSocket, so a run's status changes on screen a second or two after GitHub reports it. One Durable Object per GitHub account holds the connections and sends each change only to people who can see that repo; connections re-check access every 30 minutes. While connected, the page still asks GitHub once a minute for active runs, in case a webhook went missing. Without a connection (or locally, where webhooks can't arrive) it asks every 3 seconds while a run is queued or just started, then every 10 seconds.
- **Workflow file changes:** **Run now** and **Schedule** need `workflow_dispatch`; on a workflow that lacks it, they ask to add it first (only the first time), then carry on. Exectly can also remove a workflow's GitHub `schedule:` once Exectly runs it. Every change shows the diff first; you pick a commit to the default branch or a pull request (protected branches always get a pull request). Only the `on:` block changes; comments and formatting elsewhere stay byte for byte.
- **Time zones:** schedules run in the IANA time zone you pick. If a run falls in the hour skipped by a daylight-saving change, it moves forward to the next valid time. If it falls in the repeated hour, it runs once.
- **A run isn't lost on its way.** GitHub has no way to send the same dispatch twice safely, so a run is written down (`pending_runs`) in the same transaction that moves its schedule on, and removed once GitHub's answer is recorded. If the Worker is cut off in between, or GitHub is down, slow or rate-limited, the minute's cron finds it a minute later and looks on GitHub first: if the run started, it's recorded; if it didn't, it's sent again. The waits grow to 5 minutes, and it stops after an hour, when the next run is due, or when the schedule is paused; then it's recorded and posted as failed. Two runs of one workflow lost together, with only one found on GitHub, can't be told apart, so neither is sent again. What's left is a run GitHub took but doesn't list a minute later: that one would go out twice.
- **Missed ticks aren't replayed.** If the Worker was down, a late schedule runs once, then continues normally.
- **Schedules belong to the org, not to a person.** Each one is attached to the GitHub account's permanent id and the repo; who created it is only recorded. People can leave and the App can be reinstalled (which gives it a new installation id), and the schedules stay put.
- **Auto-pause:** after 10 dispatch failures in a row, or when the App is uninstalled or suspended, the schedule pauses and says why. Failures that only say GitHub is unavailable (no answer, a 5xx, a rate limit) are recorded but don't count (`runs.transient`, migration 0009), so a GitHub outage doesn't switch schedules off. Reinstalling or unsuspending resumes what that pause stopped. Schedules someone paused by hand stay paused.
- **Old data is deleted** every hour: runs after 30 days, people who haven't signed in for a year, and an account's schedules, chains and channels 30 days after the App is uninstalled from it (reinstalling before then keeps them). Anyone can delete their own: their name in the top bar opens **Delete my data**. `public/privacy.html` says the same; `src/retention.ts` does it.

Only workflows with `on: workflow_dispatch` on their default branch can be scheduled. `workflow_call` can't be triggered from outside GitHub.

## Free-tier budget

These are Cloudflare Workers Free limits, checked against Cloudflare's docs in December 2026:

| Limit | Free plan | How Exectly uses it |
|---|---|---|
| Requests | 100,000 / day | 1,440 ticks, plus UI traffic, plus webhooks |
| CPU per invocation | 10 ms | Signing, HMAC and AES all run natively in WebCrypto. Workflow YAML is parsed once per file version and cached. |
| Subrequests per invocation | 50 | Each tick dispatches up to **20** schedules (`MAX_DISPATCHES_PER_TICK`). That's at most 20 token fetches plus 20 dispatches. Anything beyond waits for the next tick. |
| D1 queries per invocation | 50 | Each tick uses about 7, however many schedules are due. Looking at runs without an answer has its own invocation: up to 5 a minute, 9 queries each |
| D1 rows read / written | 5M / 100k per day | Each dispatch writes about 11 rows (claim, pending run and its removal, run, its inputs, trigger, indexes). That's roughly 9k dispatches a day before you hit the write cap. |
| Cron triggers | 5 per account | Uses 1 |
| Durable Objects requests | 100,000 / day | One per minute that has a due schedule (the Clock's alarm, 1,440 a day at most), two each minute from the cron (chains gone quiet, and runs without an answer: 2,880 a day), one per `workflow_run` webhook (about 3 per run), one per connection, and a keep-alive per open tab each minute (1,440 a day for a tab open all day). Tabs hidden for 5 minutes disconnect. Between events connections hibernate, which costs no duration. |

In practice that covers hundreds of schedules, including a few that run every minute. Each tick holds at most 20 dispatches. If many schedules land on the same minute (for example 50 at `0 * * * *`), the rest go out in the next ticks, 5 seconds apart while anything is overdue (`OVERDUE_RETRY_MS`). Accounts take turns: each account's most overdue schedule goes first, then each one's second, so one account's crowded minute can't make another's runs late.

A warning comes by email when any of these daily limits reaches 70%: Worker requests, Durable Object requests, D1 rows written and D1 rows read (`src/usage.ts`, at 5 past each hour). It reads the usage from Cloudflare's GraphQL Analytics API, warns once a day per limit, and emails instead when it can't read the usage. Cloudflare's docs don't state the Durable Object request limit separately (they say Workers limits apply to Durable Objects too), so the 100,000 it compares against is an assumption.

`workflow_run` webhooks arrive for **every** run in the installed repos, not only the ones Exectly started. Each costs one Worker request and an indexed lookup that writes nothing. Install the App only on the repos you schedule.

## Tests

The tests use Node's built-in test runner, which runs TypeScript directly. Most call the Worker itself (its `fetch`, or the tick) against a real SQLite database built from `migrations/`, with GitHub and the chat webhooks faked (`test/support/harness.ts`):

- dispatching: due schedules go out once each, as the App; refusals are recorded and posted; bad crons and ten failures pause;
- lost runs: the Worker cut off before, during and after sending, and GitHub down: found or sent again, once;
- chains that start only from Exectly's runs: with the inputs they were sent, or the workflow's defaults;
- webhooks: signatures, installs and uninstalls pausing and resuming schedules, finished runs updating records and posting once;
- sign-in: the state check, sessions, signing out, deleting one's data;
- the API and access: only repos GitHub lists for the person, push access to change anything, no cross-site changes.

Plus cron parsing and time zones (including DST), `workflow_dispatch` inputs from YAML, workflow file edits, chains, RS256 signing, and the security headers. `npm run typecheck` checks the Worker, the tests and the page (the page from its JSDoc, without strict mode). GitHub Actions runs both, and bundles the Worker, on every push and pull request (`.github/workflows/ci.yml`); a push to `main` in exectly.at's repository then applies new migrations and deploys.

## Where the code is

```
wrangler.jsonc            Worker, cron trigger, D1 binding, static assets
migrations/               D1 schema
src/index.ts              fetch + scheduled entry points, routing
src/env.ts                bindings, secrets and limits
src/dispatcher.ts         the tick: find due schedules, claim, dispatch, record
src/clock.ts              alarm that runs the tick on the minute
src/startedHere.ts        what runs Exectly started were sent with, for chains that start only from those
src/pendingRuns.ts        runs GitHub never answered for: find them there, or send them again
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
src/runsByHand.ts         posting the runs someone started from Exectly
src/scheduleLabels.ts     a schedule's tags, and the inputs that tell it apart
src/webhooks.ts           installation + workflow_run events
src/live.ts               live updates: one Durable Object per account, WebSockets to open tabs
src/retention.ts          deleting old data, hourly
src/usage.ts              the free plan's daily usage, hourly, and the email when it nears a limit
src/headers.ts            security headers (public/_headers has the same)
src/util.ts               HTTP helpers, encoding, sealing, HMAC
src/api/                  JSON API for the UI: index.ts routes; one file per area
public/                   UI: plain HTML/CSS/JS and native ES modules, no build step
public/app.js             the page's entry point
scripts/page-version.mjs  before a deploy: the page's fingerprint, so open pages can offer to reload
public/js/                the page, one module per area (home.js is the main page; homeNav, homeWorkflows,
                          homeRuns and homeKeys are its three panes and its keyboard)
public/shared/rules.js    limits and rules the Worker and the page share
test/                     node:test; test/support/ has the harness
```
