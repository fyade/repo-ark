import { execFile } from 'node:child_process'
import { existsSync, lstatSync, readdirSync, realpathSync } from 'node:fs'
import { join, relative } from 'node:path'
import { promisify } from 'node:util'
import { ensureParentDirectory, type Repository } from './config.ts'

const run = promisify(execFile)
const headsPrefix = 'refs/heads/'

export type Progress = (stage: string, percent?: number) => void
const stages = new Map([
  ['Counting objects', '统计对象'], ['Compressing objects', '压缩对象'],
  ['Receiving objects', '接收对象'], ['Resolving deltas', '解析差异'],
  ['Updating files', '更新文件'], ['Checking out files', '检出文件'],
  ['Unpacking objects', '解包对象'], ['Filtering content', '处理文件'],
])

function git(dir: string, ...args: string[]): Promise<string> {
  return runGit(dir, args)
}

async function runGit(dir: string, args: string[], progress?: Progress): Promise<string> {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'never',
    GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND || 'ssh -o BatchMode=yes',
  }
  // 即使从 Git 钩子启动，也只操作指定的备份目录。
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY']) {
    delete env[key]
  }
  if (progress) env.LC_ALL = 'C'
  try {
    const command = run('git', args, {
      cwd: dir, env, windowsHide: true, encoding: 'utf8', timeout: 30 * 60_000, maxBuffer: 4 * 1024 * 1024,
    })
    if (progress) {
      // Git 用回车刷新同一行，一条进度消息可能跨多个数据块。
      let pending = ''
      command.child.stderr?.on('data', chunk => {
        const lines = (pending + chunk).split(/[\r\n]/)
        pending = lines.pop()!
        for (const line of lines) {
          const match = /^(?:remote: )?([^:]+):\s*(\d{1,3})%/.exec(line)
          if (!match) continue
          const stage = stages.get(match[1]!)
          if (stage) progress(stage, Number(match[2]))
        }
      })
    }
    const { stdout } = await command
    return stdout.trim()
  } catch (cause) {
    const error = cause as NodeJS.ErrnoException & { killed?: boolean, stderr?: string }
    if (error.code === 'ENOENT') throw new Error('找不到 Git 或工作目录，请检查 git --version 和保存路径。')
    if (error.killed) throw new Error('Git 操作超时或已被终止。')
    const detail = error.stderr?.split(/[\r\n]+/).filter(line => !/:\s*\d{1,3}%/.test(line)).join('\n').trim() || error.message
    throw new Error(detail.replace(/(https?:\/\/)[^/\s]+@/gi, '$1***@').slice(0, 1200))
  }
}

// 返回空值表示允许首次克隆。已有目录必须是本工具创建且来源完全一致的副本。
export async function inspectTarget(repo: Repository): Promise<string | undefined> {
  const { dir, url } = repo
  if (!existsSync(dir)) return
  if (!lstatSync(dir).isDirectory() || relative(dir, realpathSync.native(dir)) !== '') {
    throw new Error(`保存路径不是普通目录或已被重定向：${dir}`)
  }
  if (!readdirSync(dir).length) return
  const metadata = join(dir, '.git')
  const occupied = new Error(`目录非空，且不是该任务的 Repo Ark 备份：${dir}`)
  if (!existsSync(metadata) || !lstatSync(metadata).isDirectory()) throw occupied
  const branch = await git(dir, 'config', '--local', '--get', 'repoark.branch').catch(() => '')
  if (!branch.startsWith(headsPrefix)) throw occupied
  const worktree = await git(dir, 'rev-parse', '--show-toplevel')
  if (relative(dir, worktree) !== '') throw new Error('Git 工作区与任务目录不一致，已停止更新。')
  const origin = await git(dir, 'config', '--local', '--get', 'remote.origin.url')
  if (origin !== url) throw new Error('本地 origin 与任务地址不一致，已停止更新。')
  return branch
}

async function currentRevision(dir: string): Promise<string> {
  return git(dir, 'rev-parse', '--verify', 'HEAD^{commit}')
}

export async function backup(repo: Repository, progress?: Progress): Promise<{ revision: string, message: string }> {
  const { dir, url } = repo
  progress?.('检查目录')
  const verbosity = progress ? '--progress' : '--quiet'
  const branch = await inspectTarget(repo)
  if (!branch) {
    const parent = ensureParentDirectory(dir)
    if (relative(parent, realpathSync.native(parent)) !== '') {
      throw new Error('保存目录的上级路径已被重定向，请检查。')
    }
    // 仅在目标不存在或为空时克隆。本地源也使用独立的对象库。
    progress?.('连接仓库')
    await runGit(parent, ['clone', verbosity, '--no-local', '--origin', 'origin', '--', url, dir], progress)
    progress?.('核对版本')
    const head = await git(dir, 'symbolic-ref', 'HEAD')
    await git(dir, 'config', '--local', 'repoark.branch', head)
    return { revision: await currentRevision(dir), message: '首次备份完成' }
  }

  const head = await git(dir, 'symbolic-ref', '--quiet', 'HEAD').catch(() => '')
  const branchName = branch.slice(headsPrefix.length)
  if (head !== branch) throw new Error(`本地分支已切换，请先切回 ${branchName}。`)
  const changes = await git(dir, 'status', '--porcelain', '--untracked-files=normal', '--ignore-submodules=none')
  if (changes) throw new Error('目录中有本地改动或未跟踪文件，已跳过。请先妥善保存并整理工作区。')

  // 指定当前分支使分支消失时明确报错，同时保留远端已删除的其他分支和标签。
  progress?.('拉取更新')
  await runGit(dir, ['fetch', verbosity, '--atomic', '--no-prune', '--no-prune-tags',
    '--no-recurse-submodules', '--tags', 'origin', branch, '+refs/heads/*:refs/remotes/origin/*'], progress)
  progress?.('核对版本')
  const target = await git(dir, 'rev-parse', '--verify', `refs/remotes/origin/${branchName}^{commit}`)
  const before = await currentRevision(dir)
  if (before === target) return { revision: before, message: '已是最新' }

  try {
    await git(dir, 'merge-base', '--is-ancestor', before, target)
  } catch {
    throw new Error('远端历史已改写或本地存在额外提交，无法快进，已保留当前源码和历史。')
  }
  progress?.('更新源码')
  await git(dir, 'merge', '--quiet', '--ff-only', '--no-autostash', '--no-overwrite-ignore', target)
  const revision = await currentRevision(dir)
  if (revision !== target) throw new Error('工作区未更新到预期版本，请检查本地分支。')
  return { revision, message: '已更新' }
}
