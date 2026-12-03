# -*- coding: utf-8 -*-
"""check_size.py —— 规模守卫：拦住"文件 / 函数悄悄长成屎山"。

背景：2026-11-10 把 lib/app.js 从单文件 14,191 行拆成 6 个模块。
拆分只能做一次，之后靠这个脚本守——新代码一旦把某个文件或某个函数
撑过阈值就当场报出来，而不是等半年后又要重拆一遍。

用法：
    python tools/check_size.py            # 报告，超阈值退 1
    python tools/check_size.py --quiet    # 只在超标时输出

阈值：
    单文件  1200 行    （超出说明该按职责再拆）
    单函数   400 行    （超出说明该提子组件 / 拆纯函数）

KNOWN_BIG 里的是拆分时就已经超标的，属于"知道它大、暂时不动"，
不计入失败；新增超标项才退 1。改小一个就从列表里删掉它。
"""
import io
import os
import re
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
PKG = os.path.dirname(HERE)
LIB = os.path.join(PKG, 'lib')
PY = os.path.join(PKG, 'py')
# 0.9.0：源码迁到 src/**/*.mjs 之后，这个守卫还在扫 lib/（构建产物），
# 于是真正的源码从来没被检查过 —— 规则等于没有。两棵树都扫，
# 报表里区分「源码」与「产物」，新超标项一律计入失败。
SRC = os.path.join(PKG, 'src')

FILE_LIMIT = 1200
FUNC_LIMIT = 400

# 拆分当天就已经超标的存量，不算回归
KNOWN_BIG = {
    # ---- legacy（0.9 前 lib/ 时代，文件已并入 src/ 或删除）----
    'app-console.js': 'Console() 生成页整体，2026-11-10 拆分时就这么大',
    'app-library.js': 'libTab 词库页 + PANEL 组装，同上',
    'app-preview.js': 'PreviewConsole / OutputInspector，同上',
    # ---- Python 侧车 ----
    'sidecar_aline.py': 'A 线安装/版本/依赖逻辑，待拆',
    'expander.py': '侧车入口与路由聚合，待拆',
    # ---- src/ 源码树（0.9 迁移后开始被真正扫描，存量超标）----
    'pages/console.mjs': '生成页 + 词库页 + 卡片编辑整体，对应旧 app-console/app-library',
    'pages/preview.mjs': '预览与输出检查器，对应旧 app-preview',
    'ui/reference-image.mjs': '参考图编辑器，含画布交互',
    'data/graph.mjs': 'buildGraph 节点链拼装，一条长 switch，待按节点类型拆',
    # 函数级存量（键 = 文件::函数名()，故意不带行号）
    'data/graph.mjs::buildGraph()': '节点链拼装主函数，待按节点类型拆',
    'pages/console.mjs::libTab()': '词库页整块，待拆',
    'ui/reference-image.mjs::ReferenceImageEditor()': '参考图编辑器主体，待拆',
}


def js_func_spans(src):
    """返回 [(函数名, 起行, 止行)]。只认行首 function / const X = (...) => { 形态。"""
    out = []
    lines = src.split('\n')
    for i, ln in enumerate(lines):
        m = re.match(r'^(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(', ln)
        if not m:
            continue
        name = m.group(1)
        depth, j, started = 0, i, False
        while j < len(lines):
            line = lines[j]
            k, n = 0, len(line)
            while k < n:
                ch = line[k]
                if ch == '/' and k + 1 < n and line[k + 1] in '/*':
                    if line[k + 1] == '/':
                        break
                if ch in '\'"`':
                    q, k = ch, k + 1
                    while k < n and line[k] != q:
                        k += 2 if line[k] == '\\' else 1
                elif ch == '{':
                    depth += 1
                    started = True
                elif ch == '}':
                    depth -= 1
                k += 1
            if started and depth <= 0:
                out.append((name, i + 1, j + 1))
                break
            j += 1
    return out


def scan_js():
    rows = []
    for fn in sorted(os.listdir(LIB)):
        if not fn.endswith('.js') or fn == 'client.js' or '.bak' in fn:
            continue
        p = os.path.join(LIB, fn)
        src = io.open(p, encoding='utf-8').read()
        n = src.count('\n') + 1
        rows.append((fn, n, n > FILE_LIMIT and fn not in KNOWN_BIG))
        for name, a, b in js_func_spans(src):
            span = b - a + 1
            if span > FUNC_LIMIT:
                rows.append(('  %s L%d-%d %s()' % (fn, a, b, name), span, False))
    return rows


def scan_src_sizes():
    """扫真实的源码树 src/**/*.{mjs,js}。

    文件键用相对 src/ 的路径（core/util.mjs 这种），这样 KNOWN_BIG 里能一眼对上。
    函数级超标这次真的计入失败：原来第三列恒为 False，FUNC_LIMIT 只是摆设。
    """
    rows = []
    if not os.path.isdir(SRC):
        return rows
    for root, _dirs, files in os.walk(SRC):
        for fn in sorted(files):
            if not (fn.endswith('.mjs') or fn.endswith('.js')):
                continue
            p = os.path.join(root, fn)
            rel = os.path.relpath(p, SRC).replace('\\', '/')
            try:
                src = io.open(p, encoding='utf-8').read()
            except OSError:
                continue
            n = src.count('\n') + 1
            rows.append((rel, n, n > FILE_LIMIT and rel not in KNOWN_BIG))
            for name, a, b in js_func_spans(src):
                span = b - a + 1
                if span > FUNC_LIMIT:
                    # 函数级用「文件::函数名」当稳定键 —— 行号会随改动漂移，不能进 KNOWN_BIG
                    key = '%s::%s()' % (rel, name)
                    rows.append(('  %s L%d-%d %s()' % (rel, a, b, name), span, key not in KNOWN_BIG))
    return rows


def scan_py():
    rows = []
    for fn in sorted(os.listdir(PY)):
        if not fn.endswith('.py'):
            continue
        p = os.path.join(PY, fn)
        src = io.open(p, encoding='utf-8').read()
        n = src.count('\n') + 1
        rows.append((fn, n, n > FILE_LIMIT and fn not in KNOWN_BIG))
    return rows


def main():
    quiet = '--quiet' in sys.argv
    rows = scan_src_sizes() + scan_js() + scan_py()
    bad = [r for r in rows if r[2]]
    if not quiet:
        print('文件规模（阈值 %d 行）:' % FILE_LIMIT)
        for name, n, _ in rows:
            if not name.startswith('  '):
                mark = '!!' if name not in KNOWN_BIG and n > FILE_LIMIT else '  '
                known = ' (存量)' if name in KNOWN_BIG else ''
                print('  %s %-30s %5d 行%s' % (mark, name, n, known))
        longfn = [r for r in rows if r[0].startswith('  ')]
        print('函数规模（阈值 %d 行）: %d 个超标' % (FUNC_LIMIT, len(longfn)))
        for name, n, _ in longfn:
            print('     %-52s %5d 行' % (name, n))
    if bad:
        print()
        print('[FAIL] 新增超标 %d 处（不在 KNOWN_BIG 里）:' % len(bad))
        for name, n, _ in bad:
            print('  %s  %d 行' % (name, n))
        return 1
    if not quiet:
        print()
        print('[ok  ] 没有新增超标项')
    return 0


if __name__ == '__main__':
    sys.exit(main())
