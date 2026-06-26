"""
预检模块 (Pre-flight Health Check)
===================================
借鉴 boss-agent-cli 的 `boss doctor` 命令模式。
在自动化运行前检查所有前置条件是否满足。
"""

import sys
import os
import json
import subprocess
from pathlib import Path
from datetime import datetime, timezone


# ========== 检查结果类型 ==========

class CheckResult:
    def __init__(self, name: str, passed: bool, level: str, message: str, fix: str = ""):
        self.name = name
        self.passed = passed
        self.level = level  # "critical", "warning", "info"
        self.message = message
        self.fix = fix


# ========== 各项检查 ==========

def _check_python_version() -> CheckResult:
    """检查 Python 版本 >= 3.10"""
    v = sys.version_info
    ok = v.major >= 3 and v.minor >= 10
    return CheckResult(
        name="Python 版本",
        passed=ok,
        level="critical",
        message=f"Python {v.major}.{v.minor}.{v.micro}" if ok else f"Python {v.major}.{v.minor} < 3.10",
        fix="安装 Python 3.10+ : https://python.org/downloads/" if not ok else ""
    )


def _check_playwright() -> CheckResult:
    """检查 playwright 库是否安装"""
    try:
        import playwright
        version = getattr(playwright, '__version__', 'unknown')
        return CheckResult(
            name="Playwright 库",
            passed=True,
            level="critical",
            message=f"playwright {version}"
        )
    except ImportError:
        return CheckResult(
            name="Playwright 库",
            passed=False,
            level="critical",
            message="未安装 playwright",
            fix="pip install playwright"
        )


def _check_chromium() -> CheckResult:
    """检查 Chromium 浏览器是否已安装到 Playwright"""
    try:
        from playwright.sync_api import sync_playwright
        with sync_playwright() as p:
            try:
                browser = p.chromium.launch(headless=True)
                browser.close()
                return CheckResult(
                    name="Chromium 浏览器",
                    passed=True,
                    level="critical",
                    message="Chromium 可用"
                )
            except Exception:
                return CheckResult(
                    name="Chromium 浏览器",
                    passed=False,
                    level="critical",
                    message="Chromium 未安装到 Playwright",
                    fix="playwright install chromium"
                )
    except Exception as e:
        return CheckResult(
            name="Chromium 浏览器",
            passed=False,
            level="critical",
            message=str(e),
            fix="playwright install chromium"
        )


def _check_playwright_stealth() -> CheckResult:
    """检查 playwright-stealth 是否安装"""
    try:
        import playwright_stealth
        return CheckResult(
            name="playwright-stealth",
            passed=True,
            level="warning",
            message="已安装"
        )
    except ImportError:
        return CheckResult(
            name="playwright-stealth",
            passed=True,  # 非致命
            level="warning",
            message="未安装（隐身防护降级）",
            fix="pip install playwright-stealth"
        )


def _check_config(config: dict) -> CheckResult:
    """检查 config.yaml 有效性"""
    if not config:
        return CheckResult(
            name="配置文件",
            passed=False,
            level="critical",
            message="config.yaml 为空或加载失败",
            fix="检查 config.yaml 文件格式"
        )

    required = ["browser", "urls", "filters", "bookmark", "safety"]
    missing = [k for k in required if k not in config]

    if missing:
        return CheckResult(
            name="配置文件",
            passed=False,
            level="critical",
            message=f"缺少必填项: {missing}",
            fix="参考 README.md 补全配置"
        )

    return CheckResult(
        name="配置文件",
        passed=True,
        level="critical",
        message=f"已加载 ({len(config)} 个顶级配置项)"
    )


def _check_network() -> CheckResult:
    """检查是否能访问 BOSS直聘"""
    import urllib.request
    import urllib.error

    try:
        req = urllib.request.Request("https://www.zhipin.com", headers={
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"
        })
        resp = urllib.request.urlopen(req, timeout=10)
        if resp.status == 200:
            return CheckResult(
                name="网络连接 (zhipin.com)",
                passed=True,
                level="critical",
                message=f"HTTP {resp.status}"
            )
        else:
            return CheckResult(
                name="网络连接 (zhipin.com)",
                passed=False,
                level="critical",
                message=f"HTTP {resp.status}",
                fix="检查网络/VPN 连接"
            )
    except Exception as e:
        return CheckResult(
            name="网络连接 (zhipin.com)",
            passed=False,
            level="critical",
            message=str(e)[:80],
            fix="检查网络/VPN 连接"
        )


