"""卡密授权系统 Python 客户端 SDK（仅标准库，零依赖）。

用法：
    from auth_client import AuthClient

    client = AuthClient(base_url="http://your-server:3000", softid="1460MREWAFMB3XQFEP")
    result = client.login(card="Ab3xK9mPq2Rt5W", mac=get_mac())
    if not result.ok:
        print("登录失败:", result.errcode, result.message)
        raise SystemExit(1)

    print("登录成功")

    # 登录成功后可启动后台心跳线程（每 10 分钟续期会话）
    client.start_heartbeat(card="Ab3xK9mPq2Rt5W", on_unavailable=print)

接口契约见仓库 docs/openapi.json。
"""
from __future__ import annotations

import json
import logging
import random
import time
import http.client
from email.utils import parsedate_to_datetime
import threading
import urllib.error
import urllib.request
from dataclasses import dataclass
from typing import Any, Optional

# 错误码 → 可读信息（与后台「错误码对照表」保持一致）
ERROR_MESSAGES = {
    "-1001": "参数缺失或格式错误",
    "-1002": "认证失败（Token 无效或已过期，请重新登录）",
    "-1004": "卡密不存在",
    "-1005": "卡密已过期",
    "-1006": "卡密已禁用",
    "-1007": "应用不存在或已下架",
    "-1008": "版本不匹配，需强制更新",
    "-1009": "服务器内部错误",
    "-1010": "机器码不匹配",
    "-1011": "卡密已在其他设备登录",
    "-1012": "管理员激活配额已满",
}


class AuthError(Exception):
    """卡密 API 业务错误。errcode 含义见 ERROR_MESSAGES。"""

    def __init__(self, errcode: str, message: str = "", retry_after: float = 0):
        self.retry_after = retry_after
        self.errcode = errcode
        self.message = message or ERROR_MESSAGES.get(errcode, "未知错误")
        super().__init__(f"[{self.errcode}] {self.message}")


def _retry_after(headers):
    value = (headers or {}).get("Retry-After", "")
    try:
        return max(0, int(value))
    except (ValueError, TypeError):
        try:
            return max(0, parsedate_to_datetime(value).timestamp() - time.time())
        except (TypeError, ValueError, OverflowError):
            return 0


@dataclass
class LoginResult:
    ok: bool
    token: Optional[str] = None
    errcode: Optional[str] = None
    message: str = ""


