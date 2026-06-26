# CLAUDE.md — BOSS直聘自动化筛选与收藏 v2.0

## 项目概述

BOSS直聘（zhipin.com）**招聘端**浏览器自动化工具。用户是招聘者（HR），在约50个地区发布了岗位。

### 核心功能
1. **岗位流量分析**：从职位管理页提取各地区的岗位浏览量，排序得出 Top 10
2. **候选人搜索与筛选**：对每个 Top 地区，搜索候选人，提取简历信息，按多维条件筛选
3. **自动收藏**：对符合条件的候选人批量收藏（不是打招呼，不发消息）
4. **断点续跑**：SQLite 持久化进度，中断后可继续

### 筛选条件
- 学历：统招全日制本科及以上
- 英语：六级 / 专四专八 / 雅思6+ / 托福85+ / BEC中级 / PTE60+ / 多邻国105+ / 留学背景 / 口译
- 年龄：≤ 45岁
- 目标群体：25/26届应届生、在读硕博、已毕业人士

## v2.0 升级说明

### 新增模块
- **`src/api.py`**：BOSS API 客户端，封装招聘端 API 调用，支持 FormData 提交、zp_token 鉴权、自动重试

### 核心改进
1. **API 优先策略**：搜索和收藏优先使用 BOSS 内部 API（更快更隐蔽），失败回退 DOM 操作
2. **请求锁机制**：`PushLock` 确保串行操作，防止并发触发风控（参考 boss_batch_push）
3. **指数退避重试**：API 调用失败自动重试（1s → 2s → 4s + jitter）
4. **修复 null body 崩溃**：`wait_for_page_ready()` / `safe_navigate()` 确保页面就绪
5. **不开新 Tab**：API 获取详情替代之前每人开一个 Tab 的模式
6. **通用岗位解析**：不再硬编码英语教师岗位关键词
7. **增强年龄提取**：6 种正则策略覆盖所有常见格式
8. **英语分数验证**：自动提取并验证雅思/托福/六级等考试分数

### 架构
```
main.py (入口编排)
  ├── browser.py (浏览器 + 页面就绪检测)
  ├── auth.py (登录引导)
  ├── api.py (BOSS API 层 — v2.0 新增)
  ├── job_analyzer.py (API/DOM 双模岗位分析)
  ├── candidate_search.py (API/DOM 双模搜索)
  ├── bookmarker.py (API/DOM 双模收藏 + 请求锁)
  ├── filters.py (规则引擎 + 分数验证)
  ├── storage.py (SQLite)
  └── humanizer.py (拟人行为 + 请求锁 + 重试)
```

## 重要设计决策

1. **不自动发消息**：用户明确要求只收藏不打招呼
2. **非 headless 模式**：显示浏览器窗口，遇到验证码可直接介入
3. **手动登录**：登录不自动化（避不开微信扫码/滑块）
4. **API 优先 DOM 回退**：每个操作先尝试 API，失败自动回退 DOM
5. **反检测策略来自 boss_batch_push**：请求锁、FormData 提交、随机延时、zp_token 鉴权

## 配置

编辑 `config.yaml`：
- `bookmark.api_first: true` — 优先 API 收藏
- `search.api_first: true` — 优先 API 搜索
- `bookmark.daily_max: 200` — 每日收藏上限
- `safety.safe_hours:` — 安全时段

## 运行

```bash
python main.py              # 全流程
python main.py --dry-run    # 测试
python main.py --phase 2    # 只运行阶段2
python main.py --resume     # 断点续跑
```
