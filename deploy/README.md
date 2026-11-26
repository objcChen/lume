# Lume 自部署

Lume 从 Notesnook 分支开发。私有笔记使用 Notesnook 账号与同步服务，家庭共享编辑器使用独立的 PostgreSQL。共享编辑内容以 Yjs 更新保存在家庭服务器，按成员权限隔离。家庭版提醒由设备本地定时。

## 部署结构

公网 `https://lume.objchen.cn` 在 Lisa 的 Nginx 终止 HTTPS。Lisa 公网 TCP 443 经 Nginx stream 和 PROXY 协议进入回环 HTTPS 监听 `127.0.0.1:8444`。Lisa 通过 WireGuard 转到 QQG `10.77.0.2:8095`。QQG 的 Compose 项目 `lume` 使用独立网络和 `/data/lume`，包含 DocumentDB、身份认证、笔记同步、事件、对象存储、家庭共享 API、Web 和局域运维邮箱。只有网关绑定 WireGuard，邮箱界面绑定 QQG 回环地址。

| 客户端配置 | 地址 |
| --- | --- |
| 官网 | `https://lume.objchen.cn/` |
| 网页笔记 | `https://lume.objchen.cn/notes` |
| Auth | `https://lume.objchen.cn/_auth` |
| Sync | `https://lume.objchen.cn/_sync` |
| SSE | `https://lume.objchen.cn/_events` |
| Monograph | `https://lume.objchen.cn/_publish` |

## 构建 Web

从仓库根目录执行。`stage.py` 校验 Notesnook 3.4.14 Web 的固定版本摘要。若上游已更新，用之前暂存的对应版本目录作为输入。`OUT` 应为绝对路径，位于仓库外。

```sh
export OUT=/path/to/lume-web
python3 deploy/web/stage.py "$OUT"
npm --prefix deploy/family-web ci
npm --prefix deploy/family-web run build
python3 - "$OUT" <<'PY'
from pathlib import Path
import sys
sys.path.insert(0, 'deploy/web')
from family import stage_family
from brand_lume import apply_brand
from configure_origin import configure
out = Path(sys.argv[1])
stage_family(out, Path('deploy/family-web/dist'))
apply_brand(out, Path('apps/web/public'))
configure(out, 'https://lume.objchen.cn')
PY
```

## 安装和维护

1. 在 QQG 安装 Docker Compose v2，将 `deploy/server` 和 `deploy/family-api` 放在 `/opt/lume/`，将 Web 构建产物放在 `/data/lume/web/`。
2. 在 `/opt/lume/server` 运行 `./initialize.sh`、`docker compose -p lume config --quiet` 和 `docker compose -p lume up -d --build`。初始化生成本机 `.env`、数据库 CA 和证书。环境变量及 `/data/lume` 中的持久化数据需在私有位置备份。
3. 将 `lume.objchen.cn` 的 DNS A 记录指向 Lisa。先启用 Lisa 配置的 HTTP 段，创建 `/var/www/lume-acme`，再运行 `certbot certonly --webroot -w /var/www/lume-acme -d lume.objchen.cn`。启用完整的 `server/lisa.nginx.conf` 前检查 `nginx -t`，然后 reload。
4. 通过四个版本端点和 `/_sync/ready` 验证路由。移动端使用用户名、密码和家庭邀请码注册。开放注册需配置上游 `DISABLE_SIGNUPS=false` 并在私有 `.env` 中配置 `LUME_SIGNUP_CODE`。网关拦截旧注册入口，Mailpit 供运维查看。生产网页版仍使用上游账号界面，家庭版注册从移动客户端发起。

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

部署官网时运行 `python3 site/configure_web.py /data/lume/web`。该脚本将网页版的 PWA 启动地址和快捷方式迁到 `/notes`，并设置 Service Worker 直接从网络读取官网和发布资源。每次替换 Web 构建后重新运行。