class AuthClient:
    """卡密授权系统客户端。

    Args:
        base_url: 服务端地址，如 http://your-server:3000
        softid: 18 位软件标识（后台创建应用时生成）
        timeout: 请求超时秒数
    """

    HEARTBEAT_INTERVAL = 10 * 60  # 会话 24h 有效，每 10 分钟续期足够

    def __init__(self, base_url: str, softid: str, timeout: float = 10.0):
        if not softid or len(softid) != 18 or not softid.isalnum():
            raise ValueError("softid 必须为 18 位字母数字")
        self.base_url = base_url.rstrip("/")
        self.softid = softid
        self.timeout = timeout
        self.token: Optional[str] = None
        self._heartbeat_thread: Optional[threading.Thread] = None
        self._heartbeat_stop = threading.Event()
        self._lock = threading.RLock()
        self.last_heartbeat_error: Optional[AuthError] = None
        self.heartbeat_available = False

    # ===== 内部请求 =====
    def _post(self, path: str, payload: dict) -> Any:
        req = urllib.request.Request(
            self.base_url + path, data=json.dumps(payload).encode("utf-8"),
            headers={"Content-Type": "application/json"}, method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                text = resp.read().decode("utf-8")
                if path == "/announcement":
                    return text
                data = json.loads(text)
                if not isinstance(data, dict):
                    raise ValueError("响应不是 JSON 对象")
                return data
        except urllib.error.HTTPError as e:
            raise AuthError("-1009", f"服务暂不可用 (HTTP {e.code})", _retry_after(e.headers)) from e
        except (OSError, http.client.HTTPException, ValueError) as e:
            raise AuthError("-1009", "网络异常或服务响应无效") from e

    def announcement(self) -> str:
        """获取应用公告（text/plain）。"""
        return self._post("/announcement", {"Softid": self.softid})

    def latest_version(self) -> str:
        """获取最新版本号。"""
        return self._post("/version", {"Softid": self.softid}).get("version", "1.0.0")

    def download_url(self) -> str:
        return self._post("/download", {"Softid": self.softid}).get("url", "")

    def usage_url(self) -> str:
        return self._post("/usage", {"Softid": self.softid}).get("url", "")

    def purchase_url(self) -> str:
        return self._post("/purchase", {"Softid": self.softid}).get("url", "")

    # ===== 会话接口 =====
    def login(self, card: str, mac: str, version: str = "") -> LoginResult:
        """卡密登录。成功后 token 保存在 self.token。"""
        payload: dict[str, Any] = {"Softid": self.softid, "Card": card, "Mac": mac}
        if version:
            payload["Version"] = version
        data = self._post("/login", payload)
        if "token" in data and data["token"]:
            with self._lock:
                self.stop_heartbeat()
                self.token = data["token"]
                return LoginResult(ok=True, token=self.token)
        errcode = str(data.get("errcode", "-1009"))
        return LoginResult(ok=False, errcode=errcode, message=ERROR_MESSAGES.get(errcode, "未知错误"))

    def logout(self, card: str) -> None:
        """登出并释放会话。"""
        with self._lock:
            token = self.token
            self.stop_heartbeat()
            self.token = None
        if token:
            self._post("/logout", {"Softid": self.softid, "Card": card, "Token": token})

    def heartbeat(self, card: str) -> None:
        """手动心跳一次。网络异常或限流为 -1009，有效期不在本地延长。"""
        self._heartbeat_once(card, self.token)

    def _heartbeat_once(self, card, token):
        if not token:
            raise AuthError("-1002")
        data = self._post("/heartbeat", {"Softid": self.softid, "Card": card, "Token": token})
        if "errcode" in data:
            raise AuthError(str(data["errcode"]))
        if str(data.get("result")) != "1":
            raise AuthError("-1009", "心跳响应无效")

    def expiry(self, card: str) -> str:
        """获取卡密到期时间（YYYY-MM-DD HH:mm:ss）。"""
        data = self._post("/expiry", {"Softid": self.softid, "Card": card, "Token": self.token})
        if "errcode" in data:
            raise AuthError(str(data["errcode"]))
        return data.get("expires_at", "")

    def start_heartbeat(self, card: str, on_expired=None, *, on_network_error=None,
                        on_recovered=None, on_unavailable=None, grace_seconds=120,
                        max_retries=5, retry_base=2.0) -> None:
        """启动会话专属心跳。暂时异常按退避重试，恢复后回调 on_recovered()。
        宽限或重试用尽时调用 on_unavailable(error)，调用方应暂停需要授权的操作。
        on_expired(error) 只报告明确的授权失败。所有回调均运行于后台线程。
        """
        if grace_seconds < 0 or not 0 <= max_retries <= 20 or retry_base <= 0:
            raise ValueError("无效的心跳重试策略")

        def notify(callback, *args):
            if callback:
                try:
                    callback(*args)
                except Exception:
                    logging.getLogger(__name__).exception("心跳回调执行失败")

        def loop():
            wait = self.HEARTBEAT_INTERVAL
            retries = 0
            deadline = None
            while not stop.wait(wait):
                if deadline is not None and time.monotonic() >= deadline:
                    with self._lock:
                        if not stop.is_set() and self.token == token:
                            self.heartbeat_available = False
                            notify(on_unavailable, self.last_heartbeat_error)
                    return
                try:
                    self._heartbeat_once(card, token)
                    error = None
                except AuthError as exc:
                    error = exc
                except (OSError, http.client.HTTPException, ValueError):
                    error = AuthError("-1009")
                with self._lock:
                    # A stopped worker must not report a late failure to a new login.
                    if stop.is_set() or self.token != token:
                        return
                    self.last_heartbeat_error = error
                    if error is None:
                        if retries:
                            notify(on_recovered)
                        wait, retries, deadline = self.HEARTBEAT_INTERVAL, 0, None
                        continue
                    if error.errcode != "-1009":
                        self.heartbeat_available = False
                        self.token = None
                        notify(on_expired, error)
                        return
                    now = time.monotonic()
                    if deadline is None:
                        deadline = now + grace_seconds
                    if retries >= max_retries or now >= deadline:
                        self.heartbeat_available = False
                        notify(on_unavailable, error)
                        return
                    backoff = min(30.0, retry_base * (2 ** retries)) * random.uniform(0.8, 1.2)
                    wait = min(deadline - now, max(backoff, error.retry_after))
                    retries += 1
                    notify(on_network_error, error, wait)

        with self._lock:
            if not self.token:
                raise AuthError("-1002")
            self.stop_heartbeat()
            stop = self._heartbeat_stop = threading.Event()
            token = self.token
            self.last_heartbeat_error = None
            self.heartbeat_available = True
            self._heartbeat_thread = threading.Thread(target=loop, name="auth-heartbeat", daemon=True)
            self._heartbeat_thread.start()

    def stop_heartbeat(self) -> None:
        with self._lock:
            self._heartbeat_stop.set()
            self.heartbeat_available = False
            self._heartbeat_thread = None
