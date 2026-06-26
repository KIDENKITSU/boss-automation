"""Step 1: Open fresh Chrome, go to zhipin.com, wait for manual login."""
import asyncio, sys, os, json
from playwright.async_api import async_playwright
from pathlib import Path
from urllib.parse import urlparse

import yaml

PROJECT = Path(__file__).resolve().parent


def _configured_cdp_port(default=9223):
    try:
        with open(PROJECT / "config.yaml", "r", encoding="utf-8") as f:
            config = yaml.safe_load(f) or {}
        cdp_url = (config.get("browser") or {}).get("cdp_url") or ""
        parsed = urlparse(cdp_url)
        return parsed.port or default
    except Exception:
        return default

async def main():
    pw = await async_playwright().start()

    # Launch Chrome fresh
    import subprocess, time
    chrome = None
    for p in [
        os.path.join(os.environ.get("PROGRAMFILES", "C:\\Program Files"), "Google\\Chrome\\Application\\chrome.exe"),
        os.path.join(os.environ.get("PROGRAMFILES(X86)", "C:\\Program Files (x86)"), "Google\\Chrome\\Application\\chrome.exe"),
        os.path.join(os.environ.get("PROGRAMFILES", "C:\\Program Files"), "Microsoft\\Edge\\Application\\msedge.exe"),
        os.path.join(os.environ.get("PROGRAMFILES(X86)", "C:\\Program Files (x86)"), "Microsoft\\Edge\\Application\\msedge.exe"),
    ]:
        if os.path.exists(p):
            chrome = p
            break

    if not chrome:
        print("Chrome/Edge not found!")
        return

    profile = str(PROJECT / "data" / "chrome_profile")
    os.makedirs(profile, exist_ok=True)

    port = _configured_cdp_port()
    print(f"Launching: {chrome}")
    print(f"CDP port: {port}")
    subprocess.Popen(
        [chrome, f"--remote-debugging-port={port}", f"--user-data-dir={profile}",
         "--window-size=1440,900", "--no-first-run", "--no-default-browser-check",
         "about:blank"],  # 空白首页，避免 Edge/MSN 新标签页拦截导航
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL
    )

    # Wait for CDP
    import urllib.request
    for i in range(30):
        time.sleep(1)
        try:
            urllib.request.urlopen(f"http://127.0.0.1:{port}/json/version", timeout=1)
            print(f"CDP ready after {i+1}s")
            break
        except:
            continue

    browser = await pw.chromium.connect_over_cdp(f"http://127.0.0.1:{port}")
    print("Connected!")

    # 关键：先注入反检测脚本，再创建页面
    ctx = browser.contexts[0] if browser.contexts else await browser.new_context(viewport={"width": 1440, "height": 900})
    await ctx.add_init_script("""
        Object.defineProperty(navigator, 'webdriver', { get: () => false });
    """)
    page = await ctx.new_page()

    # Navigate ONCE to zhipin.com using JavaScript (bypasses Edge interception)
    print(f"Current URL: {page.url}")
    print("Going to zhipin.com via JS navigation...")
    try:
        await page.evaluate("window.location.href = 'https://www.zhipin.com'")
    except Exception as e:
        print(f"JS navigation issue: {e}")
    # Also try goto as fallback
    try:
        await page.goto("https://www.zhipin.com", wait_until="commit", timeout=15000)
    except Exception:
        pass

    await asyncio.sleep(3)
    print(f"URL now: {page.url}")

    # Save session
    session_file = str(PROJECT / "data" / "session.json")
    state = await ctx.storage_state()
    with open(session_file, "w", encoding="utf-8") as f:
        json.dump(state, f, ensure_ascii=False, indent=2)

    # Check BST cookie
    cookies = await ctx.cookies()
    bst = [c for c in cookies if c["name"] == "bst"]
    if bst:
        print(f"[OK] BST cookie found! Logged in.")
    else:
        print(f"[WAIT] No BST cookie yet. {len(cookies)} cookies total.")
        # Print cookie names for debug
        for c in cookies[:5]:
            print(f"  cookie: {c['name']} = {c['value'][:20]}...")

    print(f"\nBrowser is open at: {page.url}")
    print("Please login manually if needed.")
    print("Then run the next step.")

    await pw.stop()

asyncio.run(main())
