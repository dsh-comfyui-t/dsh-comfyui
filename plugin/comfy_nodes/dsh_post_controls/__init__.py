"""DSH's small image bridge: no third-party packages beyond ComfyUI itself."""
import nodes
import comfy.utils
import torch
import comfy.model_management


class DSHPostScale:
    @classmethod
    def INPUT_TYPES(cls):
        return {'required':{'image':('IMAGE',),'reference':('IMAGE',),'factor':('FLOAT',{'default':2.,'min':.1,'max':8.,'step':.01})}}
    RETURN_TYPES=('IMAGE',)
    FUNCTION='scale'
    CATEGORY='DSH/Post controls'

    def scale(self,image,reference,factor):
        width=round(reference.shape[2]*factor);height=round(reference.shape[1]*factor)
        if min(width,height)<1 or max(width,height)>16384:raise ValueError('DSH 放大结果需为 1–16384 像素')
        return (comfy.utils.common_upscale(image.movedim(-1,1),width,height,'lanczos','disabled').movedim(1,-1),)


class DSHPostImageSize:
    @classmethod
    def INPUT_TYPES(cls):return {'required':{'image':('IMAGE',)}}
    RETURN_TYPES=('INT','INT')
    RETURN_NAMES=('width','height')
    FUNCTION='size'
    CATEGORY='DSH/Post controls'
    def size(self,image):return (image.shape[2],image.shape[1])


class DSHPostStage(nodes.PreviewImage):
    RETURN_TYPES=('IMAGE',)
    RETURN_NAMES=('image',)
    FUNCTION='stage'
    CATEGORY='DSH/Post controls'
    @classmethod
    def INPUT_TYPES(cls):
        spec=super().INPUT_TYPES();spec['optional']={**spec.get('optional',{}),'mask':('MASK',)};return spec
    def stage(self,images,filename_prefix='DSH-stage',prompt=None,extra_pnginfo=None,mask=None):
        result=self.save_images(images,filename_prefix,prompt,extra_pnginfo)
        if mask is not None and not bool(mask.any().item()):
            result['ui']['dsh_note']=['未获得可细化面部区域，保留输入图片']
        return {'ui':result['ui'],'result':(images,)}


