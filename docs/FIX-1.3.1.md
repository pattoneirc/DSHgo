# DSHgo 本地修复说明（基于 V1.3）

本文记录在 V1.3 代码基线上针对 issue #12、#13 的修复：根因、改动点、验证方式和未覆盖部分。
对应提交见 `git log`（分支 `fix/session-and-reconnect`）。

## 一、issue #12 — 沙箱 iframe 的 303 死循环

### 根因

`pc-plugin/bridge/dsh-phone-proxy.cjs` 的 `handlePhoneRequest()` 只要发现请求没有 `dsh-auth-` cookie，
就用 `autoLogin()` 回一个 `303` + `Set-Cookie: ...; SameSite=Lax`。

`SameSite=Lax` 的 cookie 只会随**同站**请求和顶层导航发出。当被嵌入的文档是
**跨站**地址时（严格沙箱 iframe 只是一个典型场景），浏览器不会带上它，于是：

1. iframe 请求不带 cookie → 桥接判定「未登录」→ 303 + 新 cookie
2. 重定向后仍然不带 cookie → 再 303
3. 无限循环，iframe 永远拿不到文档，画面全黑

`curl` 不会施加 SameSite 语义，所以本地脚本看起来是通的 —— 这也是该问题容易漏掉的原因。

### 改动

- 新增 `isTopLevelNavigation(req)`：用 `Sec-Fetch-Dest: document` 判定顶层导航；旧 WebView 没有
  `Sec-Fetch-*` 时退回看 `Accept` 是否请求文档。
- 只有顶层导航继续走 303 换 cookie；其余请求（iframe 文档、脚本、样式、fetch/XHR）改用
  **桥接自己的会话**代理上游：`bridgeSession()` 缓存一份 `dsh-auth-` cookie（10 分钟），
  在转发时注入 `cookie` 头。
- 会话被上游拒绝（401）时最多重签一次，不会循环；重签仍失败则回落到原有的端口重发现逻辑。
- `autoLogin()` 的 `Location` 从 `./` 改为**原始 URL**，嵌套页面不会再被截断到父目录。
- 新增开关 `DSH_PHONE_SESSION_FALLBACK=0`：关闭桥接会话回退，恢复「只重定向」的严格行为。

### 安全边界

桥接本来就是到工作台的唯一入口，而且**任何人只要 `GET /` 就能拿到一枚新签发的 cookie**。
因此「桥接代持会话」并没有降低门槛，只是把这条既有路径显式化。若你的 tailnet 里有不受信任的
设备，请用 ACL 限制到 8124 的访问，或设 `DSH_PHONE_SESSION_FALLBACK=0`。

## 二、issue #13 — mux 被反复 `close(4000)`，工作区永远加载不出来

报告里的调用栈是 DSH 自己的 `ConnectionController.loop()` → `onReconnectRequested` →
`RemoteStreamMuxClient.reconnect()` → `socket.close(4000, 'reconnect requested')`。
也就是说：**DSH 每次重试前都会主动关掉 mux**。真正的问题是它为什么一直判定「连接丢失」。

### 改动一：WebSocket 升级也做端口重发现（根因）

`forward()` 在 `ECONNREFUSED` / 401 时会重新发现工作台端口，但 `proxyUpgrade()` 直接用
`appPort`，从不重发现。一旦端口指向了进程里另一个 web root（代码注释里明确提到「一个进程可能
托管多个 web root」），页面加载会自愈，**WebSocket 却会一直打在错误端口上**，每次握手都拿到
非 101 响应 —— 这正是报告里 `ERR_WS_UPGRADE` 46 次/30 秒的来源，而同一时刻浏览器里只有
约 1 次/20 秒（浏览器走的 `forward()` 已经自愈）。

现在 `proxyUpgrade()` 在「上游回复非 101」或「连接被拒绝/重置」时，重新发现端口并重试一次；
仍然失败则关闭连接，不会循环。`/__local` 与 `/__insp` 的固定端口路径不受影响。

### 改动二：不再把 DSH 自己的重连当成断网（回环放大）

