# GitHub Marketplace listing (draft)

Where: github.com → Settings → Developer settings → GitHub Apps → exectly-at → **List in Marketplace**
(or https://github.com/marketplace/new). Limits and rules below are from docs.github.com, December 2026.

## Listing name

Exectly.at

(Not "Exectly": a GitHub organization of that name exists and isn't ours, and a listing can't share an
account's name.)

## Very short description

Recommended 40–80 characters; sentence case, no end punctuation, no call to action, no app name.

Starts GitHub Actions workflows on the minute, with chains and notifications

## Introductory description

Required; 150–250 characters; begins with the app's name.

Exectly.at starts your GitHub Actions workflows exactly when you schedule them. GitHub's own cron can start runs hours late or skip them; Exectly.at dispatches them on the minute, in your time zone.

## Detailed description

GitHub's form starts with a template (Capabilities, Benefits, Getting Started, Example Prompts);
the prompts are for Copilot extensions, so they're left out. 986 characters, under the 1,000 limit.

```markdown
## Capabilities
- Schedules workflows by cron, in any time zone, and starts them on the minute
- Chains workflows: run one when another succeeds, fails, or either, up to 10 steps
- One live page of every workflow, run, and job across your repositories
- Slack and Google Chat notifications when runs start, succeed, or fail

## Benefits
- **On time:** GitHub's own cron can start runs hours late or skip them. Exectly.at dispatches them on the minute.
- **No rewrites:** a missing workflow_dispatch trigger is added as a commit or pull request, diff shown first.
- **GitHub's permissions:** read a repository to see its schedules, push to it to change them.

## Getting Started
**Requirements:**
- **Plan:** Free
- **User Permissions:** Push access to schedule a repository's workflows

**Setup Process:**
1. Install the app on the repositories whose workflows you want to schedule
2. Sign in at exectly.at with GitHub
3. Click New schedule, then pick the workflow, cron, and time zone
```

## Pricing plan

One plan; required even for a free app. Published plans can't be edited, only deleted and recreated.

- Plan name: Free
- Pricing model: Free
- Available for: Personal accounts and organizations
- Short description: Every feature, free
- Bullets (up to 4):
  - Schedules on the minute, in any time zone
  - Chains of up to 10 workflows
  - Slack and Google Chat notifications
  - Run history for 30 days

## Webhook (Marketplace events)

Required: GitHub sends purchase and cancellation events. With only a free plan there's nothing to do with
them, and the Worker already answers 200 to events it doesn't handle.

- URL: https://exectly.at/webhooks/github
- Secret: the same one as the App's webhook (GITHUB_WEBHOOK_SECRET)
- Content type: application/json

## URLs

- Customer support (required): https://github.com/pedrocatalao/exectly/issues
- Privacy policy (required): https://exectly.at/privacy
- Company: https://exectly.at
- Documentation: https://exectly.at/#faq
- Status: none
- Installation URL: leave empty (OAuth apps only)

## Categories

Primary: Continuous integration. Secondary: Utilities. (The docs don't list the category names; pick the
closest ones in the dropdown.)

Supported languages: leave empty; it works with any language.

## Contact info

Your own email address; GitHub asks for individual addresses rather than group ones.

## Images

- **Logo:** public/icon-512.png (square, at least 200×200, no text). Badge background: the logo's own
  background colour.
- **Feature card:** promo/marketplace/feature-card.png, 965×482, made from promo/feature-card.html. A
  background with no text, since GitHub writes the app's name over it (choose a light text colour). Shown
  only when GitHub features the app on the Marketplace home page.
- **Screenshots:** promo/marketplace/1–5, each 1920×1200, no browser chrome, rendered from the local
  Worker with mock data (node promo/marketplace-shots.mjs, with npm run dev running). Captions:
  1. Every workflow and run across your repositories, live
  2. A run's jobs as they go
  3. A schedule: cron, time zone, its next runs, and where it notifies
  4. A chain: one workflow after another, on success or on failure
  5. Slack and Google Chat channels, shared by an account's schedules

## Security and compliance

- EU Digital Services Act: **I do not operate as a trader** (free, no payments through GitHub).
- Privacy Policy URL: https://exectly.at/privacy
- Terms of Service URL: leave empty (there are none).
- Third-party services required: Cloudflare (hosting and database). Optional: Slack and Google Chat, only
  for the notifications a user sets up.
- Repository visibility: Public
- Transparency disclosures (2270 of 3,000 characters):

```markdown
## Security measures
- **Sign-in:** GitHub only, through the app's own OAuth flow with expiring user tokens. No passwords.
- **Access:** GitHub decides who sees what. Anyone who can read a repository sees its schedules, and only people who can push to it can create or change them. Access is checked against GitHub again every few minutes.
- **Permissions:** repository permissions only (Actions, Contents, Workflows, and Pull requests read and write; Metadata read). No organization or account permissions. Workflow files are only changed when a person asks, after seeing the diff.
- **Webhooks:** every webhook is verified with its HMAC-SHA256 signature.
- **Web:** HTTPS only (HSTS), a strict Content Security Policy, no framing, and an HttpOnly, SameSite session cookie.
- **Incident response:** report problems at https://github.com/pedrocatalao/exectly/issues, or privately to privacy@exectly.at. The source is public, so anyone can review it.

## Data handling
- **Collected:** the GitHub user's id, login, name, and avatar; the schedules, chains, and notification channels set up in the app; a record of each run it started; and short-lived copies of workflow triggers, inputs, and job lists. No code, run logs, or secrets.
- **Encryption:** GitHub user tokens and Slack and Google Chat webhook links are encrypted at rest with AES-GCM. Everything travels over HTTPS.
- **Retention:** sessions 30 days; runs and copies from GitHub 30 days; a user's data 12 months after their last sign-in; an account's schedules, chains, and channels 30 days after the app is uninstalled.
- **Deletion:** users delete their own data from the app ("Delete my data"), which also revokes the app's access on GitHub.
- **Third parties and transfers:** Cloudflare hosts the app and its database on its global network, so data may be processed outside the EU. Slack and Google Chat receive only the messages a user sets up.
- **Tracking:** none. No analytics, ads, or third-party cookies.

Privacy policy: https://exectly.at/privacy

## Compliance
No certifications (such as SOC 2 or ISO 27001). The privacy policy says what is kept, for how long, and how to delete it.

## High-risk systems
Not applicable. Exectly.at doesn't use AI and isn't a high-risk system under the EU AI Act.
```

## Submitting

On the listing's Overview page: accept the GitHub Marketplace Developer Agreement, then **Request publish**
(or **Submit for review**). An onboarding expert at GitHub follows up. The docs don't say how long review
takes or what happens on rejection.
