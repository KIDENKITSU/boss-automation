# BOSS Favorite Helper v0.6.30

当前稳定版扩展快照。

## 重点

- 保留实时收藏稳定逻辑。
- 新增并完善“开始打招呼”测试入口。
- 点击“开始打招呼”后自动打开或切换到 `https://www.zhipin.com/web/chat/interaction`。
- 自动点击顶部“收藏牛人”tab，并等待有效的 `/web/frame/recommend/interaction` iframe。
- 自动筛选 `沟通状态 = 待沟通`，并强制点击筛选确认按钮。
- 打招呼间隔随机 1-2 秒，硬性下限不低于 1 秒。
- 遇到岗位/职位关闭、下线、失效、无法沟通等业务弹窗会自动关闭并跳过当前候选人。
- 验证码、登录、安全验证、风控弹窗仍会暂停等待人工处理。

## 使用

在浏览器扩展管理页加载：

```text
releases\v0.6.30\extension_favorite_helper
```

或解压：

```text
releases\v0.6.30\boss-favorite-helper-v0.6.30.zip
```

## 校验

```powershell
Get-FileHash -Algorithm SHA256 releases\v0.6.30\boss-favorite-helper-v0.6.30.zip
```

