import * as THREE from './vendor/three.module.js';
// 人体可动范围（度，骨骼局部欧拉 XYZ）。约定与本 rig 一致：X=屈伸/前后摆，Y=扭转，Z=外展/侧摆。
// 肘与膝是单轴单向关节 —— 反折必须夹死，这是反转姿势最刺眼的来源。
// 最长前缀优先匹配，所以 DEF-spine003 不会退化成 DEF-spine 的范围。
const JOINT_LIMITS={
 'DEF-spine':[[-25,25],[-20,20],[-20,20]],
 'DEF-spine001':[[-30,30],[-25,25],[-25,25]],
 'DEF-spine002':[[-30,30],[-30,30],[-25,25]],
 'DEF-spine003':[[-30,35],[-30,30],[-25,25]],
 'DEF-spine004':[[-45,30],[-50,50],[-30,30]],
 'DEF-spine006':[[-35,35],[-60,60],[-30,30]],
 'DEF-pelvis':[[-20,20],[-20,20],[-15,15]],
 'DEF-shoulder':[[-25,25],[-30,30],[-20,35]],
 'DEF-upper_arm':[[-130,110],[-90,90],[-110,120]],
 'DEF-forearm':[[-5,150],[-40,40],[-7,7]],
 'DEF-hand':[[-70,80],[-25,25],[-35,45]],
 'DEF-thigh':[[-125,45],[-45,45],[-45,65]],
 'DEF-shin':[[-5,150],[-5,5],[-5,5]],
 'DEF-foot':[[-45,50],[-20,20],[-25,25]],
 'DEF-toe':[[-40,70],[-5,5],[-5,5]],
 'DEF-thumb':[[-20,90],[-30,30],[-20,20]],
 'DEF-f_':[[-20,100],[-15,15],[-10,10]],
 'DEF-palm':[[-30,60],[-15,15],[-15,15]],
};
const LIMIT_KEYS=Object.keys(JOINT_LIMITS).sort((a,b)=>b.length-a.length);
function jointLimitKey(name){for(const key of LIMIT_KEYS)if(name.startsWith(key))return key;return null;}
function jointLimit(name){for(const key of LIMIT_KEYS)if(name.startsWith(key))return JOINT_LIMITS[key];return null;}

/* ---------------- 区域限制（转动死区） ----------------
 逐轴夹区间不够：欧拉角在 180° 附近会换分支，逐轴夹会作用到错误的分量上；
 三轴"组合"起来还可能得到解剖上不存在的姿态（膝屈 100° 同时侧摆 50°）。
 所以先按关节类型做区域约束，再用三轴区间兜底：

 - HINGE（肘/膝/趾/手指）：只有一个自由度，**非主轴的旋转分量是死区，直接抹掉**。
   这是"转不动"而不是"转得少"，反折就无处可去。
 - BALL（肩/髋/腕/踝/肩带）：允许朝任意方向转，但总偏转角不超过一个锥角。
 - SPINE：小锥角，脊柱每节都不该大幅转。
*/
const HINGE_SPEC={
 'DEF-forearm':['x',-5,150],
 'DEF-shin':['x',-5,150],
 'DEF-toe':['x',-40,70],
 'DEF-thumb':['x',-20,90],
 'DEF-f_index':['x',-20,100],
 'DEF-f_middle':['x',-20,100],
 'DEF-f_ring':['x',-20,100],
 'DEF-f_pinky':['x',-20,100],
 'DEF-palm':['x',-30,60],
};
const BALL_CONE={
 'DEF-upper_arm':140,
 'DEF-thigh':130,
 'DEF-hand':75,
 'DEF-foot':55,
 'DEF-shoulder':45,
 'DEF-pelvis':35,
 'DEF-spine006':70,
 'DEF-spine004':50,
 'DEF-spine':40,
};
/* 球关节的扭转上限（绕骨自身 Y 轴）。BALL_CONE 只管"偏出去多少"，不管"转了多少"：
   肩能外展 140° 不等于能内旋 140°，髋能屈 120° 不等于能内旋 120°。
   抄 Unreal ConeConstraint 的 swing + twist 分离、HumanIK 的逐部位 Stiffness 语义。 */
const TWIST_LIMITS = {
	'DEF-upper_arm': [-90, 90],  // 肩内外旋
	'DEF-forearm': [-85, 85],    // 前臂旋前旋后（铰链之外的转）
	'DEF-thigh': [-45, 45],      // 髋内外旋
	'DEF-shin': [-20, 20],
	'DEF-hand': [-40, 40],
	'DEF-foot': [-25, 25],
	'DEF-shoulder': [-30, 30],
	'DEF-pelvis': [-15, 15],
	'DEF-spine': [-25, 25],
	'DEF-spine001': [-20, 20],
	'DEF-spine002': [-24, 24],
	'DEF-spine003': [-24, 24],
	'DEF-spine004': [-22, 22],
	'DEF-spine006': [-60, 60],   // 头左右转
};
const TWIST_KEYS = Object.keys(TWIST_LIMITS).sort((a, b) => b.length - a.length);
function twistLimit(name) { for (const k of TWIST_KEYS) if (name.startsWith(k)) return TWIST_LIMITS[k]; return null; }

/** 四元数绕给定轴的有符号转角（度，-180~180）。 */
function axisAngleDeg(q, axis) {
	const proj = new THREE.Vector3(q.x, q.y, q.z).dot(axis);
	let angle = THREE.MathUtils.radToDeg(2 * Math.atan2(proj, q.w));
	while (angle > 180) angle -= 360;
	while (angle < -180) angle += 360;
	return angle;
}

