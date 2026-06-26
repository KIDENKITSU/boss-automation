"""Quick: save current session from existing Chrome"""
import asyncio, json, os, urllib.request
from playwright.async_api import async_playwright
from pathlib import Path

async def main():
    pw = await async_playwright().start()
    for port in range(9222, 9231):
        try:
            urllib.request.urlopen(f"http://127.0.0.1:{port}/json/version", timeout=1)
            browser = await pw.chromium.connect_over_cdp(f"http://127.0.0.1:{port}")
            ctx = browser.contexts[0]
            sp = str(Path(__file__).resolve().parent / "data" / "session.json")
            sp_dir = Path(sp).parent
            sp_dir.mkdir(parents=True, exist_ok=True)
            state = await ctx.storage_state()
            with open(sp, "w", encoding="utf-8") as f:
                json.dump(state, f, ensure_ascii=False, indent=2)
            cookies = await ctx.cookies()
            bst = [c for c in cookies if c["name"] == "bst"]
            print(f"[OK] Session saved: {len(cookies)} cookies, BST={'YES' if bst else 'NO'}")
            await pw.stop()
            return
        except Exception as e:
            continue
    print("No Chrome found")

asyncio.run(main())
