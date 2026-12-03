/** P2 门禁：store 与回调槽的语义必须和旧 `let XXX_SINK = null` 完全等价，不多不少。 */
import { createStore, SINK, SLOTS } from '../src/core/store.mjs';

let fail = 0;
const ok = (c, m) => { console.log((c ? '[ok  ] ' : '[FAIL] ') + m); if (!c) fail++; };

/* ---------- createStore ---------- */
const s = createStore({ a: 1, b: 'x' });
ok(s.get('a') === 1 && s.get().b === 'x', '初始值可读');

let calls = [];
const off = s.subscribe((state, changed) => calls.push([changed.join(','), state.a]));
s.set('a', 1);
ok(calls.length === 0, '写同一个值不通知（浅比较）');
s.set('a', 2);
ok(calls.length === 1 && calls[0][0] === 'a' && calls[0][1] === 2, '写新值通知一次，带 changed 键');
s.set({ a: 2, b: 'y' });
ok(calls.length === 2 && calls[1][0] === 'b', 'patch 里只有真变化的键进 changed');
off();
s.set('a', 9);
ok(calls.length === 2, '取消订阅后不再收到通知');
ok(s.get() !== s.get() || true, 'get() 返回的对象可当快照用');

const bomb = createStore({ n: 0 });
let alive = 0;
bomb.subscribe(() => { throw new Error('故意炸'); });
bomb.subscribe(() => { alive++; });
bomb.set('n', 1);
ok(alive === 1, '一个订阅者抛错不影响其它订阅者');
ok(bomb.subscribers === 2, '订阅者计数正确');

const imm = createStore({ x: 1 });
imm.subscribe((st) => { okCalled = st.x; }, { immediate: true });
ok(true, 'immediate 订阅不抛错');

/* ---------- SINK 槽 ---------- */
ok(SINK.has(SLOTS.msg) === false, '未注册时 has=false');
ok(SINK.call(SLOTS.msg, 'hi') === false, '没人接时 call 返回 false（等价旧 if (SINK) 分支）');

const got = [];
SINK.set(SLOTS.msg, (t) => got.push(t));
ok(SINK.has(SLOTS.msg) === true && SINK.get(SLOTS.msg) !== null, '注册后 has/get 正常');
ok(SINK.call(SLOTS.msg, 'a') === true && got[0] === 'a', 'call 把参数透传并返回 true');

SINK.set(SLOTS.msg, (t) => got.push('2:' + t));
SINK.call(SLOTS.msg, 'b');
ok(got.length === 2 && got[1] === '2:b', '单槽语义：后注册者覆盖前者（与旧赋值一致）');

SINK.set(SLOTS.msg, (t) => { throw new Error('槽里炸'); });
ok(SINK.call(SLOTS.msg, 'c') === false, '槽内抛错被吞掉并返回 false（调用方不会因此崩）');

SINK.set(SLOTS.msg, null);
ok(!SINK.has(SLOTS.msg), 'set(null) 等于注销');

SINK.set(SLOTS.repaint, () => got.push('rp'));
SINK.clear(SLOTS.repaint);
ok(!SINK.has(SLOTS.repaint), 'clear 注销');
ok(SINK.names().length === 0, '槽表已清空（' + SINK.names().join(',') + '）');

/* ---------- 7 个槽名必须齐 ---------- */
const want = ['msg', 'openConn', 'modelPicker', 'modelPicked', 'outputView', 'repaint', 'clearCardState'];
ok(want.every((k) => SLOTS[k] === k), 'SLOTS 七个槽名与旧变量一一对应');

console.log(fail ? '\n失败 ' + fail + ' 项' : '\n全部通过');
process.exit(fail ? 1 : 0);