/** 球关节：裁完锥再裁扭转，返回重组后的四元数与是否被改。 */
function constrainConeTwist(q, coneDeg, twistDeg) {
	let out = q, hit = false;
	if (coneDeg) {
		const r = constrainCone(out, coneDeg);
		if (r.hit) { out = r.q; hit = true; }
	}
	if (twistDeg) {
		const axis = AXIS_VECTOR.y;
		const { twist, swing } = swingTwist(out, axis);
		const angle = axisAngleDeg(twist, axis);
		const clamped = THREE.MathUtils.clamp(angle, twistDeg[0], twistDeg[1]);
		if (Math.abs(clamped - angle) > 0.5) {
			out = swing.clone().multiply(new THREE.Quaternion().setFromAxisAngle(axis, THREE.MathUtils.degToRad(clamped)));
			hit = true;
		}
	}
	return { q: out, hit };
}

const AXIS_VECTOR = { x: new THREE.Vector3(1, 0, 0), y: new THREE.Vector3(0, 1, 0), z: new THREE.Vector3(0, 0, 1) };
const SWING_DEAD_ZONE=1.5; // 非主轴分量小于这个角度就不算碰死区（数值噪声）
const HINGE_KEYS=Object.keys(HINGE_SPEC).sort((a,b)=>b.length-a.length);
const CONE_KEYS=Object.keys(BALL_CONE).sort((a,b)=>b.length-a.length);
function hingeSpec(name){for(const k of HINGE_KEYS)if(name.startsWith(k))return HINGE_SPEC[k];return null;}
function ballCone(name){for(const k of CONE_KEYS)if(name.startsWith(k))return BALL_CONE[k];return null;}

/* ---- 支撑接触 / 悬空判据（Float） -------------------------------------
   PhysDiff (ICCV 2023) 把 Penetrate / Float / Skate 当一等指标；HumanIK 用
   "接触标记 + 地面对象 + Contact Stiffness" 做同一件事。我们原来没有这一层，
   所以"人坐在窗台面上方 16cm"这种事只能靠看图发现。这里补最小可用版：
   给定支撑面，报每个接触点与支撑面的竖直间隙 —— 负值穿进去，正值悬空。 */
const CONTACT_POINTS = [
	{ bone: 'DEF-footL', label: '左脚', offset: -0.078 },
	{ bone: 'DEF-footR', label: '右脚', offset: -0.078 },
	{ bone: 'DEF-toeL', label: '左脚趾', offset: -0.020 },
	{ bone: 'DEF-toeR', label: '右脚趾', offset: -0.020 },
	{ bone: 'DEF-handL', label: '左手', offset: -0.030 },
	{ bone: 'DEF-handR', label: '右手', offset: -0.030 },
	{ bone: 'DEF-pelvisL', label: '左臀', offset: -0.070 },
	{ bone: 'DEF-pelvisR', label: '右臀', offset: -0.070 },
];

/**
 * 支撑面下的接触报告。
 * planeY：地面高度（默认 0）。boxes：可选的台面/桌面盒（与场景障碍同格式）。
 * 返回按间隙升序的点，gap<0 表示穿进支撑面，gap>0 表示悬空。
 */
export function contactReport(joints, planeY = 0, boxes = []) {
	const bones = collectAllBones(joints);
	const out = [];
	for (const mark of CONTACT_POINTS) {
		const bone = bones.get(String(mark.bone).replace(/\./g, ''));
		if (!bone) continue;
		const p = bone.getWorldPosition(new THREE.Vector3());
		const y = p.y + mark.offset;
		let support = 'ground', gap = y - planeY;
		for (const box of boxes || []) {
			const insideXZ = p.x > box.min[0] - 0.02 && p.x < box.max[0] + 0.02 && p.z > box.min[2] - 0.02 && p.z < box.max[2] + 0.02;
			if (!insideXZ) continue;
			const g = y - box.max[1];
			if (Math.abs(g) < Math.abs(gap)) { gap = g; support = box.label || 'box'; }
		}
		out.push({ bone: mark.bone, label: mark.label, x: Math.round(p.x * 1000) / 1000, y: Math.round(y * 1000) / 1000, z: Math.round(p.z * 1000) / 1000, gap: Math.round(gap * 1000) / 1000, support });
	}
	out.sort((a, b) => a.gap - b.gap);
	return out;
}

/** 所有接触点里最接近支撑面的那个的间隙：正 = 整体悬空，负 = 有部位穿进去。 */
export function floatGap(joints, planeY = 0, boxes = []) {
	const rows = contactReport(joints, planeY, boxes);
	return rows.length ? rows[0].gap : 0;
}

/**
 * 把角色落到支撑面上（抄 HumanIK Floor Contact：接触不是只报数，要真的对上）。
 * gap > 0 悬空 → 整体往下落；gap < 0 穿进去 → 整体往上抬。
 * 只动 root.position.y，不改任何关节 —— 姿势本身不动，只挪人的高度。
 * 返回实际位移（米，0 = 本来就在支撑面上）。
 */
export function settleToSupport(root, joints, planeY = 0, boxes = [], tol = 0.005) {
	const rows = contactReport(joints, planeY, boxes);
	if (!rows.length) return 0;
	const gap = rows[0].gap;
	if (!Number.isFinite(gap) || Math.abs(gap) < tol) return 0;
	root.position.y -= gap;
	root.updateMatrixWorld(true);
	return Math.round(-gap * 1000) / 1000;
}

