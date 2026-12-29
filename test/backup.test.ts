import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, parse } from 'node:path'
import { test, type TestContext } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { createRepo, ensureParentDirectory, intervalMs, nextRun, readConfig } from '../src/config.ts'
import { watch } from '../src/tasks.ts'
import { backup } from '../src/git.ts'

const entry = fileURLToPath(new URL('../src/cli.ts', import.meta.url))

function fixture(t: TestContext) {
  const parent = realpathSync.native(tmpdir())
  const root = mkdtempSync(join(parent, 'repo-ark-test-'))
  t.after(() => {
    assert.equal(dirname(realpathSync.native(root)), parent)
    assert.ok(basename(root).startsWith('repo-ark-test-'))
    rmSync(root, { recursive: true, force: true, maxRetries: 3 })
  })
  const file = join(root, 'config.json')
  function cli(args: string[], expected = 0, input?: string) {
    const result = spawnSync(process.execPath, [entry, '--config', file, ...args], {
      encoding: 'utf8', cwd: root, timeout: 30_000, input,
    })
    const output = result.stdout + result.stderr
    assert.ifError(result.error)
    assert.equal(result.status, expected, output)
    return output
  }
  function source(name: string) {
    const dir = join(root, name)
    mkdirSync(dir)
    git(dir, 'init', '--quiet', '--initial-branch=main')
    commit(dir, 'v1')
    return dir
  }
  return { root, file, cli, source }
}

function git(dir: string, ...args: string[]): string {
  return execFileSync('git', [
    '-c', 'user.name=Repo Ark Test', '-c', 'user.email=test@example.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'tag.gpgSign=false', '-c', 'core.autocrlf=false', ...args,
  ], { cwd: dir, encoding: 'utf8', stdio: 'pipe' }).trim()
}

function commit(dir: string, version: string) {
  writeFileSync(join(dir, 'version.txt'), version)
  git(dir, 'add', 'version.txt')
  git(dir, 'commit', '-qm', version)
}

function version(dir: string): string {
  return readFileSync(join(dir, 'version.txt'), 'utf8')
}

test('盘符根目录下可直接存放仓库和配置，只补建缺失的父目录', t => {
  const { root } = fixture(t)
  const driveRoot = parse(root).root
  assert.equal(ensureParentDirectory(join(driveRoot, 'repo-ark-1')), driveRoot)
  assert.equal(ensureParentDirectory(join(driveRoot, 'repo-ark.json')), driveRoot)
  const dest = join(root, 'a', 'b', 'repo')
  assert.equal(ensureParentDirectory(dest), dirname(dest))
  assert.ok(existsSync(dirname(dest)))
  assert.ok(!existsSync(dest))
  writeFileSync(dest, 'keep')
  assert.throws(() => ensureParentDirectory(join(dest, 'child')), /上级路径不是目录/)
})

test('GitHub 地址、SSH、时间间隔和失败重试', t => {
  const { root } = fixture(t)
  const repo = createRepo('vuejs/core', join(root, 'vue'))
  assert.equal(repo.url, 'https://github.com/vuejs/core.git')
  assert.equal(repo.name, 'vuejs/core')
  assert.equal(createRepo('git@github.com:owner/project.git', root).name, 'owner/project')
  assert.equal(createRepo('https://github.com/owner/project/', root).name, 'owner/project')
  assert.throws(() => createRepo('https://token@github.com/owner/project.git', root))
  assert.throws(() => createRepo('--help', root))
  assert.throws(() => createRepo('vuejs/core', ''))
  for (const invalid of ['0m', '-1h', 'abc', '1.2d', '500d']) assert.throws(() => intervalMs(invalid))
  assert.equal(intervalMs('2d'), 172_800_000)
  assert.equal(nextRun(repo), 0)
  repo.lastAttempt = new Date(0).toISOString()
  assert.equal(nextRun(repo), 6 * 3_600_000)
  repo.error = 'failed'
  assert.equal(nextRun(repo), 300_000)
})

