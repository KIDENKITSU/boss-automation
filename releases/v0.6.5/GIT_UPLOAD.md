# GitHub 上传说明

当前环境里 `gh` GitHub CLI 未安装，且本次 Git 初始化写 refs 的操作被审批通道拦截，
因此没有直接完成推送。

本项目已加入 `.gitignore`，会排除以下本地敏感/运行数据：

- `.venv/`
- `data/`
- `logs/`
- `exports/`
- `*.db`
- `*.sqlite*`
- `session*.json`
- `cookies*.json`
- `storage_state*.json`

## 本地提交命令

在 PowerShell 中执行：

```powershell
cd C:\Users\KIDENKITSU\Desktop\boss-automation-codex-handoff-20260622_182827\boss-automation
git init
git add .
git commit -m "Freeze working BOSS favorite helper v0.6.5"
git tag boss-favorite-helper-v0.6.5-working
```

## 推送到 GitHub

如果你已经在 GitHub 建好仓库，例如：

`https://github.com/KIDENKITSU/boss-automation.git`

执行：

```powershell
git branch -M main
git remote add origin https://github.com/KIDENKITSU/boss-automation.git
git push -u origin main
git push origin boss-favorite-helper-v0.6.5-working
```

如果远程仓库已经存在 `origin`：

```powershell
git remote set-url origin https://github.com/KIDENKITSU/boss-automation.git
git push -u origin main
git push origin boss-favorite-helper-v0.6.5-working
```

## 回退命令

```powershell
git checkout boss-favorite-helper-v0.6.5-working
```