/** 球关节：允许任意方向，但总偏转角不超过锥角。 */
function constrainCone(q,coneDeg){
 const angle=THREE.MathUtils.radToDeg(2*Math.acos(Math.min(1,Math.abs(q.w))));
 if(angle<=coneDeg+0.5)return {q,hit:false};
 const axis=new THREE.Vector3(q.x,q.y,q.z);
 if(axis.lengthSq()<1e-12)return {q,hit:false};
 axis.normalize();
 return {q:new THREE.Quaternion().setFromAxisAngle(axis,THREE.MathUtils.degToRad(coneDeg)),hit:true};
}

/* ---------------- 输出端闸门（swing-twist） ----------------
 clampJoint 只保证"指令里的角度"合法。有两条路绕过它：
   - reach(IK) 直接把解算出的四元数写进骨骼
   - 欧拉角 → 四元数的往返在 180° 附近有歧义
 所以姿势摆完之后再按区域读回校验一次：读的是**骨骼真实姿态**，不是指令。

 swing-twist 分解：把增量四元数拆成"绕主轴转 twist" × "偏出主轴 swing"。
 铰链关节的 swing 就是反折/侧折的来源，超过死区就整块丢掉。 */
export function swingTwist(q,axis){
 const qv=new THREE.Vector3(q.x,q.y,q.z),proj=qv.dot(axis);
 let twist=new THREE.Quaternion(axis.x*proj,axis.y*proj,axis.z*proj,q.w);
 if(twist.lengthSq()<1e-12)twist=new THREE.Quaternion();else twist.normalize();
 return {twist,swing:q.clone().multiply(twist.clone().invert())};
}
export function areaNames(joints){
 const out=[];
 for(const name of joints.keys())if(hingeSpec(name)||ballCone(name))out.push(name);
 return out;
}
/** 对每个受限关节读回真实姿态，超出区域就重写；返回修正个数。 */
export function enforceJointAreas(names,readControl,setControl){
 let fixed=0;
 for(const name of names){
  const hinge=hingeSpec(name),cone=ballCone(name);
  if(!hinge&&!cone)continue;
  let q=null;
  try{q=readControl(name);}catch(error){continue;}
  if(!q)continue;
  if(hinge){
   const axis=AXIS_VECTOR[hinge[0]];
   const {twist,swing}=swingTwist(q,axis);
   const swingDeg=THREE.MathUtils.radToDeg(2*Math.acos(Math.min(1,Math.abs(swing.w))));
   const proj=new THREE.Vector3(q.x,q.y,q.z).dot(axis);
   let angle=THREE.MathUtils.radToDeg(2*Math.atan2(proj,q.w));
   while(angle>180)angle-=360;while(angle<-180)angle+=360;
   const main=THREE.MathUtils.clamp(angle,hinge[1],hinge[2]);
   if(swingDeg>SWING_DEAD_ZONE||Math.abs(main-angle)>0.5){
    setControl(name,new THREE.Quaternion().setFromAxisAngle(axis,THREE.MathUtils.degToRad(main)));
    fixed++;
   }
  } else {
   const r=constrainConeTwist(q,cone,twistLimit(name));
   if(r.hit){setControl(name,r.q);fixed++;}
  }
 }
 return fixed;
}

/**
 * 把一条 joint 指令约束进该关节的可行区域；返回新指令与是否被改。
 * 铰链走欧拉角的直接分量（**不能转四元数**：200° 和 −160° 是同一个旋转，
 * 走四元数会把"想弯 200°"夹成 −5°，等于反着来）。
 */
