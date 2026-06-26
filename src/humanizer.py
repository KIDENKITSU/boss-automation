"""
拟人行为模拟模块 v2.0
=====================
整合自 boss_batch_push 的反检测模式 + 原有拟人化策略。

新增能力：
  - PushLock：请求锁（防止并发触发风控）
  - retry_with_backoff：指数退避重试装饰器
  - normal_delay_v2：正态分布延时（更接近真人）
  - random_micro_pause：操作间微停顿
  - 安全时段检查 v2（含自动等待）
  - 贝塞尔鼠标移动 + 随机浏览（保留 v1 功能）
"""

import asyncio
import random
import time
import math
from datetime import datetime, timedelta
from typing import Optional, Callable, Awaitable


# ========== 延时函数 ==========

async def random_delay(min_seconds: float, max_seconds: float) -> float:
    """均匀分布随机延迟"""
    t = random.uniform(min_seconds, max_seconds)
    await asyncio.sleep(t)
    return t


def random_delay_sync(min_seconds: float, max_seconds: float) -> float:
    """同步版随机延迟（仅限非异步上下文）"""
    t = random.uniform(min_seconds, max_seconds)
    time.sleep(t)
    return t


async def normal_delay(mean: float, std: float, min_val: float = 0.3) -> float:
    """
    正态分布延迟 — 更接近人类操作间隔。
    大部分延时集中在 mean±std 范围，偶有离群值。
    """
    t = max(min_val, random.gauss(mean, std))
    await asyncio.sleep(t)
    return t


async def micro_pause():
    """微停顿 (50-200ms)，模拟阅读/思考间隙"""
    await asyncio.sleep(random.uniform(0.05, 0.2))


async def action_delay(base_min: float = 2.0, base_max: float = 6.0):
    """
    操作间延迟 — 正态分布 + 偶尔长停顿。
    90% 概率：正态分布（均值 4s，标准差 1.2s）
    10% 概率：长停顿 8-15s（模拟接电话/喝水）
    """
    if random.random() < 0.1:
        t = random.uniform(8, 15)
    else:
        t = max(base_min, random.gauss((base_min + base_max) / 2, (base_max - base_min) / 3))
    await asyncio.sleep(t)
    return t


# ========== 请求锁（PushLock） ==========
# 从 boss_batch_push 的锁模式迁移而来
# 防止同时发起多个 API 请求触发风控

class PushLock:
    """
    异步请求锁 — 确保同一时刻只有一个操作在进行。

    用法：
        lock = PushLock()
        async with lock:
            await api.favorite_geek(...)
    """

    def __init__(self, poll_interval: float = 0.8):
        self._locked = False
        self._current_holder = ""
        self._poll_interval = poll_interval

    @property
    def is_locked(self) -> bool:
        return self._locked

    async def acquire(self, holder: str = "", timeout: float = 30.0) -> bool:
        """
        获取锁。如果已被占用，轮询等待直到释放或超时。

        Args:
            holder: 锁持有者标识（用于日志）
            timeout: 超时秒数

        Returns:
            True=获取成功, False=超时
        """
        waited = 0.0
        while self._locked and waited < timeout:
            await asyncio.sleep(self._poll_interval)
            waited += self._poll_interval

        if self._locked:
            return False

        self._locked = True
        self._current_holder = holder
        return True

    def release(self):
        """释放锁"""
        self._locked = False
        self._current_holder = ""


# 全局请求锁实例（跨模块共享）
_global_lock = PushLock()


def get_global_lock() -> PushLock:
    return _global_lock


# ========== 重试机制 ==========

async def retry_with_backoff(
    func: Callable[..., Awaitable],
    *args,
    max_retries: int = 3,
    base_delay: float = 1.0,
    max_delay: float = 30.0,
    backoff_factor: float = 2.0,
    retryable_exceptions: tuple = (Exception,),
    on_retry: Optional[Callable] = None,
    **kwargs,
):
    """
    指数退避重试 — 从 boss_batch_push 的 retry 模式迁移。

    Args:
        func: 异步可调用对象
        max_retries: 最大重试次数（不含首次）
        base_delay: 基础延时秒数
        max_delay: 最大延时秒数
        backoff_factor: 退避因子
        retryable_exceptions: 可重试的异常类型
        on_retry: 重试回调 (attempt, error, delay) -> None

    Returns:
        func 的返回值

    Raises:
        最后一次尝试的异常
    """
    last_error = None

    for attempt in range(max_retries + 1):
        try:
            return await func(*args, **kwargs)
        except retryable_exceptions as e:
            last_error = e
            if attempt >= max_retries:
                raise

            delay = min(base_delay * (backoff_factor ** attempt), max_delay)
            jitter = random.uniform(0, delay * 0.3)
            total_delay = delay + jitter

            if on_retry:
                on_retry(attempt + 1, e, total_delay)

            await asyncio.sleep(total_delay)


