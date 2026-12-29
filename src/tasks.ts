import { setTimeout as sleep } from 'node:timers/promises'
import {
  findRepo, intervalMs, nextRun, readConfig, validate, withConfig, type Repository,
} from './config.ts'
import { backup, inspectTarget, type Progress } from './git.ts'
import { accent, failure, muted, success, title, warning } from './ui.ts'

function time(timestamp: number): string {
  return new Date(timestamp).toLocaleString('zh-CN', { dateStyle: 'short', timeStyle: 'medium', hour12: false })
}

export function showList(file: string, compact = false): Repository[] {
  const repos = readConfig(file)
  console.log(`\n  ${title('备份任务')}  ${muted(`共 ${repos.length} 个`)}`)
  if (!compact) console.log(`  ${muted('配置文件')}  ${file}`)
  if (!repos.length) console.log('还没有备份任务，请先添加仓库。')
  for (const [i, repo] of repos.entries()) {
    const next = nextRun(repo)
    const status = repo.error ? warning('上次失败') : !repo.lastSuccess ? warning('待首次备份')
      : next <= Date.now() ? warning('已到期') : success('上次成功')
    const number = String(i + 1).padStart(String(repos.length).length)
    const heading = `${accent(`[${number}]`)} ${title(repo.name)}  ${muted(`每 ${repo.every}`)}  ${status}`
    if (compact) {
      console.log(`  ${heading}`)
      continue
    }
    const last = repo.lastSuccess ? time(Date.parse(repo.lastSuccess)) : '尚未成功'
    const due = next <= Date.now() ? warning('已到期') : time(next)
    const gap = (process.stdout.columns || 80) < 72 ? '\n      ' : '    '
    console.log(`\n  ${heading}${repo.revision ? muted('  ·  ' + repo.revision.slice(0, 10)) : ''}`)
    console.log(`      ${muted('仓库地址')}  ${repo.url}\n      ${muted('保存目录')}  ${repo.dir}`)
    console.log(`      ${muted('上次成功')}  ${last}${gap}${muted('下次到期')}  ${due}`)
    if (repo.error) console.log(`      ${warning('失败原因')}  ${repo.error}`)
  }
  return repos
}

async function backupWithProgress(repo: Repository) {
  const out = process.stdout
  if (!out.isTTY) return backup(repo)

  const start = Date.now()
  let stage = '准备备份'
  let percent: number | undefined
  const render = () => {
    const elapsed = Date.now() - start
    const width = Math.min(24, out.columns - 28)
    const value = percent === undefined ? '' : ` ${percent}%`
    let bar = ''
    if (width >= 6) {
      const position = Math.floor(elapsed / 120) % width
      const filled = percent === undefined
        ? ' '.repeat(position) + '▶'
        : '█'.repeat(Math.round(width * percent / 100))
      bar = ` [${filled.padEnd(width, '·')}]`
    }
    out.write(`\r\x1b[2K    ${stage}${accent(bar + value)}  ${muted(Math.floor(elapsed / 1000) + 's')}`)
  }
  const update: Progress = (label, value) => {
    stage = label
    percent = value
    render()
  }
  const timer = setInterval(render, 120)
  try {
    return await backup(repo, update)
  } finally {
    clearInterval(timer)
    out.write('\r\x1b[2K')
  }
}

async function runOne(repo: Repository, save: () => void): Promise<boolean> {
  console.log(`\n  ${title(repo.name)}  ${muted(time(Date.now()))}\n    ${accent('→')} ${repo.dir}`)
  try {
    const { revision, message } = await backupWithProgress(repo)
    repo.revision = revision
    repo.lastSuccess = new Date().toISOString()
    delete repo.error
    console.log(`    ${success('✓ ' + message)}  ${muted(revision.slice(0, 10))}`)
  } catch (error) {
    repo.error = error instanceof Error ? error.message : String(error)
    console.error(`    ${failure('✗ ' + repo.name)}  ${repo.error}`)
  }
  repo.lastAttempt = new Date().toISOString()
  save()
  if (repo.error) console.error(`  任务已保留，定时模式下将于 ${time(nextRun(repo))} 重试。`)
  return !repo.error
}

export async function add(file: string, repo: Repository, syncNow: boolean): Promise<boolean> {
  return withConfig(file, async (repos, save) => {
    validate(repo, repos)
    await inspectTarget(repo)
    repos.push(repo)
    save()
    console.log(`已添加 ${repo.name}，每 ${repo.every} 备份一次。`)
    return syncNow ? runOne(repo, save) : true
  })
}

export async function changeInterval(file: string, name: string, every: string): Promise<void> {
  intervalMs(every)
  await withConfig(file, (repos, save) => {
    findRepo(repos, name).every = every
    save()
  })
  console.log(`已将 ${name} 的备份间隔改为 ${every}。`)
}

export async function remove(file: string, name: string): Promise<void> {
  await withConfig(file, (repos, save) => {
    const repo = findRepo(repos, name)
    repos.splice(repos.indexOf(repo), 1)
    save()
    console.log(`已移除任务「${repo.name}」。如需删除源码，请自行删除目录 ${repo.dir}`)
  })
}

export async function sync(file: string, name?: string, dueOnly = false, signal?: AbortSignal): Promise<boolean> {
  return withConfig(file, async (repos, save) => {
    const selected = name ? [findRepo(repos, name)] : repos
    let ok = true
    let count = 0
    for (const repo of selected) {
      if (signal?.aborted) break
      if (dueOnly && nextRun(repo) > Date.now()) continue
      count++
      if (!await runOne(repo, save)) ok = false
    }
    if (!count) console.log(dueOnly ? '暂无到期任务。' : '没有备份任务，请先添加仓库。')
    return ok
  })
}

export async function watch(file: string, signal: AbortSignal): Promise<void> {
  console.log(`已启动定时备份，按 Ctrl+C 停止。\n配置文件  ${file}`)
  while (!signal.aborted) {
    let wait = 15_000
    try {
      let repos = readConfig(file)
      if (repos.some(repo => nextRun(repo) <= Date.now())) {
        await sync(file, undefined, true, signal)
        repos = readConfig(file)
      }
      // 每轮都从磁盘读取下次执行时间，重启后补跑过期任务，允许其他终端调整配置。
      for (const repo of repos) {
        wait = Math.min(wait, Math.max(250, nextRun(repo) - Date.now()))
      }
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error))
    }
    await sleep(wait, undefined, { signal }).catch(error => {
      if (!signal.aborted) throw error
    })
  }
}