function clampJoint(op){
 const key=jointLimitKey(op.joint),limit=JOINT_LIMITS[key];
 if(!limit)return {op,hit:false};
 const deg=op.rotation;
 let hit=false,rotation=deg.slice();
 const hinge=hingeSpec(op.joint);
 if(hinge){
  const idx=hinge[0]==='x'?0:hinge[0]==='y'?1:2;
  for(let i=0;i<3;i++){
   if(i===idx){const main=THREE.MathUtils.clamp(deg[i],hinge[1],hinge[2]);if(Math.abs(main-deg[i])>0.5)hit=true;rotation[i]=main;}
   else{if(Math.abs(deg[i])>SWING_DEAD_ZONE)hit=true;rotation[i]=0;}   // 死区：直接抹掉
  }
 } else {
  const cone=ballCone(op.joint);
  if(cone){
   const q=new THREE.Quaternion().setFromEuler(new THREE.Euler(...deg.map(THREE.MathUtils.degToRad),'XYZ'));
   const area=constrainCone(q,cone);
   if(area.hit){hit=true;const e=new THREE.Euler().setFromQuaternion(area.q,'XYZ');rotation=[e.x,e.y,e.z].map(THREE.MathUtils.radToDeg);}
  }
 }
 /* 三轴区间兜底：无条件跑，区域约束没触发时也要挡逐轴越界 */
 const before=rotation.slice();
 rotation=rotation.map((v,i)=>THREE.MathUtils.clamp(v,limit[i][0],limit[i][1]));
 if(rotation.some((v,i)=>Math.abs(v-before[i])>0.5))hit=true;
 if(!hit)return {op,hit:false};
 return {op:{...op,rotation:rotation.map(v=>Math.round(v*1e3)/1e3)},hit:true};
}
const validVector=(v,limit)=>Array.isArray(v)&&v.length===3&&v.every(x=>typeof x==='number'&&Number.isFinite(x)&&Math.abs(x)<=limit);
export function validatePoseOperations(operations,context){
 if(!Array.isArray(operations)||operations.length>48)throw Error('AI 姿势指令数量无效');const joints=new Map(context.joints.map(j=>[j.id,j])),kept=[];let limited=0;
 for(const op of operations){if(!op||typeof op!=='object')throw Error('AI 姿势指令格式无效');
  if(op.type==='joint'){
   if(!validVector(op.rotation,720))throw Error('AI 关节角度无效');   /* 允许越界值进来，交给 clampJoint 夹 */
   /* 模型偶尔会给出当前模型没有的骨（bodykun 有 DEF-pelvisR，bodychan 屏蔽它）。
      这种情况下丢掉这一条就行 —— 抛错会让整批回滚，两条正确的 reach 也白摆。 */
   if(!joints.has(op.joint))continue;
   const {op:fixed,hit}=clampJoint(op);if(hit)limited++;kept.push(fixed);
  }
  else if(op.type==='reach'){
   if(new Set([op.root,op.mid,op.end]).size!==3||!validVector(op.target,10000)||('pole'in op&&!validVector(op.pole,10000)))throw Error('AI 肢体链或目标无效');
   if(![op.root,op.mid,op.end].every(id=>joints.has(id)))continue;
   if(!joints.get(op.mid).ancestors.includes(op.root)||!joints.get(op.end).ancestors.includes(op.mid))continue;
   kept.push(op);
  }
  else if(op.type==='transform'){if(!('position'in op||'rotation'in op)||'position'in op&&(!validVector(op.position,10000)||op.position.some((v,i)=>Math.abs(v-context.position[i])>3))||'rotation'in op&&!validVector(op.rotation,180))throw Error('AI 整体变换超出范围');kept.push(op);}
  else if(op.type==='reset')kept.push(op);
  else if(op.type==='settle')kept.push(op);
  else throw Error('AI 返回不支持的姿势操作');
 }
 return {operations:kept,clamped:limited};
}
export function solveTwoBoneReach(root,mid,end,target,pole,setLocal,refresh){
 refresh();const a=root.getWorldPosition(new THREE.Vector3()),b=mid.getWorldPosition(new THREE.Vector3()),c=end.getWorldPosition(new THREE.Vector3()),goal=new THREE.Vector3().fromArray(target),l1=a.distanceTo(b),l2=b.distanceTo(c);
 if(l1<1e-5||l2<1e-5)throw Error('该肢体链长度不足，无法求解');let direction=goal.clone().sub(a),distance=direction.length();if(distance<1e-6){direction.copy(c).sub(a);if(direction.lengthSq()<1e-9)direction.set(0,0,1);}direction.normalize();const d=THREE.MathUtils.clamp(distance,Math.abs(l1-l2)+1e-5,l1+l2-1e-5),bendSrc=(()=>{if(!pole)return null;const pv=new THREE.Vector3().fromArray(pole).sub(a);pv.addScaledVector(direction,-pv.dot(direction));if(pv.lengthSq()<1e-8)return null;const cur=b.clone().sub(a);cur.addScaledVector(direction,-cur.dot(direction));return new THREE.Vector3().fromArray(pole);})(),bend=(bendSrc||b).clone().sub(a);bend.addScaledVector(direction,-bend.dot(direction));if(bend.lengthSq()<1e-8){bend.set(0,0,1);bend.addScaledVector(direction,-bend.dot(direction));if(bend.lengthSq()<1e-8)bend.set(1,0,0).addScaledVector(direction,-direction.x);}bend.normalize();
 const cosine=THREE.MathUtils.clamp((l1*l1+d*d-l2*l2)/(2*l1*d),-1,1),elbow=a.clone().addScaledVector(direction,l1*cosine).addScaledVector(bend,l1*Math.sqrt(Math.max(0,1-cosine*cosine))),clamped=a.clone().addScaledVector(direction,d);
 const aim=(bone,from,to)=>{if(from.lengthSq()<1e-10||to.lengthSq()<1e-10)return;const delta=new THREE.Quaternion().setFromUnitVectors(from.normalize(),to.normalize()),world=bone.getWorldQuaternion(new THREE.Quaternion()).premultiply(delta),parent=bone.parent?.getWorldQuaternion(new THREE.Quaternion())||new THREE.Quaternion();setLocal(bone,parent.invert().multiply(world).normalize());refresh();};
 aim(root,b.clone().sub(a),elbow.clone().sub(a));const middle=mid.getWorldPosition(new THREE.Vector3()),tip=end.getWorldPosition(new THREE.Vector3());aim(mid,tip.sub(middle),clamped.sub(middle));
 return Math.abs(distance-d)>.001;
}
/* ---------------- 穿模约束 ----------------
 身体用胶囊近似：腹 / 胸 / 颈头三段。肢体按骨分段，算肢体段与躯干段的最近距离，
 小于半径和就是重叠。**小幅度重叠是允许的**——抱臂、手贴腹、大腿贴胸这些姿势
 本来就靠挤压做到，各段给不同的容忍深度（软组织大、颈头小）。
 超过容忍深度才算"大程度穿模"，沿最近点法线把肢体根骨朝外旋一小步，迭代到 tolerable。
 相邻关节（大腿 vs 髋、上臂 vs 肩）天然贴着，不参与检测。
*/
const BODY_CAPS = [
	{ a: 'DEF-spine001', b: 'DEF-spine003', r: 0.120, limit: 0.060 }, // 腹：最软，6cm 内算挤压
	{ a: 'DEF-spine003', b: 'DEF-spine004', r: 0.110, limit: 0.050 }, // 胸：5cm
	{ a: 'DEF-spine004', b: 'DEF-spine006', r: 0.095, limit: 0.025 }, // 颈 → 头：2.5cm
];
const LIMB_CAPS = [
	{ a: 'DEF-thighL', b: 'DEF-shinL', r: 0.075 },
	{ a: 'DEF-shinL', b: 'DEF-footL', r: 0.060 },
	{ a: 'DEF-thighR', b: 'DEF-shinR', r: 0.075 },
	{ a: 'DEF-shinR', b: 'DEF-footR', r: 0.060 },
	{ a: 'DEF-upper_armL', b: 'DEF-forearmL', r: 0.050 },
	{ a: 'DEF-forearmL', b: 'DEF-handL', r: 0.040 },
	{ a: 'DEF-upper_armR', b: 'DEF-forearmR', r: 0.050 },
	{ a: 'DEF-forearmR', b: 'DEF-handR', r: 0.040 },
];
const PENETRATION_TOLERANCE = 0.015; // 记录下限：1.5cm 以下连记都不记

