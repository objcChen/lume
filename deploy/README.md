# Lume 自部署

Lume 从 Notesnook 分支开发。私有笔记使用 Notesnook 账号与同步服务，家庭共享编辑器使用独立的 PostgreSQL。共享编辑内容以 Yjs 更新保存在家庭服务器，按成员权限隔离。家庭版提醒由设备本地定时。

## 部署结构

公网 `https://lume.objchen.cn` 在 Lisa 的 Nginx 终止 HTTPS。Lisa 公网 TCP 443 经 Nginx stream 和 PROXY 协议进入回环 HTTPS 监听 `127.0.0.1:8444`。Lisa 通过 WireGuard 转到 QQG `10.77.0.2:8095`。QQG 的 Compose 项目 `lume` 使用独立网络和 `/data/lume`，包含 DocumentDB、身份认证、笔记同步、事件、家庭共享 API、Web 和局域运维邮箱。只有网关绑定 WireGuard，邮箱界面绑定 QQG 回环地址。

| 客户端配置 | 地址 |
| --- | --- |
| 官网 | `https://lume.objchen.cn/` |
| 网页笔记 | `https://lume.objchen.cn/notes` |
| Auth | `https://lume.objchen.cn/_auth` |
| Sync | `https://lume.objchen.cn/_sync` |
| SSE | `https://lume.objchen.cn/_events` |
| Monograph | `https://lume.objchen.cn/_publish` |

## 构建 Web

从仓库根目录构建当前分支，使用新建的临时目录暂存可部署文件。

```sh
set -e
OUT="$(mktemp -d)"
npm ci --ignore-scripts --prefer-offline --no-audit
npm run bootstrap -- --scope=web
npm run build:web
npm --prefix deploy/family-web ci
npm --prefix deploy/family-web run build
cp -R apps/web/build/. "$OUT/"
cp -R deploy/family-web/dist "$OUT/family-notes"
cp deploy/web/family-host.js "$OUT/family-notes/host.js"
python3 deploy/web/configure_origin.py "$OUT" https://lume.objchen.cn
python3 deploy/site/configure_web.py "$OUT"
echo "$OUT"
```

## 安装和维护

1. 在 QQG 安装 Docker Compose v2，将 `deploy/server` 和 `deploy/family-api` 放在 `/opt/lume/`，将 Web 构建产物放在 `/data/lume/web/`。
2. 先按下节配置 NAS 凭据。已有 Silo 附件桶的实例先完成迁移。在 `/opt/lume/server` 运行 `./initialize.sh`、`docker compose -p lume config --quiet` 和 `docker compose -p lume up -d --build`。初始化生成本机 `.env`、数据库 CA 和证书。环境变量及 `/data/lume` 中的持久化数据需在私有位置备份。
3. 将 `lume.objchen.cn` 的 DNS A 记录指向 Lisa。先启用 Lisa 配置的 HTTP 段，创建 `/var/www/lume-acme`，再运行 `certbot certonly --webroot -w /var/www/lume-acme -d lume.objchen.cn`。启用完整的 `server/lisa.nginx.conf` 前检查 `nginx -t`，然后 reload。
4. 通过四个版本端点和 `/_sync/ready` 验证路由。移动端和按本节构建的网页版使用用户名、密码和家庭邀请码注册。开放注册需配置上游 `DISABLE_SIGNUPS=false` 并在私有 `.env` 中配置 `LUME_SIGNUP_CODE`。网关拦截旧注册入口，Mailpit 供运维查看。

## 私有对象存储

用户上传的笔记附件（图片、视频和普通文件）仍在客户端加密，保存到 NAS 的 `files/lume/attachments/<用户 ID>/<附件名>`。新头像复用加密附件上传和读取流程。既有内嵌头像仍可显示，更换头像时转入附件存储。跨设备剪贴板文件使用同一私有桶中的 `lume/clipboard/`，服务端按账号鉴权，与笔记附件的客户端加密机制不同。文本剪贴板和笔记同步元数据仍存放在原数据库。笔记发布页沿用笔记附件读取链路，本地编辑缓存、手动导出的备份以及官网发布包有各自的生命周期。

将 NAS 的 AWS 共享凭据文件通过私有通道传给 QQG。以下在 QQG 上执行，路径替换为实际的私有暂存文件。同步服务和家庭 API 使用补充组 17777 读取只读挂载，容器内的配置名为 `nas-files`。需要其他组或文件名时，可在部署目录的私有 `.env` 设置 `LUME_S3_SECRET_GID`、`LUME_S3_CREDENTIALS_FILE`、`LUME_S3_PROFILE`。

