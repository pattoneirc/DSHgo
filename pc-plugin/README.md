# dsh-phone-remote V1.3.2

DSHgo 的电脑端桥接插件。负责把手机请求交给电脑上运行的 dsh 工作台，维持页面/实时连接、登录转接和本地端口穿透。

适配并实测于 **dsh 0.2.2-rc.5 / 0.3.0-rc.3**（CLI `dsh web` 参数、`dsh.bundle.patch` 组合包格式、`DSH_HOME` 解析）。

## V1.3.2 变更

- **修复插件导致的 DSH 更新失败**（MoveFileExW → Windows error 5 拒绝访问）：
  插件拉起的 bridge / minter 子进程以前都用 `process.execPath` 启动，在 DSH 宿主里那就是
  安装目录里的 `DeepSeek Harness.exe`。宿主崩溃或被强杀时 `disposeAll()` 不会执行，子进程
  变成孤儿继续运行，锁住安装目录，更新器无法把 `dsh.new-…` 改名替换 `dsh`。
  - bridge 改用**用户目录的 Node 运行时**（`~/.dsh/dsh-runtimes/*/dependencies/node/bin/node.exe`）
    启动，不再执行安装目录里的 exe；可用 `DSH_PHONE_NODE_BIN` 覆盖，找不到时回退到旧行为
  - bridge 新增父进程存活检查（`DSH_PHONE_PARENT_PID`，宿主消失后约 1 秒内自行退出）
  - minter 必须运行安装目录的 exe（要读 `app.asar`），因此外面套一层用用户目录 Node 跑的
    `lib/parent-guard.cjs`：宿主一旦消失，0.5 秒内 `taskkill /T` 掉整棵 minter 进程树
  - 插件宿主补了 `process.on('exit')` 的同步 taskkill 兜底

## V1.3.1 变更

- 沙箱 iframe 不再无限 303（对应 issue #12）：只有顶层导航拿 Lax cookie，其余请求用桥接自持会话代理。
- WebSocket 升级遇到错误 web root / 端口失效会重新发现端口并重试一次（对应 issue #13 的 `ERR_WS_UPGRADE` 风暴）。
- 新增兼容开关 `DSH_PHONE_NO_TRANSPORT=1`（或配置 `injectTransport: false`）（对应 issue #5 的反馈诉求）。
- 安装脚本现在会把插件**选进** `dsh.profile.bundles`：dsh 0.2.2 只组合该列表里的包，
  只写依赖不会加载（实测确认）。同时支持 `DSH_HOME`，不再硬编码 `~/.dsh`。
- 陈旧登录 cookie 不再把 dsh 的 401 纯文本甩到手机上：文档请求遇 401 会重签一次并 303 回来。
- 新增 `bridge/polyfill.js`：在 DSH 启动前补齐 `toSorted` / `Promise.withResolvers` /
  `Object.groupBy` / `Iterator` helpers 等新 API，救回**旧 WebView** 上被静默吞掉的 UI。
- 新增 `bridge/diag.js`：把手机页面的加载失败、异常、未处理拒绝和 `console.error/warn`
  写进 `$DSH_HOME/logs/phone-page-diag.jsonl`，排查「手机端什么都看不到」时先看它。

> **手机端要求 WebView ≥ 120**。低于此版本时客户端会因缺少新 API 抛异常、
> 被 React 的 slot 边界吞掉，表现为「助手正文不显示」「图片预览报文件资源服务不可用」。
> 实测把内核从 104 升到稳定版 158 后一切正常；切换与回滚命令见 `docs/FIX-1.3.1.md` 第十一节。

## 安装（dsh 0.2.x）

**方式一：双击安装（本插件自带）**

1. 安装 [Tailscale](https://tailscale.com/) 并登录与手机相同的 tailnet。
2. 进入 `pc-plugin/` 双击 `install.bat`。
3. 重启 dsh。插件会出现在 **插件 → 已安装插件 → dsh-phone-remote**。

`install.bat` 会把文件放到 `<DSH_HOME>/bundles/dsh-phone-remote`、给每个 profile 建
`node_modules` 链接、写入 `link:` 依赖，并把包名追加到该 profile 的 `dsh.profile.bundles`。
重复运行安全，不会出现 `lib/lib` 或 `bridge/bridge`。

**方式二：官方插件管理器**

- 在 **插件 → 添加插件** 里选这个本地目录；
- 或命令行：`dsh plugin --profile web add <本目录>`，然后把 `dsh-phone-remote`
  加进该 profile `package.json` 的 `dsh.profile.bundles`（这一步不会自动做）。

## 配置

`cordis.patch.yml` 中 `phone-remote` 条目，全部可选：

| 键 | 默认 | 作用 |
|---|---|---|
| `bridgePort` | 8124 | 手机入口端口 |
| `cliPort` | 8090 | 签发 cookie 的 `dsh web` 实例端口 |
| `minter` | true | 是否自动拉起 `dsh web` 子进程 |
| `trustedHost` | "" | 传给 `dsh web --trusted-host` |
| `serve` | true | 是否自动 `tailscale serve` |
| `dshBin` | "dsh" | 找不到时指向桌面版自带 CLI |
| `tailscaleBin` | "tailscale" | tailscale CLI 路径 |
| `injectTransport` | true | false = 原样透传工作台 HTML（#5 兼容模式） |

环境变量覆盖：`DSH_PHONE_BRIDGE_PORT` / `DSH_PHONE_CLI_PORT` / `DSH_PHONE_NO_SERVE` /
`DSH_PHONE_NO_TRANSPORT` / `DSH_PHONE_SESSION_FALLBACK`。

## 兼容模式（issue #5）

个别 WebView 版本会在解析工作台 HTML 时卡在某个脚本上（表现为一直「正在载入」）。
如果确认是注入引起的，可以关掉 HTML 注入，让桥接原样透传工作台页面：

```bat
set DSH_PHONE_NO_TRANSPORT=1
```

或在该插件的配置里写 `injectTransport: false`。代价是**文件续传退化为 DSH 自带的上传路径**
（不再有分块暂存和断点恢复），其余功能不受影响。改完重启桥接即可，不需要重装插件。

V1.3 起不再强制注入 `COOP/COEP`；如需恢复跨源隔离可设 `DSH_PHONE_CROSS_ORIGIN_ISOLATION=1`。

## 从 V1.3 / 更低版本升级

1. 用配套的插件包完整解压。
2. 进入 `pc-plugin` 双击 `install.bat`（会覆盖文件并补上 `dsh.profile.bundles` 选择）。
3. 退出并重新打开 dsh 桌面版。
4. 手机覆盖安装配套 APK。

已有 DSH 任务运行时先不要重启。任务结束后再重启桌面端加载完整插件更新。

## 组件

| 组件 | 作用 |
|---|---|
| minter | `dsh web` 子进程，签发登录 Cookie |
| bridge | 默认 8124，转发页面、文件、实时连接和本地端口请求 |
| serve | 用 `tailscale serve` 发布到自己的 tailnet |

卸载：从 profile 的 `dsh.profile.bundles` 和 `dependencies` 里移除 `dsh-phone-remote`，重启 dsh。

完整更新与测试限制见仓库 `docs/FIX-1.3.1.md`。
