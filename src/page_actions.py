"""
Low-noise page interaction helpers.

These helpers prefer same-page DOM interactions that let BOSS' own frontend
handlers run, while still stopping quickly on login/captcha/security pages.
"""

from __future__ import annotations

import asyncio
from typing import Iterable, Sequence

from playwright.async_api import ElementHandle

from src.page_guard import PageBlockedError


BLOCKED_TEXT_HINTS = (
    "安全验证",
    "身份验证",
    "拖动滑块",
    "访问异常",
    "操作频繁",
    "当前登录状态已失效",
    "扫码登录",
    "登录后继续",
)

LOGIN_TEXT_HINTS = (
    "当前登录状态已失效",
    "扫码登录",
    "登录后继续",
    "登录/注册",
    "注册登录",
    "求职登录",
)


async def context_text(target, limit: int = 1200) -> str:
    try:
        return await target.evaluate(
            """(limit) => document.body ? (document.body.innerText || '').slice(0, limit) : ''""",
            limit,
        )
    except Exception:
        return ""


async def assert_context_usable(target, where: str = "") -> None:
    text = await context_text(target)
    login_hit = next((hint for hint in LOGIN_TEXT_HINTS if hint in text), "")
    if login_hit or ("登录" in text and "注册" in text):
        prefix = f"{where}: " if where else ""
        raise PageBlockedError(f"{prefix}页面显示登录失效或待登录: {login_hit or '登录/注册'}")
    hit = next((hint for hint in BLOCKED_TEXT_HINTS if hint in text), "")
    if not hit and "验证码" in text:
        hit = "验证码"
    if hit:
        prefix = f"{where}: " if where else ""
        raise PageBlockedError(f"{prefix}页面显示需要人工处理: {hit}")


async def dispatch_mouse_sequence(element: ElementHandle, settle_ms: int = 700) -> dict:
    """Dispatch the event sequence that Vue click handlers commonly observe."""
    info = await element.evaluate(
        """
        (el) => {
            el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
            const rect = el.getBoundingClientRect();
            const cx = rect.left + Math.max(1, rect.width * 0.5);
            const cy = rect.top + Math.max(1, rect.height * 0.5);
            const opts = { bubbles: true, cancelable: true, view: window, button: 0, clientX: cx, clientY: cy };
            const fired = [];
            for (const type of ['mouseover', 'mousemove', 'mousedown', 'mouseup', 'click']) {
                el.dispatchEvent(new MouseEvent(type, opts));
                fired.push(type);
            }
            return {
                tag: el.tagName,
                text: (el.innerText || el.textContent || '').trim().slice(0, 80),
                className: String(el.className || ''),
                fired,
            };
        }
        """
    )
    if settle_ms:
        await asyncio.sleep(settle_ms / 1000)
    return info or {}


async def click_first_visible(
    target,
    selectors: Sequence[str],
    *,
    timeout_per_selector: int = 2500,
    settle_ms: int = 700,
    where: str = "",
) -> tuple[bool, str, dict]:
    await assert_context_usable(target, where)
    for selector in selectors:
        try:
            el = await target.wait_for_selector(selector, timeout=timeout_per_selector, state="visible")
            if not el:
                continue
            info = await dispatch_mouse_sequence(el, settle_ms=settle_ms)
            return True, selector, info
        except PageBlockedError:
            raise
        except Exception:
            continue
    return False, "", {}


async def wait_for_any_visible(
    target,
    selectors: Iterable[str],
    *,
    timeout_ms: int = 5000,
    where: str = "",
) -> tuple[bool, str]:
    deadline = asyncio.get_running_loop().time() + timeout_ms / 1000
    while asyncio.get_running_loop().time() < deadline:
        await assert_context_usable(target, where)
        for selector in selectors:
            try:
                el = await target.query_selector(selector)
                if not el:
                    continue
                visible = await el.evaluate(
                    """el => {
                        const style = getComputedStyle(el);
                        const rect = el.getBoundingClientRect();
                        return style.display !== 'none'
                            && style.visibility !== 'hidden'
                            && rect.width > 0
                            && rect.height > 0;
                    }"""
                )
                if visible:
                    return True, selector
            except Exception:
                continue
        await asyncio.sleep(0.25)
    return False, ""


async def fill_text_and_enter(
    target,
    input_selectors: Sequence[str],
    text: str,
    *,
    timeout_per_selector: int = 3000,
    where: str = "",
) -> tuple[bool, str]:
    await assert_context_usable(target, where)
    for selector in input_selectors:
        try:
            el = await target.wait_for_selector(selector, timeout=timeout_per_selector, state="visible")
            if not el:
                continue
            await el.click()
            await asyncio.sleep(0.12)
            await el.fill("")
            await asyncio.sleep(0.12)
            await el.type(text, delay=40)
            await el.evaluate(
                """el => {
                    el.dispatchEvent(new Event('input', { bubbles: true }));
                    el.dispatchEvent(new Event('change', { bubbles: true }));
                }"""
            )
            await asyncio.sleep(0.12)
            await el.press("Enter")
            return True, selector
        except PageBlockedError:
            raise
        except Exception:
            continue
    return False, ""