`phone-app/res/raw/mobile_ui.js` 之前对**任何** `/api/` WebSocket 关闭都调用 `failed()`，
包括 DSH 自己发起的 `close(4000)`。`failed()` 会置 `needsRecovery`，下一次轮询就会去点 DSH 的
「立即重连」按钮；而这个动作又会关掉刚建好的 mux（4000）—— 形成自激回路。

修复：

- `close` 事件里忽略 `4000 / 1000 / 1001 / 1005`（DSH 的主动重连与有序关闭），只把异常关闭
  （1006 等）当作断网证据；若 DSH 自己已经显示重连控件，说明它已知晓，不再重复标记。
- `reconnectWorkbench()` 在**有 mux 处于 CONNECTING/OPEN** 时不再点「立即重连」按钮，
  改为派发 `offline`/`online` 让 DSH 重新武装连接代次（不重载、不重发、不动现有 socket）。
  流关闭后，重连按钮照常可用。

## 三、验证

### 本地回归（不需要手机和 Android SDK）

```bat
:: 电脑插件：33 项（含真实浏览器端到端与 close code 透传）
cd pc-plugin && node --test

:: 手机端：24 项（23 项注入脚本 + 1 项 Java 策略审计）
:: 需要 Chromium 内核浏览器（默认找 Edge）和 JDK 17
set JAVA_HOME=D:\dshgo-toolchain\jdk17
set TMP=D:\dshgo-toolchain\tmp
set TEMP=%TMP%
cd phone-app && node --test
```

> `native-policy.test.cjs` 会调用 `javac` 编译 `NetworkChangePolicy` / `EndpointPolicy` 并跑断言；
> 它用 `os.tmpdir()` 作为输出目录，本机 `%LOCALAPPDATA%\Temp` 不可写时必须重定向 `TMP`/`TEMP`，
> 否则会误报编译失败（编译器连输出目录都建不了）。

本次新增的用例：

- `pc-plugin/session.test.cjs`（7 项）：沙箱 iframe 走代理不再 303、顶层导航仍拿 cookie、
  重定向回原 URL、旧 WebView 无 `Sec-Fetch-*` 时的回退、opaque origin 的 POST 不再 401、
  会话过期只重签一次、`DSH_PHONE_SESSION_FALLBACK=0` 的严格模式。
- `pc-plugin/connection.test.cjs`（+3 项）：错误 web root 回 401 时重发现、端口被拒时重发现、
  重发现也无法解决时只扫描一次并关闭连接。
- `phone-app/mobile-ui.test.cjs`（+3 项）：`close(4000)` 不产生断网事件、1006 仍算断网、
  有活跃 mux 时不点重连按钮、流关闭后重连恢复。
- `pc-plugin/connection.test.cjs`（+1 项）：`DSH_PHONE_NO_TRANSPORT=1` 时 HTML 逐字节透传、不被改写。
- `pc-plugin/browser-session.test.cjs`（1 项，需要 Chromium 内核浏览器）：**真实浏览器端到端**——
  起一个真的桥接子进程，页面在 `127.0.0.1` 上嵌一个指向 `localhost` 的 `sandbox="allow-scripts"`
  iframe，断言 iframe 文档能加载且脚本执行。把 `DSH_PHONE_SESSION_FALLBACK` 关掉后该用例会失败，
  说明它确实能区分修复前后。

> 这里纠正一个认知：**同站的沙箱 iframe 不会丢 cookie**，所以第一版用同站 iframe 写的端到端测试，
> 在关闭修复后依然通过。真正触发 #12 的是「跨站」——另一个 host，或经 `/__local/<port>/`
> 从别的源加载的插件页。文档和测试都按这个来。

### 真机验证要点

1. **#12**：在远程工作台里打开任意以严格沙箱 iframe 承载的内容（例如 wallpaper-engine 的 web 壁纸）。
   v1.3 是整块黑屏；修复后应正常渲染。用 `curl -i` 对同一路径应看到 200 而不是反复 303。
