# 10 Nginx 运维 / 建站向导 / SSL 证书 / 访问统计

这 4 个能力均为内置插件（在功能大全「Web 服务」分类 / 更多菜单进入），对所选主机经 SSH 执行（非 root 需要免密 sudo）。尚未安装 Nginx 时，面板会显示空状态并引导到软件中心一键安装。

## 一、Nginx 运维面板

面板顶部显示 Nginx 服务状态与版本（运行中/已停止），并提供：启动 / 停止 / 重载 / 配置测试（`nginx -t`）。页签：站点 / 主配置 / 日志 / 上游负载均衡。

### 1. 站点管理

- 站点列表：名称、监听端口、域名、根目录、SSL、启用开关。
- 新建站点：选择模板（静态站点、反向代理、PHP、重定向、自定义等），填写 server_name、端口、root 或上游地址；保存前自动执行 `nginx -t` 校验，失败会显示具体错误行并自动回滚，成功则重载。
- 启用/停用站点（切换软链接或配置）、编辑、删除（带确认）、备份恢复。
- 每个站点可单独点击「测试」校验配置。

![Nginx 面板总览](../screenshots/nginx/01-nginx-dashboard.png)
![新建站点对话框](../screenshots/nginx/02-site-dialog.png)
![站点已创建](../screenshots/nginx/03-site-created.png)
![校验错误提示](../screenshots/nginx/04-site-validation-error.png)
![站点停用/启用切换](../screenshots/nginx/05-site-toggled.png)
![删除站点确认](../screenshots/nginx/06-site-delete-confirm.png)
![删除后](../screenshots/nginx/07-after-delete.png)
![服务测试](../screenshots/nginx/11-service-test.png)
![未安装 Nginx 空状态](../screenshots/nginx/12-not-installed-empty-state.png)
![移动端 Nginx 面板](../screenshots/nginx/13-mobile-nginx.png)
![移动端站点对话框](../screenshots/nginx/13b-mobile-site-dialog.png)

### 2. 主配置编辑

在「主配置」页签直接编辑 `/etc/nginx/nginx.conf`（带语法高亮编辑器），保存前 `nginx -t` 校验，失败不写入并显示错误；保存后自动备份并可恢复/重载。

![主配置页签](../screenshots/nginx/08-config-tab.png)

### 3. 日志与上游

- 「日志」页签查看 access.log / error.log 尾部内容，可切换站点日志、刷新、搜索、调整行数。
- 「上游」页签解析配置中的 upstream 块：名称、负载均衡策略、后端节点列表与状态。

![日志页签](../screenshots/nginx/09-logs-tab.png)
![上游页签](../screenshots/nginx/10-upstreams-tab.png)
![插件面板标签页记忆](../screenshots/hub/tabs-01-nginx-logs.png)

## 二、建站向导（nginx-wizard）

面向快速建站：选择环境与站点类型，向导逐步完成依赖检查、计划确认、创建站点、验证。

1. 初始化：选择主机，向导自动探测运行环境（Nginx / PHP / Node / Java / Go / Python / systemd 等）。
2. 填写站点：域名、端口、站点类型（静态 / PHP / Node / Java / Go / Python 反向代理）、根目录/应用端口。
3. 生成计划：显示将安装的软件包、将写入的配置与将执行的命令；确认后执行。
4. 创建完成：显示访问地址、配置路径与验证结果；可对多个站点批量创建。
5. 支持站点配置备份与恢复；校验失败会给出原因并回滚。

![向导初始化](../screenshots/nginxwiz/01-wizard-init.png)
![向导生成计划](../screenshots/nginxwiz/02-wizard-plan.png)
![向导创建完成](../screenshots/nginxwiz/03-wizard-created.png)
![校验错误](../screenshots/nginxwiz/06-wizard-validation.png)
![批量建站](../screenshots/nginxwiz/04-batch.png)
![备份恢复](../screenshots/nginxwiz/05-backup-restore.png)
![移动端建站向导](../screenshots/nginxwiz/07-mobile.png)

## 三、SSL 证书（nginx-ssl）

管理 Nginx 站点的 HTTPS 证书：

- 概览：站点卡片显示证书状态（无 SSL / 有效 / 即将到期），到期天数。
- 申请 Let's Encrypt 证书（需域名解析到该主机且可访问）：选择站点、输入邮箱/域名，自动完成校验并写入配置。
- 自签证书一键生成；也可上传已有证书与私钥（粘贴或文件）。
- 开启「强制 HTTPS」自动 301 跳转；查看证书详情（颁发者、有效期、SAN、指纹）；删除/替换需确认。
- 证书到期提醒（即将到期站点高亮）。

![SSL 概览](../screenshots/nginx-ssl/01-overview.png)
![签发证书](../screenshots/nginx-ssl/02-issued.png)
![强制 HTTPS](../screenshots/nginx-ssl/03-force-https.png)
![上传自定义证书](../screenshots/nginx-ssl/04-upload-custom.png)
![证书详情](../screenshots/nginx-ssl/05-cert-detail.png)
![即将到期提醒](../screenshots/nginx-ssl/06-expiring-warning.png)
![删除确认](../screenshots/nginx-ssl/07-remove-confirm.png)
![移动端 SSL 面板](../screenshots/nginx-ssl/08-mobile.png)

## 四、访问统计（nginx-stats）

解析主机上的 Nginx access log / error log 生成统计：

- 时间范围切换（今日 / 近 24 小时 / 7 天 / 30 天），或点击图表查看某个时间点细节。
- 指标：PV / UV、请求数、错误率、状态码分布、Top 路径、Top 来源 IP、Top User-Agent、带宽。
- Top 表格可切换与展开。
- 错误日志页签：按级别/时间查看，支持筛选。
- 无日志数据时显示空状态与该日志文件位置。

![访问统计总览](../screenshots/nginx-stats/01-stats-overview.png)
![近 24 小时](../screenshots/nginx-stats/02-range-24h.png)
![Top 表格](../screenshots/nginx-stats/03-top-tables.png)
![错误日志](../screenshots/nginx-stats/04-error-logs.png)
![图表细节](../screenshots/nginx-stats/05-chart-detail.png)
![空状态](../screenshots/nginx-stats/06-empty.png)
![移动端访问统计](../screenshots/nginx-stats/07-mobile.png)
