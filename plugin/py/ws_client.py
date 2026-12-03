"""最小 WebSocket 客户端（RFC 6455），只依赖标准库。

为什么自己写：侧车要能跑在任何裸 Python 上（ComfyUI 自带的嵌入式运行时
连 pip 以外什么都没有），而 ComfyUI 的 step 级进度只走 WebSocket。
手写一个只做「握手 + 收 text 帧 + 回 pong」的客户端，约 150 行，
就把 websocket-client / aiohttp 两个外部依赖彻底去掉了。

刻意不用 struct 模块：侧车可能以任意工作目录启动，那里若恰好有一个
struct.py 就会遮蔽标准库，导致 import struct 拿到别的东西。
本项目一律用 int.from_bytes / int.to_bytes 处理字节序。
"""
from base64 import b64encode
import hashlib
import os
import socket
import threading
import time

_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'

OP_CONT, OP_TEXT, OP_BINARY = 0x0, 0x1, 0x2
OP_CLOSE, OP_PING, OP_PONG = 0x8, 0x9, 0xA

MAX_FRAME = 64 * 1024 * 1024

class WebSocketError(Exception):
    pass

class WebSocketClosed(WebSocketError):
    pass

class WebSocketTimeout(WebSocketError):
    pass

class WebSocket:
    """同步、阻塞、单连接的极简 WS 客户端。

    recv() 返回 str（text 帧）或 None（本轮超时，可继续 recv）。
    连接关闭时抛 WebSocketClosed，调用方据此重连。
    """

    def __init__(self, host, port, path, origin=None, timeout=5.0):
        self.host = host
        self.port = int(port)
        self.path = path
        self.origin = origin
        self.timeout = timeout
        self._sock = None
        self._buf = b''
        self._frag = None          # 分片累积：None 或 [opcode, bytearray]
        self._closed = False
        self._lock = threading.Lock()

    # ---- 连接 ----

    def connect(self, timeout=None):
        timeout = self.timeout if timeout is None else timeout
        sock = socket.create_connection((self.host, self.port), timeout=timeout)
        try:
            sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        except OSError:
            pass
        key = b64encode(os.urandom(16)).decode('ascii')
        lines = [
            'GET %s HTTP/1.1' % self.path,
            'Host: %s:%d' % (self.host, self.port),
            'Upgrade: websocket',
            'Connection: Upgrade',
            'Sec-WebSocket-Key: %s' % key,
            'Sec-WebSocket-Version: 13',
        ]
        if self.origin:
            lines.append('Origin: %s' % self.origin)
        request = ('\r\n'.join(lines) + '\r\n\r\n').encode('ascii')
        sock.sendall(request)

        # 读响应头，直到 \r\n\r\n
        head = b''
        deadline = time.monotonic() + timeout
        while b'\r\n\r\n' not in head:
            remain = deadline - time.monotonic()
            if remain <= 0:
                sock.close()
                raise WebSocketTimeout('握手超时')
            sock.settimeout(min(remain, 1.0))
            try:
                chunk = sock.recv(4096)
            except socket.timeout:
                continue
            if not chunk:
                sock.close()
                raise WebSocketClosed('握手期间连接被关闭')
            head += chunk
            if len(head) > 65536:
                sock.close()
                raise WebSocketError('握手响应过大')

        head, _, rest = head.partition(b'\r\n\r\n')
        text = head.decode('latin-1')
        status_line = text.split('\r\n', 1)[0]
        if '101' not in status_line.split(' ')[:3]:
            sock.close()
            raise WebSocketError('握手被拒绝: %s' % status_line.strip())

        expect = self._accept_for(key)
        got = None
        for line in text.split('\r\n')[1:]:
            if ':' in line:
                k, v = line.split(':', 1)
                if k.strip().lower() == 'sec-websocket-accept':
                    got = v.strip()
                    break
        if got != expect:
            sock.close()
            raise WebSocketError('Sec-WebSocket-Accept 校验失败')

        self._sock = sock
        self._buf = rest           # 握手响应里可能已经带了帧数据
        self._closed = False
        return self

    @staticmethod
    def _accept_for(key):
        return b64encode(hashlib.sha1((key + _GUID).encode('ascii')).digest()).decode('ascii')

    # ---- 收 ----

    def recv(self, timeout=2.0):
        """返回一帧 text；本轮无数据返回 None。连接断开抛 WebSocketClosed。"""
        if self._sock is None or self._closed:
            raise WebSocketClosed('未连接')
        deadline = time.monotonic() + timeout
        while True:
            try:
                opcode, payload, fin = self._read_frame(deadline)
            except WebSocketTimeout:
                return None

            if opcode == OP_CLOSE:
                self._closed = True
                raise WebSocketClosed('对端发送 CLOSE')
            if opcode == OP_PING:
                try:
                    self._send_frame(OP_PONG, payload)
                except OSError:
                    pass
                continue
            if opcode == OP_PONG:
                continue

            if opcode in (OP_TEXT, OP_BINARY, OP_CONT):
                if self._frag is None:
                    self._frag = [opcode, bytearray(payload)]
                else:
                    self._frag[1].extend(payload)
                if not fin:
                    continue
                frag_op, data = self._frag
                self._frag = None
                if len(data) > MAX_FRAME:
                    continue
                if frag_op in (OP_TEXT, OP_CONT):
                    try:
                        return bytes(data).decode('utf-8')
                    except UnicodeDecodeError:
                        return None
                continue
            # 其它控制帧忽略
            continue

    def _read_frame(self, deadline):
        head = self._read_exact(2, deadline)
        b0 = head[0]
        b1 = head[1]
        fin = bool(b0 & 0x80)
        opcode = b0 & 0x0F
        masked = bool(b1 & 0x80)
        length = b1 & 0x7F
        if length == 126:
            length = int.from_bytes(self._read_exact(2, deadline), 'big')
        elif length == 127:
            length = int.from_bytes(self._read_exact(8, deadline), 'big')
        if length > MAX_FRAME:
            raise WebSocketError('帧过大: %d' % length)
        mask = self._read_exact(4, deadline) if masked else None
        payload = self._read_exact(length, deadline) if length else b''
        if mask:
            payload = bytes(b ^ mask[i & 3] for i, b in enumerate(payload))
        return opcode, payload, fin

    def _read_exact(self, n, deadline):
        if n == 0:
            return b''
        while len(self._buf) < n:
            remain = deadline - time.monotonic()
            if remain <= 0:
                raise WebSocketTimeout('读超时')
            self._sock.settimeout(min(remain, 1.0))
            try:
                chunk = self._sock.recv(65536)
            except socket.timeout:
                continue
            except OSError as error:
                self._closed = True
                raise WebSocketClosed('socket 错误: %s' % error)
            if not chunk:
                self._closed = True
                raise WebSocketClosed('连接已关闭')
            self._buf += chunk
        out, self._buf = self._buf[:n], self._buf[n:]
        return out

    # ---- 发 ----

    def _send_frame(self, opcode, payload=b''):
        if self._sock is None or self._closed:
            raise WebSocketClosed('未连接')
        length = len(payload)
        header = bytearray()
        header.append(0x80 | opcode)
        if length < 126:
            header.append(0x80 | length)
        elif length < 65536:
            header.append(0x80 | 126)
            header += length.to_bytes(2, 'big')
        else:
            header.append(0x80 | 127)
            header += length.to_bytes(8, 'big')
        mask = os.urandom(4)
        header += mask
        masked = bytes(b ^ mask[i & 3] for i, b in enumerate(payload))
        with self._lock:
            self._sock.sendall(bytes(header) + masked)

    def close(self):
        if self._sock is None:
            return
        try:
            self._send_frame(OP_CLOSE, (1000).to_bytes(2, 'big'))
        except Exception:
            pass
        try:
            self._sock.close()
        except Exception:
            pass
        self._sock = None
        self._closed = True

def connect(host, port, path, origin=None, timeout=5.0):
    return WebSocket(host, port, path, origin=origin, timeout=timeout).connect()