/** 两条线段的最近点对（Ericson, Real-Time Collision Detection）。 */
function closestSegSeg(p1, q1, p2, q2) {
	const d1 = q1.clone().sub(p1), d2 = q2.clone().sub(p2), r = p1.clone().sub(p2);
	const a = d1.dot(d1), e = d2.dot(d2), f = d2.dot(r);
	let s = 0, t = 0;
	if (a <= 1e-9 && e <= 1e-9) { s = 0; t = 0; }
	else if (a <= 1e-9) { s = 0; t = THREE.MathUtils.clamp(f / e, 0, 1); }
	else {
		const c = d1.dot(r);
		if (e <= 1e-9) { t = 0; s = THREE.MathUtils.clamp(-c / a, 0, 1); }
		else {
			const b = d1.dot(d2), den = a * e - b * b;
			s = Math.abs(den) > 1e-12 ? THREE.MathUtils.clamp((b * f - c * e) / den, 0, 1) : 0;
			t = (b * s + f) / e;
			if (t < 0) { t = 0; s = THREE.MathUtils.clamp(-c / a, 0, 1); }
			else if (t > 1) { t = 1; s = THREE.MathUtils.clamp((b - c) / a, 0, 1); }
		}
	}
	return { p: p1.clone().addScaledVector(d1, s), q: p2.clone().addScaledVector(d2, t), s, t };
}

/** 模型体型系数：骨盆→头的距离 / bodychan 基准 0.675。瘦模型（bodykun）半径要缩，
    否则同一套胶囊半径会把瘦的那具误判成穿模。 */
export function bodyScale(joints) {
	const pelvis = joints.get('DEF-spine'), head = joints.get('DEF-spine006');
	if (!pelvis || !head) return 1;
	const d = pelvis.getWorldPosition(new THREE.Vector3()).distanceTo(head.getWorldPosition(new THREE.Vector3()));
	return d > 0.05 ? d / 0.675 : 1;
}

/** 当前姿势下的穿模对，按深度降序。scale 是该模型的体型系数（见 bodyScale）。 */
export function penetrationPairs(joints, scale = bodyScale(joints)) {
	const pos = (n) => { const bone = joints.get(n); return bone ? bone.getWorldPosition(new THREE.Vector3()) : null; };
	const hits = [];
	for (const limb of LIMB_CAPS) {
		const p1 = pos(limb.a), q1 = pos(limb.b);
		if (!p1 || !q1) continue;
		for (const body of BODY_CAPS) {
			const p2 = pos(body.a), q2 = pos(body.b);
			if (!p2 || !q2) continue;
			const { p, q, s } = closestSegSeg(p1, q1, p2, q2);
			/* 肢体根端天然长在躯干里（髋、肩），只查远端 65% */
			if (s < 0.35) continue;
			const depth = (limb.r + body.r) * scale - p.distanceTo(q);
			if (depth > PENETRATION_TOLERANCE) hits.push({ limb, body, p, q, depth });
		}
	}
	hits.sort((x, y) => y.depth - x.depth);
	return hits;
}

/**
 * 把超过容忍深度的穿模推出来。返回推出的最大深度（米，0 = 没穿或只在小幅挤压内）。
 * 只旋转肢体段的根骨，末端会略微移动，但不会破坏 IK 已解好的其他骨。
 * 推的目标是"回到该部位的容忍深度"，不是完全分开 —— 抱臂、手贴腹这类姿势要保住。
 */