test('单独保存，更新分支和标签，源仓库消失后可以离线读取全部版本，失败不阻塞其他任务', t => {
  const { root, file, source, cli } = fixture(t)
  const a = source('alpha')
  const b = source('beta')
  const first = join(root, '备份 A', 'alpha')
  const second = join(root, 'shelf-b', 'other')
  git(a, 'branch', 'feature')
  git(a, 'tag', 'old')
  cli(['add', a, first, '--every', '8h'])
  cli(['add', b, second, '--every', '1d', '--no-sync'])
  assert.equal(version(first), 'v1')
  assert.ok(!existsSync(second))
  assert.match(cli(['due']), /beta/)
  assert.equal(version(second), 'v1')
  assert.match(cli(['due']), /暂无到期/)
  git(a, 'branch', '-D', 'feature')
  git(a, 'tag', '-d', 'old')
  commit(a, 'v2')
  git(a, 'branch', 'new-branch')
  git(a, 'tag', 'new-tag')
  cli(['sync', 'alpha'])
  assert.equal(version(first), 'v2')
  assert.equal(git(first, 'show', 'origin/feature:version.txt'), 'v1')
  assert.equal(git(first, 'show', 'old:version.txt'), 'v1')
  assert.equal(git(first, 'show', 'origin/new-branch:version.txt'), 'v2')
  assert.equal(git(first, 'show', 'new-tag:version.txt'), 'v2')
  assert.match(cli(['sync', 'alpha']), /已是最新/)
  const lastSuccess = readConfig(file)[0]!.lastSuccess
  assert.equal(dirname(realpathSync.native(a)), root)
  const offline = join(root, 'alpha-offline')
  assert.equal(dirname(offline), root)
  renameSync(a, offline)
  commit(b, 'b2')
  cli(['sync'], 1)
  assert.equal(version(first), 'v2')
  assert.equal(version(second), 'b2')
  assert.equal(git(first, 'show', 'HEAD~1:version.txt'), 'v1')
  git(first, 'fsck', '--full')
  assert.equal(readConfig(file)[0]!.lastSuccess, lastSuccess)
  assert.match(cli(['list']), /上次失败/)
  cli(['remove', 'alpha'])
  assert.equal(version(first), 'v2')
  assert.equal(readConfig(file).length, 1)
})

test('拒绝接管已有目录、重叠路径和重复名称，保留未提交改动，远端回退不会重置本地', t => {
  const { source, root, file, cli } = fixture(t)
  const remote = source('demo')
  const dest = join(root, 'backup')
  const occupied = join(root, 'occupied')
  mkdirSync(occupied)
  writeFileSync(join(occupied, 'important.txt'), 'keep')
  assert.match(cli(['add', remote, occupied], 1), /目录非空/)
  assert.equal(readFileSync(join(occupied, 'important.txt'), 'utf8'), 'keep')
  assert.equal(readConfig(file).length, 0)
  cli(['add', remote, dest])
  assert.match(cli(['add', 'a/repo', dest, '--no-sync'], 1), /重叠/)
  assert.match(cli(['add', 'b/repo', join(dest, 'nested'), '--no-sync'], 1), /重叠/)
  assert.match(cli(['add', remote, join(root, 'another'), '--no-sync'], 1), /已存在/)
  writeFileSync(join(dest, 'version.txt'), 'my-local-code')
  commit(remote, 'v2')
  assert.match(cli(['sync'], 1), /本地改动/)
  assert.equal(version(dest), 'my-local-code')
  writeFileSync(join(dest, 'version.txt'), 'v1')
  cli(['sync'])
  assert.equal(version(dest), 'v2')
  git(remote, 'checkout', '-q', '-b', 'other')
  git(remote, 'branch', '-f', 'main', 'HEAD~1')
  assert.match(cli(['sync'], 1), /无法快进/)
  assert.equal(version(dest), 'v2')
  git(remote, 'branch', '-D', 'main')
  cli(['sync'], 1)
  assert.equal(version(dest), 'v2')
  git(dest, 'remote', 'set-url', 'origin', 'file:///wrong')
  assert.match(cli(['sync'], 1), /origin/)
  assert.equal(version(dest), 'v2')
})

