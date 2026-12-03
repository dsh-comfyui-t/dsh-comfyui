/** 测试用 React：复用 harness 的假实现，供 src/ 真 ESM 直接 import。 */
import { makeReact } from './harness.mjs';

const React = makeReact();
export default React;
export const {
	Fragment, createElement, useState, useRef, useEffect, useLayoutEffect, useMemo,
	useCallback, useContext, createContext, useReducer, memo, forwardRef, Children,
} = React;