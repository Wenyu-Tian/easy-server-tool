# 07 网盘 / 对象存储

「网盘」视图管理 S3 兼容对象存储（MinIO、AWS S3、阿里云 OSS、腾讯云 COS 等）连接、文件浏览、远程互传与定时备份。基于 `minio-go/v7`。

## 1. 连接管理

1. 首次进入为空状态，点击「新建连接」。
2. 填写：连接名称、Endpoint（如 `http://127.0.0.1:9000` 或 `https://s3.amazonaws.com`）、Access Key、Secret Key、Bucket、Region（可选）、路径风格（Path-style，自建 MinIO 通常需要）。
3. 点击「测试连接」验证后保存；密钥加密存储，不回显。
4. 连接列表可编辑、删除、切换默认。

![网盘空状态](../screenshots/go/F-01-storage-empty.png)
![新建连接对话框](../screenshots/go/F-02-storage-connection-dialog.png)
![测试连接成功](../screenshots/go/F-03-storage-test-success.png)
![连接已创建](../screenshots/go/F-04-storage-connection-created.png)
![连接列表 Tab](../screenshots/go/F-14-storage-connections-tab.png)
![新建连接对话框 1440×900](../screenshots/dialogs/01-storage-conn-1440x900.png)
![新建连接对话框 1280×800](../screenshots/dialogs/02-storage-conn-1280x800.png)
![新建连接对话框（移动端）](../screenshots/dialogs/03-storage-conn-mobile.png)
![填写连接信息](../screenshots/dialogs/04-storage-conn-filled.png)
![连接编辑](../screenshots/dialogs/05-storage-conn-edit.png)

## 2. 浏览、上传、下载

- 选择连接进入文件浏览：面包屑、前缀目录、对象名/大小/修改时间。
- 上传：选择文件上传到当前前缀；下载：点击对象下载；可新建目录前缀（以 `/` 结尾）、重命名、删除。
- 空桶显示空状态引导。

![空桶](../screenshots/go/F-05-storage-browse-empty.png)
![上传后列表](../screenshots/go/F-06-storage-uploaded.png)
![最终态](../screenshots/go/F-15-storage-final.png)

## 3. 分享链接

对对象点击「分享」生成预签名 URL，可设置有效期（如 1 小时 / 1 天 / 7 天），复制链接即可分享；过期自动失效。

![分享链接对话框](../screenshots/go/F-07-storage-share-dialog.png)
![分享对话框（弹窗优化）](../screenshots/dialogs/11-share-dialog.png)

## 4. 远程传输（主机 ↔ 存储桶）

- **上传到云端（to-cloud）**：把某主机上的目录/文件打包上传到存储桶指定前缀。
- **从云端恢复（from-cloud）**：把存储桶中的对象下载并解压到主机指定目录。
- 传输任务有实时进度日志，可取消。

![远程传输表单](../screenshots/go/F-08-storage-transfer-form.png)
![传输运行中](../screenshots/go/F-09-storage-transfer-running.png)
![传输完成](../screenshots/go/F-10-storage-transfer-done.png)

## 5. 定时备份

- 在「备份」页签新建备份任务：选择主机、源目录、目标连接/前缀、Cron 表达式（如 `0 3 * * *` 每天 3 点）、保留份数。
- 可立即执行一次，查看备份历史与运行日志；调度器按计划自动执行（`STORAGE_SCHEDULER_INTERVAL_MS` 控制检查频率）。

![新建备份任务](../screenshots/go/F-11-storage-backup-dialog.png)
![备份任务已创建](../screenshots/go/F-12-storage-backup-created.png)
![立即执行备份](../screenshots/go/F-13-storage-backup-run.png)
![备份对话框（弹窗优化）](../screenshots/dialogs/09-backup-dialog.png)