2. **#13**：保持 App 前台，观察工作区列表与 `adb logcat | grep ERR_WS_UPGRADE`。
   修复后握手失败应显著减少，`/api/remote.mux` 不再每 1–8 秒被关闭。
3. 两端都要更新：APK 覆盖安装 + 电脑重跑 `pc-plugin/install.bat` 并重启 dsh。

### 对真实 dsh 0.2.2-rc.5 的验证（手工，可复现）

其余用例都用假上游，只有这个脚本面对真的 dsh：

```bat
dsh --profile web --no-open --port 18443 > dsh-web.log 2>&1
cd pc-plugin && node verify-real-dsh.cjs 18443 dsh-web.log
```

实测结果：

| 检查 | 结果 |
|---|---|
| 顶层导航 | 303 + `SameSite=Lax` cookie（真 dsh 签发的） |
| 带 cookie 取页面 | 200，41 163 字节真实工作台 HTML，注入生效 |
| `/plugins/??` 组合包 | 该最小 profile 无插件，跳过 |
| `/api/remote.mux` | **101，客户端回应 ping 后保持 15 秒无关闭**，收到 8 个 ping |

最后一条对 #13 很关键：**桥接能双向转发控制帧**，mux 不会因为桥接自己断掉。
报告里 1–8 秒就关的 socket 是客户端主动 `close(4000)`，与报告者抓到的帧一致。

> 第一版验证用的裸客户端不回 pong，6 秒就被宿主踢了——这是 dsh 的设计（连续两个 2 秒
> 心跳间隔没有活动就终止），不是桥接的缺陷。做这类对照时客户端必须正确回应心跳。

## 四、#5（Android 17 / WebView 150 卡在「正在载入」）

### 已确认的事实（来自报告附件）

- 网络层全部正常：隧道 active、tx/rx 增长、MagicDNS 解析成功、443 返回 303、bridge 转发与直连
  逐项比对一致（`client-modules` 46345 B、入口 JS 941436 B，状态/类型/长度全部 MATCH）。
- 服务端发出的 HTML 是完整的：`rawLen=7109 textLen=41976 complete=true boot=true scripts=13`。
- WebView 内部：`readyState=loading`、`document.body === null`、`__DSH_BOOT__` 不存在，
  心跳（setInterval）仍在跑 —— 说明**主线程没死循环，是 HTML 解析器卡在一个同步脚本上**。
- 脚本序列：`1:inline 2:inline 3:client-modules/client.js&rev=… 4:inline …`；`scripts=4` 表示
  解析停在第 4 个脚本之前。
- 同时捕获到 `message` 为空的脚本错误（典型跨源脚本错误形态），以及一次
  `GET /plugins/??@deepseek-ai/dsh-client-ui-plan/client.js,… -> 404`。
- 同一套 HTML 在电脑 Chrome 上完全正常。

### 本次做的

报告者的第 2 条诉求是「提供兼容模式开关」。V1.3 已经默认不再强加 `COOP/COEP`，本次补上注入开关：

- 环境变量 `DSH_PHONE_NO_TRANSPORT=1`（或插件配置 `injectTransport: false`）→ 桥接**原样透传**
  工作台 HTML：不解压、不注入、不重压缩，`Content-Encoding`/`Content-Length` 保持上游值。
- 代价：文件续传退化为 DSH 自带的上传路径（没有分块暂存/断点恢复），其余功能不受影响。
- 回归用例覆盖「逐字节相同 + 头部不被改写」。

### 还不能定的

根因仍需要 **Android 17 / WebView 150** 真机。目前最可疑的不是注入本身（报告者 A/B 关掉注入
现象不变），而是第 3 个脚本 `client-modules/client.js` 在该 WebView 上的执行失败；

关于那次 `/plugins/??…` 的 404，查了本机 dsh 的实现，语义是明确的（docs 原文）：
「未知或被修改的资源列表、缺少 revision 及陈旧 revision 都返回 404」。
也就是说 **404 不代表文件缺失，而是「浏览器手里的 revision 已经过期」**——
典型场景是 index HTML 渲染完成之后、combo 脚本被请求之前，宿主侧的插件产物变了。
报告里 RTT 是 2652 ms（走 DERP relay），13 个脚本串行下载足够跨过一次 revision 变更。