test('真实定时循环重复更新，结束后能重新添加同一副本和修改间隔', async t => {
  const { root, file, source, cli } = fixture(t)
  const remote = source('timer')
  const dest = join(root, 'copy')
  cli(['add', remote, dest, '--every', '1s', '--no-sync'])
  const stop = new AbortController()
  const watching = watch(file, stop.signal)
  const waitFor = async (expected: string) => {
    const until = Date.now() + 20_000
    while (Date.now() < until) {
      if (readConfig(file)[0]?.revision === expected && !existsSync(file + '.lock')) return
      await sleep(100)
    }
    assert.fail(JSON.stringify(readConfig(file)))
  }
  try {
    await waitFor(git(remote, 'rev-parse', 'HEAD'))
    commit(remote, 'v2')
    await waitFor(git(remote, 'rev-parse', 'HEAD'))
    assert.equal(version(dest), 'v2')
  } finally {
    stop.abort()
    await watching
  }
  cli(['remove', 'timer'])
  cli(['add', remote, dest])
  cli(['every', 'timer', '2d'])
  assert.equal(readConfig(file)[0]!.every, '2d')
  assert.equal(version(dest), 'v2')
})

test('备份报告 Git 阶段进度，取消和确认移除均不影响源码', async t => {
  const { root, file, cli, source } = fixture(t)
  const remote = source('progress')
  const dest = join(root, 'copy')
  cli(['add', remote, dest, '--no-sync'])
  const repo = readConfig(file)[0]!
  const events: string[] = []
  await backup(repo, (stage, percent) => events.push(`${stage} ${percent}`))
  assert.ok(events.includes('接收对象 100'), events.join(', '))
  const cancel = cli([], 0, '6\n1\n\n0\n')
  assert.match(cancel, /移除备份任务「progress」？\[y\/N\]/)
  assert.match(cancel, /已取消移除/)
  assert.doesNotMatch(cancel, /自行删除|保留源码/)
  assert.equal(readConfig(file).length, 1)
  assert.match(cli([], 0, '6\n1\ny\n0\n'), /已移除任务.*自行删除/)
  assert.equal(readConfig(file).length, 0)
  assert.equal(version(dest), 'v1')
})

test('交互菜单和配置锁，不覆盖损坏的配置文件', t => {
  const { root, file, cli, source } = fixture(t)
  const remote = source('menu')
  const dest = join(root, 'menu backup')
  assert.match(cli([], 0, ['1', remote, '"' + dest + '"', '', '2', '0', ''].join('\n')), /首次备份完成/)
  assert.equal(version(dest), 'v1')
  assert.equal(readConfig(file)[0]!.every, '6h')
  writeFileSync(file + '.lock', String(process.pid))
  assert.match(cli(['remove', 'menu'], 1), /其他操作/)
  assert.equal(readConfig(file).length, 1)
  rmSync(file + '.lock')
  writeFileSync(file, '{invalid')
  cli(['add', 'owner/repo', join(root, 'another'), '--no-sync'], 1)
  assert.equal(readFileSync(file, 'utf8'), '{invalid')
  assert.ok(!existsSync(file + '.lock'))
})

test('首次下载失败后可重试，拒绝切换过的分支和重定向的工作区', t => {
  const { root, file, source, cli } = fixture(t)
  const remote = join(root, '本地 demo')
  const dest = join(root, '备份 copy')
  mkdirSync(dest)
  assert.match(cli(['add', remote, dest], 1), /任务已保留/)
  const failed = readConfig(file)[0]!
  assert.equal(failed.name, '本地-demo')
  assert.equal(failed.lastSuccess, undefined)
  assert.ok(failed.error)
  source('本地 demo')
  cli(['sync'])
  assert.equal(version(dest), 'v1')
  assert.equal(readConfig(file)[0]!.error, undefined)
  git(dest, 'checkout', '-q', '-b', 'temporary')
  commit(remote, 'v2')
  assert.match(cli(['sync'], 1), /分支已切换/)
  assert.equal(version(dest), 'v1')
  git(dest, 'checkout', '-q', 'main')
  git(dest, 'config', '--local', 'core.worktree', remote)
  assert.match(cli(['sync'], 1), /工作区与任务目录不一致/)
  assert.equal(version(remote), 'v2')
  assert.equal(version(dest), 'v1')
  git(dest, 'config', '--local', '--unset', 'core.worktree')
  cli(['sync'])
  assert.equal(version(dest), 'v2')
})
