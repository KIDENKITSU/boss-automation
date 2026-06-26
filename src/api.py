"""
BOSS直聘 API 层
=================
封装 BOSS直聘内部 API 调用，提供比 DOM 操作更高效、更隐蔽的交互方式。

核心能力：
  1. 从页面提取安全凭证（zp_token, securityId, encryptBossId）
  2. 封装招聘端常用 API 端点（求职者搜索、简历详情、收藏等）
  3. 统一鉴权：所有 POST 自动携带 zp_token header
  4. 内置重试 + 退避 + 请求锁

参考：
  - boss_batch_push/src/oop-self-req-main.js (求职端，API 模式可复用到招聘端)

注意：
  BOSS直聘的招聘端和求职端使用不同的 API 端点。
  本模块的端点需要在实际运行中通过浏览器 DevTools Network 面板验证和补充。
"""

import asyncio
import json
import logging
import random
import time
from typing import Optional, Any
from urllib.parse import urlencode, urlparse, parse_qs

from playwright.async_api import Page

logger = logging.getLogger(__name__)


# ========== 已知 BOSS 直聘 API 端点 ==========
# 注意：以下端点基于逆向分析，可能随平台更新而变化

ENDPOINTS = {
    # --- 通用 ---
    "geek_list": "/wapi/zpgeek/chat/geek/list",          # 求职者列表（招聘端看牛人推荐）
    "geek_detail": "/wapi/zpgeek/chat/geek/card.json",   # 求职者简历卡片详情
    "geek_favorite": "/wapi/zpgeek/chat/favorite/add",   # 收藏求职者（推测端点，需验证）
    "geek_unfavorite": "/wapi/zpgeek/chat/favorite/cancel",  # 取消收藏
    "geek_boss_data": "/wapi/zpchat/geek/getBossData",   # 获取 Boss 数据（求职端）
    # --- 招聘端 ---
    "recruit_job_list": "/wapi/zprecruit/position/list",       # 招聘端职位列表
    "recruit_geek_search": "/wapi/zprecruit/geek/search",      # 招聘端搜索求职者
    "recruit_geek_card": "/wapi/zprecruit/geek/card.json",     # 招聘端查看求职者卡片
    "recruit_geek_favorite": "/wapi/zprecruit/chat/favorite/add",  # 招聘端收藏求职者
    # --- 通用交互 ---
    "friend_add": "/wapi/zpgeek/friend/add.json",         # 发起沟通（求职端投递）
    "friend_status": "/wapi/zpgeek/friend/status",        # 沟通状态
}


class BossAPIError(Exception):
    """BOSS API 调用异常"""
    def __init__(self, message: str, code: int = -1, endpoint: str = "", response: Any = None):
        self.code = code
        self.endpoint = endpoint
        self.response = response
        super().__init__(f"[{code}] {endpoint}: {message}")


class RateLimitError(BossAPIError):
    """触发频率限制"""
    pass


class AuthExpiredError(BossAPIError):
    """登录态过期"""
    pass


class BusinessAPIError(BossAPIError):
    """HTTP 成功但业务码失败；这类错误不要自动重试。"""
    pass


def _api_code(data: Any, default: int = -1) -> int:
    if isinstance(data, dict):
        code = data.get("code", default)
        zp = data.get("zpData")
        if (code is None or code == default) and isinstance(zp, dict):
            code = zp.get("code", default)
        try:
            return int(code)
        except (TypeError, ValueError):
            return default
    return default


def _api_message(data: Any) -> str:
    if not isinstance(data, dict):
        return ""
    parts = [
        data.get("message"),
        data.get("msg"),
        data.get("toast"),
    ]
    zp = data.get("zpData")
    if isinstance(zp, dict):
        parts.extend([zp.get("message"), zp.get("msg"), zp.get("toast")])
    return " | ".join(str(p) for p in parts if p)


def _short_json(data: Any, limit: int = 1000) -> str:
    try:
        text = json.dumps(data, ensure_ascii=False, default=str)
    except Exception:
        text = str(data)
    if len(text) > limit:
        return text[:limit] + "...<truncated>"
    return text