更值得注意的是 App 侧的兜底时机：`MainActivity` 只有在 `__dshConnectionState()` 返回
`loading` **且已超过 180 秒** 时才重启加载（`if ("loading".equals(s) && now - loadStart > 180000)`）。
报告者「等了 1 分钟以上」正好落在这个窗口里 —— 页面已经 commit、boot 没成功，App 却要等 3 分钟
才做任何事。这条是 Java 侧改动，需要能编译的环境和真机，本次没有动，但它是 #5 观感上
「永远卡住」的直接原因之一。

### 建议的下一步（需要设备）

1. 在 WebView 150 上开 `adb logcat | grep -i chromium` 抓 `client-modules` 的失败原因；
2. 在同一设备上确认 `/plugins/??…` 的 404 是否稳定复现（若稳定，就是 revision 过期，
   需要 App 在 boot 失败时更早重载，而不是等 180 秒）；
3. 用 `DSH_PHONE_NO_TRANSPORT=1` 做对照，可以快速排除注入这个变量。

## 五、#4（非局域网时 `*.ts.net` 解析失败）

V1.2/V1.3 已在 `TailscaleVpnService.newBuilder()` 里显式 `addDnsServer("100.100.100.100")`
并 `addRoute("100.100.100.100", 32)`，报告者是 v1.1。本次未改动，建议在 v1.3+ 上由报告者复测。

另外 `Discovery.candidates()` 的探测顺序是「域名优先、IP 兜底」，每个候选 12 秒超时；
域名不可达时会先耗掉若干轮超时再落到 IP，观感上就是长时间「正在载入」。这不是错误，
但如果后续要优化首连速度，可以从这里入手（属于 Java 侧，需要能编译的环境）。

## 六、工具链与可安装 APK

### 已装好的工具链（在仓库外，不污染 git）

| 组件 | 路径 | 版本 |
|---|---|---|
| JDK | `D:\dshgo-toolchain\jdk17` | Temurin 17.0.21.1+2 |
| Android build-tools | `D:\dshgo-toolchain\sdk\build-tools\34.0.0` | aapt2 / zipalign / apksigner / d8 |
| Android platform | `D:\dshgo-toolchain\sdk\platforms\android-34` | android.jar |
| Android NDK | `D:\dshgo-toolchain\sdk\ndk\23.1.7779620` | r23b（Makefile 指定的那一版） |
| Go | `D:\dshgo-toolchain\go` | 1.27.4 |
| gomobile / gobind | `D:\dshgo-toolchain\gopath\bin` | latest |
| tailscale-android | `D:\dshgo-toolchain\tailscale-android` | tag `1.104.4-t938213198-gb9d487fe6` |
| libtailscale.aar | `D:\dshgo-toolchain\libtailscale.aar` | 32.7 MB，由上面这个 tag 编出 |

> 工具链**不要放在中文路径下**：`aapt2` 用 ANSI 路径处理 `-I android.jar`，中文路径会
> stat 失败（只 warning，但保险起见）。仓库路径也是同理，用 `subst X: D:\软件开发\DSHgo` 规避。
>
> `sdkmanager` 走不通：它的 Java 进程不读 `HTTP_PROXY`，连不上 dl.google.com 的仓库索引。
> 组件是用 curl 直接下载官方 zip（Google 慢时用腾讯/阿里镜像）再解压到 SDK 目录的，
> 所以没有 `source.properties`；只影响 `sdkmanager --list`，不影响构建。

### 完整源码构建（已跑通）

`phone-app/build-env.bat`（已生成，gitignored）指向上面这套工具链，然后：

```bat
subst X: D:\软件开发\DSHgo
cd /d X:\phone-app
build.bat
```

输出 `phone-app/build/DSHRemote.apk`：31.89 MB、versionCode 6、`arm64-v8a` + `armeabi-v7a`、
用 `build.bat` 自己生成的 keystore 签名，sha256
`97d55e9628d5cb4d7aad6054a45163fa09a6b9d4eacfaf790f853ff267bc4b52`。