# ========== 贝塞尔曲线鼠标移动 ==========

def _bezier_point(p0, p1, p2, p3, t: float):
    """三次贝塞尔曲线上的点"""
    u = 1 - t
    x = u**3 * p0[0] + 3*u**2*t * p1[0] + 3*u*t**2 * p2[0] + t**3 * p3[0]
    y = u**3 * p0[1] + 3*u**2*t * p1[1] + 3*u*t**2 * p2[1] + t**3 * p3[1]
    return (x, y)


def _jitter(val: float, amplitude: float = 3.0) -> float:
    """随机抖动，模拟手抖"""
    return val + random.uniform(-amplitude, amplitude)


async def human_mouse_move(page, target_x: float, target_y: float, steps: int = 40):
    """
    贝塞尔曲线鼠标移动 — 模拟真实手部轨迹。
    轨迹加入 ease-out + 随机抖动。
    """
    try:
        viewport = page.viewport_size
        if viewport is None:
            await page.mouse.move(target_x, target_y)
            return

        start_x = random.uniform(100, viewport["width"] - 100)
        start_y = random.uniform(80, viewport["height"] - 80)

        cp1_x = start_x + random.uniform(-100, 100)
        cp1_y = start_y + random.uniform(-50, 50)
        cp2_x = target_x + random.uniform(-80, 80)
        cp2_y = target_y + random.uniform(-40, 40)

        for i in range(steps + 1):
            t = i / steps
            t_eased = math.sin(t * math.pi / 2)  # ease-out
            x, y = _bezier_point(
                (start_x, start_y), (cp1_x, cp1_y),
                (cp2_x, cp2_y), (target_x, target_y),
                t_eased
            )
            await page.mouse.move(_jitter(x, 2), _jitter(y, 2))
            await page.wait_for_timeout(random.randint(5, 15))
    except Exception:
        await page.mouse.move(target_x, target_y)


async def human_click(page, selector: str, move_steps: int = 35) -> bool:
    """
    模拟人类点击：先贝塞尔移动鼠标再点击。
    支持 CSS 选择器和 Playwright 文本选择器。
    """
    try:
        element = await page.wait_for_selector(selector, timeout=10000)
        if element is None:
            return False
        box = await element.bounding_box()
        if box is None:
            # 尝试直接点击
            await element.click()
            return True

        target_x = box["x"] + box["width"] * random.uniform(0.3, 0.7)
        target_y = box["y"] + box["height"] * random.uniform(0.3, 0.7)

        await human_mouse_move(page, target_x, target_y, steps=move_steps)
        await page.wait_for_timeout(random.randint(50, 200))
        await page.mouse.click(target_x, target_y)
        return True
    except Exception:
        return False


# ========== 滚动模拟 ==========

