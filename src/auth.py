"""
登录认证模块
============
只做低干扰的登录状态验证，不主动刷新或反复导航。

判定策略：必须同时满足 BOSS 登录 cookie 和招聘端页面/URL 特征，避免把登录页、
求职端或空白页误判为已登录。
"""

import os
from pathlib import Path
from playwright.async_api import Page, BrowserContext

RECRUITER_URL_HINTS = (
    "/web/chat/recommend",
    "/web/chat/job/list",
    "/web/chat/index",
    "/web/chat/geek/manage",
    "/web/chat/intention",
    "/web/chat/interaction",
    "/web/chat/toolbox",
)

LOGIN_URL_HINTS = (
    "/web/user/",
    "/wapi/zppassport/",
    "ka=header-login",
    "ka=bticket",
)

RECRUITER_TEXT_HINTS = (
    "职位管理",
    "推荐牛人",
    "牛人管理",
    "招聘数据",
    "工具箱",
    "沟通",
)

LOGIN_TEXT_HINTS = (
    "登录",
    "注册",
    "扫码登录",
    "验证码",
    "当前登录状态已失效",
    "我要招聘",
    "求职登录",
    "登录/注册",
)


async def _page_url(page: Page) -> str:
    try:
        return await page.evaluate("() => location.href")
    except Exception:
        return page.url or ""


async def _page_text(page: Page, limit: int = 1200) -> str:
    try:
        return await page.evaluate(
            """(limit) => document.body ? (document.body.innerText || '').slice(0, limit) : ''""",
            limit,
        )
    except Exception:
        return ""


async def _has_login_cookie(context: BrowserContext) -> bool:
    try:
        cookies = await context.cookies()
    except Exception:
        return False
    names = {ck.get("name"): ck.get("value") for ck in cookies}
    return bool(names.get("bst") or names.get("zp_token") or names.get("__zp_stoken__"))


async def _verify_login(page: Page) -> bool:
    """严格验证是否位于已登录的招聘端页面。"""
    url = (await _page_url(page)).lower()
    text = await _page_text(page)

    if not url or "zhipin.com" not in url:
        print(f"  ⚠️ 当前不是 BOSS 页面: {url or page.url}")
        return False
    if "about:blank" in url or "chrome://" in url or "chrome-error://" in url:
        print(f"  ⚠️ 当前标签页不可用: {url}")
        return False
    if any(hint in url for hint in LOGIN_URL_HINTS):
        print(f"  ⚠️ 当前仍在登录页: {url}")
        return False
    if url.rstrip("/") in ("https://www.zhipin.com", "https://www.zhipin.com/web"):
        if "我要招聘" in text and not any(hint in text for hint in RECRUITER_TEXT_HINTS):
            print(f"  ⚠️ 当前是 BOSS 未登录首页: {url}")
            return False
    if "当前登录状态已失效" in text:
        print("  ⚠️ 当前登录状态已失效")
        return False
    if not await _has_login_cookie(page.context):
        print("  ⚠️ 未检测到 BOSS 登录 cookie")
        return False

    has_recruiter_url = any(hint in url for hint in RECRUITER_URL_HINTS)
    has_recruiter_text = any(hint in text for hint in RECRUITER_TEXT_HINTS)
    if has_recruiter_url or has_recruiter_text:
        print(f"  ✅ 招聘端登录态有效: {url[:100]}")
        return True

    if any(hint in text for hint in LOGIN_TEXT_HINTS):
        print("  ⚠️ 页面仍显示登录相关内容")
        return False

    print("  ⚠️ 检测到 cookie，但当前页不是招聘端，请先切换到 BOSS 招聘端")
    return False


async def ensure_logged_in(page: Page, context: BrowserContext, config: dict) -> bool:
    """验证已登录；不主动刷新或跳转，避免把用户正在操作的页面打回原始界面。"""
    browser_cfg = config.get("browser", {})
    raw_path = browser_cfg.get("session_file", "./data/session.json")
    if not os.path.isabs(raw_path):
        raw_path = str(Path(__file__).resolve().parent.parent / raw_path)

    if await _verify_login(page):
        from src.browser import save_session
        await save_session(context, raw_path)
        return True

    print("  ⚠️ 未确认招聘端登录态。请在浏览器中完成登录并进入 BOSS 招聘端（含 职位管理/推荐牛人 菜单）。")
    return False