AAR 的编法（`tailscale-android` 目录下，环境见上表）：

```bat
gomobile bind -target android/arm64,android/arm -androidapi 26 ^
  -tags "not_tailscale_go ts_omit_cachenetmap" ^
  -o ..\libtailscale.aar ./libtailscale
```

踩到的四个坑，复现时直接绕开：

1. **`main` 分支编不过**：`libtailscale/backend.go` 的 `wgengine.Config` 里 `ExtraRootCAs`
   写了两遍（399、406 行）。用发布 tag 就没这个问题。
2. **AAR 版本必须和 App 的 Java 代码对得上**：`1.106.3` 的 `Libtailscale` 只有
   `onAndroidNetworkChanged(String,long,String,String)`，没有 DSHgo v1.3 调用的
   `onDNSConfigChanged(String)`，`AppContext.getPlatformDNSConfig` 也没了 —— 直接编会报
   「找不到符号」和「方法不会覆盖超类型」。DSHgo v1.3（10-30 发布）对应的是 **`1.104.4`**
   （10-28），用它编出来的 AAR 才能通过 javac。
3. **`%LOCALAPPDATA%\go-build` 和 `%LOCALAPPDATA%\Temp` 写入被拒**（本机环境）：
   把 `GOCACHE`、`GOTMPDIR`、`TMP`、`TEMP` 全部指到工具链目录下即可。
4. **中文路径让 `aapt2` 打不开 `res` 目录**：用 `subst X: D:\软件开发\DSHgo` 后在 `X:\phone-app`
   里跑 `build.bat`。这是 aapt2 的 ANSI 路径处理问题，不是项目 bug。

### 只改 JS 时的重打包路线（可选，比完整构建快）

App 是在运行时用 `getResources().openRawResource(R.raw.mobile_ui)` 读取并注入
`mobile_ui.js` 的（`MainActivity.injectAdaptation`），所以只替换 APK 里的这一个条目就够，
不用等 gomobile：

```bat
python phone-app/repack-apk.py DSHgo-v1.3.apk out-unsigned.apk phone-app/res/raw/mobile_ui.js
zipalign -f -p 4 out-unsigned.apk out-aligned.apk
apksigner sign --ks dsh-test.keystore --out DSHRemote-fix-v1.3.apk out-aligned.apk
```

- 脚本会丢掉旧的 `META-INF/*`（v1 签名），保留 `resources.arsc` 和各图片的 stored 方式，
  否则 Android 11+ 会拒绝安装或资源读取变慢。
- 完整构建可用之后，这条路主要用于「只想换 `mobile_ui.js`、不想重编 AAR」的快速迭代。

## 七、装到手机上验证

```bat
adb uninstall com.dsh.remote
adb install phone-app\build\DSHRemote.apk
```

**为什么必须先卸载**：这个 APK 用 `build.bat` 自动生成的 keystore 签名，和官方 v1.3 不同，
Android 不允许不同签名的包覆盖安装。卸载会清掉 App 内的 Tailscale 登录状态和设置，
装好后需要重新登录一次。

**模拟器注意**：官方 APK 和本构建都只带 `arm64-v8a` + `armeabi-v7a`（`build.bat` 会主动删掉
x86/x86_64 的 so）。x86_64 的 AVD 会报 `INSTALL_FAILED_NO_MATCHING_ABIS`，要么用 arm64 镜像，
要么直接上真机。

装好后按第三节的「真机验证要点」走一遍即可。

## 八、对 dsh 0.2.2-rc.5 的适配

本机 dsh 是 **0.2.2-rc.5**（`dsh --version`），插件原来按更早的版本写的，这次逐项核对并修正。

### 实测验证方式

用一个独立的 `DSH_HOME` 做隔离，不动用户正在用的配置：

```bat
set DSH_HOME=D:\dshgo-toolchain\dshhome
dsh plugin --profile web add <pc-plugin 目录>
dsh --profile web --no-open --port 0
```

