"""提示词扩写 / 权重转语言 / 3D 姿势：带状态、可取消的 AI 任务表。

预览版把整块实现放在 sidecar_aline.EXPANSIONS 里，机械移植时漏掉了 ——
`/expand`、`/weight-language`、`/scene3d/ai-pose` 三处引用 `ALINE.EXPANSIONS`
或 `sidecar_aline.EXPANSIONS`，一调就是 AttributeError/ImportError。

本文件补的是同一套接口，对齐 expander.py 与 pv_methods.py 的调用：
    EXPANSIONS.run(job_id, payload) -> dict
    EXPANSIONS.cancel(job_id) -> None

payload 由三个入口拼出来：
    expand          {text, negative, kind?, route?, model?}
    weight-language {text, negative, kind?, route?, model?}
    pose            {pose: {message, scene, history?}, pose_progress: <tmpfile>}
"""

import json
import re
import threading
import time

from sidecar_routes import all_routes, find_route
from sidecar_util import _http_json, pick_model

# 只产出提示词本身：不要解释、不要 markdown、不要多段。
EXPAND_SYSTEM = '''You turn user intent into Stable Diffusion prompt tags.

Rules:
- Output ONLY a JSON object: {"positive": "...", "negative": "..."}
- positive: comma-separated English tags, most important first, 20-60 tags.
- Keep what the user asked for; add only what makes it renderable (subject, style,
  lighting, lens, composition, quality). No narration, no sentences, no markdown.
- negative: comma-separated tags of things to avoid for THIS request. If nothing
  specific is needed, return a short general list.
- Never invent a watermark/signature/logo as a positive tag.
- ABSOLUTELY NO Chinese/Japanese/Korean characters in the output. Translate every
  Chinese phrase into English tags. A Chinese tag is a failure.'''

_CJK_RE = re.compile(r'[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]')

TRANSLATE_SYSTEM = '''Translate prompt content into English Stable Diffusion tags.

Rules:
- Output ONLY comma-separated English tags. No sentences, no explanation, no JSON.
- No Chinese/Japanese/Korean characters. Every phrase must become English tags.
- Keep the original order and keep every concept; add nothing.'''

# 权重语法 → 自然语言强调，不增删语义。
WEIGHT_SYSTEM = '''You rewrite weighted prompt syntax into plain emphasis.

Rules:
- Output ONLY a JSON object: {"positive": "...", "negative": "..."}
- Input may contain (tag:1.3) or [tag] weight syntax. Rewrite each into plain tags
  whose ORDER and repetition express the same strength (stronger = earlier/repeated).
- Keep every original concept; never add new subjects or styles.
- Never repeat a tag to express strength (repetition does nothing in CLIP); express it
  with word order and a precise adjective instead.
- Remove the numeric weight syntax entirely; no parentheses, no colons, no brackets.
- Keep the original language of each tag.'''

_JSON_RE = re.compile(r'\{.*\}', re.S)


def _strip_fence(text):
    value = str(text or '').strip()
    if value.startswith('```'):
        value = re.sub(r'^```[a-zA-Z]*\s*', '', value)
        value = re.sub(r'\s*```$', '', value)
    return value.strip()


def _split_result(raw):
    """模型偶尔会给纯文本而不是 JSON：整段当 positive，别让用户什么也拿不到。"""
    text = _strip_fence(raw)
    match = _JSON_RE.search(text)
    if match:
        try:
            data = json.loads(match.group(0))
            if isinstance(data, dict):
                positive = data.get('positive') or data.get('prompt') or ''
                negative = data.get('negative') or ''
                if isinstance(positive, str) and isinstance(negative, str):
                    return positive.strip(), negative.strip()
        except ValueError:
            pass
    return text, ''


def _clean(tags):
    """合并多余空白、去掉模型爱加的引号和结尾句号。"""
    value = re.sub(r'[ \t]+', ' ', str(tags or '')).strip()
    value = value.strip('"\'`').strip()
    return value