async def human_scroll(page, direction: str = "down", amount: Optional[int] = None):
    """
    分段滚动 — 模拟鼠标滚轮逐段滚动。
    """
    viewport = page.viewport_size
    if viewport is None:
        return

    if amount is None:
        amount = random.randint(100, min(400, viewport["height"] // 2))

    if direction == "up":
        amount = -amount

    segment_count = random.randint(3, 8)
    per_segment = amount // segment_count
    for _ in range(segment_count):
        try:
            await page.mouse.wheel(0, per_segment + random.randint(-20, 20))
            await page.wait_for_timeout(random.randint(15, 40))
        except Exception:
            break


async def random_browse_behavior(page):
    """随机浏览行为：微滚动 + 鼠标游走 + 偶尔长时间停留"""
    r = random.random()
    if r < 0.25:
        await human_scroll(page, "down", random.randint(50, 200))
    elif r < 0.4:
        try:
            viewport = page.viewport_size
            if viewport:
                x = random.uniform(200, viewport["width"] - 200)
                y = random.uniform(100, viewport["height"] - 100)
                await page.mouse.move(x, y)
                await page.wait_for_timeout(random.randint(200, 800))
        except Exception:
            pass
    elif r < 0.45:
        # 长停留：模拟阅读
        await asyncio.sleep(random.uniform(3, 8))


# ========== 安全时段检查 ==========

def is_safe_hour(safe_hours: list[str]) -> bool:
    """检查当前时间是否在安全时段内"""
    now = datetime.now().time()
    for slot in safe_hours:
        start_str, end_str = slot.split("-")
        start_h, start_m = map(int, start_str.split(":"))
        end_h, end_m = map(int, end_str.split(":"))

        start = datetime.now().replace(hour=start_h, minute=start_m, second=0).time()
        end = datetime.now().replace(hour=end_h, minute=end_m, second=0).time()

        if start <= now <= end:
            return True
    return False


async def wait_until_safe_hour(safe_hours: list[str]):
    """等待直到进入安全时段"""
    if is_safe_hour(safe_hours):
        return

    print(f"\n⏰ 当前不在安全时段，将等待到下一个安全时段开始...")
    now = datetime.now()

    for slot in safe_hours:
        start_str, _ = slot.split("-")
        start_h, start_m = map(int, start_str.split(":"))
        target = now.replace(hour=start_h, minute=start_m, second=0, microsecond=0)
        if target <= now:
            target += timedelta(days=1)

        wait_seconds = (target - now).total_seconds()
        if wait_seconds > 0:
            print(f"   等待到 {target.strftime('%H:%M')}（约 {wait_seconds/60:.0f} 分钟）...")
            await asyncio.sleep(min(wait_seconds, 3600))
            return

    print("   无法确定安全时段，等待1小时后重试...")
    await asyncio.sleep(3600)


# ========== 会话健康监控 ==========
# 借鉴 boss-mcp-assistant 的 boss_chat_health_check 模式

async def monitor_session_health(page) -> dict:
    """
    检查浏览器会话是否健康。
    应在长时间操作的批次间周期性调用。

    Returns:
        {
            "ok": bool,
            "reason": str,
            "suggested_action": str,
            "url": str,
        }
    """
    try:
        url = page.url

        # 1. 检查是否被重定向到登录页
        if "login" in url.lower() or "register" in url.lower():
            return {
                "ok": False,
                "reason": "会话已过期，被重定向到登录页",
                "suggested_action": "请重新登录后使用 --resume 续跑",
                "url": url,
            }

        # 2. 检查是否出现验证码/滑块页面
        page_text = ""
        try:
            page_text = await page.evaluate("() => document.body?.innerText || ''")
        except Exception:
            pass

        captcha_keywords = ["验证码", "滑块验证", "请完成安全验证", "检测到异常流量", "人机验证"]
        for kw in captcha_keywords:
            if kw in page_text:
                return {
                    "ok": False,
                    "reason": f"检测到验证码/安全验证页面: {kw}",
                    "suggested_action": "请在浏览器中手动完成验证，然后脚本会自动继续",
                    "url": url,
                }

        # 3. 检查是否 zhipin.com 页面正常
        if "zhipin.com" not in url.lower():
            return {
                "ok": False,
                "reason": f"当前不在 BOSS直聘页面: {url[:60]}",
                "suggested_action": "浏览器可能被导航到其他页面，请检查",
                "url": url,
            }

        # 4. 页面是否正常加载
        try:
            is_ready = await page.evaluate("() => !!document.body && document.readyState === 'complete'")
            if not is_ready:
                return {
                    "ok": False,
                    "reason": "页面未完全加载（document.body 不可用）",
                    "suggested_action": "等待页面加载完成或刷新页面",
                    "url": url,
                }
        except Exception:
            return {
                "ok": False,
                "reason": "无法读取页面状态（浏览器可能崩溃）",
                "suggested_action": "检查浏览器窗口是否仍打开",
                "url": url,
            }

        return {
            "ok": True,
            "reason": "会话健康",
            "suggested_action": "",
            "url": url,
        }

    except Exception as e:
        return {
            "ok": False,
            "reason": f"健康检查异常: {e}",
            "suggested_action": "检查浏览器是否仍在运行",
            "url": str(getattr(page, 'url', 'unknown')),
        }
