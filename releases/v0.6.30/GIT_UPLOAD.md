# Git Upload Notes for v0.6.30

```powershell
git add extension_favorite_helper releases/v0.6.30
git commit -m "Stabilize BOSS favorite helper v0.6.30"
git tag boss-favorite-helper-v0.6.30-working
git push origin main
git push origin boss-favorite-helper-v0.6.30-working
```

推送前建议确认：

```powershell
node --check extension_favorite_helper\service_worker.js
node --check extension_favorite_helper\popup.js
```

