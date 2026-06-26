# GitHub 上传记录 v0.6.12

目标远端：

```powershell
origin  https://github.com/KIDENKITSU/boss-automation.git
```

建议提交信息：

```powershell
git add extension_favorite_helper releases/v0.6.12
git commit -m "Stabilize BOSS favorite helper v0.6.12"
git tag boss-favorite-helper-v0.6.12-working
git push origin main
git push origin boss-favorite-helper-v0.6.12-working
```

本版封装内容：

- `extension_favorite_helper/` 当前工作版，版本号 `0.6.12`
- `releases/v0.6.12/extension_favorite_helper/` 固定复制版
- `releases/v0.6.12/boss-favorite-helper-v0.6.12.zip`
- `releases/v0.6.12/SHA256SUMS.txt`

注意：

- `releases/v0.6.5/` 是旧稳定回滚包，保留不覆盖。
- 推送前确认 `node --check extension_favorite_helper/service_worker.js` 和 `node --check extension_favorite_helper/popup.js` 通过。
