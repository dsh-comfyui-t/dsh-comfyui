// Cache execution results until acknowledged: a lost network response must not
// replay destructive scene operations. The cache belongs to one editor window.
const TOUCH_DISTANCE = 0.012; // 间隙小于这个就算"接触中"（米）
const SKATE_MIN = 0.004;      // 位移小于这个不记（噪声，4mm）

/* 脚滑（Skate）：PhysDiff 把 Float / Skate 和 Penetrate 并列当错误指标。
   单次求解拿不到帧间信息，所以在控制桥这一层记上一帧的接触点。
   只有**两帧都接触**的点才参与计算 —— 抬脚再落下不是滑。 */
function measureSkate(prev, next) {
	if (!prev || !next || !prev.length || !next.length) return 0;
	const before = new Map();
	for (const c of prev) if (Math.abs(c.gap) <= TOUCH_DISTANCE) before.set(c.bone, c);
	if (!before.size) return 0;
	let worst = 0, bone = '';
	for (const c of next) {
		if (Math.abs(c.gap) > TOUCH_DISTANCE) continue;
		const p = before.get(c.bone);
		if (!p) continue;
		const d = Math.hypot(Number(c.x) - Number(p.x), Number(c.z) - Number(p.z));
		if (d > worst) { worst = d; bone = c.label || c.bone; }
	}
	return worst >= SKATE_MIN ? { skate: Math.round(worst * 1000) / 1000, skateBone: bone } : { skate: 0, skateBone: '' };
}

export function createSceneCommandRunner({apply,capture,snapshot,finish,busy=()=>false}){
 const completed=new Map();
 let prevContacts=null;
 return async function run(commands){
  for(const command of commands){
   if(busy())break;
   let result=completed.get(command.id);
   if(!result){
    try{
     const outcome=await apply(Array.isArray(command.operations)?command.operations:[]);
     const contacts=outcome?.contacts||[];
     const slide=measureSkate(prevContacts,contacts);
     prevContacts=contacts;
     result={applied:outcome?.applied||0,clamped:Number(outcome?.clamped)||0,penetration:Number(outcome?.penetration)||0,probe:outcome?.probe||null,scenePenetration:Number(outcome?.scenePenetration)||0,float:Number(outcome?.float)||0,contacts,skate:slide.skate||0,skateBone:slide.skateBone||'',solverRounds:Number(outcome?.solverRounds)||0,settled:Number(outcome?.settled)||0,sceneHitNames:outcome?.sceneHitNames||[],snapshot:snapshot()};
     try{result.screenshot=await capture();}catch(error){result.error='场景已执行，但截图回传失败：'+String(error?.message||error);}
    }catch(error){result={applied:Number(error?.applied)||0,error:String(error?.message||error),stack:String(error?.stack||'').slice(0,1200)};}
    completed.set(command.id,result);
   }
   // Propagate transport errors to the poller, retaining the result for retry.
   await finish({id:command.id,...result});
   completed.delete(command.id);
  }
 };
}
