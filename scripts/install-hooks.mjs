#!/usr/bin/env node
/**
 * 把仓库内的 pre-commit 门禁挂上：`git config core.hooksPath scripts/hooks`。
 *
 * 只写**当前仓库**的 .git/config（幂等，可反复执行）；不碰 ~/.gitconfig，
 * 也不覆盖 .git/hooks 下的任何文件——要撤掉就 `git config --unset core.hooksPath`。
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync } from 'node:fs';
import path from 'node:path';

const HOOKS_PATH = 'scripts/hooks';

function git(args) {
  return execFileSync('git', args, { encoding: 'utf8' }).trim();
}

let repoRoot;
try {
  repoRoot = git(['rev-parse', '--show-toplevel']);
} catch {
  console.error('hooks:install 需要在 git 仓库内运行');
  process.exit(1);
}

const hookFile = path.join(repoRoot, HOOKS_PATH, 'pre-commit');
if (!existsSync(hookFile)) {
  console.error(`hooks:install 找不到 ${HOOKS_PATH}/pre-commit`);
  process.exit(1);
}
// git 跟踪的是可执行位；拷贝/解压后可能丢，这里补一次（内容不变，只有 mode 变化）。
chmodSync(hookFile, 0o755);

const before = (() => {
  try {
    return git(['config', '--local', '--get', 'core.hooksPath']);
  } catch {
    return '';
  }
})();

execFileSync('git', ['config', '--local', 'core.hooksPath', HOOKS_PATH], {
  cwd: repoRoot,
  stdio: 'inherit',
});

const after = git(['config', '--local', '--get', 'core.hooksPath']);
console.log(
  before === after
    ? `hooks:install 已就绪（core.hooksPath=${after}，未改动）`
    : `hooks:install 完成：core.hooksPath ${before || '(未设置)'} → ${after}`,
);
console.log(`  提交时执行：${path.join(repoRoot, HOOKS_PATH, 'pre-commit')}`);
console.log('  跳过单次检查：SKIP_HOOKS=1 git commit ...');
console.log('  撤掉：git config --local --unset core.hooksPath');
