"""
浏览器管理 v2.5 — 独立启动 Chrome + CDP 连接
============================================
核心策略: subprocess 启动真正的 Chrome（非 Playwright），再通过 CDP 连接操控。
这样 BOSS 看到的是 100% 真实的浏览器，无法检测自动化。
"""

import os, json, sys, asyncio, subprocess, socket, time
from pathlib import Path
from typing import Optional
from urllib.request import urlopen
from playwright.async_api import async_playwright, Browser, BrowserContext, Page

PROJECT_ROOT = Path(__file__).resolve().parent.parent
SESSION_FILE = PROJECT_ROOT / "data" / "session.json"


def _resolve_session_path(config_path: str) -> str:
    if os.path.isabs(config_path):
        return config_path
    return str(PROJECT_ROOT / config_path)


def _log(msg):
    print(msg)
    sys.stdout.flush()


PRELOAD_STEALTH = """
Object.defineProperty(navigator, 'webdriver', { get: () => false });
if (!window.chrome) { window.chrome = {}; }
if (!window.chrome.runtime) { window.chrome.runtime = {}; }
"""


RECRUITER_URL_HINTS = (
    "/web/chat/recommend",
    "/web/chat/job/list",
    "/web/chat/index",
    "/web/chat/geek/manage",
    "/web/chat/intention",
    "/web/chat/interaction",
    "/web/chat/toolbox",
)

BAD_PAGE_HINTS = (
    "about:blank",
    "chrome://new-tab-page",
    "chrome-error://",
    "/web/user/",
)


def _find_chrome() -> Optional[str]:
    """查找系统上的 Chrome 或 Edge"""
    chrome_candidates = []
    edge_candidates = []
    if sys.platform == "win32":
        for base in [
            os.environ.get("PROGRAMFILES", "C:\\Program Files"),
            os.environ.get("PROGRAMFILES(X86)", "C:\\Program Files (x86)"),
            os.environ.get("LOCALAPPDATA", ""),
        ]:
            if not base:
                continue
            for sub in [
                "Google\\Chrome\\Application\\chrome.exe",
                "Google\\Chrome SxS\\Application\\chrome.exe",
            ]:
                p = os.path.join(base, sub)
                if os.path.exists(p):
                    chrome_candidates.append(p)
            p = os.path.join(base, "Microsoft\\Edge\\Application\\msedge.exe")
            if os.path.exists(p):
                edge_candidates.append(p)
    else:
        for p in [
            "/usr/bin/google-chrome", "/usr/bin/chromium-browser", "/usr/bin/chromium",
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
        ]:
            if os.path.exists(p):
                chrome_candidates.append(p)

    candidates = chrome_candidates + edge_candidates
    return candidates[0] if candidates else None


def _find_free_port(start=9222, end=9240, preferred: int | None = None):
    if preferred is not None:
        sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        free = sock.connect_ex(('127.0.0.1', preferred)) != 0
        sock.close()
        if free:
            return preferred
    for port in range(start, end + 1):
        sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        if sock.connect_ex(('127.0.0.1', port)) != 0:
            sock.close()
            return port
        sock.close()
    return None


def _wait_for_cdp(port, timeout=15):
    """等待 CDP 端口就绪"""
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            resp = urlopen(f"http://127.0.0.1:{port}/json/version", timeout=1)
            data = json.loads(resp.read())
            if data.get("webSocketDebuggerUrl"):
                return data
        except Exception:
            pass
        time.sleep(0.5)
    return None


def _cdp_has_boss_page(port: int) -> bool:
    """Only reuse an existing CDP browser when it already has a BOSS tab."""
    try:
        resp = urlopen(f"http://127.0.0.1:{port}/json", timeout=1)
        pages = json.loads(resp.read())
        return any("zhipin.com" in (p.get("url", "") + p.get("title", "")) for p in pages)
    except Exception:
        return False


async def _safe_page_url(page: Page) -> str:
    try:
        return await page.evaluate("() => location.href")
    except Exception:
        return page.url or ""


async def _safe_page_text(page: Page, limit: int = 600) -> str:
    try:
        return await page.evaluate(
            """(limit) => document.body ? (document.body.innerText || '').slice(0, limit) : ''""",
            limit,
        )
    except Exception:
        return ""


async def _score_page(page: Page) -> tuple[int, str]:
    """Return a score for how suitable this page is for recruiter automation."""
    url = (await _safe_page_url(page)).lower()
    text = await _safe_page_text(page)

    if not url:
        return -100, url
    if url.startswith(("edge://", "chrome://", "devtools://")):
        return -100, url
    if any(hint in url for hint in BAD_PAGE_HINTS):
        return -50, url
    if "zhipin.com" not in url:
        return -100, url

    score = 10
    if any(hint in url for hint in RECRUITER_URL_HINTS):
        score += 80
    if any(word in text for word in ("职位管理", "推荐牛人", "牛人管理", "沟通", "招聘数据")):
        score += 60
    if any(word in text for word in ("登录", "注册", "扫码登录")) and not any(
        word in text for word in ("职位管理", "推荐牛人")
    ):
        score -= 80
    if "/web/geek/" in url or "我要招聘" in text:
        score -= 30
    return score, url


