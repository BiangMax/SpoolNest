# SpoolNest

**3D Printing Filament Manager** · 简体中文 · 单用户自托管

管理每一卷 3D 打印耗材，通过人工核对，把打印任务的材料用量准确记到实体料卷上。

> SpoolNest 负责整理任务、材质、颜色和报告用量；你确认实际使用的品牌、料卷和重量；只有确认后，库存才会变化。

![人工核对 Drawer：隔离测试库中的合成验收记录](docs/images/review-desktop.jpg)

截图来自隔离测试数据库。首次启动的正式数据库为空，没有示例库存或模拟设备数据。

## 当前可用能力

- 独立产品规格与实体料卷，批量录入、编辑、归档、搜索/筛选/排序、颜色展示、低库存提醒。
- 手动打印任务、Bambu Studio / OrcaSlicer 已切片 3MF 的逐板、逐材料导入。同文件重复导入去重，实际再次打印可明确创建新记录。
- 核对 Drawer：手动选具体料卷、修改重量、一种材料拆分多卷、多材料原子扣减、库存预览。
- 更正与撤销：恢复原影响，再重新记账；追加流水，不抹去历史。
- 幂等键、任务版本检查、SQLite `BEGIN IMMEDIATE`、余额校验，防止重复提交和并发超扣。
- A1 mini 的 AMS lite / 外置手动绑定；X2D 左主喷嘴 / 右辅助喷嘴及用户维护的供料拓扑；安装与卸载历史、按任务开始时间生成的历史快照。
- 数据库仪表盘、按天/周/月/年/品牌/材料/设备/颜色/料卷统计、任务材料成本。
- CSV 导入/导出、重量校准、在线一致性备份、离线恢复、浅色/深色主题、移动端适配。
- 默认关闭的实验性拓竹云端历史读取，分批分页、稳定 ID 去重、断点继续、认证错误与部分成功提示；每次拉取的原始打印记录立即写入服务端长期归档（`print_archive`），只追加不覆盖，可在「历史归档」页检索与查看原始信息。

**真实拓竹云端连接尚未实机验收。** 适配器通过公开社区源码与合成测试验证了字段解析，不代表你的 A1 mini / X2D 已成功连接。喷嘴协议映射、历史可访问范围与实际返回字段必须用你的授权设备验证。没有实现 LAN 状态订阅、远程控制或自动后台定时同步。详见 [Bambu 接入技术报告](docs/bambu-integration.md)。

## 本机启动（macOS / Linux）

需要 Node.js **24.x** 和 npm。Apple Silicon 原生支持，不需要外部数据库服务。

```bash
git clone https://github.com/BiangMax/SpoolNest.git
cd SpoolNest
npm ci
cp .env.example .env
npm run db:migrate
npm run dev
```

