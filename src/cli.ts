#!/usr/bin/env node
import { resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { parseArgs } from 'node:util'
import { createRepo, defaultConfig, defaultInterval } from './config.ts'
import { add, changeInterval, remove, showList, sync, watch } from './tasks.ts'
import { accent, failure, showMenu, warning } from './ui.ts'

const help = `Repo Ark · Git 源码定时备份

用法  node src/cli.ts [命令] [--config 配置文件路径]

  不带命令                                  打开交互菜单
  add <仓库> <保存目录> [--every 6h]          添加并立即备份，可选 --name 任务名、--no-sync
  list                                      查看路径、版本和下次备份时间
  sync [任务名]                              立即备份指定仓库或全部仓库
  watch                                     前台运行定时备份，Ctrl+C 停止
  due                                       只运行一次已到期任务，适合系统计划任务
  every <任务名> <间隔>                      修改单个任务的备份间隔
  remove <任务名>                            移除任务，保留本地文件

仓库支持 owner/repo、HTTPS、SSH、本地 Git 仓库绝对路径。间隔可用 30m、6h、1d 等。
每个保存目录直接存放该仓库的源码。请为每个仓库指定独立的空目录或新目录。

示例  node src/cli.ts add vuejs/core "D:/Backups/vue" --every 6h
      node src/cli.ts add git@github.com:me/demo.git "E:/Projects/demo" --every 1d
      node src/cli.ts watch`

const stop = new AbortController()
process.once('SIGINT', () => stop.abort())
process.once('SIGTERM', () => stop.abort())

function report(error: unknown): void {
  console.error(failure('  ✗ 错误  ') + (error instanceof Error ? error.message : String(error)))
}

async function menu(file: string): Promise<void> {
  const reader = createInterface({ input: process.stdin, output: process.stdout })
  const lines = reader[Symbol.asyncIterator]()
  const end = new Error('退出')
  const ask = async (prompt: string) => {
    process.stdout.write('  ' + accent(prompt))
    const result = await lines.next()
    if (result.done) throw end
    return result.value.trim().replace(/^"(.*)"$/, '$1')
  }
  const choose = async (all = false) => {
    const repos = showList(file, true)
    if (!repos.length) return
    const raw = await ask(all ? '输入任务序号，回车备份全部 > ' : '输入任务序号 > ')
    if (all && !raw) return
    const repo = repos[Number(raw) - 1]
    if (!repo) throw new Error('无效的任务序号。')
    return repo.name
  }

  try {
    while (!stop.signal.aborted) {
      showMenu()
      try {
        const choice = await ask('请选择（0 退出）> ')
        switch (choice) {
          case '1': {
            const url = await ask('仓库地址（如 vuejs/core）> ')
            const dir = await ask('保存源码的独立目录 > ')
            const every = await ask(`备份间隔（默认 ${defaultInterval}，可填 30m、1d 等）> `)
            await add(file, createRepo(url, dir, every || defaultInterval), true)
            console.log('选择 4 开始定时运行，也可另开终端执行 npm run watch。')
            break
          }
          case '2': showList(file); break
          case '3': await sync(file, await choose(true), false, stop.signal); break
          case '4':
            reader.close()
            return watch(file, stop.signal)
          case '5': {
            const name = await choose()
            if (name) await changeInterval(file, name, await ask('新的备份间隔 > '))
            break
          }
          case '6': {
            const name = await choose()
            if (!name) break
            const answer = await ask(`移除备份任务「${name}」？[y/N] `)
            if (answer.toLowerCase() === 'y') await remove(file, name)
            else console.log('已取消移除。')
            break
          }
          case '0': return
          default: console.log(warning('  请输入菜单中的数字。'))
        }
      } catch (error) {
        if (error === end) return
        report(error)
      }
    }
  } finally {
    reader.close()
  }
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      config: { type: 'string' },
      name: { type: 'string' },
      every: { type: 'string' },
      'no-sync': { type: 'boolean' },
    },
  })
  const [command, first, second] = positionals
  if (values.help || command === 'help') return console.log(help)
  const file = values.config ? resolve(values.config) : defaultConfig
  if (command !== 'add' && (values.name !== undefined || values.every !== undefined || values['no-sync'])) {
    throw new Error('--name、--every 和 --no-sync 仅可用于 add。')
  }
  const usage = new Error('命令或参数不正确。请运行 node src/cli.ts --help 查看用法。')
  if (positionals.length > 3) throw usage
  switch (command) {
    case undefined: return menu(file)
    case 'add':
      if (!first || !second) throw usage
      if (!await add(file, createRepo(first, second, values.every, values.name), !values['no-sync'])) {
        process.exitCode = 1
      }
      return
    case 'list':
      if (first !== undefined) throw usage
      showList(file)
      return
    case 'sync':
    case 'due':
      if (second !== undefined || (command === 'due' && first !== undefined)) throw usage
      if (!await sync(file, first, command === 'due', stop.signal)) process.exitCode = 1
      return
    case 'watch':
      if (first !== undefined) throw usage
      return watch(file, stop.signal)
    case 'every':
      if (!first || !second) throw usage
      return changeInterval(file, first, second)
    case 'remove':
      if (!first || second !== undefined) throw usage
      return remove(file, first)
    default: throw usage
  }
}

main().catch(error => {
  report(error)
  process.exitCode = 1
})
