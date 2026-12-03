/** 把 "react" / "react-dom" 解析到测试用的假实现，让 src/ 的真 ESM 能在 Node 里被 import。 */
const MAP = {
	react: new URL('./react-stub.mjs', import.meta.url).href,
	'react-dom': new URL('./reactdom-stub.mjs', import.meta.url).href,
	'react-dom/client': new URL('./reactdom-stub.mjs', import.meta.url).href,
	'react/jsx-runtime': new URL('./react-stub.mjs', import.meta.url).href,
};

export async function resolve(specifier, context, next) {
	if (MAP[specifier]) return { url: MAP[specifier], shortCircuit: true };
	return next(specifier, context);
}
