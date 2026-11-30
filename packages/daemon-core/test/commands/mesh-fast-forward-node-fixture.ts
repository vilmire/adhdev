// Shared real-git fixture for mesh-fast-forward-node*.test.ts. The original single file ran its 23 cases serially in one vitest worker (~181s); it was split into three files (core / submodule gitlink drift / ledger + push visibility) that run in parallel workers. Helpers moved verbatim; no assertion changed.
import { bindPushDestination } from '../helpers/public-push-patterns'
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8' }).trim()
}

export function configureUser(repo: string) {
  git(repo, ['config', 'user.email', 'vilmire@users.noreply.github.com'])
  git(repo, ['config', 'user.name', 'vilmire'])
}

export function commitFile(repo: string, path: string, content: string, message: string) {
  writeFileSync(join(repo, path), content, 'utf-8')
  git(repo, ['add', path])
  git(repo, ['commit', '-q', '-m', message])
}

export function createRemoteBackedRepo(root: string) {
  const origin = join(root, 'origin.git')
  const seed = join(root, 'seed')
  const work = join(root, 'work')
  mkdirSync(seed, { recursive: true })
  git(root, ['init', '--bare', '-q', origin])
  git(origin, ['config', 'remote.origin.url', 'https://github.com/vilmire/adhdev-cloud.git'])
  git(seed, ['init', '-q', '-b', 'main'])
  configureUser(seed)
  commitFile(seed, 'README.md', 'base\n', 'init')
  git(seed, ['remote', 'add', 'origin', origin])
  git(seed, ['push', '-q', '-u', 'origin', 'main'])
  git(root, ['clone', '-q', origin, work])
  configureUser(work)
  bindPushDestination(work, origin, 'oss')
  git(work, ['config', 'remote.origin.adhdev-private', 'true'])
  return { origin, seed, work }
}

export function pushRemoteCommit(seed: string, content = 'base\nremote\n') {
  commitFile(seed, 'README.md', content, 'remote update')
  git(seed, ['push', '-q', 'origin', 'main'])
}
