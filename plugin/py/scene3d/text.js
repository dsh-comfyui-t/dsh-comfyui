import * as THREE from 'three';

/**
 * 3D 场景文字。0.9.0 起字体全走系统默认。
 *
 * 原实现依赖三份随包资源：
 *   fonts/sans.ttf + serif.ttf           Noto Sans/Serif SC，共 42 MB
 *   fonts/*.typeface.json                拉丁字形，288 KB
 *   fonts/{sans,serif}-pages/*.json      中文字形分片 420 片，152 MB
 * 字体已按用户要求全部清掉，改用 Canvas 贴图渲染：
 *   - 用系统字体把文字画进 2D canvas，再作为贴图贴到平面（depth>0 贴到立方体正面）；
 *   - 中文、日文、emoji、任意 Unicode 都由系统字体负责，不再需要字形分片；
 *   - 随包体积从 192 MB 降到 0。
 * 代价：不再是挤出成型的立体字；depth 仍按立方体厚度呈现，但侧面没有轮廓线。
 */

const FONT_STACK = {
	sans: 'system-ui,-apple-system,"Segoe UI","Microsoft YaHei","PingFang SC","Hiragino Sans GB","Noto Sans CJK SC",sans-serif',
	serif: 'Georgia,"Songti SC","SimSun","Noto Serif CJK SC",serif',
};
const pickFamily = (key) => (key === 'serif' ? FONT_STACK.serif : FONT_STACK.sans);

/** 纹理最长边像素。太小会糊，太大白占显存。 */
const TEX_MAX = 1024;
/** 量宽用的基准字号，绘制时整体按 scale 放大。 */
const BASE_PX = 100;

/**
 * 预热钩子。字体已由系统提供，没有外部资源需要等待。
 * 保留这个函数是因为 camera_studio.js / object_ui.js 里已有 await loadTextFont(...) 调用点。
 */
export async function loadTextFont() {
	return true;
}

/** 把一段文字画成 CanvasTexture。返回 { texture, aspect, lineCount }。 */
function buildTextTexture(text) {
	const content = String(text.content || '文字');
	const lines = content.split('\n');
	const family = pickFamily(text.font);

	// 先用基准字号量出整块文字的尺寸，再整体放大到目标分辨率
	const probe = document.createElement('canvas').getContext('2d');
	probe.font = BASE_PX + 'px ' + family;
	let widest = 1;
	for (const line of lines) widest = Math.max(widest, probe.measureText(line || ' ').width);

	const lineH = BASE_PX * 1.3;
	const padX = BASE_PX * 0.18;
	const padY = BASE_PX * 0.22;
	const cssW = widest + padX * 2;
	const cssH = lines.length * lineH + padY * 2;

	const scale = Math.min(4, Math.max(1, TEX_MAX / Math.max(cssW, cssH)));
	const cvs = document.createElement('canvas');
	cvs.width = Math.max(2, Math.ceil(cssW * scale));
	cvs.height = Math.max(2, Math.ceil(cssH * scale));

	const g = cvs.getContext('2d');
	g.clearRect(0, 0, cvs.width, cvs.height);
	g.font = BASE_PX * scale + 'px ' + family;
	g.fillStyle = '#ffffff';        // 白色贴图 + 材质 color 上色
	g.textAlign = 'center';
	g.textBaseline = 'middle';
	lines.forEach((line, i) => {
		g.fillText(line, cvs.width / 2, (padY + lineH * (i + 0.5)) * scale);
	});

	const texture = new THREE.CanvasTexture(cvs);
	texture.colorSpace = THREE.SRGBColorSpace;
	texture.anisotropy = 8;
	texture.needsUpdate = true;
	return { texture: texture, aspect: cvs.width / cvs.height, lineCount: lines.length };
}