结果：插件被加载（`apply()` 执行、minter 子进程起来、bridge 监听成功），
说明在 0.2.2 上的插件 API（`apply(ctx, config)`、`ctx.effect`、`ctx.logger`）和组合包格式都成立。

### 仍然兼容的部分（核对过，未改动）

- `dsh web --host/--port/--no-open/--trusted-host` 四个参数都还在。
- `dsh.bundle.patch: "./cordis.patch.yml"` + `{insert: [...]}` 仍是当前格式（manifest 里是 `z.literal`）。
- 登录 token 仍然是日志里的 `token=...`，桥接读取方式不变。

### 修掉的两处不兼容

1. **只写依赖不会被加载**。0.2.2 只组合 `dsh.profile.bundles` 里列出的包；
   实测 `dsh plugin add` 对一个已安装的包**不会**把它补进该列表，老的 `install.ps1`
   也只写 `dependencies`。结果是插件「装上了但从不加载」。
   现在安装脚本会把 `dsh-phone-remote` 追加进 `dsh.profile.bundles`（幂等、保留其他字段、无 BOM）。
2. **`DSH_HOME` 没被遵守**。插件日志和安装目标原来硬编码 `~/.dsh`，而 profile 走
   `DSH_HOME`。现在 `lib/index.js`、`bridge/dsh-phone-proxy.cjs`、`install.ps1` 都优先读
   `DSH_HOME`。

### 多实例下的端口发现（已修）

`bridge/find-app-port.ps1` 原来用「进程名 + `desktop-host`」匹配后 **只取第一个**命中的进程。
问题是同一个命令行特征会命中好几个东西：桌面 App、插件自己拉起的 `dsh web` minter、
另一个 profile 的实例。取错一个，桥接就会去探测别人的 web root，拿到 401，最后报
`app port null`——隔离测试里连续两次复现。

现在改为**收集所有匹配进程的监听端口**（netstat 只跑一次），去重排序后交给
`scanAppPort()` 用 minted cookie 逐个探测，谁回 200 就用谁。实测两个实例并存时：

```
$ node bridge/find-app-port.ps1    # 旧：只返回其中一个
18555                              # 新：两个候选都返回
55102
```

单实例（正常桌面使用）输出不变。

## 九、模拟器实测（安装 / 启动）

本机跑着一台 **Android 15（SDK 35）x86_64** 模拟器，`ro.product.cpu.abilist` 是
`x86_64,arm64-v8a,x86`（带 arm64 转译），所以只含 arm64/armv7 的 APK 也能装。

| 项目 | 结果 |
|---|---|
| `adb install -r DSHRemote.apk` | **Success**（33 441 338 bytes，全新安装） |
| 启动 `MainActivity` | **成功**，无 `FATAL` / `FATAL EXCEPTION` / ANR |
| 进程存活 | 是（`pidof com.dsh.remote` 持续有值） |
| 原生库加载 | 走转译层（日志里 `libnb` / `HP` / `library_path=.../lib/arm64`） |
| 界面 | **停在开屏动画超过 45 秒**，没有进入「欢迎使用 DSHgo / 登录 Tailscale」 |

判断：**包本身能装、能起、不崩**；开屏不消失最可能是 arm64→x86_64 转译下
`libgojni`（Go 写的隧道内核）初始化卡住 —— 模拟器也没有真正的 TUN/VPN 能力。
`MainActivity.onCreate` 里 `Tunnel.get(this).ensureEngine()` 是同步调用，卡在那里主线程就不再到
`handler.post(ticker)`，30 秒兜底自然也轮不到。

所以这条**不能**当作 App 的缺陷，需要 arm64 真机（你手上的 Android 14/16）复测：
真机上如果能在几秒内进到登录页，就说明是转译问题；如果同样卡住，那才是新 bug。

顺带确认：`build.bat` 会主动删掉 `x86`/`x86_64` 的 so，所以官方包和本构建都是 arm-only；
x86_64 AVD 要想跑，只能依赖系统自带的 arm 转译（本机这台有，很多 AVD 没有，会报
`INSTALL_FAILED_NO_MATCHING_ABIS`）。

