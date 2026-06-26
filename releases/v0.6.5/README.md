# BOSS Favorite Helper v0.6.5 固定版

固定时间：2026-06-26

这个版本是已验证跑通收藏链路的浏览器扩展版本。核心路径是：

1. 实时读取当前推荐页 DOM 候选卡片。
2. 按当前筛选规则选出符合条件候选人。
3. 推荐卡片右侧无收藏入口时，点击候选人姓名打开详情弹窗。
4. 在 `dialog-lib-resume` 详情弹窗顶部点击精确文本为“收藏”的控件。
5. 看到“已收藏/取消收藏”等确认态后才记为成功。

## 运行方式

1. 打开 `chrome://extensions/` 或 `edge://extensions/`。
2. 开启“开发者模式”。
3. 加载已解压扩展目录：
   `C:\Users\KIDENKITSU\Desktop\boss-automation-codex-handoff-20260622_182827\boss-automation\extension_favorite_helper`
4. 确认扩展弹窗右上角显示 `v0.6.5`。
5. 在 BOSS 招聘端保持登录，打开 `/web/chat/recommend` 推荐牛人页。
6. 点击扩展里的“实时收藏3人”。

## 当前关键行为

- 不点击“打招呼”。
- 不点击推荐卡片右侧的“同事沟通进度 / 牛人分析器”图标。
- 遇到登录失效、安全验证、验证码会暂停。
- 详情弹窗里只接受精确“收藏”控件，排除“转发 / 举报 / 不合适 / 打招呼”。
- 阶段 3 建议继续交给扩展执行；`config.yaml` 中 `bookmark.pause_for_extension: true` 已是当前推荐配置。

## 回退方式

优先方式：

1. 直接保留并加载项目内的 `extension_favorite_helper` 目录。
2. 如果后续开发破坏了当前版本，可使用本目录旁边的 zip 包恢复：
   `releases\v0.6.5\boss-favorite-helper-v0.6.5.zip`
3. 解压 zip 到任意目录后，在浏览器扩展管理页“加载已解压的扩展程序”即可。

如果 Git 提交/标签已创建，也可以回退到：

```powershell
git checkout boss-favorite-helper-v0.6.5-working
```

## 重要日志

成功路径通常会出现：

- `扩展版本 0.6.5`
- `详情打开目标`
- `详情范围`
- `收藏成功`

如果失败，优先查看：

- `页面需要人工处理`
- `详情范围`
- `详情候选`
- `点击详情收藏后未看到确认态`
