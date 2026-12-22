# Exectly.at

**Run your GitHub workflows exactly when you want.**

GitHub's cron starts late, sometimes by hours, and sometimes not at all. Exectly keeps your cron and starts the workflow itself, on the minute.

### [Use it free at exectly.at →](https://exectly.at)

[![Exectly in half a minute: GitHub's cron runs late, a schedule and a chain are made, and the runs come in live](docs/images/film.webp)](https://exectly.at)

## What you get

- **Schedules that run on time**, in your time zone.
- **Chains:** when one workflow finishes or fails, start the next, even in another repo.
- **Slack and Google Chat messages** when a run starts, succeeds or fails.
- **One live page** with every workflow and run across your repos.

| A schedule | A chain |
|---|---|
| ![A new schedule: weekdays at 09:00 in Lisbon, with its next runs](docs/images/schedule.webp) | ![A chain of workflows, with another one for when the first fails](docs/images/chain.webp) |
| **A run, job by job** | **Slack and Google Chat** |
| ![A running workflow and its jobs](docs/images/runs.webp) | ![The Slack and Google Chat channels of an organization](docs/images/notifications.webp) |

**And all of it on one page:**

![The Exectly dashboard: repositories, workflows with their schedules and chains, and the latest runs](public/dashboard.webp)

## Get started

1. Sign in with GitHub at [exectly.at](https://exectly.at).
2. Pick the repos it can see.
3. Choose a workflow and set its cron.

The workflow needs a `workflow_dispatch` trigger. If it doesn't have one, Exectly offers to add it and shows you the change first.

## More

- [Host it yourself](docs/SELF_HOSTING.md) on Cloudflare's free plan
- [How it works](docs/ARCHITECTURE.md)
- [What it keeps about you](https://exectly.at/privacy)
- [Report a bug or ask for something](https://github.com/pedrocatalao/exectly/issues)

## License

[FSL-1.1-ALv2](LICENSE.md): use it, change it and host it yourself, just not as a competing product. Each version becomes Apache 2.0 after two years.
