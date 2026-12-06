# 智绘姬 (st-chatu8) · ComfyUI 移动端与 LoraManager 增强版

- **原作者：** 从前跟你一样
- **上游仓库：** [damoshen123/st-chatu8](https://github.com/damoshen123/st-chatu8)（当前同步基线：`v3.2.4` / `0177e15`）
- **本 Fork 仓库：** [hfengengfyccb-collab/st-chatu8](https://github.com/hfengengfyccb-collab/st-chatu8)
- **当前版本：** `3.2.4-cfauth2`（版本号跟随上游大版本更新；Fork 独立功能/修复提交不额外改版本号）

这是一个为 [SillyTavern](https://github.com/SillyTavern/SillyTavern) 设计的第三方文生图/图生视频扩展。本仓库基于上游 `st-chatu8`（智绘姬）维护，在完整保留原版多后端生成、智绘姬 AI 助手、角色管理、世界书与触发器等全部能力的基础上，重点围绕 **远程 ComfyUI 鉴权**、**ComfyUI-Lora-Manager 深度集成**、**手机端 SD-WebUI 风格工作流调参** 以及 **上游/Fork 双源安全更新检测** 进行了系统增强。

---

## 🔄 上游原版 vs 本 Fork 核心差异对比

| 功能维度 | 上游原版 (`damoshen123/st-chatu8`) | 本 Fork 增强版 (`hfengengfyccb-collab/st-chatu8`) |
| --- | --- | --- |
| **ComfyUI 端点认证** | 无独立认证头注入配置，公网反代加鉴权后 API、预览图等请求会受阻 | 新增 `comfyui_auth`（支持 `用户名:密码` 自动 Basic、`Bearer`/原始 Token、或完整头值），全局 `chatu8FetchWithComfyAuth` 自动为所有发往 ComfyUI 的 API 与媒体请求注入 `Authorization` 头 |
| **ComfyUI LoRA 管理** | 仅支持固定正面提示词拼接 `<lora:...>` 或 WeiLin 节点语法，无 LoraManager 节点识别 | 原生支持 `Lora Loader (LoraManager)`、`Lora Stacker (LoraManager)`、`LoRA Text Loader (LoraManager)`：独立面板可启停、调 Model/CLIP 权重、排序、删除，**保留旧版 WeiLin 自动兼容回退** |
| **动态 LoRA 自动路由** | 通过提示词文本替换/WeiLin 标签传递，不会同步写入 LoraManager 结构体 | 生图时自动解析正面提示词中的 `<lora:...>`，清理解析后的 CLIP 文本，并将激活 LoRA 安全合并写入目标 LoraManager 节点的 `inputs.loras.__value__` 与 `inputs.text` |
| **手机端 LoRA 库与缓存** | 依赖电脑端网页操作或简单下拉框，无 `/api/lm/*` 移动端浏览与持久化缓存 | 弹窗直连 `/api/lm/*` 接口（携带认证头），支持搜索/底模/文件夹/收藏/NSFW 模糊与一键投送工作流；**自动将触发词写入固定正面提示词（可关闭）**；支持 `.mp4`/视频预览播放；**IndexedDB 持久预览缓存（LRU 上限 1000 条 / 300MB，支持手动清理）**；**记住上次浏览目录、底模、排序、已加载页数与滚动位置** |
| **工作流可视化调参** | 仅提供节点连线图 (`节点图`)，手机端拖拽连线、改滑块较繁琐 | 新增 **SD-WebUI 风格「参数可视化」** (`workflow-webui.js`)：自动归类工作流为 6 大可折叠卡片，适配手机全屏滑动与触控滑块；`-1` 种子提交时自动随机化；支持 `%steps%` 等占位符联动或转为固定值；与 LoRA 库弹窗实时同步，可随时切回原版节点图 |
| **插件更新检测机制** | 单一监控上游版本号并从上游拉取，直接更新会覆盖 Fork 魔改 | **双源更新检测**：同时监控上游 `manifest.json` 版本号与本 Fork `main` 最新提交；若上游已发新版但 Fork 尚未同步，弹窗提醒等待并**拦截更新**防覆盖；若上游未改版本号而 Fork 有新提交，自动提示并直接从本 Fork 仓库拉取更新 |
| **代码架构维护性** | 所有新增逻辑集中在单文件或原版结构中 | 保持对 `index.js` 最小化 hook，新功能独立拆分为 [lora-manager.js](lora-manager.js)、[workflow-webui.js](workflow-webui.js) 及独立 CSS，降低同步上游冲突 |

---

## 🛠️ Fork 增强功能使用指南

### 1. ComfyUI 远程反代认证 (`API 认证`)
在 **ComfyUI 设置 -> ComfyUI 设置 -> API 认证** 中填写凭证（留空表示无需认证）：
- `用户名:密码` —— 自动编码为 `Basic` 认证头；
- `token` 字符串 —— 自动补全为 `Bearer <token>`；
- `Basic ...` 或 `Bearer ...` 完整格式 —— 原样透传。

所有发往 `comfyuiUrl` 的接口请求（`object_info`、`/prompt`、`/api/lm/*`、LoRA 预览图/视频拉取等）都会自动附带 `Authorization` 请求头，方便配合 Cloudflare Tunnel / Nginx 反代在手机上安全访问本地电脑 ComfyUI。

### 2. Lora Loader (LoraManager) 节点管理与手机端 LoRA 库
1. 在你的 ComfyUI 工作流中使用 `Lora Loader (LoraManager)`（或 `Lora Stacker (LoraManager)` / `LoRA Text Loader (LoraManager)`），不需要改动酒馆内置默认工作流。
2. 在 **ComfyUI -> LoRA 节点管理 (LoraManager)** 独立面板中会自动识别当前工作流节点：
   - 可直接在列表内切换开关、拖动模型权重与独立 CLIP 权重、调整顺序或移除；
   - 点击 **打开 LoRA 管理器** 可呼出手机端适配的浏览弹窗，支持按文件夹（如 `MOSS`、`Anima` 等）和底模筛选、关键字搜索、预览 `.jpeg`/`.webp`/`.mp4` 视频效果并一键投送到工作流；
   - 勾选 **自动将触发词写入固定正面提示词**（默认开启，可取消勾选）后，投送 LoRA 时会自动去重追加该 LoRA 的 Civitai `trainedWords`；
   - 退出酒馆后再次打开，仍会自动回到上次浏览的目录、底模、排序及滚动位置，已加载的预览图与短视频会优先从浏览器 IndexedDB 缓存读取。
3. 当所选工作流不包含 LoraManager 节点时，自动保留原有 **旧版 WeiLin 兼容** 逻辑。

### 3. SD-WebUI 风格「参数可视化」
在 **ComfyUI -> 工作流 -> 工作流 (JSON)** 下方点击高亮按钮 **参数可视化**（旁边保留 **节点图** 与 **简易修改**）：
- **自动分层折叠：** 自动将工作流节点归类为 **采样参数**（含 `KSampler` 与 `ModelSamplingAuraFlow` `Shift` / `FluxGuidance` 等）、**尺寸与画幅**（附常用比例快捷按钮与宽高互换）、**LoRA**（直连 `LoRA 库`、支持搜索快速添加与 `全开/全关`）、**模型与编码器**、**提示词节点**、**其他节点与高级参数**，纯连线无参节点（如 `VAEDecode`）自动过滤。
- **实用滑块与占位符：** 屏蔽原生 `steps.max=10000` 等过大上限，提供适合手机触控拖动的步进范围；若字段使用了 `%steps%` 等全局占位符，会显示联动徽章并允许一键转为工作流固定值。
- **支持 `-1` 随机种子：** 在参数面板将种子设为 `-1`（或点击 `🎲`），保存后每次生图提交 ComfyUI 前会自动将其替换为有效随机种子。

### 4. 上游 + Fork 双源安全更新策略
- **上游发布新版本号，且 Fork 尚未合并同步：** 插件会提示“上游已更新但 Fork 尚未同步”，此时执行更新会被拦截保护，避免误将个人 Fork 回退/覆盖为未魔改版本。
- **上游未发新版本号，但 Fork 仓库推送了新功能或修复提交：** 即使 Fork 未修改 `manifest.json` 版本号，插件也会通过提交对比检测到更新，并直接从个人 Fork 仓库拉取最新提交。

---

## ✨ 继承自上游的核心能力（截至 v3.2.4）

- **多后端图像与视频生成**：
  - **Stable Diffusion**（A1111 / Forge，含高清修复、面部修复、ADetailer）；
  - **NovelAI**（支持 NovelAI v5 省流模式与噪点参数、Vibe Transfer 与分组管理、精准角色参考与服装参考、云端排队）；
  - **ComfyUI**（自定义 API 工作流与局部重绘工作流、多线程并发、ComfyUI 视频生成）；
  - **RunningHub**（图片/视频工作流、消费级与积分调用支持）、**Banana / Grok / OpenAI** 渠道、**视频资产** 管理与生成。
- **提示词与角色一致性生态**：
  - 支持固定正/负面提示词预设及封面管理、提示词替换与正则规则、**提示词触发器**、`5w+` 中英文词库检索；
  - **角色管理** 与外貌/服装一致化生成、世界书绑定角色卡与聊天记录、MVU 变量（`{@getvar::...@}`）调用、配置档案导入导出。
- **聊天交互与辅助体验**：
  - 在聊天中使用自定义标记（如 `[...]`）触发绘图，支持流式预生成、双端图片缓存（浏览器与酒馆服务器）、缩略图、双指缩放、长按修改与双击重绘；
  - 内置 **智绘姬 AI 助手**（可调用扩展命令、支持 TTS/ASR 语音对话、屏幕/浏览器共享、聊天总结与资料库）、自定义悬浮球、多套界面主题、日志与并发任务队列管理。

---

## 🚀 安装与更新

1. 在 SillyTavern 的 **扩展 -> 安装扩展** 中填入本 Fork 仓库地址：
   ```
   https://github.com/hfengengfyccb-collab/st-chatu8
   ```
2. 重启或刷新 SillyTavern 页面，在扩展列表中启用 **st-chatu8**。
3. 在插件设置 **关于** 页面中即可查看当前版本/提交状态，后续 Fork 提交更新可直接点击检查/拉取更新。

> 💡 若此前安装过上游原版且本地改动未保存，建议先在侧边栏导出设置备份后再切换仓库目录。

---

## ACU 条目重建兼容

由 Codex 协助 yunx738 修改，2026-09-13；沿用 [Aladdin Free Public License](LICENSE)。

对于带 `ACU-[聊天标识]-` 或 `TavernDB-ACU-` 标识的生成条目，在同一世界书内按完整名称保存选择和角色绑定，避免重建时 UID 复用导致错位。识别规则不依赖表名或栏目名。

首次升级需刷新世界书并核对选择。该规则要求名称唯一且稳定；改名、重名，或名称仍相同但对应内容主体已变更时，需要重新核对。没有生成标识的条目仍按 UID 处理。

## 帮助与支持

- [原作者飞书文档](https://gxcgf4l6b2y.feishu.cn/docx/XDo7dLpvhov6AexuLu3c8mpynSC?from=from_copylink)
- [上游原版仓库 (`damoshen123/st-chatu8`)](https://github.com/damoshen123/st-chatu8)

## 许可证

- [Aladdin Free Public License](LICENSE)
