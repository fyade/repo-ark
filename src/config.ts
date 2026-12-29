import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, parse, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export interface Repository {
  name: string
  url: string
  dir: string
  every: string
  lastAttempt?: string
  lastSuccess?: string
  revision?: string
  error?: string
}

export const defaultConfig = fileURLToPath(new URL('../repo-ark.json', import.meta.url))
export const defaultInterval = '6h'
const units = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }

export function intervalMs(value: string): number {
  const match = typeof value === 'string' && /^([1-9]\d*)([smhd])$/.exec(value)
  const ms = match && Number(match[1]) * units[match[2] as keyof typeof units]
  if (!ms || !Number.isSafeInteger(ms) || ms > 365 * units.d) {
    throw new Error('间隔应为正整数加 s、m、h 或 d，例如 30m、6h、1d，最长 365d。')
  }
  return ms
}

export function nextRun(repo: Repository): number {
  if (!repo.lastAttempt) return 0
  const interval = intervalMs(repo.every)
  return Date.parse(repo.lastAttempt) + (repo.error ? Math.min(interval, 300_000) : interval)
}

// Windows 对已有盘符根目录调用递归 mkdir 会报 EPERM。只创建缺失的普通目录。
export function ensureParentDirectory(target: string): string {
  const parent = dirname(target)
  const existing = statSync(parent, { throwIfNoEntry: false })
  if (existing) {
    if (!existing.isDirectory()) throw new Error(`上级路径不是目录：${parent}`)
    return parent
  }
  const root = parse(resolve(parent)).root
  if (parent === root || !existsSync(root)) throw new Error(`无法访问磁盘或网络共享：${root}`)
  mkdirSync(parent, { recursive: true })
  return parent
}

// 解析已存在的父目录，避免两个路径通过符号链接或目录联接指向同一份备份。
function absolutePath(input: string): string {
  if (!input.trim() || /[\x00-\x1f]/.test(input)) throw new Error('请输入有效的保存路径。')
  const full = resolve(input.replace(/^~(?=[\\/]|$)/, () => homedir()))
  let parent = full
  while (!existsSync(parent) && dirname(parent) !== parent) parent = dirname(parent)
  return resolve(realpathSync.native(parent), relative(parent, full))
}

function contains(parent: string, child: string): boolean {
  const rest = relative(parent, child)
  return !isAbsolute(rest) && rest !== '..' && !rest.startsWith('..' + sep)
}

function overlap(a: string, b: string): boolean {
  return contains(a, b) || contains(b, a)
}

function sourceAddress(input: string): string {
  if (isAbsolute(input)) return pathToFileURL(absolutePath(input)).href
  if (!input || /[\x00-\x20]/.test(input)) {
    throw new Error('仓库地址为空或含有空白字符。')
  }
  if (/^[\w.-]+\/[\w.-]+$/.test(input)) return `https://github.com/${input.replace(/\.git$/, '')}.git`
  if (/^git@[\w.-]+:[\w./-]+$/.test(input)) return input
  if (URL.canParse(input)) {
    const url = new URL(input)
    if (url.protocol === 'file:') return pathToFileURL(fileURLToPath(url)).href
    if (url.password || (url.protocol === 'https:' && url.username) || url.search || url.hash) {
      throw new Error('请移除地址中的凭据、查询参数和锚点，私有仓库可使用 Git 凭据管理器或 SSH。')
    }
    if (['https:', 'ssh:'].includes(url.protocol) && url.hostname && url.pathname.length > 1) {
      return url.href.replace(/\/+$/, '')
    }
  }
  throw new Error('请提供 owner/repo、HTTPS 或 SSH 仓库地址，或本地 Git 仓库的绝对路径。')
}

export function createRepo(source: string, dir: string, every = defaultInterval, name?: string): Repository {
  const url = sourceAddress(source.trim())
  const path = url.startsWith('git@') ? url.slice(url.indexOf(':') + 1) : new URL(url).pathname
  const parts = path.replace(/\.git$/, '').split('/').filter(Boolean)
  const inferred = url.startsWith('file:')
    ? basename(fileURLToPath(url), '.git').replace(/\s+/g, '-')
    : parts.slice(-2).join('/')
  const repo = { name: name ?? inferred, url, dir: absolutePath(dir), every }
  validate(repo, [])
  return repo
}

export function validate(repo: Repository, others: Repository[]): void {
  if (!repo || typeof repo.name !== 'string' || !/^[\p{L}\p{N}_.][\p{L}\p{N}_./-]*$/u.test(repo.name)) {
    throw new Error('任务名无效，可用 --name 指定名称，例如 --name my-project。')
  }
  if (typeof repo.url !== 'string' || sourceAddress(repo.url) !== repo.url) throw new Error('配置中的仓库地址无效。')
  if (typeof repo.dir !== 'string' || !isAbsolute(repo.dir) || resolve(repo.dir) === parse(repo.dir).root || /[\x00-\x1f]/.test(repo.dir)) {
    throw new Error('保存目录必须是独立的绝对路径，不能使用磁盘根目录。')
  }
  intervalMs(repo.every)
  for (const date of [repo.lastAttempt, repo.lastSuccess]) {
    if (date !== undefined && (typeof date !== 'string' || !Number.isFinite(Date.parse(date)))) {
      throw new Error('配置中的备份时间无效。')
    }
  }
  if (repo.url.startsWith('file:') && overlap(fileURLToPath(repo.url), repo.dir)) {
    throw new Error('本地源仓库和备份目录不能重叠。')
  }
  for (const other of others) {
    if (other.name.toLowerCase() === repo.name.toLowerCase()) throw new Error(`任务名已存在：${repo.name}`)
    if (overlap(repo.dir, other.dir)) throw new Error(`保存目录与 ${other.name} 重叠，请选择独立目录。`)
  }
}

export function readConfig(file: string): Repository[] {
  if (!existsSync(file)) return []
  const data = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
  if (data?.version !== 1 || !Array.isArray(data.repositories)) throw new Error(`配置文件格式无效：${file}`)
  const repos: Repository[] = []
  for (const repo of data.repositories) {
    validate(repo, repos)
    repos.push(repo)
  }
  return repos
}

export function findRepo(repos: Repository[], name: string): Repository {
  const repo = repos.find(item => item.name.toLowerCase() === name.toLowerCase())
  if (!repo) throw new Error(`未找到任务 ${name}，可用 list 查看任务名。`)
  return repo
}

// 同时只允许一个写入者。每个任务完成后独立落盘，watch 等待期间释放锁。
export async function withConfig<T>(
  file: string,
  action: (repos: Repository[], save: () => void) => Promise<T> | T,
): Promise<T> {
  ensureParentDirectory(file)
  const lock = file + '.lock'
  const temp = file + '.' + process.pid + '.tmp'
  try {
    writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    throw new Error(`有其他操作正在进行。如已确认没有备份进程，请清理遗留锁文件 ${lock}`)
  }
  const unlock = () => rmSync(lock, { force: true })
  process.once('exit', unlock)
  try {
    const repos = readConfig(file)
    return await action(repos, () => {
      const json = JSON.stringify({ version: 1, repositories: repos }, null, 2)
      writeFileSync(temp, json + '\n', { mode: 0o600, flush: true })
      renameSync(temp, file)
    })
  } finally {
    process.off('exit', unlock)
    unlock()
    rmSync(temp, { force: true })
  }
}