```sh
install -d -o root -g root -m 0700 /etc/lume
install -o root -g 17777 -m 0440 /private/staging/credentials /etc/lume/nas-s3-credentials
```

同步服务基于与原镜像匹配的 Notesnook Sync v1.0-beta.52 构建。构建需要 Docker Compose 2.17+、BuildKit 和到 GitHub、Microsoft Container Registry、NuGet 的网络。Garage 使用 `https://file.objchen.cn`、region `garage` 和 path-style。同步服务通过精确匹配的对象列表查询附件大小，兼容 NAS 入口对 `HEAD` 返回 403 的行为。

笔记客户端取得位于 Lume 域名的短时签名链接。网关转发固定的 `/files/lume/attachments/` 路径，并恢复签名使用的 NAS 主机名、路径和查询。浏览器在 Lume 网页内可以同源分片上传、读取 ETag 和发送 Range，无需调整整桶 CORS。客户端持有的 Lume 账号凭证不会转发到 NAS。剪贴板上传经家庭 API，下载使用 NAS 短时链接。Lisa 和 QQG 的单次请求上限均为 100 MiB。

大文件上线验收应从实际运行同步服务的主机发起，使用至少两个分片和随机内容，完成后比对下载哈希。2026-12-01 从开发机实测，直连 NAS 的 6 MiB 单次 PUT 和 GET 成功，常规 5 MiB 的 S3 UploadPart 曾返回 Cloudflare 524。遇到 524 时应核对 NAS 入口和出站网络；只验证小图片或提高 Lume 的 Nginx 读超时，均不足以确认大视频可以传输。

### 从旧的本地 Silo 切换

在原实例使用的同一个 Compose 项目和网络上操作。保留原 `.env` 中的 `MINIO_ROOT_USER`、`MINIO_ROOT_PASSWORD`，以及原 `LUME_DATA_DIR`、数据库和加密密钥。先单独构建新版镜像，不要先重建现有网关或同步服务。

```sh
docker compose -p lume --profile migration build migrate-attachments notesnook-server family-api
```

在迁移窗口将原服务临时设为只读，保留读取旧附件的原网关和 Silo。例如在 Lisa 现有 Lume HTTPS `server` 中临时加入以下两条规则，运行 `nginx -t` 后 reload。待在途上传结束，再执行复制；旧分片上传需要在新存储上重新开始。

```nginx
if ($request_method !~ ^(GET|HEAD|OPTIONS)$) { return 503; }
location = /_sync/s3/multipart { return 503; }
```

在 QQG 的部署目录执行以下命令。先停止旧同步进程，使已连接的同步会话和后台作业也停止写入。已签发的附件读链接仍可由旧网关和 Silo 提供。复制期间旧 Silo 必须在 `lume` 网络中以 `notesnook-s3` 可达；若它已停止，先用 `docker compose -p lume --profile migration up -d notesnook-s3` 启动。

```sh
docker compose -p lume stop notesnook-server
docker compose -p lume --profile migration run --rm --no-deps migrate-attachments
docker compose -p lume --profile migration run --rm --no-deps migrate-attachments --verify-only
docker compose -p lume up -d --build
```

迁移逐对象校验源和目标的长度及 SHA-256，保留加密字节和原对象名。中断后可重复运行。已存在且内容不同的目标会停止迁移，供运维核查。成功复制后才会写入 `$LUME_DATA_DIR/migrations/nas-attachments-v1`。若检测到本地附件桶且缺少此标记，Compose 会阻止启动新的同步服务。源文件一直保留。

使用已有账号读取一份旧附件，验收后移除 Lisa 临时只读规则并 reload，再上传和读取一个新附件。新凭据仅在服务端使用。切换后原先签发的只读 URL 仍可经 `/attachments/` 读取旧 Silo，最长一小时。待链接过期后可执行 `docker compose -p lume --profile migration stop notesnook-s3`。若从旧备份恢复、更换 NAS 桶或重新启用旧 Silo 写入，请在只读窗口内用对应源快照重新核验迁移，避免沿用与源快照不匹配的标记。

## 原生客户端

Lume 源码仓库提供原生依赖的源码构建路径。Android 的 Gradle 构建使用 `-PusePrebuiltAars=false`。iOS 安装 Pods 时使用 `NN_USE_PREBUILT_IOS=0`。Android 发布包需要家庭版的 Android 签名，iOS 家庭版使用相应的 App ID 和签名配置。

## 发布移动安装包