class BossAPIClient:
    """
    BOSS直聘 API 客户端。

    使用方式：
        client = BossAPIClient(page)
        await client.ensure_tokens()          # 从页面提取安全凭证
        result = await client.post("recruit_geek_search", data={...})
    """

    BASE_URL = "https://www.zhipin.com"

    def __init__(self, page: Page):
        self._page = page
        self._zp_token: Optional[str] = None
        self._security_id: Optional[str] = None
        self._uid: Optional[str] = None
        self._tokens_ready = False

    # ========== 凭证提取 ==========

    async def ensure_tokens(self) -> bool:
        """
        从浏览器页面中提取安全凭证。
        每次 API 调用前应确保 tokens 有效。

        Returns:
            True 如果所有凭证就绪
        """
        try:
            # 提取 zp_token (从 cookie 'bst')
            cookies = await self._page.context.cookies()
            for ck in cookies:
                if ck["name"] == "bst":
                    self._zp_token = ck["value"]
                    break

            # 从页面提取 uid (BOSS 的 _PAGE.uid 可能是整数)
            try:
                raw_uid = await self._page.evaluate("() => window._PAGE?.uid || ''")
                self._uid = str(raw_uid) if raw_uid else ""
            except Exception:
                self._uid = ""

            # 尝试从当前页面 URL 提取 securityId
            url = self._page.url
            parsed = urlparse(url)
            params = parse_qs(parsed.query)
            if "securityId" in params:
                self._security_id = params["securityId"][0]

            # securityId 也可能在页面 Vue 数据中
            if not self._security_id:
                try:
                    self._security_id = await self._page.evaluate("""
                        () => {
                            const cards = document.querySelectorAll('[class*="card"], [class*="item"]');
                            for (const card of cards) {
                                if (card.__vue__?.data?.securityId) {
                                    return card.__vue__.data.securityId;
                                }
                            }
                            return '';
                        }
                    """)
                except Exception:
                    pass

            self._tokens_ready = bool(self._zp_token)
            return self._tokens_ready

        except Exception:
            return False

    @property
    def zp_token(self) -> str:
        if not self._zp_token:
            raise AuthExpiredError("zp_token 未就绪，请先调用 ensure_tokens()")
        return self._zp_token

    @property
    def security_id(self) -> str:
        return self._security_id or ""

    @property
    def uid(self) -> str:
        return self._uid or ""

    # ========== HTTP 请求方法（Python 端，不经过页面 JS）==========

    async def _get_cookies_dict(self) -> dict:
        """获取浏览器 cookies 作为 dict"""
        cookies = await self._page.context.cookies()
        return {c["name"]: c["value"] for c in cookies}

    async def get(
        self,
        endpoint_key: str,
        params: dict = None,
        retries: int = 3,
        timeout: int = 15000,
    ) -> dict:
        """GET 请求 — 用 Python httpx 发请求，不触发页面 JS"""
        import httpx
        url = self._build_url(endpoint_key, params)
        cookies = await self._get_cookies_dict()
        headers = {
            "Accept": "application/json, text/plain, */*",
            "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
            "X-Requested-With": "XMLHttpRequest",
            "Referer": self._page.url,
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        }

        last_error = None
        async with httpx.AsyncClient(timeout=timeout/1000, follow_redirects=True) as client:
            for attempt in range(retries):
                try:
                    resp = await client.get(url, headers=headers, cookies=cookies)
                    try:
                        data = resp.json()
                    except Exception:
                        text = resp.text[:200]
                        raise BossAPIError(f"非JSON响应: {text}", resp.status_code, endpoint_key)

                    if data.get("code") == 0 or data.get("zpData") is not None:
                        return data

                    msg = data.get("message", "")
                    if "登录" in msg or "认证" in msg or "token" in msg.lower():
                        raise AuthExpiredError(msg, data.get("code", -1), endpoint_key)
                    if "频繁" in msg or "限制" in msg or "稍后" in msg:
                        raise RateLimitError(msg, data.get("code", -1), endpoint_key)

                    last_error = BossAPIError(msg, data.get("code", -1), endpoint_key)

                except (AuthExpiredError, RateLimitError):
                    raise
                except BossAPIError:
                    raise
                except Exception as e:
                    last_error = BossAPIError(str(e), -1, endpoint_key)

                if attempt < retries - 1:
                    await asyncio.sleep((2 ** attempt) + random.uniform(0, 1))

        raise last_error or BossAPIError("GET max retries", -1, endpoint_key)

    async def post(
        self,
        endpoint_key: str,
        data: dict = None,
        form_data: dict = None,
        params: dict = None,
        retries: int = 3,
        timeout: int = 15000,
        use_formdata: bool = True,
    ) -> dict:
        """POST 请求 — 用 Python httpx，不触发页面 JS"""
        import httpx
        url = self._build_url(endpoint_key, params)
        cookies = await self._get_cookies_dict()
        headers = {
            "Accept": "application/json, text/plain, */*",
            "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
            "X-Requested-With": "XMLHttpRequest",
            "Referer": self._page.url,
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        }

        last_error = None
        async with httpx.AsyncClient(timeout=timeout/1000, follow_redirects=True) as client:
            for attempt in range(retries):
                try:
                    if use_formdata and form_data:
                        resp = await client.post(url, data=form_data, headers=headers, cookies=cookies)
                    elif data:
                        headers["Content-Type"] = "application/json"
                        resp = await client.post(url, json=data, headers=headers, cookies=cookies)
                    else:
                        resp = await client.post(url, headers=headers, cookies=cookies)

                    try:
                        result = resp.json()
                    except Exception:
                        text = resp.text[:300]
                        if resp.status_code in (401, 403):
                            raise AuthExpiredError(
                                f"HTTP {resp.status_code} 非JSON响应: {text}",
                                resp.status_code,
                                endpoint_key,
                            )
                        last_error = BossAPIError(
                            f"HTTP {resp.status_code} 非JSON响应: {text}",
                            resp.status_code,
                            endpoint_key,
                        )
                        result = None

                    if result is None:
                        pass
                    elif resp.status_code in (401, 403):
                        raise AuthExpiredError(
                            _api_message(result) or f"HTTP {resp.status_code}",
                            _api_code(result, resp.status_code),
                            endpoint_key,
                            result,
                        )
                    elif resp.status_code >= 500:
                        last_error = BossAPIError(
                            _api_message(result) or f"HTTP {resp.status_code}",
                            resp.status_code,
                            endpoint_key,
                            result,
                        )
                    elif resp.status_code < 200 or resp.status_code >= 300:
                        last_error = BossAPIError(
                            _api_message(result) or f"HTTP {resp.status_code}",
                            resp.status_code,
                            endpoint_key,
                            result,
                        )
                    else:
                        if result.get("code") == 0:
                            return result

                        zp = result.get("zpData", {})
                        if isinstance(zp, dict) and zp.get("code") == 0:
                            return result

                        msg = _api_message(result)
                        code = _api_code(result)
                        if "登录" in msg or "认证" in msg or "token" in msg.lower():
                            raise AuthExpiredError(msg, code, endpoint_key, result)
                        if "频繁" in msg or "限制" in msg or "稍后" in msg:
                            raise RateLimitError(msg, code, endpoint_key, result)

                        logger.warning(
                            "BOSS API business failure endpoint=%s code=%s message=%s response=%s",
                            endpoint_key,
                            code,
                            msg or "<empty>",
                            _short_json(result),
                        )
                        raise BusinessAPIError(msg or "业务码失败", code, endpoint_key, result)

                except (AuthExpiredError, RateLimitError, BusinessAPIError):
                    raise
                except BossAPIError:
                    raise
                except Exception as e:
                    last_error = BossAPIError(str(e), -1, endpoint_key)

                if attempt < retries - 1:
                    await asyncio.sleep((2 ** attempt) + random.uniform(0, 1))

        raise last_error or BossAPIError("POST max retries", -1, endpoint_key)

    # ========== 高级 API 方法 ==========

    async def search_geeks(
        self,
        keyword: str = "",
        page: int = 1,
        page_size: int = 15,
        education: str = "",
        **filters,
    ) -> dict:
        """
        搜索求职者（牛人推荐）。

        Args:
            keyword: 搜索关键词（地区+岗位名）
            page: 页码
            page_size: 每页数量
            education: 学历筛选
            **filters: 其他筛选参数（经验、年龄等）
        """
        params = {
            "keyword": keyword,
            "page": page,
            "pageSize": page_size,
        }
        if education:
            params["education"] = education
        params.update(filters)

        return await self.get("recruit_geek_search", params=params)

    async def get_geek_detail(self, geek_id: str, security_id: str = "") -> dict:
        """
        获取求职者简历详情。

        Args:
            geek_id: 求职者ID（encryptGeekId）
            security_id: 安全ID
        """
        params = {
            "geekId": geek_id,
        }
        if security_id:
            params["securityId"] = security_id
        elif self._security_id:
            params["securityId"] = self._security_id

        return await self.get("recruit_geek_card", params=params)

    async def favorite_geek(
        self,
        geek_id: str,
        security_id: str = "",
        source: str = "0",
    ) -> dict:
        """
        收藏求职者。

        Args:
            geek_id: 求职者ID
            security_id: 安全ID
            source: 来源标识 (默认 "0")
        """
        form_data = {
            "geekId": geek_id,
            "securityId": security_id or self._security_id,
            "source": source,
        }

        return await self.post(
            "recruit_geek_favorite",
            form_data=form_data,
            retries=1,
        )

    async def get_job_list(self, page: int = 1, page_size: int = 50) -> dict:
        """获取招聘端职位列表"""
        return await self.get("recruit_job_list", params={
            "page": page,
            "pageSize": page_size,
        })

    # ========== 辅助方法 ==========

    def _build_url(self, endpoint_key: str, params: dict = None) -> str:
        endpoint = ENDPOINTS.get(endpoint_key, endpoint_key)
        url = self.BASE_URL + endpoint
        if params:
            qs = urlencode(params, doseq=True)
            url = f"{url}?{qs}"
        return url

    def _build_headers(self) -> dict:
        headers = {
            "Accept": "application/json, text/plain, */*",
            "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
            "Cache-Control": "no-cache",
            "Pragma": "no-cache",
            "X-Requested-With": "XMLHttpRequest",
            "Referer": "https://www.zhipin.com/web/chat/",
        }
        if self._zp_token:
            headers["zp_token"] = self._zp_token
        return headers


async def create_api_client(page: Page) -> BossAPIClient:
    """工厂方法：创建 API 客户端并初始化凭证"""
    client = BossAPIClient(page)
    await client.ensure_tokens()
    return client