class DSHVAEDecodeCPU:
    """显存见底时的备用解码：整段甩给 CPU。

    为什么不能直接调 vae.decode()：comfy/sd.py L1276 把它包在
    `model_management.cuda_device_context(self.device)` 里，L1280 还会
    `load_models_gpu([self.patcher], ...)` 把权重拉回显存 —— 那是 GPU 路径，
    调多少遍都在 GPU 上跑。真正的解码入口是 L1303/L1305 的
    `self.first_stage_model.decode(samples, ...)`，所以这里绕过 VAE.decode，
    直接把 first_stage_model 挪到 CPU 再调它。

    **必须把权重转成 fp32**（2026-11-28 实测）：WanVAE 权重是 bf16，而 CPU 上
    bf16 卷积没有硬件加速、走软件模拟，慢到不可用 ——
      latent 8x8  → 64px    bf16 17.79s / fp32 0.10s   （178×）
      latent 16x16 → 128px  bf16 122.28s / fp32 0.23s  （532×）
      latent 32x32 → 256px  bf16 905.16s / fp32 0.56s  （1616×）
    转 fp32 后 512px 约 2 秒、1024px 约 9 秒，才谈得上"应急可用"。

    **latent 必须是 5D**（详见下面 decode 里的注释）；4D 会被当成帧数，永不返回。

    跑完把权重转回 vae_dtype：ComfyUI 的 GPU 路径虽然会自己 reload，
    但同一次运行里残留 fp32 权重会让 CUDA 报 dtype 不匹配。

    tile_size=0 整段解码（最快，1024x1024 大约吃 2-4 GB 内存）；
    tile_size>0 按空间分块，内存占用降到 1/4 左右。
    """
    @classmethod
    def INPUT_TYPES(cls):
        return {'required':{
            'samples':('LATENT',{'tooltip':'要解码的 latent。'}),
            'vae':('VAE',{'tooltip':'用 CPU 跑解码的 VAE。'}),
            'tile_size':('INT',{'default':0,'min':0,'max':2048,'step':32,
                'tooltip':'0 = 整段 CPU 解码；>0 = 按此像素尺寸分块（省内存）。'}),
            'overlap':('INT',{'default':64,'min':0,'max':512,'step':32,'tooltip':'分块重叠像素，压接缝。'}),
        }}
    RETURN_TYPES=('IMAGE',)
    RETURN_NAMES=('image',)
    FUNCTION='decode'
    CATEGORY='DSH/Post controls'

    def decode(self,samples,vae,tile_size=0,overlap=64):
        latent=samples['samples']
        # 与 nodes.VAEDecode 一致：nested latent 取第一段（L340-341）
        if getattr(latent,'is_nested',False):
            latent=latent.unbind()[0]

        cpu=torch.device('cpu')
        fsm=vae.first_stage_model

        # WanVAE.decode 是视频解码器，吃 5D [b,c,t,h,w]：L493 用 z.shape[2] 当帧数。
        # 图像 latent 是 4D [b,c,h,w]，直接传进去 shape[2] 就变成高（8px latent → iter_=5），
        # 于是每个"帧"都跑一遍完整 decoder，形状还全错 —— 表现就是永不返回。
        # 补一个 t=1 维即可，解码后 5D 输出再折回 4D。
        latent_dim=getattr(vae,'latent_dim',None)
        if latent.ndim==4 and latent_dim!=2:
            latent=latent.unsqueeze(2)
        elif latent.ndim==5 and latent_dim==2:
            latent=latent[:,:,0]

        # CPU 上用 fp32：bf16/fp16 卷积没有 AVX 加速，慢一千倍（见类注释的实测表）
        fsm.to(cpu)
        fsm.to(torch.float32)
        latent=latent.to(device=cpu,dtype=torch.float32)

        try:
            if not tile_size or tile_size<=0:
                images=fsm.decode(latent)
            else:
                ratio=max(1,int(vae.spacial_compression_decode()))   # 8 或 4，由 VAE 自己报
                images=self._decode_tiled(fsm,latent,tile_size,overlap,ratio)
        finally:
            # 还原 dtype，避免同进程后续 GPU 解码撞 dtype 不匹配
            fsm.to(vae.vae_dtype)

        # WanVAE 回的是 [b,c,t,H,W]（c 是 RGB，t 是帧数=1）。
        # ComfyUI 的 IMAGE 约定是 [B,H,W,C]，必须先 permute 再 reshape；
        # 直接 reshape 会把通道当帧数，SaveImage 会报 "Cannot handle (1,1,H)"。
        if images.ndim==5:
            bb,cc,tt,hh,ww=images.shape
            images=images.permute(0,2,3,4,1).reshape(bb*tt,hh,ww,cc)
        elif images.ndim==4:
            images=images.movedim(1,-1)
        # 与 VAE.process_output 一致：把 [-1,1] 归一到 [0,1]
        images=images.add(1.0).div(2.0).clamp(0.0,1.0)
        return (images.to(dtype=torch.float32),)

    @staticmethod
    def _decode_tiled(fsm,latent,tile_size,overlap,ratio):
        """空间分块解码，只在内存吃紧时用。

        latent 此时已经规整成 5D [b,c,t,h,w]，t 恒为 1（图像）。
        每块独立解码后贴回画布；块间按 overlap 退让，只写本块区域，避免叠加变亮。
        """
        if latent.ndim==5:
            b,c,t,h,w=latent.shape
        else:
            b,c,h,w=latent.shape;t=1
            latent=latent.unsqueeze(2)
        tile_lat=max(1,tile_size//ratio)
        step=max(1,tile_lat-max(1,overlap//ratio))
        canvas=None
        for y0 in range(0,h,step):
            y1=min(h,y0+tile_lat)
            for x0 in range(0,w,step):
                x1=min(w,x0+tile_lat)
                chunk=fsm.decode(latent[:,:,:,y0:y1,x0:x1])
                # WanVAE 回的是 5D [b,3,t,H,W]，t=1，取掉时间维再贴
                if chunk.ndim==5:
                    chunk=chunk[:,:,0]
                if canvas is None:
                    canvas=torch.zeros((b,chunk.shape[1],h*ratio,w*ratio),dtype=chunk.dtype,device=chunk.device)
                py=y0*ratio;px=x0*ratio
                chh=min(chunk.shape[-2],canvas.shape[-2]-py)
                cww=min(chunk.shape[-1],canvas.shape[-1]-px)
                canvas[:,:,py:py+chh,px:px+cww]=chunk[:,:,:chh,:cww]
        if canvas is None:
            return fsm.decode(latent)
        return canvas


NODE_CLASS_MAPPINGS={
    'DSHPostScale':DSHPostScale,
    'DSHPostImageSize':DSHPostImageSize,
    'DSHPostStage':DSHPostStage,
    'DSHVAEDecodeCPU':DSHVAEDecodeCPU,
}
NODE_DISPLAY_NAME_MAPPINGS={
    'DSHPostScale':'DSH · Scale to factor',
    'DSHPostImageSize':'DSH · Image size',
    'DSHPostStage':'DSH · Stage checkpoint',
    'DSHVAEDecodeCPU':'DSH · VAE decode (CPU)',
}