Android 发布使用相同的签名及递增的 Android `versionCode`。iOS 使用递增的 `CFBundleVersion`，导出保留分享扩展和小组件的未签名 IPA。先校验签名及架构，再将两个包传送到 QQG 的私有暂存目录。从部署目录运行：

```sh
python3 site/publish.py --directory /data/lume/downloads \
    --android /path/to/Lume-3130-arm64.apk \
    --ios /path/to/Lume-2211-Unsigned.ipa --version 3.4.16 --android-version-code 3148858
```

`--android-version-code` 以 `aapt dump badging` 读取的 APK 实际值为准，ARM64 拆包的值与文件名里的构建号不同。发布脚本按文件名和 SHA-256 校验已有版本，将官网和 `latest.json` 一并切换。App 打开或回到前台时会自动检查，用户也可从设置手动检查。Android 下载并校验 APK 后打开系统安装界面。iOS 打开浏览器下载 IPA，用户保存到「文件」并自行签名安装。

## 发布 macOS 安装包

从 Apple 芯片 Mac 构建 `apps/desktop` 的 Electron 客户端，按该目录的构建说明生成 ARM64 DMG。将安装包命名为 `Lume-<CFBundleVersion>-macOS-arm64.dmg` 并上传到 QQG。使用当前线上 Android 和 iOS 的包路径、版本号及 Android `versionCode` 调用 `site/publish.py`，再加上 `--macos /path/to/Lume-241-macOS-arm64.dmg`。后续只发布手机端时，可以省略 `--macos`，发布脚本会继续保留当前的 Mac 安装包。Mac 客户端通过官网下载新版。

部署官网时运行 `python3 site/configure_web.py /data/lume/web`。该脚本将网页版的 PWA 启动地址和快捷方式迁到 `/notes`，并设置 Service Worker 直接从网络读取官网和发布资源。每次替换 Web 构建后重新运行。

## 发布热更新（OTA）

热更新复用 `/data/lume/downloads/ota` 目录，通过 `https://lume.objchen.cn/downloads/ota/<channel>/latest.json`（默认 `stable`，另有 `/downloads/ota/latest.json` 别名和 `canary` 通道）以及不可变压缩包路径 `/downloads/ota/bundles/*.zip` 分发。所有清单和热更包均使用 Ed25519 双层签名校验：

- **私钥仅保存在本地构建机**（默认 `~/.config/lume-ota/ed25519.pem`，权限 `0600`），严禁上传到 QQG 或提交到 Git 仓库。
- **公钥映射**保存在 `deploy/site/ota-keys.json`（按 `keyId` 索引 32 字节 raw base64 公钥，支持后续轮换），部署到 QQG 的 `/opt/lume/site/ota-keys.json`。

### 构建与发布

在本地 Mac 运行 `scripts/build-ota.mjs`，按需选择目标（`android-rn`、`ios-rn`、`editor`、`desktop`），自动编译 Hermes 字节码、生成确定性 zip、签名并推送至 QQG 原子切换：

```sh
node scripts/build-ota.mjs build \
    --targets android-rn,ios-rn,editor,desktop \
    --channel stable \
    --ota-version 3.4.16-ota.1 \
    --key ~/.config/lume-ota/ed25519.pem \
    --base-manifest https://lume.objchen.cn/downloads/ota/stable/latest.json \
    --notes "优化编辑器交互与修复同步问题" \
    --deploy qqg
```

在 QQG 服务端手动发布已上传的签名清单与热更包时运行：

```sh
python3 /opt/lume/site/publish_ota.py publish \
    --directory /data/lume/downloads/ota \
    --manifest /tmp/staging/latest.json \
    --bundles-dir /tmp/staging/bundles \
    --keys /opt/lume/site/ota-keys.json
```

`publish_ota.py` 仅依赖 Python 标准库与 `openssl` CLI，在文件锁下校验清单与每个包的 Ed25519 签名、`revision` 严格递增以及 `bundles/` 不可变性，然后通过原子符号链接切换通道 `current`。

### 紧急撤回与回滚

若线上热更包出现异常，无需重新构建，在本地拉取当前清单、将异常包加入 `disabledIds` 并设置 `rollbackTo`（`builtin` 或上一已知正常包 ID），签名后直接发布即可完成远程撤回：

```sh
node scripts/build-ota.mjs rollback \
    --channel stable \
    --base-manifest https://lume.objchen.cn/downloads/ota/stable/latest.json \
    --platform android --kind rnBundle \
    --disable android-rn-3.4.16-ota.2 \
    --rollback-to builtin \
    --key ~/.config/lume-ota/ed25519.pem \
    --deploy qqg
```
