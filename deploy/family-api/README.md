# 家庭共享笔记更新服务

这是供 Notesnook 客户端接入的独立后端，采用 AGPL-3.0-or-later。每篇共享文档拥有独立标识、固定所有者、成员权限和持久化的更新序列。服务将请求体按字节存进专用 PostgreSQL 数据库。客户端负责生成和合并 CRDT 更新。需要端到端加密时，客户端还须先加密更新并向成员分发文档密钥。

## 本地运行

需要 Python 3.12、一个专用 PostgreSQL 数据库和自部署 Notesnook 身份服务。运行 `python -m pip install -r requirements.txt` 安装依赖，在私有环境中配置下面的变量，执行 `python shared.py`。服务自动初始化数据库表，通过 Waitress 监听 `127.0.0.1:18370`，可用 `SHARED_PORT` 改端口。客户端可通过同源 HTTPS 反向代理接入。

| 变量 | 用途 |
| --- | --- |
| `SHARED_DATABASE_URL` | 专用 PostgreSQL 连接串 |
| `SHARED_ISSUER` | 必须和 Notesnook 身份服务声明的 issuer 完全相同。自部署实例可在外部 HTTPS 发现端点返回内部 HTTP issuer。该值用于比较令牌声明。 |
| `SHARED_INTROSPECTION_URL` | 默认 reference 模式使用的身份服务 HTTPS `/connect/introspect` 地址 |
| `SHARED_RESOURCE_SECRET` | 本机身份服务的 `NOTESNOOK_API_SECRET`，从私有环境传入 |
| `SHARED_USER_URL` | `/v2/shares/identity` 查询当前账号的可信 Notesnook `/users` 地址，默认 `http://notesnook-server:5264/users`。 |
| `SHARED_CA_FILE` | 使用私有 CA 时指定 PEM 路径。默认使用系统信任库。 |
| `SHARED_AUTH_MODE=jwt`、`SHARED_JWKS_URL` | 仅用于签发 RS256 JWT 访问令牌的部署。JWKS 使用预先配置的 HTTPS 公钥地址。 |

官方自部署使用引用型访问令牌。每个请求都经 HTTPS 向已配置的身份服务查询令牌状态，仅接受通过 issuer、有效期、audience 和 scope 校验的主体。默认资源标识和 audience 均为 `notesnook`，scope 为 `notesnook.sync`。JWT 模式额外校验 RS256 签名。所有 API 接收 `Authorization: Bearer <access token>`。

## 客户端协议

所有 ID 为客户端预先生成的 UUID。成员标识是认证系统的稳定 `sub`。客户端可从 Notesnook 用户信息取得自己的账户 ID。

| 操作 | 请求与结果 |
| --- | --- |
| 创建文档 | `PUT /v1/documents/{doc}`，首次返回 201，所有者重试返回 200 |
| 列出自己的文档 | `GET /v1/documents` 返回 `{"documents":[{"id":"…","role":"owner","head":0}]}` |
| 授予或更改权限 | 所有者发送 `PUT /v1/documents/{doc}/members/{sub}`，JSON 为 `{"role":"editor"}` 或 `{"role":"viewer"}`，成功返回 204 |
| 移除成员 | 所有者发送 `DELETE /v1/documents/{doc}/members/{sub}`，成功返回 204 |
| 提交更新 | 所有者或编辑者发送 `PUT /v1/documents/{doc}/updates/{updateId}`，使用 `application/octet-stream`，请求体为 1 至 262144 字节。首次返回 201 和 `{"seq":1}`。原提交人以相同 ID、相同字节重发时返回 200 和原序号。ID 已用于不同内容或提交人时返回 409。 |
| 拉取或重连 | 任何有权成员发送 `GET /v1/documents/{doc}/updates?after=0&limit=32`。每页最多 32 条，按序号升序。 |

拉取响应示例：

```json
{"updates":[{"id":"a3275f5a-5d05-42d4-8aa4-6e27225fdf6d","seq":1,"data":"AAE="}],"next":1,"has_more":false}
```

客户端应在本地应用并持久化完整一页后再推进游标，将尚未确认的更新连同稳定 ID 保存在发送队列中。离线重连后，从原游标继续拉取，直到 `has_more` 为 false。空页保留原游标，游标超过当前文档末尾返回 409。授权和序号分配在同一数据库事务中进行，每篇文档的权限变更及写入都按同一行锁串行提交。成员移除后，之后的请求返回 404。已经下载的历史数据仍可能存在于该设备。

