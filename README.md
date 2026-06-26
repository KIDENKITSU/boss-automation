# BOSS直聘 招聘端自动化筛选与收藏系统

一个基于 **Python + Playwright** 的浏览器自动化工具，帮助招聘者在 BOSS直聘平台：
- 📊 分析 50 个地区岗位流量，找出 Top 10
- 🔍 按学历、英语、年龄等多维条件自动筛选候选人
- ⭐ 批量收藏符合条件的候选人（**不自动发消息**，后续由你手动打招呼）

## ⚠️ 免责声明

- 本工具仅供**学习参考**，使用风险自负
- BOSS直聘用户协议禁止自动化操作，违规可能导致账号**永久封禁**
- 建议先在**非主力账号**、**非高峰时段**少量测试
- 作者不对因使用本工具导致的任何后果负责

---

## 安装

### 前置条件
- Python 3.10+
- Windows / macOS / Linux

### 1. 安装 Python 依赖

```bash
cd boss-automation
pip install -r requirements.txt
```

### 2. 安装 Chromium 浏览器

```bash
playwright install chromium
```

---

## 快速开始

### 1. 修改配置

编辑 `config.yaml`，根据你的需求调整筛选条件：

```yaml
filters:
  education:
    fulltime_keywords: ["统招", "全日制", "本科", ...]
  english:
    keywords: ["英语六级", "雅思", "托福", "留学", ...]
  age:
    max: 45
```

### 2. 运行

```bash
python main.py
```

脚本会按以下阶段自动执行：

| 阶段 | 名称 | 说明 | 需要人工？ |
|------|------|------|:---:|
| 0 | 登录 | 启动浏览器 → 等待你手动扫码/验证码登录 | ✅ 需要 |
| 1 | 岗位分析 | 提取所有岗位浏览量 → 输出 Top 10 排行榜 | ❌ 自动 |
| 2 | 候选人筛选 | 对 Top 10 地区逐个搜索、提取信息、评分筛选 | ❌ 自动 |
| 3 | 批量收藏 | 对符合条件的候选人逐个点击收藏 | ❌ 自动 |
| 4 | 报告生成 | 输出 Markdown 汇总报告 | ❌ 自动 |

### 3. 高级用法

```bash
# 只运行特定阶段（例如只分析岗位）
python main.py --phase 1

# 从阶段2断点续跑
python main.py --resume

# 测试模式：只搜索1个地区、前2页
python main.py --dry-run

# 查看帮助
python main.py --help
```

---

## 项目结构

```
boss-automation/
├── main.py                    # 🎯 主入口，阶段编排
├── config.yaml                # ⚙️ 配置文件（必读！）
├── requirements.txt           # Python 依赖
├── README.md                  # 📖 本文件（人类阅读）
├── CLAUDE.md                  # 🤖 Claude Code 指令（AI 阅读）
│
├── src/
│   ├── browser.py             # 浏览器启动 + Playwright Stealth 隐身
│   ├── auth.py                # 登录检测 + 手动登录引导
│   ├── job_analyzer.py        # 岗位列表采集 + 浏览量排序
│   ├── candidate_search.py    # 候选人搜索 + 筛选编排
│   ├── filters.py             # 过滤规则引擎（学历/英语/年龄）
│   ├── bookmarker.py          # 批量收藏执行器
│   ├── storage.py             # SQLite 进度数据库（支持断点续跑）
│   └── humanizer.py           # 拟人行为（延迟/鼠标轨迹/滚动）
│
├── data/
│   ├── session.json           # 浏览器登录态（自动生成）
│   └── progress.db            # 进度数据库（自动生成）
│
└── logs/
    └── run.log                # 运行日志
```

---

## 配置详解

### 筛选逻辑

对每个候选人，脚本会提取其简历文本，然后按以下规则打分：

1. **学历**：文字匹配 `统招/全日制 + 本科/硕士/博士` → 通过
2. **英语**：文字匹配任一英语关键词（六级/雅思/托福/留学等） → 通过
3. **年龄**：≤ 45 岁 → 通过
4. **目标群体**：文字匹配 `25届/26届/应届/在读/硕博` → 通过

**全部通过** → 标记为 `eligible`，进入收藏队列
**任一不通过** → 标记为 `rejected`，记录原因

### 安全时段

脚本默认只在以下时段运行（`config.yaml` → `safety.safe_hours`）：

- 10:00–11:30（上午活跃期）
- 14:30–17:00（下午活跃期）
- 19:00–20:30（晚间活跃期）

如果在非安全时段启动，脚本会**等待**到最近的安全时段开始。

### 断点续跑

所有进度保存在 `data/progress.db`（SQLite）。如果中途停止（Ctrl+C 或异常），重新运行时会自动跳过已处理的候选人。

---

## 常见问题

**Q: 登录后脚本没反应？**
A: BOSS直聘登录页可能需要验证码/滑块。请手动完成验证后，脚本会自动检测并继续。

**Q: 页面加载很慢，脚本报错？**
A: 提高 `config.yaml` → `search.page_scroll_pause` 的值（例如 3.0 → 5.0）。

**Q: 筛选结果不对？**
A: 调整 `config.yaml` → `filters` 下的关键词列表。越精确越好。

**Q: 遇到滑块验证码？**
A: 脚本会暂停并在控制台提示。请手动完成验证，然后按 Enter 继续。

**Q: BOSS直聘改版了怎么办？**
A: 页面CSS选择器集中在 `src/` 各模块的 `SELECTORS` 字典中，找到对应的选择器更新即可。

---

## License

MIT
