# codex

The stages and their rules are the same in Codex. This file covers where Codex differs: where the skill lives, what its sandbox lets through, and how the stops work in `codex exec`. The scheduled run has its own recipe in `references/run.md`, «Codex».

## Where the skill goes

Clone it to `~/.agents/skills/seo-machine` to use it in every repo, or to the product repo's `.agents/skills/seo-machine` to use it in that repo only. In the second case the skill's folder sits in the product repo: keep it out of git (`.gitignore`) or commit it yourself, because a machine PR never carries it. The workspace stays outside the repo either way (`SKILL.md`, «Where things live»).

## Sandbox and network

In `workspace-write`, Codex writes only inside the folder it was started in and the folders added with `--add-dir`, and the network is off. The skill needs both: detect, audit, research and Search Console fetch pages, and the workspace `~/seo-machine/<host>/` lies outside the product repo. Start an interactive session from the product repo like this:

```sh
codex -s workspace-write \
  -c sandbox_workspace_write.network_access=true \
  --add-dir ~/seo-machine/<host>
```

With `SEO_MACHINE_WORKSPACE` set, add that folder instead.

## Git writes and `pr.mjs`

Codex's sandbox keeps `.git` read-only even inside a writable folder (`references/run.md`, «Codex»), so any git write `pr.mjs` makes can fail there: `start` adding the worktree, the fetch, the commit. `pr.mjs open` also commits with plain `git commit`, so the repo's hooks and the user's global hooks run inside the sandbox, and a hook that writes outside the writable folders (a secret scanner's temp file under the home folder, a cache) fails too. The script then stops with `PR_GIT_FAILED`, `PR_START_FAILED` or `PR_COMMIT_FAILED`, naming git's or the hook's error; nothing is pushed. Never skip the hook (`--no-verify`, a changed `core.hooksPath`). Either approve the command when Codex asks to run it outside the sandbox, or run the PR step, `node <skill-dir>/scripts/pr.mjs open …`, outside the sandbox: in a plain terminal or a session without one. The same goes for `start`. Then run the step again on the same worktree; the staged files are still there.

## The review on another model

`references/write.md` §4 needs a model other than the one that wrote the draft. In Codex that is a subagent on another model, or `codex exec -m <model>` started from the interactive session with the crosscheck inputs in its prompt. `codex exec` started inside the sandbox needs the network turned on, as above, to reach its model.

## Stops in `codex exec`

`codex exec` runs to the end and never waits for a reply. The first session's stops (the profile, the fork, the cluster marks, the first page) still apply there. A stop counts as answered only when the prompt already gives that stop's answer: the product as the user describes it, the fork they chose, their marks for the clusters. A stop with no answer ends the run: write the head and the log line for that stop, and the next session resumes from it. An answer given in advance never covers a step it does not name, and the merge stays the person's.