## App 内共享协议

`/v2/shares` 支持在笔记和笔记本中直接共享，部署时由 `/family-api/` 转发。客户端上传加密快照、加密更新和针对每个成员包装的密钥。服务使用登录主体与 Notesnook 返回的 Lume 用户名绑定共享公钥。接收方至少要在支持共享的客户端登录并注册一次公钥。

| 操作 | 请求 |
| --- | --- |
| 注册共享公钥 | `PUT /v2/shares/identity`，JSON `{"publicKey":"…"}`。同一账号可重试注册相同公钥。 |
| 按用户名查询公钥 | `GET /v2/shares/identity/{username}`，返回 `subject` 和 `publicKey`。 |
| 列出可访问的共享 | `GET /v2/shares`。每项包含类型、源 ID、所有者、当前账号的角色和包装密钥、条目列表。所有者还可查看成员用户名。 |
| 建立共享 | `PUT /v2/shares/{share}`，JSON `{"kind":"note","sourceId":"…","key":"…"}`，笔记本类型为 `notebook`。 |
| 管理成员 | 所有者向 `/v2/shares/{share}/members/{username}` 发送 `PUT` 授权编辑（JSON `{"key":"…"}`）或 `DELETE` 撤销。 |
| 存取加密条目 | `GET` 或 `PUT /v2/shares/{share}/entries/{entry}`。写入 JSON `{"revision":0,"cipher":"…"}`，从版本 0 开始提交，过期版本返回 409。 |
| 拉取加密增量 | `GET /v2/shares/{share}/entries/{entry}/updates?after=0&limit=32`，返回 `updates`（每条 `id`、`seq`、`cipher`）、`next` 和 `has_more`。 |
| 提交加密增量 | `PUT /v2/shares/{share}/entries/{entry}/updates/{updateId}`，JSON `{"cipher":"…"}`。同一提交者可用相同的 UUID 和密文安全重试。 |

共享和增量 ID 使用 UUID。未经授权的账户无法列出、读取或修改共享内容。创建及读取加密密文时，客户端应遵守 256 KiB 请求体上限。

## 复验

`PYTHON=/path/to/venv/bin/python ./verify.sh` 会用 PATH 上的 `pg_config`、`initdb` 和 `pg_ctl` 启动专用临时 PostgreSQL，使用私有 Unix socket。测试包括成员角色与撤销、并发提交、并发重试、分页重连、伪造身份头无效，以及 JWT 和引用令牌校验。

在这台 Mac 上准备 Node.js 20、npm 和 Python 测试依赖 `PyYAML` 后，运行 `PYTHON=/path/to/venv/bin/python ./verify.sh --identity` 可复验真实 Notesnook 身份服务的双账号访问。此测试使用专用临时 DocumentDB、私有 CA、官方身份/同步镜像及本地回环网关。测试还会用锁定版本的 Yjs 13.6.33 创建两个独立的 Y.Doc。两人断网后分别在不同和相同的位置插入文本，重连并发提交、重复发送一次更新，再按单条分页拉取。验收比较两端完整文本、Yjs 状态向量以及第三个空客户端的全量重放。测试完成自动清理临时数据库、证书和 Docker 资源。

共享编辑器位于 `../shared-client`。它在 Notesnook 侧栏打开，对共享文档使用 TipTap/Yjs，并用每篇笔记的独立密钥加密提交内容。所有者先授权受邀账号 ID，再私下发送邀请口令。换设备需要重新输入口令。客户端通过轮询拉取更新和回放离线队列。本地笔记和提醒仍由 Notesnook 管理。

在 Mac 上为 `../shared-client` 运行 `npm ci && npm run build` 后，可用 `../verification/family_fixture.py --web <已暂存的 Notesnook 网页目录>` 复验实际网页侧栏、双账号编辑和私有笔记隔离。依赖包括 Homebrew PostgreSQL 工具、nginx、Chrome、Docker 和安装了本目录依赖、PyYAML、Playwright 的 Python 环境。Mac 试用服务由 `deploy_mac.py` 启动，数据库使用专用本地 Unix socket。
