# 运行与维护

适用范围：单所有者、单个 all 进程、PostgreSQL 18 和外部数据目录。
当前源码版本为 v0.5.4。首次部署见[安装指南](getting-started.md)。
应用和维护命令显式使用同一个 STRUIINFO_IMAGE。
升级时填写目标镜像，应用和维护命令使用相同版本。

## 外部配置

准备以下变量对应的文件或目录：

```text
STRUIINFO_RUNTIME_CONFIG_FILE
STRUIINFO_DATA_ROOT
STRUIINFO_RUNTIME_DATABASE_URL_SECRET_FILE
STRUIINFO_MIGRATION_DATABASE_URL_SECRET_FILE
```

容器用户 10001:10001 需要读写数据目录，并读取配置与密钥文件。
应用使用 runtime 凭据。迁移和队列准备使用独立的 migrator 凭据。
两种凭据保存于仓库外。运行配置见[runtime-configuration.md](runtime-configuration.md)。

## 标签回答排查

公开资料的标签回答在解析或校验失败时暂存于服务进程的临时目录。Docker 路径为 `/tmp/struinfo-tag-failures-<工作区 ID>/`。
每份文件保存本次模型回答、时间、文档编号、失败条目和错误原因。有任务编号时一并保存。批量请求按整份回答保存。
每个工作区最多保留 16 份，运行中 24 小时后清理，启动时检查过期文件。容器重启会清空临时目录。
排查时按任务编号或文档编号查找。文件只供本机检查，避免将内容写入日志或提交到仓库。

## 升级

先停写并完成可验证的备份，保留旧镜像和配置。
首次应用迁移 000051 时，迁移账号需要在 public 下安装 pg_trgm，或由数据库所有者提前安装。
迁移 000051 重写向量投影表。每万个 1024 维分块增加约 78 MiB 的向量数据。
迁移 000052 在发布时生成检索用的规范文本，原文保持不变。升级前为索引、表重写和日志预留空间。
在 PowerShell 中选择版本，随后检查 Compose：

```powershell
$env:STRUIINFO_IMAGE = 'struinfo:0.5.4'
docker compose -f compose.production.yaml config --quiet
docker compose -f compose.production.yaml -f compose.maintenance.yaml --profile maintenance config --quiet
docker compose -f compose.production.yaml -f compose.maintenance.yaml --profile maintenance run --rm migrate
docker compose -f compose.production.yaml -f compose.maintenance.yaml --profile maintenance run --rm prepare-queue
```

数据库所有者使用 psql 执行 deploy/postgresql/apply-runtime-grants.sql。
随后运行：

```powershell
docker compose -f compose.production.yaml --profile maintenance run --rm preflight
docker compose -f compose.production.yaml up -d app
docker compose -f compose.production.yaml ps
```

迁移失败时保留现场，处理原因后再继续。
迁移文件保留原字节，修正通过后续迁移完成。
应用账号权限见[数据库迁移](database-migrations-and-roles.md)。

## 备份与恢复

停止应用写入后备份：

```powershell
docker compose -f compose.production.yaml --profile maintenance run --rm backup
```

备份位于外部数据根的 backups/，包含工作区内容、引用原文和偏好。
新格式按批读写，继续支持读取旧包。旧版本无法恢复新格式。
跨机迁移时另存 source-history/、exports/ 根目录的预算和用量文件，以及 exports/ingestion/。交接前暂停相关批次。先核对新旧账本，再恢复自动处理。
运行配置和密钥单独备份。维护命令支持 backup list、backup verify 和保留预览。
输出文件名、摘要、Blob 数和表行数，用于核对。

恢复前准备同 workspace ID 的空数据库与空数据根。
执行迁移、队列准备和权限授权。目标库须应用迁移 `000050`。恢复事务在提交时检查跨批次的父节点和历史修订引用。
迁移 `000033` 和 `000041` 各兼容两份已发布的换行校验值。其他校验差异仍会中止迁移。保留旧库的原始记录。
将已验证文件放入目标 backups/：

```powershell
$env:STRUIINFO_RESTORE_FILE = 'backup-name.personal-data.json'
docker compose -f compose.production.yaml --profile maintenance run --rm backup node dist/entrypoints/maintenance.js backup verify --file $env:STRUIINFO_RESTORE_FILE
docker compose -f compose.production.yaml --profile maintenance run --rm restore
docker compose -f compose.production.yaml --profile maintenance run --rm preflight
```

恢复完成后检查内容与引用，再启动应用。
恢复会暂停自动策略和活动任务，由所有者重新启用。
保留原备份和旧实例，直到恢复核验完成。
数据包格式见[备份内容](workspace-bundle-contract.md)。

### Linux 在线备份

单机 Docker 可用[备份脚本](../deploy/backup/backup.py)定期保存 PostgreSQL 和工作区。
需要 Python 3.11 以上版本、systemd 和数据库容器内的 PostgreSQL 客户端。备份进程使用部署锁 `/run/lock/struinfo-deployment.lock`。

将脚本安装到 `/usr/local/libexec/struinfo-backup.py`，将同目录的 service、timer 文件安装到 `/etc/systemd/system/`。
在 `/etc/struinfo/backup.env` 逐行填写 `APP_CONTAINER`、`DB_CONTAINER`、`DATABASE`、`BACKUP_DIR`。备份目录须在工作区外，权限 0700。
执行 `systemctl daemon-reload` 和 `systemctl start struinfo-backup.service`，核验成功后执行 `systemctl enable --now struinfo-backup.timer`。
默认每天北京时间 03:40 运行，保留最近 7 份已校验的定期备份。可用 `KEEP` 调整，最少保留 2 份。

备份时先固定数据库快照，核对偏好、账本等文件在取快照和复制期间保持一致，然后归档快照引用的原文。失败后每隔 11 分钟重试，最多 3 次。
恢复时先停写并执行 `sha256sum -c SHA256SUMS`。在独立空库用 `pg_restore` 恢复 `database.dump`，将 `workspace.tar.gz` 解压到空数据根。核对工作区身份、文件属主、预算和队列后再切换。
服务配置与密钥另存。此备份与应用内的个人数据包使用不同恢复命令。

## 非容器启动

设置外部 STRUIINFO_CONFIG_PATH 和数据库凭据后运行：

```text
corepack pnpm run start:all
corepack pnpm run start:all:built
```

第二个命令使用已构建产物。日常 Windows 启停见[实例控制](windows-instance-control.md)。

## 健康与访问

使用 /health/live、/health/ready 查看存活与就绪状态。
故障日志保留时间、任务身份和错误码，凭据与正文保持脱敏。
Compose 默认绑定回环地址。远程访问通过受控代理、HTTPS、VPN 或 SSH 隧道。
模型和来源配置在个人工作区管理，升级保留原有许可与范围。