export function resolvePenetration(joints, setLocal, refresh, rounds = 10) {
	let worst = 0;
	for (let i = 0; i < rounds; i++) {
		refresh();
		const hits = penetrationPairs(joints).filter((h) => h.depth > h.body.limit);
		if (!hits.length) break;
		const { limb, body, p, q, depth } = hits[0];
		if (depth > worst) worst = depth;
		const bone = joints.get(limb.a);
		const end = joints.get(limb.b);
		if (!bone || !end) break;
		const a = bone.getWorldPosition(new THREE.Vector3()), b = end.getWorldPosition(new THREE.Vector3());
		const normal = p.clone().sub(q);
		if (normal.lengthSq() < 1e-9) break;
		normal.normalize();
		const dir = b.clone().sub(a);
		const length = dir.length();
		if (length < 1e-6) break;
		dir.normalize();
		const axis = new THREE.Vector3().crossVectors(dir, normal);
		if (axis.lengthSq() < 1e-9) break;
		axis.normalize();
		// 只推超出容忍的那部分（再留一点余量），转角 ≈ 超出量 / 段长
		const excess = Math.max(0, depth - body.limit * 0.6);
		/* 同上：软的更软。自身挤压本来就允许压进去，推得太狠会把抱臂姿势拆开 */
		const softSelf = Math.min(1, excess / 0.04 + 0.2);
		const angle = Math.min(0.25, Math.max(0.01, (excess / length) * 0.9 * softSelf));
		const world = new THREE.Quaternion().setFromAxisAngle(axis, angle).multiply(bone.getWorldQuaternion(new THREE.Quaternion()));
		const parent = bone.parent && bone.parent.isBone ? bone.parent.getWorldQuaternion(new THREE.Quaternion()) : new THREE.Quaternion();
		setLocal(bone, parent.invert().multiply(world).normalize());
	}
	refresh();
	/* 报"处理完还剩多少"，0 表示干净；推不动的残余深度如实报出来 */
	const rest = penetrationPairs(joints).filter((h) => h.depth > h.body.limit);
	return rest.length ? Math.round(rest[0].depth * 1000) / 1000 : 0;
}

/* ---- 场景件穿模 ----------------------------------------------------------
   自身穿模用"胶囊 vs 胶囊"，跟场景件不能照搬：坐在窗台上、脚踩地板时，骨骼
   本来就贴着实体表面。所以改成"关节球心 vs 盒子"——只有关节真的进到实体内部
   才算穿模，贴着表面（关节球半径 3.5cm 以内）一律不报。
   地板 / 楼板 / 屋顶不进障碍表（editor.js 的 sceneObstacles 已排除）。 */
const JOINT_SOLID_RADIUS = 0.035; // 关节球半径：球心离表面这么近算贴住
const SCENE_TOLERANCE = 0.02;     // 球心进盒超过 2cm 才处理
const SCENE_MAX_ROUNDS = 16;

/** 点在盒内的深度（>0 在里面，值 = 到最近内壁的距离）；在外面返回 0。 */
function boxDepth(p, box) {
	const inside = p.x > box.min[0] && p.x < box.max[0] && p.y > box.min[1] && p.y < box.max[1] && p.z > box.min[2] && p.z < box.max[2];
	if (!inside) return 0;
	return Math.min(p.x - box.min[0], box.max[0] - p.x, p.y - box.min[1], box.max[1] - p.y, p.z - box.min[2], box.max[2] - p.z);
}

/** 从盒内出去的方向：朝最近的那面内壁。 */
function boxExitNormal(p, box) {
	const d = [p.x - box.min[0], box.max[0] - p.x, p.y - box.min[1], box.max[1] - p.y, p.z - box.min[2], box.max[2] - p.z];
	let best = 0;
	for (let i = 1; i < 6; i++) if (d[i] < d[best]) best = i;
	const n = new THREE.Vector3();
	n.setComponent(best >> 1, (best & 1) === 1 ? 1 : -1);
	return n;
}

/** 当前姿势下关节插进场景件的列表，按深度降序。 */
/* joints 只含"可控"那 61 根，手指、脚掌、pelvis 这些不在里面，但它们同样会插进
   墙里。所以碰撞检测要从任意一根骨爬到骨架根，再收全部 71 根。 */
function collectAllBones(joints) {
	const map = new Map();
	for (const [, bone] of joints) {
		if (!bone) continue;
		let root = bone;
		while (root.parent && root.parent.isBone) root = root.parent;
		root.traverse((o) => { if (o.isBone) map.set(String(o.name).replace(/\./g, ''), o); });
		if (map.size) break;
	}
	for (const [name, bone] of joints) if (!map.has(name) && bone) map.set(name, bone);
	return map;
}

export function sceneJointHits(joints, obstacles) {
	const hits = [];
	if (!obstacles || !obstacles.length) return hits;
	const bones = collectAllBones(joints);
	for (const [name, bone] of bones) {
		if (!bone) continue;
		const p = bone.getWorldPosition(new THREE.Vector3());
		for (const box of obstacles) {
			const depth = boxDepth(p, box) - JOINT_SOLID_RADIUS;
			if (depth > SCENE_TOLERANCE) hits.push({ name, bone, box, p: p.clone(), depth });
		}
	}
	hits.sort((a, b) => b.depth - a.depth);
	return hits;
}

/**
 * 把插进场景件的关节转出来。返回剩余的最大深度（0 = 干净）。
 * 手法和 resolvePenetration 同构：绕父骨转，轴 = (父骨→关节) × 出盒法线。
 */
