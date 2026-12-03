/** tests/register.mjs —— 给 Node 装上 "react" / "react-dom" 的解析钩子（src/ 模块是 issue 真 ESM，会 import 裸 specifier）。 */
import { register } from 'node:module';

register('./resolve-hook.mjs', import.meta.url);
