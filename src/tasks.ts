import { setTimeout as sleep } from 'node:timers/promises'
import {
  findRepo, intervalMs, nextRun, readConfig, validate, withConfig, type Repository,
} from './config.ts'
import { backup, inspectTarget } from './git.ts'

function time(timestamp: number): string {
  return new Date(timestamp).toLocaleString('zh-CN', { hour12: false })
}

export function showList(file: string): Repository[] {
  const repos = readConfig(file)
  console.log(`配置文件  ${file}`)
  if (!repos.length) console.log('还没有备份任务，请先添加仓库。')
  for (const [i, repo] of repos.entries()) {
    const next = nextRun(repo)
    const success = repo.lastSuccess ? time(Date.parse(repo.lastSuccess)) : '尚未成功'
    console.log(`\n${i + 1}. ${repo.name}  每 ${repo.every}  ${repo.revision?.slice(0, 10) ?? ''}`)
    console.log(`   来源  ${repo.url}\n   目录  ${repo.dir}`)
    console.log(`   上次成功  ${success}    下次到期  ${next <= Date.now() ? '已到期' : time(next)}`)
    if (repo.error) console.log(`   上次失败  ${repo.error}`)
  }
  return repos
}

async function runOne(repo: Repository, save: () => void): Promise<boolean> {
  console.log(`[${time(Date.now())}] ${repo.name} → ${repo.dir}`)
  try {
    const { revision, message } = await backup(repo)
    repo.revision = revision
    repo.lastSuccess = new Date().toISOString()
    delete repo.error
    console.log(`  ✓ ${message}  ${revision.slice(0, 10)}`)
  } catch (error) {
    repo.error = error instanceof Error ? error.message : String(error)
    console.error(`  ✗ ${repo.name}  ${repo.error}`)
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
    console.log(`已移除任务 ${repo.name}，本地文件保留在 ${repo.dir}`)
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
