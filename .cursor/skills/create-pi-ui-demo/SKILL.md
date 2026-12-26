---
name: create-pi-ui-demo
description: "Produce 1080p60 or native 4K60 UI motion product demo videos for pi-ext terminal plugins (codex-ui, claude-code-ui, inline-skills, fast-mode, or new Pi themes). Use when creating, updating, or re-rendering a release video, feature trailer, or animated product showcase."
---

# Create Pi UI Demo

为 `pi-ext` 中的终端插件与组合套件（`codex-ui`、`claude-code-ui`、`inline-skills`、`fast-mode` 或新增 Pi 插件/主题）制作 1080p60 或原生 4K60 无旁白 UI Motion 产品演示视频。所有单次创作的中间文件与成品输出到 `.scratch/<demo-name>/`（已被 `.gitignore` 忽略），不向跟踪目录写入临时产物。

完整参考案例见 [examples/claude-code-ui/demo.html](examples/claude-code-ui/demo.html) 与 [examples/claude-code-ui/events.json](examples/claude-code-ui/events.json)，用于把握分镜节奏、2D 虚拟运镜、双语动态字幕、按键胶囊与音效卡点写法；新演示按本次叙事自由组织视觉布局。

## Workflow

按顺序执行以下六个步骤，每步满足完成标准后再进入下一步。

### 1. Align Scope

仅在用户尚未明确时确认以下四项边界：

- **时长与节奏**：紧凑交互秀（30–45s）或完整套件介绍（60–90s）。
- **展示范围**：单个插件/主题、多插件组合套件，或特定版本的新特性清单。
- **分辨率与帧率**：2x 超采 `1080p60` 或原生 4K60（`3840×2160 @ 60fps`）。
- **字幕与音频**：字幕语言（中英双语 / 英文 / 中文），以及配乐方式（默认 6 段式 `pulse` 科技脉冲、`epiano` 电钢、用户本地音频或静音）。

完成标准：时长、展示特性清单、分辨率、字幕语言与音频方案全部明确。

### 2. Inspect Source and Pi Host Fidelity

写界面前必须按 [Pi Host Fidelity Guide](references/pi-host-fidelity.md) 从目标插件、伴生功能插件（如 `fast-mode`、`inline-skills`）与 Pi 宿主源码中核对真实视觉与交互细节（颜色变量、欢迎区与窄屏阈值、输入框与底栏状态切换、Nerd Font 图标、Working 动画与速率生命周期、Markdown 变换、工具与 Diff、`/inspect` 弹窗及宿主固定容器边距）。