### 对照组：官方包同样卡在开屏

为排除「是本次改动引入」的可能，把官方 `DSHgo-v1.3.apk`（sha256 与官方 SHA256SUMS 一致）
装到同一台模拟器上做了对照：

| 包 | 安装 | 启动 | 25 秒后界面 |
|---|---|---|---|
| 本构建 `DSHRemote.apk` | Success | 无崩溃 | 开屏动画 |
| 官方 `DSHgo-v1.3.apk` | Success | 无崩溃 | 开屏动画 |

两者表现一致 → **不是本次改动导致的回归**，也不是官方包的问题，是这台模拟器
（x86_64 + arm64 转译、无真实 TUN）跑不起隧道内核。真机（arm64）才是有效环境。

## 十、真机验证（Xiaomi 12S / Android 13，当时 WebView 104，后已升级到 158，见第十一节）

2026-12-06 通过无线调试接入用户真机，把整链路跑了一遍：
手机（App 内置 Tailscale）→ 本机桥接 → 真实 dsh 0.2.2-rc.5。

| 项目 | 结果 |
|---|---|
| 官方 v1.3 包 + 本仓库桥接 | 工作台完整加载（默认工作区、输入框、模型选择都在） |
| **本仓库构建的 APK** | 安装成功、启动无崩溃、重新登录 Tailscale 后可加载工作台 |
| 工作区 / 会话列表 | **正常渲染**（#13 的「永远停在正在加载工作区」未复现） |
| `ERR_WS_UPGRADE` | 空闲 60 秒 **0 次**（issue #13 报告为 46 次/30 秒） |
| 断线恢复 | 杀掉桥接 → 10 秒内显示「连接异常 · 自动重连中」；重启桥接 → 20 秒内回到「已连接」，全程 0 次 WS 错误 |

补充几点：

- 这台机器 WebView 是 **104**，比 #5 报告的 150、#6 的 116 都老，所以 #5 的解析卡住问题
  在这台设备上没有复现条件。
- 换包必须 `adb uninstall com.dsh.remote`（签名不同），会清掉 App 内的 Tailscale 登录；
  本次由用户重新登录完成，之后手动把目标服务器指到 `http://100.110.200.47:8124/`。
- 手机重装后 tailnet 里多了一个新节点（`xiaomi-12s-1`），旧的 `xiaomi-12s` 变为 offline；
  这是重装 App 重建设备密钥的正常现象。


## 十一、真机问题：WebView 内核过低导致 UI 静默崩溃

**这是本次排查里最值得记的一条**：不是桥接的 bug，也不是 DSH 的 bug，而是手机端
WebView 内核版本太低，客户端代码用了它没有的 API，异常被 React 的 slot 边界吞掉，
界面就"什么都没有"。

### 症状

在同一台 Xiaomi 12S（Android 13、WebView **104.0.5112.97**）上：

- 「对话」页只能看到用户自己的消息和文件改动卡片，**助手回复的正文完全不显示**
- 切到其它会话同样看不到内容
- 图片预览（对话里的附件卡片、文件树里的图片）显示「**文件资源服务不可用**」
- 但「轨迹」标签页一切正常，工具名、参数、输出都在

### 根因

DSH 的 web 客户端按较新的 Chromium 编写，用到了这些 API：

| API | 最低 Chrome | WebView 104 |
|---|---|---|
| `Array.prototype.toSorted` / `toReversed` / `toSpliced` / `.with()` | 110 | ✗ |
| `Object.groupBy` / `Map.groupBy` | 117 | ✗ |
| `Promise.withResolvers` | 119 | ✗ |

**实际门槛取三者最高的 119，对外按 Chromium ≥ 120 要求即可。** 早先以为 `Iterator` helpers
（122）也用到了，复查网关源码后确认那 11 处都只是 `[Symbol.asyncIterator]()`，不是 ES2025 的
Iterator helpers，所以 120 足够。

缺失时插件的 `apply()` 直接抛 `TypeError`，例如：

```
slot entry crashed in 'conversation.input.model':
TypeError: groups.toSorted is not a function
    at orderModelProviders (.../dsh-api-gateway/client.js)
```

