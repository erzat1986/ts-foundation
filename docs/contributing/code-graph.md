# Code graph hooks

The repository includes GitNexus hooks to refresh the code graph after a commit and before a push. This keeps the local index aligned with the Git revision being reviewed.

## Install the hooks

Install the GitNexus CLI using its current official instructions, then make `gitnexus` available on `PATH`. If it is installed elsewhere, set `GITNEXUS_CLI` to the executable path.

From the repository root, run:

```sh
npm run gitnexus:install-hooks
```

The installer adds `post-commit` and `pre-push` hooks. It refuses to replace existing custom hooks so it cannot silently remove other repository checks. If it reports a custom hook, keep that hook and add a call to `python3 scripts/gitnexus-refresh.py` after its existing checks.

Do not bypass the pre-push hook with `--no-verify`.

## What the hooks verify

- After a commit, the hook analyzes the current checkout, checks GitNexus status, and compares the indexed commit with `HEAD`.
- Before a push, the hook repeats the refresh and blocks the push if the index cannot be aligned.
- A post-commit refresh failure does not undo the commit. It writes a failure marker in Git's shared metadata directory; the next successful refresh removes it.
- Set `GITNEXUS_MCP_HOME` when the same refresh must update a separately registered MCP index. `GITNEXUS_MCP_NAME` selects that index's project name.

These hooks run locally. CI and a different developer checkout have separate GitNexus registries and need their own CLI setup and verification.
