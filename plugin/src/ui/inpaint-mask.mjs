/**
 * ui/inpaint-mask.mjs —— 遮罩的纯 canvas 运算
 *
 * 从 ui/inpaint.mjs 拆出来：reference-image.mjs 需要这两个函数，而 inpaint.mjs
 * 又要 reference-image.mjs 的十几个编辑器件，两边成环。产物里 import 是顶部
 * const 解构、不是 live binding，环上后进入的一方拿到的全是 undefined ——
 * 组件变 undefined 就是 React #130。这两个函数只碰 canvas，没有任何 React 依赖，
 * 单独成文件即可让 reference-image -> inpaint 这条边消失。
 */

export function inpaintCoverage(c){const a=c.getContext('2d',{willReadFrequently:true}).getImageData(0,0,c.width,c.height).data;let n=0;for(let i=3;i<a.length;i+=4)n+=a[i]/255;return n/(c.width*c.height);}
export function inpaintImportMask(c,bitmap){
 if(c.width!==bitmap.width||c.height!==bitmap.height)throw Error('遮罩尺寸与底图不一致，请重新选择底图并绘制');
 const x=c.getContext('2d',{willReadFrequently:true});x.clearRect(0,0,c.width,c.height);x.drawImage(bitmap,0,0);const im=x.getImageData(0,0,c.width,c.height);
 for(let i=0;i<im.data.length;i+=4){const alpha=Math.round(im.data[i]*im.data[i+3]/255);im.data[i]=im.data[i+1]=im.data[i+2]=255;im.data[i+3]=alpha;}x.putImageData(im,0,0);
}