export function resolveScenePenetration(joints, obstacles, setLocal, refresh, rounds = SCENE_MAX_ROUNDS) {
	/* 软约束预热带：抄 Unreal ConeConstraint 的 contact_distance / HumanIK 的 Contact Stiffness。
	   以前是"超过 SCENE_TOLERANCE 才动"，接触瞬间会顿一下；现在靠近阈值就按比例施力，
	   越接近力越大，视觉上是渐进压住而不是硬撞。 */
	const SOFT_BAND = 0.03;
	if (!obstacles || !obstacles.length) return 0;
	let worst = 0;
	/* 可控骨的判定集合建一次就够，每轮重建是浪费（这是每帧都要跑的路径）。 */
	const controllable = new Set([...joints.keys()].map((k) => String(k).replace(/\./g, '')));
	for (let i = 0; i < rounds; i++) {
		refresh();
		const hits = sceneJointHits(joints, obstacles);
		if (!hits.length) break;
		for (const hit of hits) if (hit.depth > worst) worst = hit.depth;
		/* 检测跑全骨（手指尖也算），但推出要作用在"可控骨"上：转一根指节只会挪走
		   指甲，看起来毫无变化。所以沿父链上溯到第一根可控骨，转它的父骨，整段一起让开。
		   同一父骨下有多个命中时（三根手指一起插进墙）只推一次 —— 挨个推会互相抵消，
		   上一版就是这样把手指留在墙里推不出来的。 */
		const seen = new Set();
		let acted = 0;
		for (const hit of hits) {
			if (acted >= 3) break;
			let joint = hit.bone;
			while (joint && joint.isBone && !controllable.has(String(joint.name).replace(/\./g, ''))) joint = joint.parent;
			if (!joint || !joint.isBone) continue;
			const pivot = joint.parent;
			/* 要移动的是 joint 本身，所以必须转它的父骨 pivot —— 转 joint 只会带走脚趾手指，
			   关节位置一动不动（这是第一版推不动的真正原因）。 */
			if (!pivot || !pivot.isBone) continue;
			if (seen.has(pivot)) continue;
			seen.add(pivot);
			const anchor = pivot.parent;
			if (!anchor || !anchor.isBone) continue;
			const anchorWorld = anchor.getWorldPosition(new THREE.Vector3());
			/* 用**当前**位置重算，不能用 hit.p —— 同一轮里前一个 pivot 转过之后
			   refresh() 已经把世界坐标全改了，拿旧的 p 算方向会推向错误的一侧。 */
			const pNow = joint.getWorldPosition(new THREE.Vector3());
			const dir = pNow.clone().sub(anchorWorld);
			const length = dir.length();
			if (length < 1e-6) continue;
			const normal = boxExitNormal(pNow, hit.box);
			const axis = new THREE.Vector3().crossVectors(dir.clone().normalize(), normal);
			/* 枢轴→关节方向和出盒法线平行时叉积为 0，换一个正交基准再叉 */
			if (axis.lengthSq() < 1e-9) {
				const fallback = Math.abs(normal.x) < 0.9 ? new THREE.Vector3(1, 0, 0) : new THREE.Vector3(0, 0, 1);
				axis.crossVectors(dir.clone().normalize(), fallback);
			}
			if (axis.lengthSq() < 1e-9) continue;
			axis.normalize();
			/* 柔度：越接近阈值推得越轻，超过阈值才算全力。去掉接触瞬间的突跳 */
			const over = Math.max(0, hit.depth - SCENE_TOLERANCE);
			const soft = Math.min(1, over / SOFT_BAND + 0.15);
			const angle = Math.min(0.45, Math.max(0.02, (hit.depth / length) * 1.4 * soft));
			const world = new THREE.Quaternion().setFromAxisAngle(axis, angle).multiply(pivot.getWorldQuaternion(new THREE.Quaternion()));
			setLocal(pivot, anchor.getWorldQuaternion(new THREE.Quaternion()).invert().multiply(world).normalize());
			refresh();
			acted++;
		}
	}
	refresh();
	const rest = sceneJointHits(joints, obstacles);
	/* 报"这一轮处理掉的量"——推干净了就是推前的深度，推不动就报剩余，
	   0 表示本来就没穿。这样"限制起了作用"和"没穿模"不会都显示 0。 */
	const residue = rest.length ? rest[0].depth : 0;
	return Math.round(Math.max(worst, residue) * 1000) / 1000;
}

/**
 * 统一约束求解：限位 / 场景碰撞 / 自身挤压 交替投影，直到不再改善。
 *
 * 以前是固定顺序各跑一次（场景 → 自身 → 限位）。问题在于后一步会推翻前一步：
 * 限位把肩收回去，手又插进墙里；场景把手推出来，肩又超出锥角。顺序变一下结果就不同，
 * 而且没有任何一次迭代"看过别人修正后的状态"。
 *
 * 交替投影（Gauss-Seidel 式的约束松弛）让每轮每个约束都作用于上一轮修正后的姿态。
 * 硬约束（关节限位）先做，软约束（自身挤压，允许一定深度）后做，场景碰撞居中。
 *
 * 收敛判据两条：限位已无修正且总穿模小于 1mm；或总穿模不再下降（防振荡，比如
 * "推出 → 超限位 → 收回 → 又穿"这种死循环）。
 */