仅在源码无法确认某项宿主行为时，才用隔离 PTY 跑一次真实 Pi 取证；取证脚本须遵守 [PTY Capture Sync Rule](references/pi-host-fidelity.md#pty-capture-sync-rule)。

完成标准：所有待演示界面的色值、图标码点、文案格式、布局阈值与宿主行为均已从源码核实。

### 3. Build Deterministic 60fps Stage

在 `.scratch/<demo-name>/demo.html` 编写确定性动效舞台，统一暴露纯函数 `window.renderAt(t)`（`t` 为秒）：

- **动效路线**：主画面使用 HTML/CSS/JS 高保真重建的确定性舞台，而非拿 PTY 录屏帧当视频源，以保证真 60fps 连续缩放、丝滑滚屏、零过程噪点与帧级音画同步。
- **真 60fps 流畅度**：
  - **连续窗口拖拽**：窗口宽度使用浮点亚像素值，欢迎卡片、输入框横线与底栏用连续 CSS 边框与 flex 布局随宽度实时伸缩（不用整数列 `Math.round(cols)` 拼字符边框，避免把 60fps 退化成十几帧的阶梯跳变）；窄屏双栏→单栏在文本碰到右边界前先平滑淡出再居中，拖拽光标与窗口右边缘保持像素锁死。
  - **交互微动效与自然打字**：菜单开关、高亮行移动、补全弹窗、卡片展开/折叠、模式变色等用户操作均补齐 `120–180ms` 连续过渡，避免 0ms 单帧硬切；打字使用自然连击节拍并配柔和呼吸光标与按键按压微弹。
  - **事件锁定滚屏与静态阅读**：每次新块出现时在 `0.35–0.5s` 内用 `easeOutExpo` 一步滚到位，阅读停留期保持绝对静止锁定（避免慢速亚像素爬行），且终端阅读区不加持续 `floatY` 上下漂浮。
- **锐度、单层底色与暗部纯净度**：
  - **纯 2D 运镜与矢量像素图**：终端与文字主层仅做纯 2D `translate3d` + `scale`（避免 3D `rotateX/rotateY` 导致等宽字发虚），`dim` 文字不透明度不低于 `0.75`；块状像素图标使用单路径 `fill-rule="evenodd"` + `shape-rendering="crispEdges"` `<svg>` 绘制，避免相邻 `█` 字符产生亚像素黑缝。
  - **单层整块底色与 CSS 边框**：凡有多行同底色的区块（`/inspect` 弹窗、3 行用户消息块、补全列表、连续增行 Diff），必须由外层单容器统一铺底色，不逐行 `<div class="t-line">` 单独涂背景（小数倍率缩放下相邻行边界会透出周期性横纹）；圆角弹窗与卡片使用真实 CSS `border` + flex 分栏，不用手算字符宽补空格拼右侧 `│`（避免数错宽度把右侧竖线顶飞产生重影）。
  - **纯净暗部基底**：深色舞台使用纯净低噪基底（如 `#0f0e14`）配克制的局部光晕与紧致窗口阴影；避免在暗背景上铺极低透明度装饰网格（如 `0.02` 白色网格）或叠加多层超大半径暗色渐变（在 8-bit `yuv420p` 下容易压碎成网格脏斑与波浪色带）。
- **排版与特写导航防重叠**：
  - 等宽终端区使用已安装的 Nerd Font（如 `JetBrainsMono Nerd Font Mono`），关闭连字（`font-variant-ligatures: none`）；`white-space: pre` 仅作用在终端行节点上。
  - 章节导航优先与放大特写区物理隔离（推荐最左缘垂直刻度脊柱 `#nav-rail`，或随 `camScale` 动态收拢为单胶囊 / 底部章节槽），确保高倍率特写（`1.24×–1.30×`）下导航与字幕均不压住终端画面；中文字幕严格控制每行字数，避免单字寡行；按键胶囊落在留白处。
  - 对多种导航或动效方案拿不准时，先用 `render_demo.py --start <t> --duration 10 --scale-720p` 在几秒内出 720p60 短样片对比确认，再进入全片渲染。

完成标准：`.scratch/<demo-name>/demo.html` 就绪，可独立在浏览器中通过 `window.renderAt(t)` 渲染任意时刻画面。

### 4. Visual QA via 2x Preview and Decoded Spot-Check

全量渲染前必须先跑预览，快速暴露布局、过渡与锐度问题：

```bash
conda run -n codex-py312 python .cursor/skills/create-pi-ui-demo/scripts/render_demo.py \
  --html .scratch/<demo-name>/demo.html \
  --preview \
  --native-4k \
  --stamps 1.2,5.5,12.5,22.2,34.0,46.5,57.2,59.6,64.5,69.0,70.8,76.0 \
  --crop-stamps 12.5,46.5,59.6,69.0 \
  --out .scratch/<demo-name>
```

（制作 1080p 时省略 `--native-4k`。）使用图像查看能力亲自检查 `preview_sheet.png` 与所有 1:1 锐度裁切图，逐项确认：

- **静态帧与过渡中帧双覆盖**：除各幕稳态外，必须抽检跨阈值过渡帧（窗口缩窄 78 列跨栏中帧、菜单高亮滑移中帧、`/inspect` `[Script]` 等面板），确认无半字截断、无横纹、无右侧边框错位、无顶栏/字幕与特写画面重叠、无中文单字换行；
- **1:1 锐度与图标纯平**：代码、Diff、Nerd Font 图标与斜体边缘锐利无雾感，矢量像素图标内部无黑缝；
- **暗部 H.264 抽检（改动背景或编码参数时）**：先用 `--start <dark_t> --duration 1` 压出 1 秒真实 H.264 样片并解码检查暗部渐变，确认无波浪色带后再跑全片。

若发现问题，修完 `demo.html` 后重跑预览直至全部通过。

完成标准：接触表、过渡帧与 1:1 裁切全部目视通过。

### 5. Synthesize Synced Audio (Optional)

若范围确认阶段选择静音出片或由用户提供本地音轨，跳过合成步骤（用户本地音轨直接裁剪淡入淡出并与 SFX 混音）。

在 `.scratch/<demo-name>/events.json` 中记录与 `demo.html` 时间轴对齐的 SFX 事件（参考 [examples/claude-code-ui/events.json](examples/claude-code-ui/events.json) 或运行 `synth_bgm.py --help`），生成 48kHz 立体声 `audio.wav`。超过 45 秒的视频优先使用默认 `--style pulse`（6 段章节推进编曲，避免 4 小节短循环听腻）：

```bash
conda run -n codex-py312 python .cursor/skills/create-pi-ui-demo/scripts/synth_bgm.py \
  --style pulse \
  --duration 78.0 \
  --outro-at 74.1 \
  --events .scratch/<demo-name>/events.json \
  --out .scratch/<demo-name>/audio.wav
```

后续若仅替换 BGM，无需重渲视频，直接 `ffmpeg -i <video.mp4> -i <new_audio.wav> -map 0:v:0 -map 1:a:0 -c:v copy -c:a aac -b:a 192k -ar 48000 -shortest -movflags +faststart <new_name.mp4>` 无损重封装，并使用新文件名避免播放器缓存旧音轨。

完成标准（选择合成音频时）：`.scratch/<demo-name>/audio.wav` 生成完成，时长与视频一致。

### 6. Render Final Video and Inspect

调用内置渲染器出片（`render_demo.py` 内建显式 CDP `Emulation.setDeviceMetricsOverride` 2× DPR 覆盖、首帧 PNG IHDR 像素尺寸断言、`10-bit deband + sws_dither=ed` 误差扩散抖动、x264 暗部增强 `aq-mode=3` 及 `-c:v copy` 无损合流，自动清理分片临时目录）。原生 4K60 加 `--native-4k`，1080p60 省略 `--native-4k`，静音省略 `--audio`：

```bash
conda run --no-capture-output -n codex-py312 python .cursor/skills/create-pi-ui-demo/scripts/render_demo.py \
  --html .scratch/<demo-name>/demo.html \
  --audio .scratch/<demo-name>/audio.wav \
  --out .scratch/<demo-name>/<demo-name>.mp4 \
  --duration 78.0 \
  --fps 60 \
  --native-4k \
  --workers 8
```

完成后必须执行最终验收：

- **流元数据**：用 `ffprobe` 核对视频流实际 `width × height`（原生 4K 为 `3840×2160`，1080p 为 `1920×1080`）、`r_frame_rate` 与 `avg_frame_rate` 为 `60/1`、`bt709`、总帧数与时长匹配；含音轨时同步核对 `aac`、`48000Hz`、`2 channels`，并用 `ffmpeg -i <mp4> -af volumedetect -f null -` 确认音轨响度正常且无削波；
- **编码后解码目视**：直接从最终 MP4 解码关键场景帧（含暗部特写、Diff 与弹窗）并校验解码尺寸与画面，确认编码未引入横纹、色带或压糊；
- **仓库洁净度**：核对 `git status` 确认未向仓库跟踪目录写入临时产物。

完成标准：成片解码画面、流元数据、音量与仓库洁净度全部验收通过，内联展示成品并附路径链接。

## Runtime Prerequisites

- Python 环境：`codex-py312`（需具备 `playwright`、`PIL`、`numpy`、`scipy`）。
- 浏览器：本机 Chrome（默认 `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`，可用 `--chrome` 覆盖）。
- 音视频工具：`ffmpeg`、`ffprobe`（支持 `deband` 滤镜与 `libx264`）。
- 终端字体：系统已安装支持 Powerline、Box Drawing 与 Material Design 图标的等宽 Nerd Font（如 `JetBrainsMono Nerd Font Mono`）。
