# Exectly.at

**Execute your GitHub workflows exactly at the time you set.**

GitHub's `on: schedule` is best-effort: under load, runs start hours late or never start. Exectly is a small Cloudflare Worker that starts your workflows on the minute through `workflow_dispatch`, which GitHub runs right away. It comes with a web UI and "Sign in with GitHub".

**Use it free at [exectly.at](https://exectly.at)**, or host it on your own Cloudflare account, as your own GitHub App.

## What it does

- **On the minute.** A run due at 09:00 goes out at 09:00:00, in the time zone you pick.
- **Chains.** Run one workflow when another finishes, on success, failure or either, up to 10 steps.
- **Notifications** to Slack or Google Chat, for schedules and chain steps: started, succeeded, failed.
- **One live page** of every workflow and run across your repos, with each run's jobs as they go and how late GitHub's own cron is.
- **Run now** for any workflow, with its inputs as a form.
- **Workflow file fixes:** it adds `workflow_dispatch` where it's missing, and removes a GitHub `schedule:` once Exectly runs it, as a commit or a pull request, diff shown first.
- **GitHub decides who sees what:** read a repo on GitHub and you see its schedules; push to it and you can change them.
- **Auto-pause** after GitHub refuses 10 dispatches in a row (GitHub being down or rate-limiting doesn't count), or when the App is uninstalled or suspended (reinstalling or unsuspending resumes those).
- **Old data is deleted:** runs after 30 days, and anyone can delete their own.

Scheduled runs show on GitHub as started by your App's bot (e.g. **exectly-at[bot]**); runs started with **Run now** show the person who clicked it. Only workflows with `on: workflow_dispatch` on their default branch can be scheduled. It fits in Cloudflare's free plan with room for hundreds of schedules; GitHub sends a webhook for every run in the repos you install the App on, so install it only on the repos you schedule.

How it all works, the free-plan budget, the tests and the code layout are in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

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

Optional: an email when the free plan's daily usage reaches 70% of a limit (it checks once an hour). The address must be verified in Cloudflare's Email Routing, on the domain the Worker sends from (`alerts@exectly.at` in `src/usage.ts`). The token is a Cloudflare API token with only **Account Analytics: Read**:

```bash
npx wrangler secret put CF_ANALYTICS_TOKEN
npx wrangler secret put CF_ACCOUNT_ID
npx wrangler secret put ALERT_EMAIL_TO
```

### 5. Deploy

```bash
npm run deploy
```

When you update Exectly later and a new file appeared in `migrations/`, run `npm run db:migrate:remote` before deploying.

To deploy on every push to `main` instead, as exectly.at does, use the `deploy` job in `.github/workflows/ci.yml`: put your repository's name in its `if:`, and add two Actions secrets to the repository, `CLOUDFLARE_API_TOKEN` (a token from Cloudflare's "Edit Cloudflare Workers" template, plus **D1: Edit**) and `CLOUDFLARE_ACCOUNT_ID`. It applies new migrations, then deploys, after the tests pass.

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

The tests call the Worker against a real SQLite database built from the migrations, with GitHub faked; [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#tests) says what they cover. CI runs them on every push and pull request.


## License

[Functional Source License 1.1, Apache 2.0 future license](LICENSE.md) (FSL-1.1-ALv2). You may use, change and self-host Exectly for anything but a competing product or service, and each version becomes Apache 2.0 two years after its release.