export function normalizeText(value={}){
 return {content:String(value.content||'文字').slice(0,256),font:value.font==='serif'?'serif':'sans',size:Math.max(.02,Math.min(10,Number(value.size)||.5)),depth:Math.max(0,Math.min(5,Number(value.depth)||0)),color:/^#[0-9a-f]{6}$/i.test(value.color||'')?value.color:'#eeeeee',receiveShadow:value.receiveShadow!==false,castShadow:value.castShadow!==false,faceCameraId:String(value.faceCameraId||''),followCamera:!!value.followCamera};
}

export async function rebuildTextObject(object, value) {
	const text = normalizeText(value);
	const built = buildTextTexture(text);

	// size 是单行高度，整块高度按行数累加
	const lineH = text.size * 1.3;
	const height = lineH * built.lineCount;
	const width = height * built.aspect;

	const base = {
		color: new THREE.Color(text.color),
		roughness: 0.8,
		metalness: 0,
		transparent: true,
		alphaTest: 0.01,          // 透明区域不参与阴影，否则整块平面都会投影
		side: THREE.DoubleSide,
	};
	let geometry;
	let material;
	if (text.depth > 0) {
		geometry = new THREE.BoxGeometry(width, height, text.depth);
		const face = new THREE.MeshStandardMaterial(Object.assign({ map: built.texture }, base));
		const edge = new THREE.MeshStandardMaterial({ color: base.color, roughness: 0.8, metalness: 0 });
		// BoxGeometry 面序 px, nx, py, ny, pz, nz —— 正反两面贴图，四侧纯色
		material = [edge, edge, edge, edge, face, face];
	} else {
		geometry = new THREE.PlaneGeometry(width, height);
		material = new THREE.MeshStandardMaterial(Object.assign({ map: built.texture }, base));
	}

	const mesh = new THREE.Mesh(geometry, material);
	mesh.castShadow = text.castShadow;
	mesh.receiveShadow = text.receiveShadow;
	mesh.userData.ownedGeometry = true;
	mesh.userData.preserveMaterial = true;
	mesh.userData.ownedTexture = built.texture;

	// 清掉旧网格，连同它自己的贴图
	for (const old of [...object.children]) {
		object.remove(old);
		if (old.geometry) old.geometry.dispose();
		const mats = Array.isArray(old.material) ? old.material : [old.material];
		for (const m of mats) {
			if (!m) continue;
			if (m.map && m.map !== built.texture) m.map.dispose();
			m.dispose();
		}
		const prev = old.userData && old.userData.ownedTexture;
		if (prev && prev !== built.texture) prev.dispose();
	}

	object.add(mesh);
	object.userData.text = text;
	return object;
}

export async function createTextObject(record){const group=new THREE.Group();await rebuildTextObject(group,record.text);return group;}

export function faceTextObject(object,shot,follow=false){
 if(!object?.userData.text||!shot)return;
 object.lookAt(new THREE.Vector3().fromArray(shot.camera.position));object.userData.text.faceCameraId=shot.id;object.userData.text.followCamera=follow;
}

export function updateTextFacing(objects,shots,activeShot,camera){
 for(const o of objects){const text=o.userData.text;if(!text?.followCamera)continue;const index=shots.findIndex(s=>s.id===text.faceCameraId);if(index<0)continue;o.lookAt(index===activeShot?camera.position:new THREE.Vector3().fromArray(shots[index].camera.position));}
}

export function filterCSS(filter={}){
 const value=(key,min,max,base)=>Math.max(min,Math.min(max,Number(filter[key])||base));
 return `brightness(${value('brightness',.25,2,1)}) contrast(${value('contrast',.25,2,1)}) saturate(${filter.saturation===0?0:value('saturation',0,2,1)}) grayscale(${filter.style==='mono'?1:0}) sepia(${filter.style==='warm'?.32:0})`;
}

/** 导出截图里的 2D 文字。字体同样走系统栈，中文与 emoji 直接可用。 */
export function drawShotTexts(context,texts,width,height){
 for(const t of texts||[]){
  context.save();
  const px=Math.max(8,Number(t.size)||48)*(height/1024);
  context.font=px+'px '+pickFamily(t.font);
  context.fillStyle=t.color||'#ffffff';
  context.textAlign='center';
  context.textBaseline='middle';
  context.shadowColor=t.shadow?'#000a':'transparent';
  context.shadowBlur=t.shadow?4:0;
  const lines=String(t.content||'').split('\n');
  lines.forEach((line,i)=>context.fillText(line,(t.x??.5)*width,((t.y??.85)*height)+(i-(lines.length-1)/2)*Number(t.size||48)*height/1024*1.2));
  context.restore();
 }
}

export function mirrorPartner(name){let other=name.replace(/Left/g,'__RIGHT__').replace(/Right/g,'Left').replace(/__RIGHT__/g,'Right').replace(/\.L(?=\.|_|$)/g,'.__R__').replace(/\.R(?=\.|_|$)/g,'.L').replace(/\.__R__/g,'.R');if(other===name)other=name.replace(/L$/,'__R__').replace(/R$/,'L').replace(/__R__$/,'R');return other;}
export function copyLimbPose(bones,direction,get,rest,set){
 const byName=new Map(bones.map(n=>[n.name,n]));let count=0;
 const left=name=>/Left|\.L(?:\.|_|$)|L$/.test(name),right=name=>/Right|\.R(?:\.|_|$)|R$/.test(name);
 for(const source of bones){if(!(direction==='left-to-right'?left(source.name):right(source.name)))continue;const target=byName.get(mirrorPartner(source.name));if(!target||target===source)continue;const delta=rest(source).clone().invert().multiply(get(source));const mirrored=rest(target).clone().multiply(new THREE.Quaternion(delta.x,-delta.y,-delta.z,delta.w)).normalize();set(target,mirrored);count++;}
 return count;
}

// Mirror only the selected limb branch; the source and unrelated branches stay unchanged.
export function copySelectedLimbPose(bones,source,get,rest,set){
 const byName=new Map(bones.map(n=>[n.name,n]));if(!source||!byName.has(mirrorPartner(source.name))||mirrorPartner(source.name)===source.name)return 0;
 let count=0;source.traverse(n=>{if(!n.isBone)return;const target=byName.get(mirrorPartner(n.name)),base=rest(n);if(!target||target===n||!base||!rest(target))return;const delta=base.clone().invert().multiply(get(n));set(target,rest(target).clone().multiply(new THREE.Quaternion(delta.x,-delta.y,-delta.z,delta.w)).normalize());count++;});return count;
}
