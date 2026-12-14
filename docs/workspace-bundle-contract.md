# 备份内容

个人数据包保存同一工作区的数据库内容、引用 Blob 和个人偏好。
运行配置与密钥由部署方单独保管。队列内部状态和检索缓存按需重建。

## 格式与校验

新备份沿用 `.personal-data.json` 文件名。v2 是一个 JSON 数组，按行存放工作区信息、偏好、数据表、原文和摘要。每批最多 512 行，每条记录最多 128 MiB。总文件可以超过 1 GiB。

导出使用同一数据库快照。文件写完后才出现在备份列表。验证时检查工作区、表结构、字段、原文长度、原文摘要和包内摘要。传输后另比对源端记录的整文件 SHA-256。

恢复前先验证全包。恢复时再次核对文件摘要，所有数据表在一次事务内提交。失败时数据库回滚。若中途写入了原文文件，重试时使用干净的目标数据根。

## 实现

- [分批读写](../apps/server/src/workspace_transfer/workspace_stream.ts)。
- [旧包读取](../apps/server/src/workspace_transfer/workspace_bundle.ts)。
- [处理记录](../apps/server/src/workspace_transfer/m1e_processing_bundle.ts)。
- [数据库导入导出](../apps/server/src/platform/database/postgresql/postgres_workspace_transfer_repository.ts)。

历史格式通过已有解码器读取。
恢复保留原文、人工决定、确认版本、任务记录和费用。
自动策略与活动任务恢复为暂停状态。

恢复目标为同 workspace ID 的空数据库和空数据根。
迁移、队列准备、授权与预检完成后再恢复。
核对 Blob、表行数和内容引用。操作步骤见[运行维护](production-operations.md)。
