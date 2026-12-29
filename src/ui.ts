import { styleText } from 'node:util'

export const accent = (text: string) => styleText('cyanBright', text)
export const title = (text: string) => styleText('bold', text)
export const muted = (text: string) => styleText('gray', text)
export const success = (text: string) => styleText('greenBright', text)
export const warning = (text: string) => styleText('yellow', text)
export const failure = (text: string) => styleText('redBright', text, { stream: process.stderr })

export function showMenu(): void {
  const labels = ['添加仓库', '查看任务', '立即备份', '定时运行', '修改间隔', '移除任务']
  const width = process.stdout.columns || 80
  const columns = width >= 46 ? 3 : width >= 30 ? 2 : 1
  const divider = '─'.repeat(Math.max(0, Math.min(60, width - 3)))
  console.log(`\n  ${muted(divider)}`)
  console.log(`  ${title(accent('Repo Ark'))}  ${muted('·  Git 源码定时备份')}`)
  for (let i = 0; i < labels.length; i += columns) {
    const row = labels.slice(i, i + columns).map((label, j) => `${accent(`[${i + j + 1}]`)} ${label}`)
    console.log('  ' + row.join('    '))
  }
}