React 的 slot 错误边界只打日志、不冒泡，所以界面只是**少了一块**，没有任何崩溃迹象。
助手正文的渲染和 `dsh-resource://file/` 资源提供者的注册都栽在同一类错误上，
这就是「正文看不到」和「图片预览不可用」的同一个根因。

### 定位手段

桥接新增的页面收集器（`bridge/diag.js`，注入在 DSH 启动之前）把这类错误写进
`$DSH_HOME/logs/phone-page-diag.jsonl`：

- 脚本/资源加载失败、运行时异常、未处理的 Promise 拒绝、`console.error/warn`
- 每页最多 400 条，文件 512 KiB 滚动一次
- 另带一个预览探针，记录 `data-textpreview-url`，用于确认资源地址本身是否合法

实测抓到的那条 `toSorted` 异常就是从这份日志里来的。升级内核后再看：

```
[page] scripts=16 boot=True Chrome/160.0.8195.6
[preview] state=text
          url=dsh-resource://file/session/session-2485d5fd-.../即梦测试/宋志远_四视图_v1.png
```

地址是规范的（中文路径已正确百分号编码），所以和文件名无关。

### 两条修复路径

**一、升级 WebView 内核（治本，已在本机完成）**

最终落地的配置是**稳定版 158.0.8127.92**，不是 beta：

```bat
:: 1) 装官方稳定版（arm64-v8a，Google 签名，可直接覆盖 104）
adb install -r webview-158.0.8127.92.apk
:: 2) 切换提供者
adb shell cmd webviewupdate set-webview-implementation com.google.android.webview
:: 3) 清掉多余的 beta / dev 包
adb shell pm uninstall com.google.android.webview.beta
adb shell pm uninstall com.google.android.webview.dev
```

踩到的坑：

- MIUI 会拦下 `adb install`，报 `INSTALL_FAILED_USER_RESTRICTED`。**锁屏时必定失败**，
  先 `adb shell input keyevent KEYCODE_WAKEUP` 并 `svc power stayon true` 再装即可；
  本机 `settings get secure adb_install_need_confirm` 已经是 0，不用改。
- APK 必须带 **arm64-v8a** 的原生库（`aapt2 dump badging` 里 `native-code: 'arm64-v8a'`），
  否则装上去也起不来。
- 中途曾临时切到机器上预装的 beta 160 验证可行性，确认有效后再换的稳定版；
  beta/dev 已卸载，现在系统里只剩一个 WebView 包。

升级后（`dumpsys webviewupdate`）：

```
Current WebView package (name, version): (com.google.android.webview, 158.0.8127.92)
Valid package com.google.android.webview (158.0.8127.92, targetSdkVersion 36) is installed/enabled for all users
```

正文、图片预览、跨会话渲染、模型选择器全部正常。顺带确认：之前崩掉的
`conversation.input.model` slot 恢复后，输入框上方能正常显示「DeepSeek V4.1 Flash Max」。

一般用户更该走应用商店更新「Android System WebView」/Chrome；国产机型通常随
系统更新或应用商店推送。**DSHgo 实际要求 Chromium ≥ 120。**

**二、桥接侧 polyfill（缓解，已内置）**

`bridge/polyfill.js` 在 DSH 启动前注入，按特性检测补齐上表里的 API；现代浏览器上
全部跳过，不影响别人。实测在 WebView 104 上**恢复了助手正文的渲染**，但图片预览
仍然不可用——说明还有别的缺口没被覆盖。所以 polyfill 只能算兼容层，不能替代升级内核。

另外 `bridge/diag.js` 会在 UA 里的 Chromium 低于 120 时，在页面顶部插一条可关闭的提示，
写明检测到的版本和该怎么做，并把版本记进诊断日志——避免下一个用户只看到"App 坏了"。

### 给上游的建议

README 里应明确写出「**WebView ≥ 120**」的要求，并在客户端启动时检测 UA 里的
Chromium 版本，低于阈值直接给一条可读的提示，而不是让界面静默缺块。