class Expansions(object):
    def __init__(self):
        self.lock = threading.RLock()
        self.rows = {}

    # ---------------- 状态 ----------------
    def cancel(self, key):
        if not isinstance(key, str) or not key:
            raise ValueError('任务编号无效')
        with self.lock:
            row = self.rows.get(key)
            if row is None:
                raise ValueError('任务编号不存在')
            row['cancelled'] = True

    def status(self, key):
        with self.lock:
            row = self.rows.get(key)
            if row is None:
                return {'active': False, 'cancelled': False, 'pending': True}
            return {'active': bool(row.get('active')), 'cancelled': bool(row.get('cancelled'))}

    def _begin(self, key):
        with self.lock:
            now = time.monotonic()
            self.rows = {k: v for k, v in self.rows.items()
                         if v.get('active') or now - v.get('at', 0) < 600}
            if key in self.rows:
                raise ValueError('任务编号已使用')
            if sum(1 for v in self.rows.values() if v.get('active')) >= 4:
                raise ValueError('AI 请求过多，请稍后重试')
            self.rows[key] = {'active': True, 'cancelled': False, 'at': now}

    def _end(self, key):
        with self.lock:
            row = self.rows.get(key)
            if row:
                row['active'] = False
                row['at'] = time.monotonic()

    # ---------------- 路由 ----------------
    @staticmethod
    def _routes(payload):
        """优先用前端指定的 route（id 或 name），否则把所有带 key 的路线排成候选。

        all_routes() 是脱敏的（只有 hasKey），真 key 只在 find_route() 的返回里，
        所以这里必须再过一遍 find_route 才能拿到能用的连接。
        """
        want = str((payload or {}).get('route') or (payload or {}).get('model_profile') or '').strip()
        rows, seen = [], set()

        def push(route_id):
            if not route_id or route_id in seen:
                return
            seen.add(route_id)
            route = find_route(route_id)
            if route and route.get('base'):
                rows.append(route)

        if want:
            push(want)
            for item in all_routes():
                if want in (item.get('name'), item.get('model'), item.get('id')):
                    push(item.get('id'))
        for item in all_routes():
            if item.get('kind') in ('cloud', 'api') and not item.get('hasKey'):
                continue
            push(item.get('id'))
        return rows

    def _chat(self, routes, messages, temperature=0.4, max_tokens=1200, want_model=''):
        """逐条路线试；把最后一条失败原因抬高成 RuntimeError，前端能直接显示。"""
        if not routes:
            raise RuntimeError('没有可用的 AI 连接：先在「连接」里配一条带 Key 的路线')
        last = '没有可用的模型连接'
        for route in routes:
            try:
                model = pick_model(route, want_model or None)
                if not model:
                    continue
                body = {'model': model, 'messages': messages,
                        'temperature': temperature, 'max_tokens': max_tokens}
                data = _http_json(route['base'] + '/chat/completions', route.get('key') or '',
                                  body, timeout=120)
                content = (data.get('choices') or [{}])[0].get('message', {}).get('content') or ''
                if not str(content).strip():
                    raise ValueError('模型返回空内容')
                label = str(route.get('name') or 'AI') + ' / ' + str(model)
                return content, label
            except Exception as ex:  # 逐条降级，最后一条才是给用户看的
                detail = str(ex)
                for secret in (route.get('key') or '',):
                    if secret:
                        detail = detail.replace(secret, '[redacted]')
                last = str(route.get('name') or 'model') + ': ' + detail[:400]
        raise RuntimeError('AI 服务暂不可用：' + last)

    # ---------------- 动作 ----------------
    def run(self, key, payload):
        if not isinstance(key, str) or not key:
            raise ValueError('任务编号无效')
        if not isinstance(payload, dict):
            raise ValueError('请求内容无效')
        action = payload.get('action') or 'expand'
        self._begin(key)
        try:
            if action == 'pose':
                return self._pose(payload)
            if action == 'weight-language':
                return self._rewrite(payload, WEIGHT_SYSTEM, temperature=0.2)
            if action == 'expand':
                return self._rewrite(payload, EXPAND_SYSTEM, temperature=0.6)
            raise ValueError('未知的 AI 任务类型')
        finally:
            self._end(key)

    def _rewrite(self, payload, system, temperature):
        text = payload.get('text')
        if not isinstance(text, str) or not text.strip():
            raise ValueError('请先填写要处理的提示词')
        if len(text) > 2000:
            raise ValueError('提示词过长（上限 2000 字）')
        negative = payload.get('negative')
        negative = negative if isinstance(negative, str) else ''
        kind = str(payload.get('kind') or '')
        extra = ''
        if kind == 'nl2prompt':
            extra = ('\nThe user wrote a natural-language description instead of tags; '
                     'turn the whole sentence into tags.')
        messages = [
            {'role': 'system', 'content': system + extra},
            {'role': 'user', 'content': 'POSITIVE:\n' + text.strip()
                                        + '\n\nNEGATIVE:\n' + negative.strip()},
        ]
        raw, label = self._chat(self._routes(payload), messages,
                                temperature=temperature, max_tokens=1200,
                                want_model=str(payload.get('model') or ''))
        positive, neg_out = _split_result(raw)
        positive, neg_out = _clean(positive), _clean(neg_out)
        # deepseek-chat 这类模型爱把中文原样留住（哪怕 system 说了要翻）。出现中日韩字符就补一次
        # 纯翻译调用，而不是把中文 tag 塞进 ComfyUI —— 那边整条提示词会因此变哑。
        if _CJK_RE.search(positive) or _CJK_RE.search(neg_out):
            routes = self._routes(payload)
            fixed = []
            for chunk in (positive, neg_out):
                if not chunk or not _CJK_RE.search(chunk):
                    fixed.append(chunk)
                    continue
                try:
                    out, _label = self._chat(
                        routes, [{'role': 'system', 'content': TRANSLATE_SYSTEM},
                                 {'role': 'user', 'content': chunk}],
                        temperature=0.1, max_tokens=800,
                        want_model=str(payload.get('model') or ''))
                    out = _clean(_strip_fence(out))
                    fixed.append(out if out and not _CJK_RE.search(out) else chunk)
                except Exception:
                    fixed.append(chunk)
            positive, neg_out = fixed[0], fixed[1]
        if not positive and not neg_out:
            raise RuntimeError('模型没有返回可用的提示词')
        return {'positive': positive, 'negative': neg_out,
                'model': label, 'kind': kind or 'expand'}

    def _pose(self, payload):
        from scene3d_ai_pose import pose_chat, progress_writer
        body = payload.get('pose')
        if not isinstance(body, dict):
            raise ValueError('姿势请求内容无效')
        path = payload.get('pose_progress')
        emit = progress_writer(path) if isinstance(path, str) and path else None
        routes = self._routes(body)
        if not routes:
            raise RuntimeError('没有可用的 AI 连接：先在「连接」里配一条带 Key 的路线')
        return pose_chat(body, routes, _http_json, pick_model, emit)


EXPANSIONS = Expansions()
