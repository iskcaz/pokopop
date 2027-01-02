# PokoPop

把 AI 会话装进掌心，轻声说一句，电脑替你送到正确窗口。

[English](README_en.md) · [在线试玩（免安装）](https://iskcaz.github.io/pokopop/) · [版本记录](CHANGELOG.md) · [安全说明](SECURITY.md) · [素材许可](apps/mobile-web/public/theme/LICENSE-ASSETS.md)

<p align="center">
  <img src="docs/media/demo-slingshot.gif" width="300" alt="日间 AI 娘合租客厅：输入核对后拉皮筋折纸飞机弹射派活">
  <img src="docs/media/demo-props.gif" width="300" alt="夜间 AI 娘合租客厅：打开道具盒选择糖果、小红花与鸡蛋全屏狂弹互动">
</p>
<p align="center">
  <sub>左：日间客厅 · 输入核对 → 拉弹弓折纸飞机派活　｜　右：夜间客厅 · 道具盒 → 糖果 / 小红花 / 鸡蛋全屏狂弹</sub>
</p>

<details>
<summary>查看日夜客厅高清静态原图</summary>
<p align="center">
  <img src="docs/media/day.png" width="320" alt="日间 AI 娘合租客厅，包含角色、工位和弹射道具">
  <img src="docs/media/night.png" width="320" alt="夜间 AI 娘合租客厅，包含角色、工位和弹射道具">
</p>
</details>

**先玩一下：** 用手机或电脑浏览器打开 <https://iskcaz.github.io/pokopop/>，直接进入客厅，拉弹弓、扔道具、切换日夜和极简模式，无需安装。

## 为什么做 PokoPop

平时在 Mac 上经常同时开着好几个 AI，Claude Code、Codex、Gemini、ChatGPT、豆包、Cursor……各自跑着各自的活。想补一句需求、催一下进度，每次都得来回切窗口、找输入框，再敲一长串字。前阵子看到市面上冒出各种给 Vibe Coding 做的专用语音小硬件、改装遥控器和掌上键盘，我突然反应过来：手边本来就躺着一台自带麦克风、触控屏、震动马达，还装好了我最顺手语音输入法的设备——**手机**，干嘛还要多买一个硬件？

不过我并不想把电脑屏幕硬塞进手机里，也不想在手机小屏上看长篇回复和代码 Diff。看代码还是电脑大屏最爽。手机只要老老实实当一块**随手拿起的无线语音输入板**就够了：拇指点一下想找的 AI 和会话，贴近手机轻声说完，扫一眼核对改掉听错的词，点一下或拉一下皮筋发出去，电脑自动切到对应窗口把话送进去，抬头接着看大屏。

一开始做完纯卡片列表，我用两天就觉得它像监控面板，冷冰冰的。既然每天都要和这些 AI 朝夕相处，不如干脆把它们请进同一间合租客厅里：正在干活的伏案敲电脑，闲着的去沙发喝茶，卡住的举牌等你一键点允许。派活时把话折成纸飞机弹过去，谁摸鱼了还能弹个糖果、冰美式、小红花或者鸡蛋逗一逗。需要安静专注时，设置里一键就能切回极简卡片。

底线也很简单：不做账号，不做订阅，不绑死任何一家输入法。电脑上你本来登着哪些 AI，就直接用哪些；手机上系统听写、第三方语音输入法或本地离线模型，随你挑。同 Wi-Fi 下核对 6 位数字就能零服务器直连，出门也可以接自己搭的端到端加密中继。

**v0.2.0** 的桌面端已支持 **Windows（提供双击安装向导与免安装便携包）与 macOS**，手机端支持 **Android（提供直接可装 APK）、iOS（Xcode 自编译）与网页端**，界面以中文为主。公开版打开即进入完整的 **AI 娘合租客厅互动模式**，包含 3 套日夜客厅、角色立绘和全套弹射道具；设置里可以一键切换到极简卡片模式。无需注册 PokoPop 账号，也不依赖官方服务器。

## 直接下载安装包（推荐：Windows + Android 零配置上手）

前往 [GitHub Releases](https://github.com/iskcaz/pokopop/releases/latest) 直接下载：

- **Windows 电脑**：下载 `PokoPop-Setup-x64.exe` 双击安装（或下载 `PokoPop-win-x64-portable.zip` 解压直接运行 `PokoPop.exe`），无需安装 Node.js 或任何开发工具。软件运行后驻留在右下角系统托盘，打开主面板即可看到连接状态与局域网配对二维码。
- **Android 手机**：下载 `PokoPop-android.apk` 直接安装（不依赖 Google Play 服务，支持 Android 8.0 及以上）。
- **两步连上（同一 Wi-Fi，零服务器）**：
  1. 确保电脑和手机连在同一个 Wi-Fi，在手机 App 里点「附近电脑」选中电脑（若路由器屏蔽了局域网发现，直接点「扫一扫」扫电脑主面板上的无密钥局域网二维码）。
  2. 核对两端显示的 **6 位数字** 完全一致后，在电脑确认框点「允许」即配对成功。后续出门跨网可在电脑面板设置里可选填入自建加密中继。

## 架构

```text
Phone (Android APK / iOS Capacitor / Web)
  ├─ Same Wi-Fi Direct (6-digit SAS) ─▶ Desktop Host (Windows Tray App / Mac Daemon + Helper) ─▶ AI Agents
  └─ Self-hosted E2EE Relay (ciphertext only) ─▶ Desktop Host ─▶ AI Agents
```

第一条路径只在局域网内传输。中继路径转发加密后的消息和音频帧，但中继仍可见连接元数据。

## 为什么选 PokoPop

| 能力 | PokoPop | 单家官方手机端 | Tailscale + SSH / 远程桌面 |
| --- | --- | --- | --- |
| 多 Agent 聚合 | 一个手机界面管理受支持的多个 Agent 会话 | 通常只覆盖一家服务商 | 依赖额外工具和窗口，通常不会聚合 |
| 手机侧会话定位、语音与审批 | 内置，发送前保留核对步骤 | 由服务商自行决定 | 通常还要操作终端或桌面界面 |
| 是否需要账号或 VPN | 不需要 PokoPop 账号，可直连 Wi-Fi 或自托管中继 | 通常需要服务商账号 | 通常需要 Tailscale 或其他 VPN |
| 隐私与中继可见性 | 直连模式留在本地；自托管中继转发密文并可见元数据 | 取决于服务商 | VPN/远程主机可见网络和登录元数据 |


## 获取源码

请使用 **Node.js 24**（Capacitor CLI 9.2.1 的要求）和 **pnpm 12.15.0**。如未安装 pnpm，运行 `npm install --global pnpm@12.15.0`。首次安装依赖和解析 Swift 包需要联网。

```sh
git clone https://github.com/iskcaz/pokopop.git
cd pokopop
pnpm install --frozen-lockfile
```

### 1. 本机浏览器离线试玩 · Offline Demo

```sh
pnpm demo
```

浏览器会直接打开「离线演示」的 AI 娘客厅。若未自动打开，访问 Vite 打印的本机地址。点一位角色（或切到极简模式点一张卡片），选「键盘打字」，输入短句，试试发送箭头或直接拉弹弓弹射。会话和投递均为模拟，试玩无需手机、配对、麦克风或模型。按 Ctrl+C 停止。普通网页的配对页也有「先离线试用」入口。

也可以直接打开 [GitHub Pages 在线试玩](https://iskcaz.github.io/pokopop/)，在手机或电脑浏览器零安装体验。它由仓库内的 `pages.yml` 工作流自动部署 `dist-demo` 公共构建产物。在线演示是静态模拟页面，不会连接 Mac、中继或麦克风。

### 2. Mac + Xcode 自编译 iPhone 客户端 · 同 Wi-Fi 零服务器直连

准备好安装了 Xcode 和命令行工具的 Mac、iOS 16 或以上的 iPhone，并在 Xcode 登录 Apple ID。免费 Personal Team 可给自己的设备签开发版，可能需要定期重新签名。本版仅分发源码。

```sh
pnpm build
pnpm --filter @vpad/ios run sync
cp -n apps/ios/ios/App/LocalSigning.xcconfig.example apps/ios/ios/App/LocalSigning.xcconfig
open apps/ios/ios/App/App.xcodeproj
```

1. 编辑 Xcode 工程旁已被 Git 忽略的 `LocalSigning.xcconfig`，把示例值换成唯一的 Bundle ID 和你的 Team ID。后续升级保持两者不变，以便继续访问钥匙串。公开默认值为 `com.example.pokopop`。选择 **App** 方案和你的 iPhone，按提示开启开发者模式后运行。网页改动后重新执行同步命令。
2. 在 Mac 打开测试会话。在仓库根目录运行 `pnpm run start:mac --lan-only`。按提示到「系统设置 → 隐私与安全性 → 辅助功能」授权对应辅助程序，在另一个终端运行 `pnpm run doctor:mac` 自检。
3. 在手机允许「本地网络」，从「附近电脑」选中 Mac。确认是本人操作且两端六位核对码完全相同，再在 Mac 点「允许」。搜不到电脑时检查 Wi-Fi 客户端隔离和本地网络权限。
4. 选中会话，输入无敏感信息的短句，选「只填不发」后点发送箭头。核对目标输入框已填入文字且未提交。「送出即发」会直接提交。按 Ctrl+C 停止 Mac 进程。

### 3. 跨网使用 · Docker 自托管加密中继 + HTTPS 网页

准备一台有域名解析的服务器、Docker Compose 和运行在宿主机上的反向代理（例如 Caddy）。开放 TCP 80 和 443 端口。中继只映射到本机回环地址。手机还需要从可信的 HTTPS 站点加载网页。

```sh
# 在服务器的干净克隆根目录完成锁文件安装后执行
pnpm --filter @vpad/mobile-web... build
docker compose -f deploy/relay/docker-compose.yml up -d --build
curl -fsS http://127.0.0.1:8787/healthz
```

只将 `apps/mobile-web/dist/` **里面的文件**部署到 Caddy 可读的专用目录，例如 `/srv/pokopop`。将 [Caddy 配置示例](deploy/relay/Caddyfile.example) 中的域名换成自己的，重载 Caddy，检查 `https://pad.example.com/vpad/`。示例把静态目录挂到 `/vpad/`，把 `/vpad-ws` 的 WebSocket 连接转给中继。保留网页地址末尾的斜杠。不要对外提供仓库根目录。

回到 **Mac**，按上文编译并授权辅助程序，先停止旧进程，再将下面两处域名换成自己的。

```sh
pnpm build
VPAD_PAGE_BASE=https://pad.example.com/vpad/ \
VPAD_RELAY_URL=wss://pad.example.com/vpad-ws \
pnpm start:mac
```

用手机相机扫 Mac 上的私人二维码打开网页。也可以按终端提示的路径打开二维码图片。持有链接的人就拥有房间密钥。URL 片段不会随 HTTP 请求发送，但网页能读取它，请只使用可信的服务器和前端构建。中继可见连接元数据，消息与音频帧经过端到端加密。网页使用浏览器本地存储保存配对，不获得原生主控权限。

## 日常操作、语音与隐私

- 在「设置 → 外观」切换白天和夜晚，在「界面风格」一键切换 AI 娘客厅和极简卡片。公开主题默认包含 3 套日夜客厅、角色立绘、动作帧以及 `goods.webp` / `surprise.webp` 全套道具。缺图时会安全回退极简卡片。要使用自有且获授权的素材，可将 `POKOPOP_THEME_DIR` 指向包含 [vite.config.ts](apps/mobile-web/vite.config.ts) 所列文件名的目录后重新构建。商业分发时请替换仓库自带的非商业素材。
- 可直接使用键盘。系统听写与第三方输入法按各自的数据政策处理语音。iOS 端可在「设置 → 发射与道具 → 语音引擎 → 手机离线」下载可选模型。要使用 Mac 离线转写，先阅读[模型条款和指纹](THIRD_PARTY_NOTICES.md)，准备 Python 3 或 uv，运行 `pnpm setup:mac-asr` 并重启 Mac 进程。选「电脑算力」后，音频会发往已配对的 Mac。
- 配对设备能看到任务标题、活动摘要和审批提示。原生局域网配对授予管理权限，配对信息存入钥匙串。运行 `pnpm run doctor:mac --devices` 列出设备。撤销时先停止 Mac 进程，运行 `pnpm run doctor:mac --revoke <deviceId>` 后重启。若二维码泄露，请带 `--rotate` 重启并重新配对。妥善保管 `~/.config/vpad`。为兼容已有设备，保留原配置名和协议标识。

## 彻底卸载与清理

先按 Ctrl+C 停止 Mac 进程。在「系统设置 → 隐私与安全性 → 辅助功能」关闭 PokoPop 辅助程序的权限。撤销不再使用的设备后，可删除本机配对与配置目录 `~/.config/vpad`。使用网页端时，清除 PokoPop 站点的浏览器数据和本地存储。最后删除代码目录和已下载的 iOS App。

## 致谢与素材许可

PokoPop 源码采用 [MIT 许可证](LICENSE)，Copyright (c) 2026 ethanxu。`apps/mobile-web/public/theme/` 内随仓库发布的美术素材另行采用 [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/) 授权，仅限非商业使用，二次创作须署名并以相同协议共享。完整中英声明见[素材许可文件](apps/mobile-web/public/theme/LICENSE-ASSETS.md)。

角色人设参考 [ApprenTice-Von/AI-Fanworks](https://github.com/ApprenTice-Von/AI-Fanworks) 社区仓库中的 `ApprenTice/AI-Girls-and-Chibis`、[ZipZipPipe《大 AI 与小 AI 们》](https://www.bilibili.com/video/BV1tE9XBbErS/) 及其[个人空间](https://space.bilibili.com/4168597)，均遵循 CC BY-NC-SA 4.0。DeepSeek 鲸鱼娘原作设定来自上善无形（ZipZipPipe 二次设计）。本项目基于上述社区二创设定重新生成 Q 版精灵图、动作帧、3 套日夜客厅背景与道具图集，并沿用 CC BY-NC-SA 4.0。

本项目是非官方社区二创，与 Google、OpenAI、Anthropic、DeepSeek、字节跳动、腾讯、xAI、月之暗面、阿里、智谱、Cursor 等公司及其产品、商标均无任何官方关联。第三方软件、模型权重、名称与商标各自适用原有条款。详见[第三方声明](THIRD_PARTY_NOTICES.md)与[贡献和构建检查指南](CONTRIBUTING.md)。