async def _select_existing_page(ctx: BrowserContext) -> Optional[Page]:
    """Prefer an already-open BOSS recruiter tab instead of creating a blank tab."""
    best_page = None
    best_score = -999
    best_url = ""

    for page in ctx.pages:
        if page.is_closed():
            continue
        score, url = await _score_page(page)
        if score > best_score:
            best_page = page
            best_score = score
            best_url = url

    if best_page and best_score >= 20:
        try:
            await best_page.bring_to_front()
        except Exception:
            pass
        _log(f"   使用已有标签页: {best_url[:100] or best_page.url}")
        return best_page
    return None


async def _get_or_create_page(ctx: BrowserContext) -> Page:
    page = await _select_existing_page(ctx)
    if page:
        return page
    if ctx.pages:
        page = ctx.pages[0]
        try:
            await page.bring_to_front()
        except Exception:
            pass
        _log(f"   使用默认标签页: {page.url}")
        return page
    _log("   未发现可用标签页，创建新标签页")
    return await ctx.new_page()


async def _prepare_start_page(page: Page, config: dict) -> Page:
    """If the selected page is blank/new-tab, open the recruiter home once."""
    url = (await _safe_page_url(page)).lower()
    if (
        not url
        or "zhipin.com" not in url
        or "about:blank" in url
        or "chrome://new-tab-page" in url
        or url.startswith(("edge://", "chrome://", "devtools://"))
    ):
        target = config.get("urls", {}).get(
            "recruit_home",
            "https://www.zhipin.com/web/chat/recommend",
        )
        _log(f"   打开招聘端首页: {target}")
        try:
            await page.goto(target, wait_until="domcontentloaded", timeout=30000)
            await asyncio.sleep(5)
        except Exception as e:
            _log(f"   ⚠️ 打开招聘端失败: {e}")
    return page