开发网页：[http://127.0.0.1:5173](http://127.0.0.1:5173)。API 在 `127.0.0.1:4310`，Vite 代理 `/api`。如果修改 API 端口，请同步调整 `apps/web/vite.config.ts` 的代理目标。

生产构建和运行：

```bash
npm run build
npm start
```

打开 [http://127.0.0.1:4310](http://127.0.0.1:4310)。Fastify 同时提供编译后的网页和 API。启动时自动执行已版本化的 SQL 迁移；`db:migrate` 可提前执行。升级前先备份。

Node 24 的内置 `node:sqlite` 在部分小版本仍输出实验性 API 提示，因此运行版本限定为 Node 24，避免跨主版本差异。项目使用原生 SQLite + 共享 Zod 校验，而非 Prisma，减少 Apple Silicon 和 Docker 的外部引擎依赖。

## 第一次使用

1. 在「耗材库存」添加 SUNLU PLA 白色：标称 1000g、剩余 800g、价格 ¥60。
2. 在「打印机管理」添加实际设备，按需手动绑定每个槽位的实体料卷。
3. 在「打印任务」导入已切片的 3MF，或手动录入已完成任务与建议消耗 55g。
4. 3MF 只代表切片估算，默认打印状态为未知；请核实并更新结果，或明确确认实际用量。
5. 点击「核对耗材」，手动选择具体 SUNLU 料卷，确认 800g → 745g。
6. 查看料卷流水 `-55g`。重复提交不会再次扣减；撤销后恢复 800g，另留 `+55g` 恢复流水。

没有逐材料重量时，不按比例猜测。未知、失败、取消任务不预填完整建议扣减，需要手动输入并确认。打印中任务禁止库存核对。耗材用尽或归档并不删除历史。余量百分比可能大于 100%，用于如实反映用户的称重校准；视觉进度条限制在 100%。

## 拓竹云端：用户选择启用

此功能使用**非公开社区接口**，不是官方稳定 API。可能随时变更、受限或失效；不绕过设备授权。

**方式一：在网页中登录拓竹账号（中国区手机验证码）**

在「系统设置 → 拓竹云端连接」点击「登录拓竹账号」，阅读风险说明并勾选确认后输入中国区手机号，获取并输入 6 位短信验证码。验证码错误、过期、发送失败、请求失败与风控拒绝都会显示明确提示。验证通过后即完成登录并启用云端读取，设置页显示已登录的手机号掩码与登录时间；不保存账号密码。

**方式二：使用服务环境令牌**

在本机受保护的 `.env` 中配置你合法获得的令牌：

```dotenv
BAMBU_EXPERIMENTAL=true
BAMBU_REGION=cn
BAMBU_ACCESS_TOKEN=your-authorized-token
```

全球区使用 `BAMBU_REGION=global`。重启服务后，在「系统设置」阅读风险说明并勾选授权，点击启用。登录成功、打开工作台或进入打印机页时会从拓竹绑定列表同步该账号已绑定的打印机，按账号（`account_phone`）保存在服务端数据库，同一账号在任意设备登录后都会显示这些设备，不再只依赖本机手动添加；也支持手动“同步云设备”。任务会按设备序列号或拓竹上报的打印机型号自动关联设备：序列号唯一命中优先，否则仅在型号唯一对应一台设备时关联；同型号多台、缺少机器信息或未找到匹配设备时保留任务并显示具体原因，不猜测机型。上报型号与关联结果保存在服务端数据库，刷新、重新登录或更换设备后保持一致。每次同步最多 5 页、每页最多 50 条；有更多记录时点击「继续历史批次」。最近刷新重新从首页读取，通过数据库唯一键去重。

每次从拓竹云端拉取到的打印记录（包括字段不兼容、未导入任务列表的条目）都会先写入网站自己的长期归档表 `print_archive`，保存完整原始 JSON 以及任务名称、打印时间、状态、设备型号/序列号、耗材、耗时、用量等可获取字段；归档按来源与稳定去重键只追加，重复拉取不会覆盖已有记录。同步的每一页都会先归档再入库，单页请求遇到网络错误、5xx 或 429 会有限次自动重试；仍失败时已拉取页面与分页游标会保留，可在「历史归档」或「系统设置」点击继续同步，从断点续传避免漏记。归档记录可在侧边栏「历史归档」页按关键词、结果状态、日期范围检索并查看详情及完整原始数据；升级前已有的云端任务会在启动时自动补齐归档。

环境令牌只存在进程环境与内存中，不写入数据库、不发送给网页、不记录到日志；通过账号登录获得的令牌保存在服务端数据库，不返回网页，并签发仅保存在当前浏览器的 HttpOnly 会话 Cookie；未登录访问只显示页面框架与导航，不展示任何业务数据。工作空间绑定首次登录的拓竹账号，其他账号无法登录查看数据。登录令牌与备份一起导出，请妥善保管备份。断开授权会清除当前进程令牌、清除已保存的账号登录令牌并作废会话 Cookie；如使用环境令牌，请自行从 `.env` 或部署环境移除，并按提供方方式撤销授权。不要把 Token 发到 issue、聊天或 GitHub。实机测试步骤见 [接入报告](docs/bambu-integration.md#启用实验性云端前的用户步骤)。

云端任务 `weight` 与 `amsDetailMapping` 是报告值，绝不能称为精确实测。未知 AMS 映射显示原始索引；喷嘴未知就保持为空。官方 X2D 硬件的双喷嘴事实，不代表协议已自动识别。

在「系统设置」点击「同步云端库存」后，已有料卷的重量差异按“SpoolNest 库存余量 → 拓竹云端报告余量”逐卷展示。核实后点击该行「同步」，即可将该卷的库存余量更新为右侧云端报告值，并追加来源为 `cloud_report` 的重量校准流水。读取差异本身不会覆盖已有重量，按钮不向云端写入数据，也不自动核对历史打印任务。如果对照后料卷记录又有变更，需要重新读取云端库存后再确认。云端报告值不等于称重实测。

对照也会显示SpoolNest 在库卷数与本次云端返回卷数，列出未关联云端或本次云端未返回的库存料卷，等待你选择「保留在库」或「归档」。保留决定会存入数据库，后续对照仍展示但不再作为待裁定项；归档移出在库统计，保留重量、历史与流水，可在库存“已归档”中恢复。云端未返回不等于料卷已被删除，程序不会自动删除库存记录。已安装料卷需先解绑才能归档。

## CSV 库存交换

在库存页导出当前列表（导出包含全部料卷，含归档）。CSV 新增格式示例见 [docs/spools-example.csv](docs/spools-example.csv)。必填列：

```text
brand,productName,material,colorHex,netG,remainingG
```

可选列：`subtype,colorName,colorCode,emptyG,price,purchasedAt,openedAt,location,status,notes`。重量单位 g，价格单位人民币元。`status` 为 `sealed/opened/empty/archived`。空价格保持缺失，不按 0 元处理。导入最多 1000 行、2 MB，整批校验并原子录入。

导出带 `spoolId`，直接重导会拒绝，防止误造重复库存。如果这是实际新购料卷，明确移除 ID 列后再导入。CSV 不用于恢复完整工作空间；恢复请使用数据库备份。公式前缀导出时会转义以减少电子表格公式注入风险。

## 库存对照与补货

同步云端库存后，仪表盘会保留最近一次对照的时间和待处理卷数。可以随时继续逐卷采用云端重量、保留本地卷或归档。重新同步会生成新的对照，已变动的料卷需要重新核对。

「补货清单」按材料和色号汇总在库余量，跨品牌合计。每个规格可设置最低备货量，留空使用工作室阈值，填 0 关闭提醒。采购后可标为已下单，收货后按原流程录入料卷并结束订单跟踪。

## 备份与恢复

Cloudflare 版在「系统设置 → 数据与备份」下载 SQL 文件。选择由 SpoolNest 云端导出的 v5 或 v6 文件（最多 16 MiB）并点击「验证备份」，可对照当前与备份的料卷、任务和流水数量。确认恢复会整体替换工作空间，并保存一份可下载的恢复前备份。每次恢复会更新这份副本。验证结果有效期为 15 分钟，工作空间数据变化后需重新验证。

Cloudflare 版不依赖 Cloudflare Access，也不要求 `ADMIN_TOKEN`，而是通过拓竹账号登录后的浏览器会话保护：未登录或未持有有效会话 Cookie 的访问只显示页面框架和导航，所有数据接口返回 401，不返回库存、任务或打印机信息；登录成功后服务端签发 HttpOnly、SameSite=Lax 的会话 Cookie（HTTPS 下加 Secure），只有当前浏览器可查看数据。工作空间会绑定首次登录成功的拓竹账号，其他拓竹账号登录会被拒绝。退出登录会清除服务端登录令牌并作废会话 Cookie。会话与令牌都只保存在服务端，数据库备份会包含登录令牌，请妥善保管。

自托管版使用下列 SQLite 文件备份与恢复流程。

设置页可以在线下载一致性 SQLite 快照，也可以运行：

```bash
npm run backup
```

输出到忽略于 Git 的 `backups/`。**不要在运行中只复制 `.db` 主文件**，WAL 可能含尚未 checkpoint 的数据。

恢复先正常停止所有 SpoolNest 进程：

```bash
npm run restore -- /absolute/path/spoolnest-backup.db --server-stopped
npm start
```

恢复检查完整性、外键和版本，拒绝检测到仍在使用的 WAL/SHM。已有目标数据库会另存为 `.before-restore-时间戳.db`。不要手工删除 WAL 来强行通过检查。备份含私人工作室记录，请妥善保存；并非加密备份。

## Docker / NAS

从 GitHub Container Registry 安装 `v0.1.0`（`amd64` / `arm64`）。首次安装前，复制 `.env.example` 为 `.env`，设置至少 32 字符的随机 `ADMIN_TOKEN`，并将 `DATABASE_PATH` 设为 `/app/data/spoolnest.db`。

```bash
docker run -d --name spoolnest --restart unless-stopped --init \
  --env-file .env -e HOST=0.0.0.0 -e PORT=4310 \
  -p 127.0.0.1:4310:4310 \
  -v spoolnest-data:/app/data -v spoolnest-backups:/app/backups \
  ghcr.io/biangmax/spoolnest:0.1.0
```

已有 Compose 安装请继续使用原有 Compose 项目与数据卷。也可从源码构建镜像。

```bash
cp .env.example .env
# 在 .env 中设置至少 32 字符、随机生成的 ADMIN_TOKEN
# 可用 node -e "console.log(require('crypto').randomBytes(32).toString('hex'))" 本机生成

docker compose up -d --build
```

打开 [http://localhost:4310](http://localhost:4310)，输入管理员令牌。Compose 默认只把端口发布到宿主机 `127.0.0.1`。容器内必须监听 `0.0.0.0`，因此必须配置强令牌。数据库和备份使用命名卷；删除卷会丢失数据。

如需局域网或 HTTPS 反向代理，自行明确修改端口绑定并配置 `PUBLIC_ORIGIN` 为完整访问源（例如 `https://spoolnest.example.com`，无末尾斜线）。API 校验 Host、Origin 和管理员令牌。不在公网直接裸露服务；远程使用应配置 TLS。前端访问令牌仅存在当前页面内存，刷新后重新输入。

```bash
docker compose exec spoolnest npm run backup
docker compose logs --tail=100 spoolnest
docker compose down
```

镜像采用非 root 用户、Node 24，支持 arm64 / amd64。CI 会构建镜像并检查容器启动；本地没有 Docker 时不能把提交了 Dockerfile 视为已在本机运行验收。

## 开发与验证

```bash
npm test
npm run typecheck
npm run build
npm run format:check
```

测试数据全部使用内存或临时 SQLite，不访问生产数据库和真实云端。覆盖单/多材料、幂等、100 次重复同步、库存不足整体回滚、更正换卷、撤销再核对、续料拆分、双喷嘴、历史快照、失败任务、并发 API、认证、3MF/云端保守解析和 CSV 校验。截图和手动浏览器验收也使用独立测试库。

- [架构与数据约束](docs/architecture.md)
- [Bambu 可行性与来源研究](docs/bambu-integration.md)
- [验收与剩余边界](docs/validation.md)
- [实施清单](docs/roadmap.md)

```text
apps/web                  Vue 3、Pinia、Router、R​​eka UI、Lucide、CSS tokens
apps/server               Fastify API、事务业务、版本化 SQL migrations
packages/shared           请求 schema、领域类型、标签与重量换算
packages/printer-adapters  实验云端、3MF；只读，不控制设备
scripts                   迁移、备份、恢复
tests                     隔离的单元与 API 集成测试
```

这是面向单用户小型工作室的初版。当前 API 一次加载工作空间，超大库存需要后续服务端分页；不是多人协同系统。中文标签集中管理，保留 locale 设置，尚无完整英文翻译。图表由真实流水绘制，价格/净重不完整时明确显示缺失。

提交采用 [Conventional Commits](https://www.conventionalcommits.org/)。许可：[MIT](LICENSE)。
