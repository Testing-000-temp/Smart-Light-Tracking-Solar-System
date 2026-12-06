(() => {
  'use strict';
  const cv = document.getElementById('scene');
  const ctx = cv.getContext('2d');
  if (!ctx) return;
  const home = { yaw: .52, pitch: .51 };
  let yaw = home.yaw, pitch = home.pitch;
  let current = 45, target = 45, available = true, frame = 0, time = 0, gesture = null;
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const clamp = (n, min, max) => Math.min(max, Math.max(min, n));
  const rad = x => x * Math.PI / 180;
  const faces = [[0,3,2,1],[4,5,6,7],[0,1,5,4],[3,7,6,2],[0,4,7,3],[1,2,6,5]];
  const identity = (x,y,z) => [x,y,z];
  const colors = {
    stand:['#33483d','#849990','#50695c','#3c5247','#3d554a','#567063'],
    base:['#1d3026','#536d5e','#3b5749','#283e34','#263a30','#3b5549'],
    panel:['#1d322c','#344d46','#677e74','#344b41','#405a50','#849b8d']
  };
  function paint() {
    const rect = cv.getBoundingClientRect(), w = rect.width, h = rect.height;
    if (!w || !h) return;
    const d = Math.min(2, devicePixelRatio || 1);
    const dw = Math.round(w*d), dh = Math.round(h*d);
    if (cv.width !== dw || cv.height !== dh) { cv.width = dw; cv.height = dh; }
    ctx.setTransform(d,0,0,d,0,0);
    const dark = document.documentElement.dataset.theme !== 'light';
    const cx = w * .53, cy = h * .52, scale = Math.min(w/5.65,h/3.75);
    const sa=Math.sin(yaw), ca=Math.cos(yaw), sp=Math.sin(pitch), cp=Math.cos(pitch);
    const view = [sa*cp,sp,ca*cp];
    const distance=7.6;
    const camera = [view[0]*distance,1.0+view[1]*distance,view[2]*distance];
    function project([x,y,z]) {
      y -= 1.0;
      const z1=x*sa+z*ca;
      const depth=y*sp+z1*cp;
      const zoom=scale*distance/(distance-depth);
      return [cx+(x*ca-z*sa)*zoom,cy-(y*cp-z1*sp)*zoom,depth];
    }
    function shape(points, fill, stroke, width=1) {
      ctx.beginPath();
      points.forEach(([x,y],i) => i?ctx.lineTo(x,y):ctx.moveTo(x,y));
      if(fill){ctx.closePath();ctx.fillStyle=fill;ctx.fill();}
      if(stroke){ctx.lineWidth=width;ctx.strokeStyle=stroke;ctx.stroke();}
    }
    const aura=ctx.createRadialGradient(cx,cy,10,cx,cy,Math.max(w*.62,h*.72));
    aura.addColorStop(0,dark?'#253d32':'#f0f6e8');
    aura.addColorStop(.63,dark?'#14241d':'#e5ecdf');
    aura.addColorStop(1,dark?'#101a16':'#dae5d8');
    ctx.fillStyle=aura;ctx.fillRect(0,0,w,h);
    for (let i=-5;i<=5;i+=.5) {
      const strength=.2*(1-Math.abs(i)/6);
      const color=dark?'rgba(160,205,178,'+strength+')':'rgba(64,96,77,'+strength+')';
      shape([project([i,0,-5]),project([i,0,5])],null,color);
      shape([project([-5,0,i]),project([5,0,i])],null,color);
    }
    for (let j=9;j>=1;j--) {
      const radius=j*.205;
      const p=Array.from({length:41},(_,i)=>project([Math.cos(i/40*Math.PI*2)*radius, .005, Math.sin(i/40*Math.PI*2)*radius*.66]));
      shape(p,dark?'rgba(3,9,6,.063)':'rgba(16,34,23,.026)');
    }
    if (!available) {
      ctx.fillStyle=dark?'#c7d8cb':'#314b38';
      ctx.textAlign='center';ctx.font='14px system-ui';ctx.fillText('Waiting for device telemetry',w/2,h/2);
      return;
    }
    const all=[];
    const tilt=rad((90-current)*.83), sn=Math.sin(tilt), cs=Math.cos(tilt);
    const panelT=(x,y,z)=>[x,1.46+y*cs-z*sn,y*sn+z*cs];
    const dot=(a,b)=>a[0]*b[0]+a[1]*b[1]+a[2]*b[2];
    function box(x,y,z,sx,sy,sz,pal,move=identity,solar=false) {
      const vertex=[[-1,-1,-1],[1,-1,-1],[1,-1,1],[-1,-1,1],[-1,1,-1],[1,1,-1],[1,1,1],[-1,1,1]]
        .map(([a,b,c])=>move(x+a*sx/2,y+b*sy/2,z+c*sz/2));
      const midpoint=move(x,y,z);
      for(const [f,indices] of faces.entries()){
        const pts=indices.map(i=>vertex[i]);
        const center=[0,1,2].map(i=>pts.reduce((sum,p)=>sum+p[i],0)/4);
        const normal=center.map((v,i)=>v-midpoint[i]);
        if(dot(normal,camera.map((v,i)=>v-center[i]))<=0)continue;
        all.push({pts:pts.map(project),depth:project(center)[2],color:pal[f],panel:solar,cells:solar&&f===1});
      }
    }
    box(0,.06,0,2.55,.12,1.38,colors.base);
    box(0,.14,0,2.38,.055,1.24,colors.base);
    for(const x of [-.64,.64]){
      box(x,.23,.02,.4,.14,.59,colors.base);
      box(x,.8,.02,.126,1.13,.145,colors.stand);
      box(x,1.39,.018,.22,.21,.26,colors.stand);
    }
    box(0,1.43,0,1.64,.116,.13,colors.stand);
    box(.8,1.27,.02,.29,.22,.35,colors.base);
    box(0,.075,0,3.58,.114,2.21,colors.panel,panelT,true);
    const projectCell=(x,z)=>project(panelT(x,.133,z));
    const panelFacingCamera=cs*(camera[1]-1.46)+sn*camera[2]>0;
    for(const f of all.sort((a,b)=>a.panel===b.panel?a.depth-b.depth:(Number(a.panel)-Number(b.panel))*(panelFacingCamera?1:-1))){
      shape(f.pts,f.color,dark?'#78958b40':'#2e534657',.75);
      if(!f.cells)continue;
      const sx=3.42/8, sz=2.06/5;
      for(let row=0;row<5;row++)for(let col=0;col<8;col++){
        const x=-1.71+col*sx,z=-1.03+row*sz, a=.019;
        const p=[projectCell(x+a,z+a),projectCell(x+sx-a,z+a),projectCell(x+sx-a,z+sz-a),projectCell(x+a,z+sz-a)];
        const g=ctx.createLinearGradient(p[0][0],p[0][1],p[2][0],p[2][1]);
        g.addColorStop(0,col%2?'#376863':'#40766e');g.addColorStop(.54,'#20433f');g.addColorStop(1,'#193431');
        shape(p,g,'#a1cabb3f',.65);
        for(let t=1;t<5;t++){
          const zz=z+a+(sz-2*a)*t/5;
          shape([projectCell(x+a,zz),projectCell(x+sx-a,zz)],null,'#8fbcb332',.5);
        }
        shape([projectCell(x+sx/2,z+a),projectCell(x+sx/2,z+sz-a)],null,'#add0bf54',.55);
      }
      shape([projectCell(-1.73,-1.05),projectCell(1.73,-1.05),projectCell(1.73,1.05),projectCell(-1.73,1.05),projectCell(-1.73,-1.05)],null,'#b0cbbe87',.95);
    }
  }
  function redraw() { if(!frame) frame=requestAnimationFrame(update); }
  function update(t) {
    frame=0;
    if(reduced.matches || Math.abs(target-current)<.14) current=target;
    else current+=(target-current)*Math.min(.5,Math.max(.08,(t-time)/115));
    time=t; paint();
    if(current!==target)redraw();
  }
  function reset(){yaw=home.yaw;pitch=home.pitch;redraw();}
  document.getElementById('resetView').onclick=reset;
  cv.addEventListener('pointerdown', e=>{
    if(e.button!==0 || gesture)return;
    gesture={ id:e.pointerId,x:e.clientX,y:e.clientY };
    cv.setPointerCapture(e.pointerId);
  });
  cv.addEventListener('pointermove',e=>{
    if(!gesture || gesture.id!==e.pointerId)return;
    yaw-=(e.clientX-gesture.x)*.011;
    pitch=clamp(pitch+(e.clientY-gesture.y)*.008,.16,1.27);
    gesture.x=e.clientX;gesture.y=e.clientY;redraw();
  });
  for(const name of ['pointerup','pointercancel','lostpointercapture'])cv.addEventListener(name,e=>{if(gesture?.id===e.pointerId)gesture=null;});
  cv.addEventListener('keydown',e=>{
    const keys={ArrowLeft:[.14,0],ArrowRight:[-.14,0],ArrowUp:[0,.09],ArrowDown:[0,-.09]};
    if(e.key==='Home'){e.preventDefault();reset();return;}
    if(!keys[e.key])return;
    e.preventDefault();yaw+=keys[e.key][0];pitch=clamp(pitch+keys[e.key][1],.16,1.27);redraw();
  });
  window.solsticeScene={
    show(angle) { available=Number.isFinite(angle); if(available)target=angle; redraw(); },
    setServoAngle(angle, immediate=false) {
      available=Number.isFinite(angle);
      if(available){
        const clamped=clamp(angle,0,180);
        target=clamped;
        if(immediate)current=clamped;
      }
      redraw();
    },
    getServoAngle() { return current; },
    refresh:redraw
  };
  if('ResizeObserver' in window) new ResizeObserver(redraw).observe(cv);
  else window.addEventListener('resize',redraw);
  redraw();
})();