async def _launch_chrome_and_connect(pw, config: dict):
    """
    独立启动 Chrome（subprocess），然后 CDP 连接。
    这是唯一能彻底绕过 BOSS 反爬的方式。
    """
    chrome_path = _find_chrome()
    if not chrome_path:
        _log("❌ 未找到 Chrome/Edge，请安装 Chrome 浏览器")
        return None

    cfg = config.get("browser", {})
    preferred_port = _port_from_cdp_url(cfg.get("cdp_url", ""))
    port = _find_free_port(preferred=preferred_port)
    if not port:
        _log("❌ 无可用端口")
        return None

    exe_name = os.path.basename(chrome_path).lower()
    profile_name = "chrome_profile_chrome" if "chrome" in exe_name else "chrome_profile_edge"
    user_data_dir = str(PROJECT_ROOT / "data" / profile_name)
    os.makedirs(user_data_dir, exist_ok=True)

    _log(f"🚀 启动独立 Chrome: {os.path.basename(chrome_path)}")
    _log(f"   用户目录: {user_data_dir}")
    _log(f"   调试端口: {port}")

    try:
        # 关键: subprocess 独立启动，Playwright 完全不参与 Chrome 的启动过程
        subprocess.Popen(
            [
                chrome_path,
                f"--remote-debugging-port={port}",
                f"--user-data-dir={user_data_dir}",
                "--window-size=1440,900",
                "--no-first-run",
                "--no-default-browser-check",
                "--disable-background-networking",
                config.get("urls", {}).get("recruit_home", "https://www.zhipin.com/web/chat/recommend"),
            ],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
    except Exception as e:
        _log(f"❌ 启动失败: {e}")
        return None

    # 等待 Chrome 启动
    _log("⏳ 等待 Chrome 启动...")
    cdp_info = _wait_for_cdp(port, timeout=20)
    if not cdp_info:
        _log("❌ Chrome 启动超时")
        return None

    # CDP 连接
    try:
        browser = await pw.chromium.connect_over_cdp(f"http://127.0.0.1:{port}")
        _log("✅ CDP 连接成功（真实 Chrome，零自动化指纹）")
        return browser
    except Exception as e:
        _log(f"❌ CDP 连接失败: {e}")
        return None


def _port_from_cdp_url(cdp_url: str) -> int | None:
    try:
        if not cdp_url:
            return None
        from urllib.parse import urlparse
        parsed = urlparse(cdp_url)
        return parsed.port
    except Exception:
        return None


async def launch_browser(config: dict) -> tuple[Browser, BrowserContext, Page]:
    cfg = config.get("browser", {})
    pw = await async_playwright().start()
    headless = cfg.get("headless", False)
    sp = _resolve_session_path(cfg.get("session_file", str(SESSION_FILE)))

    if headless:
        raise RuntimeError("BOSS 需要非 headless 模式")

    # ===== 方案A: 配置了 CDP URL → 直接连接 =====
    cdp_url = cfg.get("cdp_url", "").strip()
    if cdp_url:
        _log(f"🔗 CDP: {cdp_url}")
        try:
            browser = await pw.chromium.connect_over_cdp(cdp_url)
            ctx = browser.contexts[0] if browser.contexts else await browser.new_context(viewport={"width": 1440, "height": 900})
            await ctx.add_init_script(PRELOAD_STEALTH)  # 先注入反检测，再创建页面
            page = await _get_or_create_page(ctx)
            page = await _prepare_start_page(page, config)
            _log("✅ CDP 就绪")
            return browser, ctx, page
        except Exception as e:
            _log(f"   ⚠️ 配置的 CDP 不可用，改为启动真实浏览器: {e}")

    # ===== 方案B: 已有 Chrome 调试端口 → 直接连接 =====
    for port in range(9222, 9231):
        try:
            if not _cdp_has_boss_page(port):
                continue
            resp = urlopen(f"http://127.0.0.1:{port}/json/version", timeout=1)
            if json.loads(resp.read()).get("webSocketDebuggerUrl"):
                _log(f"🔗 已有 Chrome 端口: {port}")
                browser = await pw.chromium.connect_over_cdp(f"http://127.0.0.1:{port}")
                ctx = browser.contexts[0] if browser.contexts else await browser.new_context(viewport={"width": 1440, "height": 900})
                await ctx.add_init_script(PRELOAD_STEALTH)
                page = await _get_or_create_page(ctx)
                page = await _prepare_start_page(page, config)
                _log("✅ 就绪")
                return browser, ctx, page
        except Exception:
            continue

    # ===== 方案C: 自动启动 Chrome + CDP（推荐路径）=====
    browser = await _launch_chrome_and_connect(pw, config)
    if browser:
        # 恢复 session
        if os.path.exists(sp):
            try:
                ctx = await browser.new_context(
                    storage_state=sp,
                    viewport={"width": 1440, "height": 900},
                )
                _log("📂 session 已恢复")
            except Exception:
                os.remove(sp)
                ctx = await browser.new_context(viewport={"width": 1440, "height": 900})
        else:
            ctx = await browser.new_context(viewport={"width": 1440, "height": 900})

        await ctx.add_init_script(PRELOAD_STEALTH)
        page = await _get_or_create_page(ctx)
        page = await _prepare_start_page(page, config)
        _log("✅ 真实 Chrome + CDP 模式就绪")
        return browser, ctx, page

    # ===== 方案D: Playwright 启动（最后回退）=====
    _log("⚠️ 回退到 Playwright 启动模式")

    for channel in ["chrome", "msedge", None]:
        try:
            opts = {
                "headless": headless,
                "channel": channel,
                "args": [
                    "--window-size=1440,900",
                    "--disable-blink-features=AutomationControlled",
                    "--no-sandbox",
                ]
            }
            browser = await pw.chromium.launch(**opts)
            _log(f"✅ 浏览器: {channel or 'chromium'}")
            break
        except Exception:
            if channel is None:
                raise
            continue

    if os.path.exists(sp):
        try:
            ctx = await browser.new_context(storage_state=sp, viewport={"width": 1440, "height": 900})
            _log("📂 session")
        except Exception:
            os.remove(sp)
            ctx = await browser.new_context(viewport={"width": 1440, "height": 900})
    else:
        ctx = await browser.new_context(viewport={"width": 1440, "height": 900})

    page = await ctx.new_page()
    _log("✅ 就绪")
    return browser, ctx, page


async def save_session(context: BrowserContext, path: Optional[str] = None):
    p = path or str(SESSION_FILE)
    Path(p).parent.mkdir(parents=True, exist_ok=True)
    try:
        s = await context.storage_state()
        with open(p, "w", encoding="utf-8") as f:
            json.dump(s, f, ensure_ascii=False, indent=2)
        _log(f"💾 session ({len(s.get('cookies',[]))} cookies)")
    except Exception as e:
        _log(f"⚠️ 保存失败: {e}")


async def close_browser(browser: Browser):
    if getattr(browser, "_keep_open", False):
        _log("ℹ️ 浏览器保持打开，供你继续登录或检查页面")
        return
    try:
        await browser.close()
    except Exception:
        pass


async def wait_for_page_ready(page: Page, timeout: int = 15) -> bool:
    for _ in range(timeout * 2):
        try:
            if await page.evaluate("() => !!document.body && document.body.children.length>0"):
                return True
        except Exception:
            pass
        await asyncio.sleep(0.5)
    return False


async def safe_navigate(page: Page, url: str, timeout: int = 30000) -> bool:
    try:
        await page.goto(url, wait_until="load", timeout=timeout)
        await asyncio.sleep(2)
        return True
    except Exception as e:
        _log(f"   ⚠️ 导航失败: {e}")
        return False
