// Changing a workflow file: add workflow_dispatch, remove GitHub's cron, or add one back.

import { type Access, findRepo, requireWrite } from '../access.ts';
import { type Session } from '../auth.ts';
import { CronError, isValidTimeZone, toGithubCron } from '../cron.ts';
import type { Env } from '../env.ts';
import { GitHubError, gh } from '../github.ts';
import { HttpError, decodeBase64Utf8, encodeBase64Utf8, json } from '../util.ts';
import { type CronToAdd, EditError, type WorkflowChange, applyChange } from '../workflowEdit.ts';
import { readBody } from './http.ts';

const CHANGES: Record<WorkflowChange, { title: (file: string) => string; body: string; branch: string }> = {
  add_dispatch: {
    title: (file) => `Add workflow_dispatch to ${file}`,
    body: 'Lets the workflow be started from outside GitHub, so Exectly can run it on time or on demand. Its other triggers are unchanged.',
    branch: 'add-workflow-dispatch',
  },
  remove_schedule: {
    title: (file) => `Remove the GitHub cron from ${file}`,
    body: "Exectly now starts this workflow on schedule through workflow_dispatch, so GitHub's own `schedule:` trigger would only run it a second time, late.",
    branch: 'remove-github-cron',
  },
  add_schedule: {
    title: (file) => `Run ${file} on GitHub's cron again`,
    body: "Exectly no longer starts this workflow on schedule, so GitHub's own `schedule:` trigger runs it again, at the same times.",
    branch: 'add-github-cron',
  },
};

const NO_WRITE_PERMISSION =
  "Exectly isn't allowed to change workflow files here yet. The GitHub App needs Contents, Workflows and Pull requests set to Read and write, and the account that installed it has to accept the new permissions.";

/**
 * Preview (preview: true) or save one change to a workflow file. Saving uses
 * the signed-in person's own GitHub token, so the commit or pull request is
 * theirs and GitHub applies their rights and the branch's rules.
 */
export async function editWorkflow(req: Request, env: Env, session: Session, access: Access, repoId: number, workflowId: number): Promise<Response> {
  const repo = findRepo(access, repoId);
  requireWrite(repo);
  const body = await readBody(req);
  const change = body.change as WorkflowChange;
  if (!(change in CHANGES)) throw new HttpError(400, 'Unknown change');
  let add: CronToAdd | undefined;
  if (change === 'add_schedule') {
    const timezone = typeof body.timezone === 'string' ? body.timezone : 'UTC';
    if (!isValidTimeZone(timezone)) throw new HttpError(400, 'Unknown time zone');
    try {
      add = { cron: toGithubCron(String(body.cron ?? '')), timezone };
    } catch (e) {
      if (e instanceof CronError) throw new HttpError(400, e.message);
      throw e;
    }
  }
  const token = session.accessToken;
  const base = `/repos/${encodeURIComponent(repo.owner)}/${encodeURIComponent(repo.name)}`;
  const branch = repo.default_branch;

  const wf = await gh<{ name: string; path: string }>(token, 'GET', `${base}/actions/workflows/${workflowId}`);
  if (!wf.path.startsWith('.github/workflows/')) throw new HttpError(400, "GitHub manages this workflow; it has no file to change");
  const filePath = `${base}/contents/${wf.path.split('/').map(encodeURIComponent).join('/')}`;
  const [file, br] = await Promise.all([
    gh<{ sha: string; content: string }>(token, 'GET', `${filePath}?ref=${encodeURIComponent(branch)}`),
    gh<{ protected: boolean; commit: { sha: string } }>(token, 'GET', `${base}/branches/${encodeURIComponent(branch)}`),
  ]);
  const before = decodeBase64Utf8(file.content);
  let after: string;
  try {
    after = applyChange(before, change, add);
  } catch (e) {
    if (e instanceof EditError) throw new HttpError(400, e.message);
    throw e;
  }
  const fileName = wf.path.split('/').pop()!;
  const { title, body: prBody, branch: branchPrefix } = CHANGES[change];

  if (body.preview === true) {
    return json({ path: wf.path, name: wf.name, branch, protected: br.protected, sha: file.sha, before, after });
  }
  if (body.base_sha !== file.sha) throw new HttpError(409, 'The file changed on GitHub after you reviewed it. Review the change again.');

  const content = encodeBase64Utf8(after);
  const wantCommit = body.mode !== 'pr';
  let result: { mode: 'commit' | 'pr'; html_url: string; fell_back?: boolean } | null = null;
  try {
    if (wantCommit && !br.protected) {
      try {
        const r = await gh<{ commit: { html_url: string } }>(token, 'PUT', filePath, { message: title(fileName), content, sha: file.sha, branch });
        result = { mode: 'commit', html_url: r.commit.html_url };
      } catch (e) {
        // Rulesets and protection that the branch API doesn't report land here.
        if (!(e instanceof GitHubError) || ![403, 409, 422].includes(e.status) || /not accessible by integration/i.test(e.message)) throw e;
      }
    }
    if (!result) {
      const head = `exectly/${branchPrefix}-${workflowId}-${Date.now().toString(36)}`;
      await gh(token, 'POST', `${base}/git/refs`, { ref: `refs/heads/${head}`, sha: br.commit.sha });
      await gh(token, 'PUT', filePath, { message: title(fileName), content, sha: file.sha, branch: head });
      const pr = await gh<{ html_url: string }>(token, 'POST', `${base}/pulls`, {
        title: title(fileName),
        head,
        base: branch,
        body: `${prBody}\n\nOpened from Exectly by @${session.user.login}.`,
      });
      result = { mode: 'pr', html_url: pr.html_url, fell_back: wantCommit || undefined };
    }
  } catch (e) {
    if (e instanceof GitHubError && (e.status === 403 || e.status === 404)) throw new HttpError(403, NO_WRITE_PERMISSION);
    if (e instanceof GitHubError) throw new HttpError(502, `GitHub refused the change (${e.status}): ${e.message}`);
    throw e;
  }

  if (typeof caches !== 'undefined') await caches.default.delete(new Request(`${env.APP_URL}/__cache/repo-actions-tz/${repo.id}`));
  return json({ ok: true, ...result });
}