def _check_session(session_path: str) -> CheckResult:
    """检查 session.json 状态"""
    path = Path(session_path)
    if not path.exists():
        return CheckResult(
            name="登录会话",
            passed=True,  # 非致命，会重新登录
            level="warning",
            message="无已有会话文件（将需要重新登录）"
        )

    try:
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
        cookies = data.get("cookies", [])
        cookie_count = len(cookies)

        # 检查 cookie 是否过期
        now = datetime.now(timezone.utc)
        expired = 0
        for ck in cookies:
            expires = ck.get("expires", 0)
            if expires > 0:
                exp_dt = datetime.fromtimestamp(expires, tz=timezone.utc)
                if exp_dt < now:
                    expired += 1

        if cookie_count == 0:
            return CheckResult(
                name="登录会话",
                passed=True,
                level="warning",
                message="会话文件存在但无 cookies（需重新登录）"
            )
        elif expired > cookie_count * 0.5:
            return CheckResult(
                name="登录会话",
                passed=True,
                level="warning",
                message=f"{cookie_count} cookies, {expired} 已过期（可能需重新登录）"
            )
        else:
            return CheckResult(
                name="登录会话",
                passed=True,
                level="info",
                message=f"{cookie_count} cookies ({expired} expired)"
            )
    except Exception as e:
        return CheckResult(
            name="登录会话",
            passed=True,
            level="warning",
            message=f"会话文件读取失败: {e}"
        )


def _check_disk_space() -> CheckResult:
    """检查磁盘空间（Windows）"""
    try:
        # 检查项目所在盘符的可用空间
        drive = str(Path(__file__).resolve().drive or "C:")
        if sys.platform == "win32":
            import ctypes
            free = ctypes.c_ulonglong(0)
            total = ctypes.c_ulonglong(0)
            ctypes.windll.kernel32.GetDiskFreeSpaceExW(
                ctypes.c_wchar_p(drive), None, ctypes.pointer(total), ctypes.pointer(free)
            )
            free_gb = free.value / (1024**3)
            ok = free_gb > 1
            return CheckResult(
                name=f"磁盘空间 ({drive})",
                passed=ok,
                level="warning",
                message=f"可用 {free_gb:.1f} GB" if ok else f"仅剩 {free_gb:.1f} GB",
                fix="清理磁盘空间" if not ok else ""
            )
    except Exception:
        pass

    return CheckResult(
        name="磁盘空间",
        passed=True,
        level="info",
        message="跳过检查"
    )


# ========== 主入口 ==========

def run_health_checks(config: dict, session_path: str = None) -> tuple[bool, list[CheckResult]]:
    """
    运行所有预检。

    Args:
        config: 已加载的 YAML 配置
        session_path: session.json 路径

    Returns:
        (all_critical_passed, [CheckResult, ...])
    """
    if session_path is None:
        session_path = str(Path(__file__).resolve().parent.parent / "data" / "session.json")

    checks = [
        _check_python_version(),
        _check_playwright(),
        _check_chromium(),
        _check_playwright_stealth(),
        _check_config(config),
        _check_network(),
        _check_session(session_path),
        _check_disk_space(),
    ]

    all_critical_ok = all(
        c.passed for c in checks if c.level == "critical"
    )

    return all_critical_ok, checks


def print_health_report(checks: list[CheckResult]):
    """打印预检报告"""
    print("\n" + "=" * 60)
    print("  🔍 环境预检")
    print("=" * 60)

    for c in checks:
        icon = "✅" if c.passed else ("⚠️" if c.level == "warning" else "❌")
        level_tag = f"[{c.level.upper()}]" if not c.passed else ""
        print(f"  {icon} {c.name:<25} {level_tag} {c.message}")

    # 汇总
    failed_critical = [c for c in checks if not c.passed and c.level == "critical"]
    failed_warning = [c for c in checks if not c.passed and c.level == "warning"]

    print("-" * 60)

    if failed_critical:
        print(f"\n  ❌ {len(failed_critical)} 项致命检查未通过，无法继续：")
        for c in failed_critical:
            print(f"     - {c.name}: {c.message}")
            if c.fix:
                print(f"       🔧 修复: {c.fix}")
        print("\n  请修复上述问题后重新运行。\n")
        return False

    if failed_warning:
        print(f"\n  ⚠️ {len(failed_warning)} 项警告（不影响运行）：")
        for c in failed_warning:
            print(f"     - {c.name}: {c.message}")

    passed = len([c for c in checks if c.passed])
    print(f"\n  ✅ {passed}/{len(checks)} 项检查通过，可以开始运行。\n")
    return True
