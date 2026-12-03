# -*- coding: utf-8 -*-
"""一条命令跑全套检查。CI 用它，本地改完也用它。

0.9 起前端是 ESM（src/**/*.mjs -> tools/build.mjs -> lib/client.js），
旧的「拼接片段语法检查 / test_theme / test_views」随 lib/*.js 一起退役，
它们覆盖的渲染与数据契约并进了 plugin/tests/ 的 19 道门禁。

检查项：
  1. JS 语法      lib/client.js、lib/index.js
  2. Python 语法  plugin/*.py、plugin/py/**/*.py、plugin/aline_mods/*.py
  3. 构建一致性   tools/build.mjs --check（产物与 src 是否同步）
  4. 包名一致性   tools/check_naming.py
  5. 全套门禁     plugin/tests/run-all.mjs（19 道）

用法：
    python tools/check_all.py
退出码 0 = 全过。
"""
import os
import subprocess
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PLUGIN = os.path.join(ROOT, 'plugin')
TOOLS = os.path.join(ROOT, 'tools')

ok = True


def run(label, cmd, cwd=None, expect_zero=True):
    global ok
    r = subprocess.run(cmd, cwd=cwd or ROOT, capture_output=True, text=True,
                       encoding='utf-8', errors='replace')
    passed = (r.returncode == 0) if expect_zero else True
    print('  %s %s' % ('OK  ' if passed else 'FAIL', label))
    if not passed:
        ok = False
        out = ((r.stdout or '') + (r.stderr or '')).strip()
        for ln in out.splitlines()[-12:]:
            print('       ' + ln)
    return r


def py_files():
    """plugin 下所有 .py，排除 _archive、__pycache__。"""
    out = []
    for root, dirs, files in os.walk(PLUGIN):
        dirs[:] = [d for d in dirs if d not in ('__pycache__', '_archive', 'work', '.build-backup')]
        for f in files:
            if f.endswith('.py'):
                out.append(os.path.join(root, f))
    return sorted(out)


def main():
    global ok
    print('=== 1. JS 语法 ===')
    libdir = os.path.join(PLUGIN, 'lib')
    for f in sorted(os.listdir(libdir)):
        if f.endswith('.js'):
            run(f, ['node', '--check', os.path.join(libdir, f)])

    print('=== 2. Python 语法 ===')
    pys = py_files()
    bad = []
    for f in pys:
        r = subprocess.run([sys.executable, '-c',
                            'import py_compile,sys; py_compile.compile(sys.argv[1], doraise=True)',
                            f], capture_output=True, text=True, encoding='utf-8', errors='replace')
        if r.returncode != 0:
            bad.append((os.path.relpath(f, PLUGIN), (r.stderr or '').strip().splitlines()[-1:] ))
    if bad:
        ok = False
        print('  FAIL %d / %d 个 .py 语法错' % (len(bad), len(pys)))
        for rel, err in bad[:8]:
            print('       %s  %s' % (rel, err))
    else:
        print('  OK   %d 个 .py 全部通过' % len(pys))

    print('=== 3. client.js 与源一致 ===')
    run('build.mjs --check', ['node', 'tools/build.mjs', '--check'], cwd=PLUGIN)

    print('=== 4. 包名一致性 ===')
    run('check_naming', [sys.executable, os.path.join(TOOLS, 'check_naming.py')])

    print('=== 5. 全套门禁（plugin/tests/run-all.mjs）===')
    run('tests/run-all', ['node', 'tests/run-all.mjs'], cwd=PLUGIN)

    print()
    print('结论:', '全部通过' if ok else '有失败项')
    return 0 if ok else 1


if __name__ == '__main__':
    sys.exit(main())
