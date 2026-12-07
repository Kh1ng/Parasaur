/**
 * Builds real git patches at test time (node only): one commit pair that
 * covers the shapes the diff viewer must render, plus a merge commit. Used by
 * the parser unit tests and the viewer component tests, so no hand-written
 * patch stands in for git's output.
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

// The same flags the server passes (apps/server/src/gitCache.ts DIFF_ARGS).
const DIFF = ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--src-prefix=a/', '--dst-prefix=b/', '-C'];

export const NAMES = {
  spaces: 'dir with space/file name.txt',
  trailingSpace: 'trailing space ',
  quotes: 'a space " é😀.txt',
  nonAscii: 'café.txt',
  emojiNewline: 'emoji\n😀.txt',
  tab: 'tab\there.txt',
  modeOnly: 'mode b/test',
  renamedFrom: 'rename-src.txt',
  renamedTo: 'renamed "dst" 😀.txt',
  bom: '\uFEFFbom\tname.txt'
};

const lines = (count: number, label: string) => Array.from({ length: count }, (_, i) => `${label} ${i + 1}`);

export interface RealGitRepo {
  dir: string;
  git(args: string[]): string;
  /** Patch of HEAD~1..HEAD with the server's flags; extra args before the range. */
  patch(extra?: string[]): string;
  /** `git diff --numstat -z` of the same range: new path -> [added, removed] (null for binary). */
  numstat(extra?: string[]): Map<string, [number, number] | null>;
  /** File content at a revision, raw bytes decoded as UTF-8. */
  show(rev: string, path: string): string;
  cleanup(): void;
}