export function solveConstraints(joints, context, hooks, rounds = 8) {
	const { setLocal, setControl, readControl, refresh } = hooks;
	const names = areaNames(joints);
	const obstacles = (context && context.obstacles) || [];
	let worstScene = 0, worstSelf = 0, areaFixed = 0, prevTotal = Infinity, used = 0, stale = 0;
	for (let i = 0; i < rounds; i++) {
		used = i + 1;
		refresh();
		let fixed = 0;
		try { fixed = enforceJointAreas(names, readControl, setControl); } catch (error) { fixed = 0; }
		areaFixed += fixed;
		let scene = 0;
		try { scene = resolveScenePenetration(joints, obstacles, setLocal, refresh, 4); } catch (error) { scene = 0; }
		let self = 0;
		try { self = resolvePenetration(joints, setLocal, refresh, 4); } catch (error) { self = 0; }
		if (scene > worstScene) worstScene = scene;
		if (self > worstSelf) worstSelf = self;
		/* 收敛判据必须用**剩余量**，不能用上面两个"处理量"——处理量等于推前的深度，
		   每轮都差不多，拿它比永远不下降，第二轮就误判成"不再改善"提前退出。
		   这里直接重新数一遍还剩多少。 */
		const restScene = sceneJointHits(joints, obstacles);
		const restSelf = penetrationPairs(joints).filter((h) => h.depth > h.body.limit);
		const total = (restScene.length ? restScene[0].depth : 0) + (restSelf.length ? restSelf[0].depth : 0);
		if (fixed === 0 && total < 1e-3) break;
		/* 不再改善就停 —— 但要连续两轮都不改善。软约束（预热带柔度）每轮只推一部分，
		   单轮"看起来没进展"很常见，一轮就停会把还能推掉的残留留在身上。 */
		if (fixed === 0 && total >= prevTotal - 1e-4) {
			stale++;
			if (stale >= 2) break;
		} else stale = 0;
		prevTotal = total;
	}
	refresh();
	return { scene: worstScene, self: worstSelf, area: areaFixed, rounds: used };
}

export function applyPoseOperations(operations,context,hooks){
 const checked=validatePoseOperations(operations,context),kept=checked.operations;const {root,joints,readLocal,readControl,setLocal,setControl,rest,refresh}=hooks,original=new Map([...joints.values()].map(n=>[n,readLocal(n).clone()])),position=root.position.clone(),quaternion=root.quaternion.clone();let clamped=checked.clamped;
 let wantSettle=!!(context&&context.settle===true);
 try{for(const op of kept){if(op.type==='settle'){wantSettle=op.enabled!==false;continue;}if(op.type==='joint'){const n=joints.get(op.joint);setControl(n,new THREE.Quaternion().setFromEuler(new THREE.Euler(...op.rotation.map(THREE.MathUtils.degToRad),n.rotation.order)));refresh();}
  else if(op.type==='reach')clamped+=Number(solveTwoBoneReach(joints.get(op.root),joints.get(op.mid),joints.get(op.end),op.target,op.pole,setLocal,refresh));
  /* reset 用 setLocal 写绝对 rest：bodychan 没有 jointFrame，setControl 收的是
     "相对 rest 的增量"，传 identity 会把 local 四元数写成 (0,0,0,1)，整具模型塌掉。
     真正的 bugs 在路由层——reset 之前根本没进 pose 分支（见 editor.js 的 POSE_OPS）。 */
  else if(op.type==='reset'){for(const n of joints.values())setLocal(n,rest(n).clone());refresh();}
  else {if(op.position)root.position.fromArray(op.position);if(op.rotation)root.quaternion.setFromEuler(new THREE.Euler(...op.rotation.map(THREE.MathUtils.degToRad),root.rotation.order));refresh();}}
 /* 统一约束求解：限位 / 场景 / 自身交替投影。以前是三段固定顺序各跑一次，
    后一步会推翻前一步（限位收完又插墙、推出后肩又超锥角），顺序一变结果就不同。 */
 let scenePenetration=0,penetration=0,areaFixed=0,solverRounds=0,sceneHitNames=[];
 try{
  /* 先记一份"求解前插进墙的是哪几根"——solve 会把它们推出来，事后 probe 看不到，
     排查"坐窗台为什么报 0.06"这类问题时没有它就只能猜。 */
  try{sceneHitNames=sceneJointHits(joints,(context&&context.obstacles)||[]).slice(0,4).map((h)=>h.name+'@'+h.p.toArray().map((v)=>v.toFixed(3)).join(',')+'d'+h.depth.toFixed(3));}catch(error){sceneHitNames=[];}
  const solved=solveConstraints(joints,context,hooks);
  scenePenetration=solved.scene;penetration=solved.self;areaFixed=solved.area;solverRounds=solved.rounds;
 }catch(error){scenePenetration=-1;}
 if(areaFixed)clamped+=areaFixed;
  /* 支撑接触：先"落到支撑面"（抄 HumanIK Floor Contact 的接触对齐），再报明细。
    以前只报数不修正 —— 上一轮窗台坐姿偏差就是缺这个动作。
    context.settle === false 可关掉（跳跃、下坠这类故意悬空的姿势要保留高度）。 */
 let float=0,contacts=[],settled=0;
 /* settle 只在显式要求时做（op: {type:'settle',enabled:true}）。默认不动，因为
    跳跃、下落、挂墙这类姿势本来就该悬空 —— 自动吸附会把它们全按到地面上。 */
 if(wantSettle){
  try{settled=settleToSupport(root,joints,0,(context&&context.obstacles)||[]);if(settled)refresh();}catch(error){settled=0;}
 }
 try{contacts=contactReport(joints,0,(context&&context.obstacles)||[]);float=contacts.length?contacts[0].gap:0;}catch(error){float=-999;}
 return {changed:kept.length>0||areaFixed>0||scenePenetration>0,clamped,penetration,scenePenetration,float,contacts:contacts.slice(0,5),solverRounds,settled,sceneHitNames};
 }catch(error){root.position.copy(position);root.quaternion.copy(quaternion);for(const [n,q]of original)setLocal(n,q);refresh();throw error;}
}
