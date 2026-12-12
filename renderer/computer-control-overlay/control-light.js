'use strict';
// A single GPU light field keeps the traveling front, interior
// illumination, and edge settlement continuous instead of sequencing layers.
(() => {
  const canvas = document.getElementById('intelligence-light');
  let playing=false, gpuAvailable=true;
  const fallback = () => {
    gpuAvailable=false;
    document.body.dataset.lightRenderer = 'fallback';
    canvas.hidden = true;
    document.querySelector('.control-overlay').classList.add('light-fallback');
  };
  window.controlLight = {
    start() { playing=true; document.body.classList.add('entering'); },
    stop() { playing=false; document.body.classList.remove('entering'); },
    slow() {}
  };
  try {
  const gl = canvas.getContext('webgl', { alpha: true, premultipliedAlpha: false, antialias: false, depth: false, stencil: false });
  if (!gl) { fallback(); return; }
  const vertex = 'attribute vec2 point; void main(){gl_Position=vec4(point,0.,1.);}';
  const fragment = `precision highp float;
  uniform vec2 size; uniform vec2 pixels; uniform float elapsed; uniform float motion;
  float ease(float a,float b,float x){return smoothstep(a,b,x);}
  vec3 lightColor(vec2 uv,float t){
    float drift=sin(t*.35)*.07;
    float pink=exp(-length((uv-vec2(.55+drift,.02))*vec2(1.2,1.5))*3.6);
    float orange=exp(-length((uv-vec2(.01,.43+drift))*vec2(1.5,1.))*4.);
    float blue=exp(-length((uv-vec2(.43-drift,.98))*vec2(1.,1.4))*3.8);
    float violet=exp(-length((uv-vec2(.99,.38-drift))*vec2(1.4,1.))*3.8);
    return (pink*vec3(1.,.12,.69)+orange*vec3(1.,.47,.12)+blue*vec3(.10,.68,1.)+violet*vec3(.58,.23,1.))/(pink+orange+blue+violet);
  }
  void main(){
    vec2 p=gl_FragCoord.xy/pixels*size;
    p.y=size.y-p.y;
    // Once settled, interior pixels are transparent and need no light math.
    float nearestEdge=min(min(p.x,size.x-p.x),min(p.y,size.y-p.y));
    if(elapsed>=.8 && nearestEdge>64.) { gl_FragColor=vec4(0.); return; }
    vec2 uv=p/size;
    vec2 origin=vec2(size.x*.5,0.);
    // The same soft traveling field controls onset, deformation and light.
    float distance=length((p-origin)*vec2(.92,1.));
    float farthest=length(vec2(size.x*.5,size.y));
    float travel=clamp(elapsed/.31,0.,1.);
    float reach=mix(-28.,farthest+size.y*.15,1.-pow(1.-travel,1.6));
    float softness=max(25.,size.y*.13);
    float arrived=1.-ease(reach-softness,reach+softness,distance);
    float localTime=elapsed-distance/(farthest/.29);
    float elastic=sin(max(localTime,0.)*23.)*exp(-max(localTime,0.)*10.)*ease(0.,.035,localTime);
    float inset=elastic*8.*motion;
    // Square screen boundary, displaced only during the arriving pressure wave.
    vec2 halfSize=size*.5-vec2(inset);
    vec2 q=abs(p-size*.5)-halfSize;
    float boundary=max(q.x,q.y);
    float inside=max(-boundary,0.);
    float rim=exp(-pow(boundary/1.6,2.));
    float halo=exp(-inside/9.)*(1.-ease(0.,3.,boundary));
    float outer=exp(-abs(boundary)/5.);
    vec3 color=lightColor(uv,elapsed*motion);
    color=mix(color,vec3(1.),rim*.28);
    // Broad light passes through the surface, then continuously drains to the
    // perimeter. It is neither an opaque scrim nor a separate expanding disc.
    float bodyEnvelope=ease(0.,.085,elapsed)*(1.-ease(.20,.79,elapsed));
    float bodyLight=bodyEnvelope*.31*exp(-distance/(farthest*1.8));
    float edgeStrength=ease(0.,.21,elapsed);
    float alpha=arrived*(bodyLight+edgeStrength*(rim*.72+halo*.25+outer*.10));
    gl_FragColor=vec4(color,clamp(alpha,0.,.95));
  }`;
  function compile(type, source) {
    const shader=gl.createShader(type); gl.shaderSource(shader,source); gl.compileShader(shader);
    if (!gl.getShaderParameter(shader,gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader));
    return shader;
  }
  const program=gl.createProgram(); gl.attachShader(program,compile(gl.VERTEX_SHADER,vertex)); gl.attachShader(program,compile(gl.FRAGMENT_SHADER,fragment)); gl.linkProgram(program);
  if (!gl.getProgramParameter(program,gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program));
  gl.useProgram(program);
  const buffer=gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER,buffer); gl.bufferData(gl.ARRAY_BUFFER,new Float32Array([-1,-1,1,-1,-1,1,-1,1,1,-1,1,1]),gl.STATIC_DRAW);
  const point=gl.getAttribLocation(program,'point'); gl.enableVertexAttribArray(point); gl.vertexAttribPointer(point,2,gl.FLOAT,false,0,0);
  const pixels=gl.getUniformLocation(program,'pixels');
  const size=gl.getUniformLocation(program,'size'), elapsed=gl.getUniformLocation(program,'elapsed'), motion=gl.getUniformLocation(program,'motion');
  const reduced=matchMedia('(prefers-reduced-motion: reduce)');
  let frame=0, started=0, previous=0, slow=false;
  function resize(){
    const ratio=Math.min(1,2560/innerWidth,Math.sqrt(3686400/(innerWidth*innerHeight)));
    canvas.width=Math.max(1,Math.round(innerWidth*ratio));
    canvas.height=Math.max(1,Math.round(innerHeight*ratio));
    gl.viewport(0,0,canvas.width,canvas.height);
  }
  function draw(t){gl.uniform2f(size,innerWidth,innerHeight);gl.uniform2f(pixels,canvas.width,canvas.height);gl.uniform1f(elapsed,reduced.matches?2:t);gl.uniform1f(motion,reduced.matches?0:1);gl.drawArrays(gl.TRIANGLES,0,6);}
  function tick(now){
    frame=0;
    if(!playing||document.hidden||!gpuAvailable)return;
    const t=(now-started)/1000*(slow?.25:1);
    // Full rate only for onset; quiet edge drift is capped to 30 Hz.
    if(t<1||now-previous>=32){draw(t);previous=now;}
    if(!reduced.matches||t<1)frame=requestAnimationFrame(tick);
  }
  document.body.dataset.lightRenderer='webgl';
  window.controlLight={
    start(){document.body.classList.add('entering');cancelAnimationFrame(frame);playing=true;if(!gpuAvailable)return;resize();started=performance.now();previous=0;draw(0);frame=requestAnimationFrame(tick);},
    stop(){document.body.classList.remove('entering');playing=false;cancelAnimationFrame(frame);if(gpuAvailable)gl.clear(gl.COLOR_BUFFER_BIT);},
    slow(value){slow=value;}
  };
  addEventListener('resize',()=>{if(!gpuAvailable)return;resize();if(playing)draw((performance.now()-started)/1000*(slow?.25:1));});
  document.addEventListener('visibilitychange',()=>{if(document.hidden){cancelAnimationFrame(frame);}else if(playing){frame=requestAnimationFrame(tick);}});
  canvas.addEventListener('webglcontextlost', event => {
    event.preventDefault(); cancelAnimationFrame(frame); fallback();
  });
  addEventListener('pagehide',()=>window.controlLight.stop());
  } catch(error) {
    fallback(); console.warn('[computer-control] light fallback:', error.message);
  }
})();