export function buildRealGitRepo(): RealGitRepo {
  const dir = mkdtempSync(join(tmpdir(), 'gah-web-realgit-'));
  const git = (args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const write = (path: string, content: string | Buffer) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  };
  git(['init', '--quiet', '--initial-branch=main']);
  git(['config', 'user.email', 't@t']);
  git(['config', 'user.name', 't']);
  git(['config', 'core.autocrlf', 'false']);

  // --- old side -----------------------------------------------------------
  const many = lines(300, 'line');
  write('many-hunks.txt', `${many.join('\n')}\n`);
  write(NAMES.renamedFrom, `${lines(40, 'keep').join('\n')}\n`);
  write('pure-rename-src.txt', `${lines(10, 'pure').join('\n')}\n`);
  write('bom-src.txt', `${lines(10, 'bom').join('\n')}\n`);
  write('copy-src.txt', `${lines(40, 'copy').join('\n')}\n`);
  write('binary.dat', Buffer.from([0, 1, 2, 3, 0, 255]));
  write(NAMES.modeOnly, 'echo mode\n');
  write('empty-deleted.txt', '');
  write('no-newline-old.txt', 'a\nb');
  write('no-newline-new.txt', 'a\nb\n');
  write('no-newline-both.txt', 'only old');
  write('crlf.txt', 'one\r\ntwo\r\nthree\r\n');
  write('eol-only.txt', 'same text\r\n');
  write(NAMES.spaces, 'space old\n');
  write(NAMES.trailingSpace, 'trailing old\n');
  write(NAMES.quotes, 'quotes old\n');
  write(NAMES.nonAscii, 'café old\n');
  write(NAMES.emojiNewline, 'emoji old\n');
  write(NAMES.tab, 'tab old\n');
  write('header-lookalikes.sql', ['select 1;', '-- old comment', 'diff --git a/x b/y', '@@ -1 +1 @@', '--- a/fake', 'select 2;', ''].join('\n'));
  write('whitespace.txt', 'const a = 1;\nconst b = 2;\n');
  git(['add', '-A']);
  git(['commit', '--quiet', '-m', 'old']);

  // --- new side -----------------------------------------------------------
  const edited = [...many];
  for (const at of [0, 49, 120, 200, 299]) edited[at] = `${edited[at]} EDITED`;
  edited.splice(150, 0, 'inserted A', 'inserted B');
  edited.splice(80, 1);
  write('many-hunks.txt', `${edited.join('\n')}\n`);
  rmSync(join(dir, NAMES.renamedFrom));
  write(NAMES.renamedTo, `${lines(40, 'keep').map((line, i) => (i === 20 ? `${line} changed` : line)).join('\n')}\n`);
  rmSync(join(dir, 'pure-rename-src.txt'));
  write('pure rename dst.txt', `${lines(10, 'pure').join('\n')}\n`);
  rmSync(join(dir, 'bom-src.txt'));
  write(NAMES.bom, `${lines(10, 'bom').join('\n')}\n`);
  write('copy-src.txt', `${lines(40, 'copy').map((line, i) => (i === 0 ? 'copy source edited' : line)).join('\n')}\n`);
  write('copy-dst.txt', `${lines(40, 'copy').map((line, i) => (i === 39 ? 'copy dst edited' : line)).join('\n')}\n`);
  write('binary.dat', Buffer.from([0, 9, 9, 9, 0, 255, 7]));
  chmodSync(join(dir, NAMES.modeOnly), 0o755);
  write('empty-added.txt', '');
  rmSync(join(dir, 'empty-deleted.txt'));
  write('no-newline-old.txt', 'a\nc\n');
  write('no-newline-new.txt', 'a\nb\nc');
  write('no-newline-both.txt', 'only new');
  write('crlf.txt', 'one\r\nTWO\r\nthree\r\n');
  write('eol-only.txt', 'same text\n');
  write(NAMES.spaces, 'space new\n');
  write(NAMES.trailingSpace, 'trailing new\n');
  write(NAMES.quotes, 'quotes new\n');
  write(NAMES.nonAscii, 'café new\n');
  write(NAMES.emojiNewline, 'emoji new\n');
  write(NAMES.tab, 'tab new\n');
  write('header-lookalikes.sql', ['select 1;', '++ new marker', '+++ b/fake', 'diff --git a/x b/y', '\\ fake marker', 'select 2;', ''].join('\n'));
  write('whitespace.txt', 'const  a  =  1;\nconst b = 3;\n');
  git(['add', '-A']);
  git(['commit', '--quiet', '-m', 'new']);

  const range = ['HEAD~1', 'HEAD'];
  return {
    dir,
    git,
    patch: (extra = []) => git(['-c', 'core.quotePath=false', ...DIFF, ...extra, ...range]),
    numstat(extra = []) {
      const tokens = git(['diff', '--numstat', '-z', '-C', ...extra, ...range]).split('\0');
      const result = new Map<string, [number, number] | null>();
      for (let i = 0; i < tokens.length - 1;) {
        const [added, removed, ...rest] = tokens[i].split('\t');
        const path = rest.join('\t');
        // A rename or copy lists an empty path, then old and new paths.
        const name = path === '' ? tokens[i + 2] : path;
        i += path === '' ? 3 : 1;
        result.set(name, added === '-' ? null : [Number(added), Number(removed)]);
      }
      return result;
    },
    show: (rev, path) => execFileSync('git', ['-C', dir, 'show', `${rev}:${path}`], { encoding: 'utf8' }),
    cleanup: () => rmSync(dir, { recursive: true, force: true })
  };
}

/** A merge commit whose combined diff (`git show --cc`) changes one file. */
export function buildMergePatch(): { patch: string; cleanup(): void } {
  const dir = mkdtempSync(join(tmpdir(), 'gah-web-realgit-merge-'));
  const git = (...args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
  git('init', '--quiet', '--initial-branch=main');
  git('config', 'user.email', 't@t');
  git('config', 'user.name', 't');
  writeFileSync(join(dir, 'm.txt'), 'base\n');
  git('add', '-A');
  git('commit', '--quiet', '-m', 'base');
  git('switch', '--quiet', '-c', 'side');
  writeFileSync(join(dir, 'm.txt'), 'side\n');
  git('commit', '--quiet', '-am', 'side');
  git('switch', '--quiet', 'main');
  writeFileSync(join(dir, 'm.txt'), 'main\n');
  git('commit', '--quiet', '-am', 'main');
  try { git('merge', '--quiet', 'side'); } catch { /* conflict expected */ }
  writeFileSync(join(dir, 'm.txt'), 'resolved\n');
  git('commit', '--quiet', '-am', 'merge');
  return {
    patch: git('show', '--format=', '--cc', '--no-color', 'HEAD'),
    cleanup: () => rmSync(dir, { recursive: true, force: true })
  };
}
