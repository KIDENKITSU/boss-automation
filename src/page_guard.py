"""
页面状态守卫。

用于在阶段边界识别 BOSS 的登录页、验证页和长时间加载页，避免脚本在错误页面
继续点击或刷新。
"""

import asyncio
from dataclasses import dataclass
from playwright.async_api import Page


RECRUITER_URL_HINTS = (
    "/web/chat/recommend",
    "/web/chat/job/list",
    "/web/chat/index",
    "/web/chat/geek/manage",
    "/web/chat/intention",
    "/web/chat/interaction",
    "/web/chat/toolbox",
)

RECRUITER_TEXT_HINTS = (
    "职位管理",
    "推荐牛人",
    "牛人管理",
    "招聘数据",
    "工具箱",
    "沟通",
)

LOGIN_URL_HINTS = (
    "/web/user/",
    "/wapi/zppassport/",
    "ka=header-login",
    "ka=bticket",
)

SECURITY_URL_HINTS = (
    "/web/passport/",
    "verify.html",
)

LOGIN_TEXT_HINTS = (
    "扫码登录",
    "登录后继续",
    "当前登录状态已失效",
    "我要招聘",
    "求职登录",
    "登录/注册",
    "注册登录",
)

SECURITY_TEXT_HINTS = (
    "安全验证",
    "身份验证",
    "验证码",
    "拖动滑块",
    "滑块验证",
    "人机验证",
    "请完成验证",
    "检测到异常",
    "异常流量",
    "访问异常",
    "操作频繁",
    "请稍后再试",
)

LOADING_TEXT_HINTS = (
    "加载中，请稍候",
    "加载中",
)


class PageBlockedError(RuntimeError):
    """当前页面需要人工处理，自动化应停止。"""


@dataclass
class PageStatus:
    url: str
    text: str
    text_length: int
    reason: str = ""

    @property
    def recruiter_like(self) -> bool:
        url = self.url.lower()
        return any(h in url for h in RECRUITER_URL_HINTS) or any(
            h in self.text for h in RECRUITER_TEXT_HINTS
        )

    @property
    def loading_like(self) -> bool:
        text = self.text.strip()
        return any(h in text for h in LOADING_TEXT_HINTS) and self.text_length < 80


async def snapshot(page: Page, limit: int = 1200) -> PageStatus:
    try:
        url = await page.evaluate("() => location.href")
    except Exception:
        url = page.url or ""

    try:
        text = await page.evaluate(
            """(limit) => document.body ? (document.body.innerText || '').slice(0, limit) : ''""",
            limit,
        )
    except Exception:
        text = ""

    reason = _blocked_reason(url, text)
    return PageStatus(url=url or "", text=text or "", text_length=len(text or ""), reason=reason)


def _blocked_reason(url: str, text: str) -> str:
    lower_url = (url or "").lower()
    if not lower_url:
        return "当前标签页没有 URL"
    if lower_url.startswith(("about:", "chrome:", "edge:", "devtools:", "chrome-error:")):
        return f"当前标签页不可自动化: {url}"
    if "zhipin.com" not in lower_url:
        return f"当前不是 BOSS 页面: {url}"
    if any(h in lower_url for h in SECURITY_URL_HINTS):
        return f"BOSS 安全验证页: {url}"
    if any(h in lower_url for h in LOGIN_URL_HINTS):
        return f"BOSS 登录页: {url}"
    if lower_url.rstrip("/") in ("https://www.zhipin.com", "https://www.zhipin.com/web"):
        if "我要招聘" in text and not any(h in text for h in RECRUITER_TEXT_HINTS):
            return f"BOSS 未登录首页: {url}"
    if any(h in text for h in SECURITY_TEXT_HINTS):
        return "页面显示安全验证/验证码"
    if any(h in text for h in LOGIN_TEXT_HINTS):
        return "页面显示登录失效或待登录"
    return ""


async def assert_not_blocked(page: Page, where: str = "") -> PageStatus:
    status = await snapshot(page)
    if status.reason:
        prefix = f"{where}: " if where else ""
        raise PageBlockedError(prefix + status.reason)
    return status


async def wait_for_stable_page(
    page: Page,
    timeout: int = 60,
    min_text_length: int = 80,
    require_recruiter: bool = False,
    where: str = "",
) -> PageStatus:
    """等待页面脱离加载状态；验证页/登录页会立即抛出。"""
    deadline = asyncio.get_running_loop().time() + timeout
    last = await snapshot(page)

    while asyncio.get_running_loop().time() < deadline:
        last = await assert_not_blocked(page, where)
        if (
            not last.loading_like
            and last.text_length >= min_text_length
            and (not require_recruiter or last.recruiter_like)
        ):
            return last
        await asyncio.sleep(0.5)

    preview = " ".join((last.text or "").split())[:120]
    prefix = f"{where}: " if where else ""
    raise TimeoutError(
        f"{prefix}页面加载超时 {timeout}s，URL={last.url[:120]}，文本长度={last.text_length}，预览={preview}"
    )
