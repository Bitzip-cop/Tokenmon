# Tokenmon

**Token + Monster** —— 一只吃你 AI 编程用量长大的桌面像素宠物。

<p align="center">
  <img src="docs/assets/banner.png" width="420" alt="默认形象 Clawd 和 Chispa" />
</p>

Tokenmon 趴在你的桌面上，把本机 **Claude Code**、**Codex** 和 **Antigravity CLI（agy）** 的 token 用量实时变成一只活的像素宠物：你烧掉的每个 token 都是它的食物。你写代码它就吃，最近有产出它就开心，闲一阵子会无聊——两天不理它就难过给你看。

> English: [README.md](README.md)

## 功能

- 🍽 **实时喂养** —— 增量读取本机会话日志，新产出 token 数秒内触发进食动画。
- 😄 **心情** —— 在吃 → 开心（近期有产出）→ 无聊（闲了一阵）→ 难过（两天没产出）。阈值可配。
- 💰 **API token 成本估算** —— 逐请求按模型、上下文长度和已记录的服务档位计价，包含缓存读写。缺少档位、用量或价格时显示估算提示。
- ⏳ **账户额度** —— 悬停查看 Codex 日志中的限额窗口，或 agy 各模型组的剩余额度及本地重置时间。
- 🎭 **形象系统** —— 内置 Clawd 和 Chispa；右键「Import from Clipboard」可导入任意 [codex-pets](https://www.npmjs.com/package/codex-pets) 形象；「Action Mapping」按角色重配动画行。
- 🔒 **本地优先** —— 用量数据不离开你的机器。无遥测、无账号、无服务器；网络请求包括自动获取公开模型价格表，以及你主动触发的形象下载。
- ⚙️ **零配置** —— 自动检测本机装了哪些工具（`~/.claude`、`~/.codex`、`~/.gemini/antigravity-cli`），每个工具一只宠。

## 安装（macOS，Apple Silicon）

1. 从 [Releases](https://github.com/Bitzip-cop/Tokenmon/releases) 下载最新 `.dmg`。
2. 把 **Tokenmon** 拖进「应用程序」。
3. 首次启动：**右键 → 打开**（ad-hoc 签名、未公证，macOS 会提示一次）。

宠物出现在屏幕右下角。hover 看今日用量，拖动换位置（可以贴着屏幕边缘放）；右键某只宠物可以更换形象或单独关闭它。只有看得见的宠物本身接鼠标，周围的空白处点击会直接穿透到下面的窗口。也可以从 Tokenmon 菜单栏图标里选择关闭单只宠物；「Re-open pets」可恢复已关闭的宠物。

> **注意**：Tokenmon 从首次启动当天 0 点开始计数，更早的历史不回算；显示的金额是 API 等价估算，订阅用户并不真按 token 扣费。

## 源码构建

```bash
pnpm install   # 装依赖 + 按 Electron ABI 重建原生模块
pnpm dev       # 开发模式
pnpm test      # 单元测试
pnpm dist      # 打包 .dmg(apps/desktop/release/)
```

需要 Node ≥ 20、pnpm ≥ 9。技术栈：Electron + React + TypeScript（electron-vite）、better-sqlite3、vitest。

## 配置（环境变量，全部可选）

| 变量 | 含义 | 默认 |
|---|---|---|
| `CLAUDE_CONFIG_DIR` | Claude Code 配置根目录 | `~/.claude` |
| `CODEX_HOME` | Codex 根目录 | `~/.codex` |
| `ANTIGRAVITY_APP_DATA_DIR` | agy 数据目录 | `~/.gemini/antigravity-cli` |
| `TOKENMON_PET_SCALE` | 宠物大小（0.3–1.2） | `0.55` |
| `TOKENMON_MOOD_HAPPY_MIN` | 距上次产出多少分钟内算开心 | `30` |
| `TOKENMON_MOOD_SAD_HOURS` | 多少小时没产出转难过 | `48` |

## 成本怎么算

每笔成本 = `(普通输入×输入价 + 输出×输出价 + 缓存写×写入价 + 缓存读×读取价) / 1,000,000`，单价单位为美元 / 百万 token。

agy 从 `brain/<会话>/.system_generated/logs/transcript.jsonl` 读取已结束步骤。普通输入和缓存读取分别记录，输出已包含思考 token。悬停可查看今日用量和起算日以来的累计用量。

agy 桌宠打开时，每五分钟在后台运行一次内置查询 `agy --output-format json --print /usage`，也会在已知的重置时刻刷新。该命令使用 agy 当前登录的账户，不产生模型对话。额度和重置行只显示已有的数据。停留在额度行可查看最近的查询时间，查询失败时显示上次查询时间并每分钟重试。

agy 汇总所有模型的用量。每笔按实际模型计价，优先取精确价格，再查去掉推理强度后缀（如 `-high`）的基础型号。步骤缺少模型名时，Tokenmon 核对本地会话数据库的 token 数和模型编号，用同一会话的具名步骤确认型号。每个统计周期只显示一笔总费用估算；暂时缺少费率或型号时显示总 token。补齐的费用只计入原使用日一次。

## 致谢

- 宠物素材与角色格式来自 [codex-pets](https://www.npmjs.com/package/codex-pets) 项目。
- 用 [Claude Code](https://claude.com/claude-code) 构建。

## 许可

[MIT](LICENSE)

## 计费与自动更新

- 四类 token 分别计价：普通输入、输出、缓存写入、缓存读取。Codex 普通输入 = `input_tokens - cached_input_tokens - cache_write_input_tokens`，避免重复收费。
- LiteLLM 公开价格表每 24 小时自动刷新；遇到未知 Codex 或 agy 模型会在一分钟内检查提前刷新（最多每小时请求一次），失败后保留缓存并每小时重试。无需每次模型发布都手动更新。
- 新模型沿用现有字段协议时，基础价、长上下文阶梯、Fast/priority、Flex、Batch 费率可以自动加载。官方新增计费维度或日志字段时仍需升级算法；社区表收录也可能滞后。
- Astra / GPT-5.6 的长上下文按每笔请求实际输入超过 272,000 判断，不按当天累计或最大上下文容量判断。缺少服务档位时按 Standard 估算并提示，不猜测 Fast 状态。
- 金额只估算 API token 成本，不含工具调用费、地区附加费或账户专属规则，不能当作订阅扣款或额度消耗。
- 旧账本金额保留并标记历史口径，不自动按今天的价格重算。启动更新后的应用后，新摄取记录才使用新算法。

价格规则核对日期：2026-09-10。依据：[官方价格](https://developers.openai.com/api/docs/pricing)、[缓存计费公式](https://developers.openai.com/api/docs/guides/prompt-caching)。
