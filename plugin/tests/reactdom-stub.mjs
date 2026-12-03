/** 测试用 react-dom：createPortal 直接返回子节点，render/createRoot 空转。 */
export const createPortal = (node) => node;
export const render = () => { };
export const createRoot = () => ({ render: () => { }, unmount: () => { } });
export default { createPortal, render, createRoot };