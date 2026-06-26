"""Simple test: navigate once, wait, read DOM only"""
import asyncio, json, os, sys
from pathlib import Path
from playwright.async_api import async_playwright
import urllib.request

async def main():
    pw = await async_playwright().start()

    # Connect to existing Chrome
    port = None
    for p in range(9222, 9231):
        try:
            urllib.request.urlopen(f"http://127.0.0.1:{p}/json/version", timeout=1)
            port = p
            break
        except Exception:
            continue

    if not port:
        print("No Chrome debug port found. Start Chrome with --remote-debugging-port=9222")
        return

    browser = await pw.chromium.connect_over_cdp(f"http://127.0.0.1:{port}")
    print(f"[OK] Connected to Chrome (port {port})")

    # Use existing context/page
    contexts = browser.contexts
    ctx = contexts[0] if contexts else await browser.new_context(viewport={"width": 1440, "height": 900})
    pages = ctx.pages
    page = pages[0] if pages else await ctx.new_page()

    print(f"Current URL: {page.url}")

    # Navigate ONCE to recommend page
    print("Navigating to recommend page...")
    try:
        await page.goto("https://www.zhipin.com/web/chat/recommend", wait_until="domcontentloaded", timeout=20000)
    except Exception as e:
        print(f"Navigation error: {e}")

    print(f"URL after nav: {page.url}")

    # Wait 15 seconds, do NOTHING else - just monitor
    print("Waiting 15 seconds (no API calls, no clicks)...")
    for i in range(15):
        await asyncio.sleep(1)
        try:
            text_len = await page.evaluate("() => document.body ? document.body.innerText.length : 0")
            print(f"  {i+1}s: text_len={text_len} url_stable={page.url[:60]}")
        except Exception as e:
            print(f"  {i+1}s: ERROR={e}")

    # Read DOM content (no API calls, no fetch)
    print("\nReading page content...")
    try:
        info = await page.evaluate("""
            () => {
                const body = document.body;
                return {
                    url: location.href,
                    textLength: body ? body.innerText.length : 0,
                    text: body ? body.innerText.substring(0, 2000) : '',
                    cardCount: document.querySelectorAll('[class*="card"]').length,
                    geekLinks: document.querySelectorAll('a[href*="geek"]').length,
                };
            }
        """)
        print(f"  URL: {info['url']}")
        print(f"  Text length: {info['textLength']}")
        print(f"  Card elements: {info['cardCount']}")
        print(f"  Geek links: {info['geekLinks']}")
        print(f"  First 500 chars of text:")
        print(info['text'][:500])
    except Exception as e:
        print(f"  Read failed: {e}")

    print("\n[DONE] Test complete. Browser stays open.")
    await pw.stop()

if __name__ == "__main__":
    asyncio.run(main())
