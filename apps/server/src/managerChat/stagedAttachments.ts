/**
 * The directory headless backends' staged attachment copies live in, and
 * the server-managed Git operations that must never see it.
 *
 * Staged copies are prompt input, not workspace state: they land inside the
 * conversation cwd only because Vibe's read handler and AGY's sandbox
 * cannot read outside it, and they must never reach a commit, a PR's file
 * selection, a helper diff, a handoff checkpoint or an archive patch. Git's
 * own exclude rules are one layer (info/exclude, resolved through
 * `git rev-parse --git-path` so a linked worktree's common exclude file is
 * written -- git reads that one, not the worktree-local path); every
 * server-managed Git operation filters the directory out explicitly as
 * well, because ignore rules only hide, they do not remove the files from
 * `add -A`.
 */
export const STAGED_ATTACHMENTS_DIR = '.gah';

/** True when a repo-relative path points inside the staged-attachments
 * tree (or the tree itself). */
export function isStagedAttachmentPath(path: string): boolean {
  return path === STAGED_ATTACHMENTS_DIR || path.startsWith(`${STAGED_ATTACHMENTS_DIR}/`);
}

/** Pathspec arguments that add everything except the staged-attachments
 * tree, for the server-managed `git add` operations (handoff checkpoints,
 * archive patches). Used as `git add -A -- . <these>`. */
export const STAGED_ATTACHMENTS_GIT_EXCLUDE_PATHS = [
  `:(exclude)${STAGED_ATTACHMENTS_DIR}`,
  `:(exclude)${STAGED_ATTACHMENTS_DIR}/**`
] as const;
