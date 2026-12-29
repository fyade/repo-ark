# Repo Ark

用 TypeScript 写的 Git 源码备份工具。一个仓库对应一个独立目录和一个备份间隔。首次克隆后就能直接打开源码，历史记录保存在该目录的 `.git` 中。

## 快速开始

需要 Git 和支持直接运行 TypeScript 的 Node.js（22.18+，推荐 24 LTS）。运行工具无需安装第三方依赖。在项目目录打开终端，执行以下命令进入中文菜单。

```powershell
npm start
```

1. 选择 **1 添加仓库**，输入 `vuejs/core` 或完整克隆地址。
2. 输入保存路径，例如 `D:\Backups\vue`。程序直接将源码放进这个目录，不会额外套一层目录。输入间隔，例如 `6h`，回车后立即进行首次备份。
3. 继续添加其他仓库，例如把 `nestjs/nest` 放进 `E:\CodeArchive\nest`，间隔设为 `1d`。
4. 选择 **4 定时运行**。保持终端开启，按 Ctrl+C 停止。下次可以直接用 `npm run watch` 启动定时运行。重启后会补跑已到期的任务。

## 直接使用命令

```powershell
node src/cli.ts add vuejs/core "D:\Backups\vue" --every 6h
node src/cli.ts add https://github.com/nestjs/nest.git "E:\CodeArchive\nest" --every 1d
node src/cli.ts list
node src/cli.ts watch
```

| 命令（接在 `node src/cli.ts` 后） | 功能 |
| --- | --- |
| `add <仓库> <目录> [--every 6h] [--name 名称] [--no-sync]` | 默认立即备份。加 `--no-sync` 只登记，交给下次调度或手动同步 |
| `list` | 显示任务名、地址、目录、最近成功时间、提交号、下次到期时间和失败原因 |
| `sync` 或 `sync vuejs/core` | 忽略到期时间，立即同步全部或指定任务 |
| `watch` | 持续检查并执行到期任务 |
| `due` | 仅检查一次，处理到期任务后退出 |
| `every vuejs/core 12h` | 修改该任务的备份间隔 |
| `remove vuejs/core` | 只移除任务，保留本地仓库 |
| `--help` | 显示用法 |

- 支持 GitHub 的 `owner/repo` 简写、HTTPS、SSH（如 `git@github.com:owner/repo.git`）和本地 Git 仓库的绝对路径。私有仓库请提前配置好 Git 凭据或 SSH 密钥，确保当前用户可免交互访问。请勿在地址里嵌入密码或令牌。
- 任务名默认取 `owner/repo`，可用 `--name` 指定其他名称。保存路径可用相对路径，添加时会转为绝对路径。目录须为空、不存在，或是本工具为同一来源创建的备份。不同任务的目录不得相同或相互嵌套。
- 间隔默认 `6h`，支持正整数加 `s`、`m`、`h`、`d`，上限 365 天。每次完成后重新计时。失败后按原间隔和 5 分钟中较短的时间重试。每轮顺序执行，单个仓库失败后继续其他任务。单次 Git 命令超时为 30 分钟。
- 配置和任务状态默认保存在项目根目录的 `repo-ark.json`，第一次添加时自动创建。所有命令均可加 `--config "D:\Settings\ark.json"` 指定其他配置。定时运行时会重新读取配置，等待期间可在另一个终端管理任务。
- 命令执行成功返回 0。一次性同步只要有仓库失败就会返回 1，可用于计划任务监控。

## 在 Windows 关闭终端后运行

可以在 Windows 任务计划程序里创建一个任务，每 5 分钟执行一次 `due`，使用已经配置好 Git 凭据的账户。无需同时运行 `watch`。以下以本项目目录为例，移动项目后需相应修改路径。

| 操作设置 | 填写内容 |
| --- | --- |
| 程序或脚本 | 在 PowerShell 运行 `(Get-Command node.exe).Source` 得到的完整路径 |
| 添加参数 | `"D:\DevelopmentTools\proj\repo-ark\src\cli.ts" due` |
| 起始于 | `D:\DevelopmentTools\proj\repo-ark` |

每个仓库仍按自己的间隔判断是否到期。实际执行时间受系统检查频率影响。程序不会自行注册开机启动或系统任务。

## 备份范围与恢复

首次用普通 Git 克隆获取提交历史，检出当时的默认分支。后续抓取远端分支和标签，保留已在远端删除的本地跟踪分支和标签。工作区只接受快进更新，不会自动切换分支、强制重置或清理文件。

- **仓库消失或网络中断**时，已有源码和提交仍可离线查看。确认不再需要更新后，可用 `remove` 停止重试。
- **工作区有改动、切换了分支、来源改变或历史无法快进**时，先用 `list` 查看原因。建议将备份当作只读副本，在别处开发。若远端改写历史或更换默认分支，可以保留旧目录，移除旧任务，再用新目录添加同一地址。
- **并发运行**时，同一份配置只允许一个写入者。若机器异常断电后提示锁文件存在，先确认没有进程在同步，再清理对应的 `.lock` 文件。
- 备份范围限于 Git 仓库，不包含 GitHub 的 Issues、PR 讨论、Release 附件，也不递归备份子模块或全部 Git LFS 对象。请保留隐藏的 `.git` 目录，以便读取历史。

无需连接远端即可查看历史或导出一个版本。把 `HEAD` 换成相应的提交号，即可导出旧版本。

```powershell
git -C "D:\Backups\vue" log -10 --oneline
git -C "D:\Backups\vue" archive --format=zip --output="D:\Backups\vue-source.zip" HEAD
```

## 开发与测试

```powershell
npm ci
npm run typecheck
npm test
```

测试在临时目录创建本地 Git 仓库，使用独立配置，结束后清理临时目录。无需访问 GitHub。
