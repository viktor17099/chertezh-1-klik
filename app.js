/* Чертёж 1 клик (GPU-рисовалка) — рисование и чертежи на GPU через WebGL2 (запасной вариант WebGL1).
   (c) 2026 Южиков Виктор Александрович, MIT */
(function(){
'use strict';
let BG = [0.027, 0.027, 0.059];       // цвет фона #07070f (меняется темой «Синька»)
const MAX_UNDO = 20;                    // >= 10 шагов
const canvas = document.getElementById('gl');
const $ = id => document.getElementById(id);
const toast = (t) => { const e=$('toast'); e.textContent=t; e.classList.add('show'); clearTimeout(toast.t); toast.t=setTimeout(()=>e.classList.remove('show'),1600); };
function fail(msg){ const e=$('err'); e.style.display='flex'; e.textContent=msg; }

// ---------- GL context ----------
const attrs = {alpha:false, antialias:false, depth:false, stencil:false, preserveDrawingBuffer:true, powerPreference:'high-performance'};
let gl = canvas.getContext('webgl2', attrs);
const isGL2 = !!gl;
if(!gl) gl = canvas.getContext('webgl', attrs) || canvas.getContext('experimental-webgl', attrs);
if(!gl){ fail('Ваш браузер не поддерживает WebGL. Обновите браузер или включите аппаратное ускорение.'); return; }

let gpuName = '';
try { const ext = gl.getExtension('WEBGL_debug_renderer_info'); if(ext) gpuName = gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) || ''; } catch(e){}

function compile(type, src){
  const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s);
  if(!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error('Shader: ' + gl.getShaderInfoLog(s));
  return s;
}
function program(vs, fs){
  const p = gl.createProgram(); gl.attachShader(p, compile(gl.VERTEX_SHADER, vs)); gl.attachShader(p, compile(gl.FRAGMENT_SHADER, fs)); gl.linkProgram(p);
  if(!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error('Link: ' + gl.getProgramInfoLog(p));
  const u = {}; const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
  for(let i=0;i<n;i++){ const info = gl.getActiveUniform(p, i); u[info.name] = gl.getUniformLocation(p, info.name); }
  return {p, u};
}

// ---------- Shaders (GLSL ES 1.00 — работает и в WebGL1, и в WebGL2) ----------
const stampVS = [
'attribute vec2 aCorner;',
'attribute vec2 aPos;',      // центр штампа, пиксели холста
'attribute vec4 aData;',     // радиус, режим, оттенок радуги (0..1), сила
'uniform vec2 uRes;',
'varying vec2 vL;',
'varying vec4 vData;',
'void main(){',
'  vL = aCorner; vData = aData;',
'  vec2 p = aPos + aCorner * aData.x;',
'  vec2 c = p / uRes * 2.0 - 1.0;',
'  gl_Position = vec4(c.x, -c.y, 0.0, 1.0);',
'}'].join('\n');

const stampFS = [
'precision highp float;',
'uniform vec3 uColor;',
'uniform float uOpacity;',
'uniform float uRainbow;',
'varying vec2 vL;',
'varying vec4 vData;',
'vec3 hsv2rgb(float h){',
'  vec3 k = mod(vec3(5.0, 3.0, 1.0) + h * 6.0, 6.0);',
'  return clamp(min(k, 4.0 - k), 0.0, 1.0);',
'}',
'void main(){',
'  float d = length(vL);',
'  float mode = vData.y;',
'  float aa = clamp(1.5 / vData.x, 0.005, 0.5);',
'  vec3 col = mix(uColor, hsv2rgb(fract(vData.z)), uRainbow);',
'  float a;',
'  if(mode < 0.5){',            // обычная
'    a = 1.0 - smoothstep(1.0 - aa, 1.0, d);',
'  } else if(mode < 1.5){',     // неон: яркое ядро + ореол, аддитивно
'    float core = 1.0 - smoothstep(0.18, 0.34 + aa, d);',
'    float halo = exp(-d * d * 4.5) * (1.0 - smoothstep(0.8, 1.0, d));',
'    a = min(1.0, core + halo * 0.55);',
'    col = mix(col, vec3(1.0), core * 0.75);',
'  } else if(mode < 2.5){',     // мягкая
'    a = pow(max(0.0, 1.0 - d), 1.6);',
'  } else {',                   // ластик
'    a = 1.0 - smoothstep(0.75, 1.0, d);',
'  }',
'  a *= uOpacity * vData.w;',
'  if(a <= 0.002) discard;',
'  gl_FragColor = vec4(col * a, a);',
'}'].join('\n');

const quadVS = [
'attribute vec2 aPos;',
'varying vec2 vUV;',
'void main(){ vUV = aPos * 0.5 + 0.5; gl_Position = vec4(aPos, 0.0, 1.0); }'].join('\n');

const copyFS = [
'precision highp float;',
'uniform sampler2D uTex;',
'varying vec2 vUV;',
'void main(){ gl_FragColor = texture2D(uTex, vUV); }'].join('\n');

const brightFS = [
'precision highp float;',
'uniform sampler2D uTex;',
'uniform vec2 uTexel;',
'varying vec2 vUV;',
'void main(){',
'  vec3 s = vec3(0.0);',
'  for(int y=-1;y<=1;y++) for(int x=-1;x<=1;x++){',
'    s += texture2D(uTex, vUV + vec2(float(x), float(y)) * uTexel * 1.5).rgb;',
'  }',
'  s /= 9.0;',
'  float l = max(max(s.r, s.g), s.b);',
'  float k = smoothstep(0.25, 0.9, l);',
'  gl_FragColor = vec4(s * k, 1.0);',
'}'].join('\n');

const blurFS = [
'precision highp float;',
'uniform sampler2D uTex;',
'uniform vec2 uDir;',
'varying vec2 vUV;',
'void main(){',
'  vec3 s = texture2D(uTex, vUV).rgb * 0.227027;',
'  s += (texture2D(uTex, vUV + uDir * 1.3846).rgb + texture2D(uTex, vUV - uDir * 1.3846).rgb) * 0.3162162;',
'  s += (texture2D(uTex, vUV + uDir * 3.2308).rgb + texture2D(uTex, vUV - uDir * 3.2308).rgb) * 0.0702703;',
'  gl_FragColor = vec4(s, 1.0);',
'}'].join('\n');

const finalFS = [
'precision highp float;',
'uniform sampler2D uTex;',
'uniform sampler2D uBloom;',
'uniform vec3 uBg;',
'uniform float uBloomOn;',
'uniform float uGridOn;',
'uniform float uGrid;',      // шаг сетки, пиксели холста
'uniform vec2 uOrigin;',     // начало сетки
'uniform float uH;',
'uniform vec3 uGridColor;',
'varying vec2 vUV;',
'float gridLine(vec2 p, float step, float w){',
'  vec2 g = abs(fract((p - uOrigin) / step + 0.5) - 0.5) * step;',
'  float d = min(g.x, g.y);',
'  return 1.0 - smoothstep(w - 0.6, w + 0.6, d);',
'}',
'void main(){',
'  vec4 c = texture2D(uTex, vUV);',
'  vec3 col = uBg;',
'  if(uGridOn > 0.5){',
'    vec2 p = vec2(gl_FragCoord.x, uH - gl_FragCoord.y);',
'    float minor = gridLine(p, uGrid, 0.8);',
'    float major = gridLine(p, uGrid * 5.0, 1.1);',
'    col = mix(col, uGridColor, minor * 0.32);',
'    col = mix(col, uGridColor, major * 0.55);',
'  }',
'  col = c.rgb + col * (1.0 - c.a);',
'  col += texture2D(uBloom, vUV).rgb * 1.3 * uBloomOn;',
'  gl_FragColor = vec4(col, 1.0);',
'}'].join('\n');

const shiftVS = [
'attribute vec2 aPos;',
'uniform vec4 uRect;',
'varying vec2 vUV;',
'void main(){',
'  vUV = aPos * 0.5 + 0.5;',
'  vec2 p = mix(uRect.xy, uRect.zw, vUV);',
'  gl_Position = vec4(p, 0.0, 1.0);',
'}'].join('\n');

let stampP, copyP, brightP, blurP, finalP, shiftP;
try {
  stampP = program(stampVS, stampFS);
  copyP = program(quadVS, copyFS);
  brightP = program(quadVS, brightFS);
  blurP = program(quadVS, blurFS);
  finalP = program(quadVS, finalFS);
  shiftP = program(shiftVS, copyFS);
} catch(e){ fail('Ошибка шейдеров: ' + e.message); return; }

const fsBuf = gl.createBuffer();
gl.bindBuffer(gl.ARRAY_BUFFER, fsBuf);
gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1,-1, 1,-1, -1,1, -1,1, 1,-1, 1,1]), gl.STATIC_DRAW);

const stampBuf = gl.createBuffer();
const FLOATS = 8, VERTS = 6;
let stampData = new Float32Array(FLOATS * VERTS * 4096);
let stampCount = 0;
const CORNERS = [[-1,-1],[1,-1],[-1,1],[-1,1],[1,-1],[1,1]];

// ---------- Render targets ----------
function makeTarget(w, h){
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  const fb = gl.createFramebuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  return {tex, fb, w, h};
}
function freeTarget(t){ if(!t) return; gl.deleteTexture(t.tex); gl.deleteFramebuffer(t.fb); }

let W = 0, H = 0, dpr = 1;
let paint = null;
let bloomA = null, bloomB = null;
let undoStack = [], redoStack = [];
let neonUsed = false;

function clearTarget(t){ gl.bindFramebuffer(gl.FRAMEBUFFER, t.fb); gl.viewport(0,0,t.w,t.h); gl.disable(gl.BLEND); gl.clearColor(0,0,0,0); gl.clear(gl.COLOR_BUFFER_BIT); }

function bindQuad(prog){
  gl.useProgram(prog.p);
  gl.bindBuffer(gl.ARRAY_BUFFER, fsBuf);
  const loc = gl.getAttribLocation(prog.p, 'aPos');
  gl.enableVertexAttribArray(loc);
  gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
}
function drawQuad(prog, tex, tex2){
  bindQuad(prog);
  gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, tex);
  if(prog.u.uTex) gl.uniform1i(prog.u.uTex, 0);
  if(tex2){ gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, tex2); gl.uniform1i(prog.u.uBloom, 1); }
  gl.disable(gl.BLEND);
  gl.drawArrays(gl.TRIANGLES, 0, 6);
}
// копирование src -> dst со сдвигом (dx,dy) в пикселях от левого верхнего угла
function copyShift(src, dst, dx, dy){
  gl.bindFramebuffer(gl.FRAMEBUFFER, dst.fb); gl.viewport(0,0,dst.w,dst.h);
  bindQuad(shiftP);
  const x0 = dx / dst.w * 2 - 1, x1 = (dx + src.w) / dst.w * 2 - 1;
  const yTop = 1 - dy / dst.h * 2, yBot = 1 - (dy + src.h) / dst.h * 2;
  gl.uniform4f(shiftP.u.uRect, x0, yBot, x1, yTop);
  gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, src.tex); gl.uniform1i(shiftP.u.uTex, 0);
  gl.disable(gl.BLEND);
  gl.drawArrays(gl.TRIANGLES, 0, 6);
}
function snapshot(src){
  const t = makeTarget(W, H);
  gl.bindFramebuffer(gl.FRAMEBUFFER, t.fb); gl.viewport(0,0,W,H);
  drawQuad(copyP, src.tex);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  return t;
}
function restore(src){
  gl.bindFramebuffer(gl.FRAMEBUFFER, paint.fb); gl.viewport(0,0,W,H);
  drawQuad(copyP, src.tex);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
}
function trimStack(st){ while(st.length > MAX_UNDO) freeTarget(st.shift()); }
function pushUndo(){
  undoStack.push(snapshot(paint)); trimStack(undoStack);
  redoStack.forEach(freeTarget); redoStack = [];
  updateButtons();
}
function updateButtons(){ $('undo').disabled = !undoStack.length; $('redo').disabled = !redoStack.length; }

// ---------- Layout / resize ----------
function resize(){
  dpr = Math.min(window.devicePixelRatio || 1, 3);
  const nw = Math.max(1, Math.round(window.innerWidth * dpr)), nh = Math.max(1, Math.round(window.innerHeight * dpr));
  if(nw === W && nh === H && paint) return;
  canvas.width = nw; canvas.height = nh;
  const old = paint, oldW = W, oldH = H;
  W = nw; H = nh;
  paint = makeTarget(W, H);
  clearTarget(paint);
  if(old){
    const dx = Math.round((W - oldW) / 2), dy = Math.round((H - oldH) / 2);
    originX += dx; originY += dy;
    shiftVectors(dx, dy);
    copyShift(old, paint, dx, dy);
    freeTarget(old);
    const move = st => st.map(s => { const t = makeTarget(W,H); clearTarget(t); copyShift(s, t, dx, dy); freeTarget(s); return t; });
    undoStack = move(undoStack); redoStack = move(redoStack);
  }
  freeTarget(bloomA); freeTarget(bloomB);
  bloomA = makeTarget(Math.max(1, Math.round(W/4)), Math.max(1, Math.round(H/4)));
  bloomB = makeTarget(Math.max(1, Math.round(W/4)), Math.max(1, Math.round(H/4)));
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
}
window.addEventListener('resize', resize);
window.addEventListener('orientationchange', () => setTimeout(resize, 100));
if(window.visualViewport) visualViewport.addEventListener('resize', resize);

// ---------- State ----------
const state = { mode:'normal', color:[0.133,0.902,1.0], size:4, opacity:1, rainbow:false, mirror:false, kaleido:false,
  app:'draft', tool:'pencil', snap:true, grid:true, theme:'dark', gridStep:32, brushSize:24, draftSize:4 };
const THEMES = { dark: {bg:[0.027,0.027,0.059], grid:[0.55,0.6,1.0], hex:'#07070f'}, blueprint: {bg:[0.043,0.239,0.569], grid:[1,1,1], hex:'#0b3d91'} };
let originX = 0, originY = 0;   // смещение начала координат сетки при изменении размера окна
const MODE_ID = {normal:0, neon:1, soft:2, eraser:3};
let hue = 0;

// ---------- Stamps ----------
function addStamp(x, y, r, modeId, h, strength){
  if((stampCount + 1) * VERTS * FLOATS > stampData.length){
    const nd = new Float32Array(stampData.length * 2); nd.set(stampData); stampData = nd;
  }
  for(let i=0;i<VERTS;i++){
    const o = (stampCount * VERTS + i) * FLOATS;
    stampData[o] = CORNERS[i][0]; stampData[o+1] = CORNERS[i][1];
    stampData[o+2] = x; stampData[o+3] = y;
    stampData[o+4] = r; stampData[o+5] = modeId; stampData[o+6] = h; stampData[o+7] = strength;
  }
  stampCount++;
}
// симметрия: зеркало по X и калейдоскоп на 6 лучей (6 поворотов × отражение = 12 копий)
function symStamp(x, y, r, modeId, h, strength){
  const cx = W / 2, cy = H / 2;
  const base = [[x, y]];
  if(state.mirror) base.push([W - x, y]);
  if(!state.kaleido){ for(const p of base) addStamp(p[0], p[1], r, modeId, h, strength); return; }
  for(const p of base){
    const vx = p[0] - cx, vy = p[1] - cy;
    for(let k=0;k<6;k++){
      const a = k * Math.PI / 3, c = Math.cos(a), s = Math.sin(a);
      addStamp(cx + vx * c - vy * s, cy + vx * s + vy * c, r, modeId, h, strength);
      const my = -vy;
      addStamp(cx + vx * c - my * s, cy + vx * s + my * c, r, modeId, h, strength);
    }
  }
}

let flushOverride = null;
function flushStamps(){
  if(!stampCount) return;
  gl.bindFramebuffer(gl.FRAMEBUFFER, paint.fb);
  gl.viewport(0,0,W,H);
  gl.useProgram(stampP.p);
  gl.bindBuffer(gl.ARRAY_BUFFER, stampBuf);
  gl.bufferData(gl.ARRAY_BUFFER, stampData.subarray(0, stampCount * VERTS * FLOATS), gl.DYNAMIC_DRAW);
  const stride = FLOATS * 4;
  const aC = gl.getAttribLocation(stampP.p, 'aCorner'), aP = gl.getAttribLocation(stampP.p, 'aPos'), aD = gl.getAttribLocation(stampP.p, 'aData');
  gl.enableVertexAttribArray(aC); gl.vertexAttribPointer(aC, 2, gl.FLOAT, false, stride, 0);
  gl.enableVertexAttribArray(aP); gl.vertexAttribPointer(aP, 2, gl.FLOAT, false, stride, 8);
  gl.enableVertexAttribArray(aD); gl.vertexAttribPointer(aD, 4, gl.FLOAT, false, stride, 16);
  gl.uniform2f(stampP.u.uRes, W, H);
  const ov = flushOverride;
  gl.uniform3fv(stampP.u.uColor, ov ? ov.color : state.color);
  gl.uniform1f(stampP.u.uOpacity, ov ? ov.opacity : state.opacity);
  const modeId = ov ? ov.modeId : MODE_ID[state.mode];
  gl.uniform1f(stampP.u.uRainbow, (!ov && state.rainbow && modeId !== 3) ? 1 : 0);
  gl.enable(gl.BLEND);
  gl.blendEquation(gl.FUNC_ADD);
  if(modeId === 3){
    gl.blendFuncSeparate(gl.ZERO, gl.ONE_MINUS_SRC_ALPHA, gl.ZERO, gl.ONE_MINUS_SRC_ALPHA);
  } else if(modeId === 1){
    gl.blendFuncSeparate(gl.ONE, gl.ONE, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    neonUsed = true;
  } else {
    gl.blendFuncSeparate(gl.ONE, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  }
  gl.drawArrays(gl.TRIANGLES, 0, stampCount * VERTS);
  gl.disable(gl.BLEND);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  stampCount = 0;
}

// ---------- Strokes (мультитач: отдельный штрих на каждый pointer) ----------
const strokes = new Map();
function radiusFor(pressure, type){
  let k = 1;
  if(type === 'pen' && pressure > 0) k = 0.25 + 0.75 * pressure;
  return state.size * dpr / 2 * k;
}
function spacing(r){ return Math.max(0.8 * dpr, r * (state.mode === 'soft' ? 0.12 : 0.18)); }

function startStroke(id, x, y, pressure, type, ev){
  pushUndo();
  const s = {x, y, r: radiusFor(pressure, type), dist: 0, op: brushOpStart(ev, x, y)};
  strokes.set(id, s);
  hue = (hue + 0.07) % 1;
  symStamp(x, y, s.r, MODE_ID[state.mode], hue, 1);
  flushStamps();
}
function moveStroke(id, x, y, pressure, type){
  const s = strokes.get(id); if(!s) return;
  const dx = x - s.x, dy = y - s.y, len = Math.hypot(dx, dy);
  if(len === 0) return;
  const targetR = radiusFor(pressure, type);
  let next = spacing(s.r) - s.dist;   // путь до следующего штампа
  let last = -1;
  while(next <= len){
    const t = next / len;
    s.r += (targetR - s.r) * 0.3;
    hue = (hue + 0.003) % 1;
    symStamp(s.x + dx * t, s.y + dy * t, s.r, MODE_ID[state.mode], hue, 1);
    last = next;
    next += spacing(s.r);
  }
  s.dist = last < 0 ? s.dist + len : len - last;
  s.x = x; s.y = y;
  if(s.op) s.op.points.push(cssP(x, y, type === 'pen' ? pressure : null));
  flushStamps();
}
function endStroke(id){ const s = strokes.get(id); if(s && s.op){ s.op.t1 = nowISO(); ops.push(s.op); } strokes.delete(id); }

function toCanvas(e){
  const rect = canvas.getBoundingClientRect();
  return [(e.clientX - rect.left) * (W / rect.width), (e.clientY - rect.top) * (H / rect.height)];
}
canvas.addEventListener('pointerdown', e => {
  if(e.pointerType === 'mouse' && e.button !== 0) return;
  e.preventDefault();
  try { canvas.setPointerCapture(e.pointerId); } catch(_){}
  const [x,y] = toCanvas(e);
  if(state.app === 'draft'){ draftDown(e, x, y); return; }
  startStroke(e.pointerId, x, y, e.pressure, e.pointerType, e);
});
canvas.addEventListener('pointermove', e => {
  if(state.app === 'draft'){
    if(!draftPtrs.has(e.pointerId)) return;
    e.preventDefault();
    const [x,y] = toCanvas(e); draftMove(e, x, y); return;
  }
  if(!strokes.has(e.pointerId)) return;
  e.preventDefault();
  let evs = e.getCoalescedEvents ? e.getCoalescedEvents() : null;
  if(!evs || !evs.length) evs = [e];
  for(const ev of evs){
    const [x,y] = toCanvas(ev);
    moveStroke(e.pointerId, x, y, ev.pressure || e.pressure, e.pointerType);
  }
});
const up = e => { if(draftPtrs.has(e.pointerId)) draftUp(e.pointerId, e.type !== 'pointerup'); endStroke(e.pointerId); };
canvas.addEventListener('pointerup', up);
canvas.addEventListener('pointercancel', up);
canvas.addEventListener('lostpointercapture', up);
['touchstart','touchmove','gesturestart'].forEach(t => document.addEventListener(t, e => { e.preventDefault(); }, {passive:false}));
document.addEventListener('contextmenu', e => e.preventDefault());

// ---------- Render loop ----------
let preview = null;
let frames = 0, lastFps = performance.now(), fps = 0;
function render(){
  const bloomOn = neonUsed;
  if(bloomOn){
    gl.bindFramebuffer(gl.FRAMEBUFFER, bloomA.fb); gl.viewport(0,0,bloomA.w,bloomA.h);
    gl.useProgram(brightP.p);
    gl.uniform2f(brightP.u.uTexel, 1/W, 1/H);
    drawQuad(brightP, paint.tex);
    for(let i=0;i<2;i++){
      gl.bindFramebuffer(gl.FRAMEBUFFER, bloomB.fb); gl.viewport(0,0,bloomB.w,bloomB.h);
      gl.useProgram(blurP.p); gl.uniform2f(blurP.u.uDir, 1.5/bloomA.w, 0);
      drawQuad(blurP, bloomA.tex);
      gl.bindFramebuffer(gl.FRAMEBUFFER, bloomA.fb);
      gl.uniform2f(blurP.u.uDir, 0, 1.5/bloomA.h);
      drawQuad(blurP, bloomB.tex);
    }
  }
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.viewport(0,0,W,H);
  gl.useProgram(finalP.p);
  gl.uniform3fv(finalP.u.uBg, BG);
  gl.uniform1f(finalP.u.uBloomOn, bloomOn ? 1 : 0);
  const gridOn = state.app === 'draft' && state.grid;
  gl.uniform1f(finalP.u.uGridOn, gridOn ? 1 : 0);
  gl.uniform1f(finalP.u.uGrid, state.gridStep * dpr);
  gl.uniform2f(finalP.u.uOrigin, originX, originY);
  gl.uniform1f(finalP.u.uH, H);
  gl.uniform3fv(finalP.u.uGridColor, THEMES[state.theme].grid);
  drawQuad(finalP, paint.tex, bloomA.tex);
  if(preview) drawPreview();
  frames++;
  const now = performance.now();
  if(now - lastFps >= 500){ fps = Math.round(frames * 1000 / (now - lastFps)); frames = 0; lastFps = now; $('fps').textContent = fps + ' FPS'; }
}
function loop(){ render(); requestAnimationFrame(loop); }


// ================= Чертёж: сетка, привязка, фигуры, векторная запись =================
const ops = [];                 // журнал операций (векторные данные для датасета)
const opUndo = [], opRedo = []; // стеки журналов, синхронно с undoStack/redoStack
const nowISO = () => new Date().toISOString();
const r2 = v => Math.round(v * 100) / 100;
function shiftVectors(dx, dy){
  const f = o => { if(o.points) o.points = o.points.map(p => p.length > 2 ? [p[0]+dx, p[1]+dy, p[2]] : [p[0]+dx, p[1]+dy]); };
  ops.forEach(f); opUndo.forEach(st => st.forEach(f)); opRedo.forEach(st => st.forEach(f));
}
function trimOps(st){ while(st.length > MAX_UNDO) st.shift(); }
function opsPushUndo(){ opUndo.push(ops.slice()); trimOps(opUndo); opRedo.length = 0; }
function hexOf(c){ return '#' + c.map(v => Math.round(v*255).toString(16).padStart(2,'0')).join(''); }
const cssP = (x, y, pr) => pr == null ? [r2(x / dpr), r2(y / dpr)] : [r2(x / dpr), r2(y / dpr), r2(pr)];

// ---- привязка ----
function snapPt(x, y){
  if(!(state.app === 'draft' && state.snap)) return [x, y];
  const g = state.gridStep * dpr;
  return [originX + Math.round((x - originX) / g) * g, originY + Math.round((y - originY) / g) * g];
}
const isShape = t => t === 'line' || t === 'rect' || t === 'circle';

// ---- геометрия фигур -> ломаные ----
function shapePolylines(tool, a, b){
  if(tool === 'line') return [[a, b]];
  if(tool === 'rect') return [[[a[0],a[1]],[b[0],a[1]],[b[0],b[1]],[a[0],b[1]],[a[0],a[1]]]];
  const rx = Math.abs(b[0]-a[0]), ry = Math.abs(b[1]-a[1]);
  const n = Math.max(48, Math.min(360, Math.round(Math.PI * (rx + ry) / (1.5 * dpr))));
  const pts = [];
  for(let i=0;i<=n;i++){ const t = i / n * Math.PI * 2; pts.push([a[0] + rx * Math.cos(t), a[1] + ry * Math.sin(t)]); }
  return [pts];
}
function strokePolyline(pts, r, modeId){
  if(pts.length === 1){ addStamp(pts[0][0], pts[0][1], r, modeId, 0, 1); return; }
  addStamp(pts[0][0], pts[0][1], r, modeId, 0, 1);
  for(let i=1;i<pts.length;i++){
    const [x0,y0] = pts[i-1], [x1,y1] = pts[i];
    const len = Math.hypot(x1-x0, y1-y0), step = Math.max(0.7 * dpr, r * 0.25);
    const n = Math.max(1, Math.ceil(len / step));
    for(let k=1;k<=n;k++) addStamp(x0 + (x1-x0)*k/n, y0 + (y1-y0)*k/n, r, modeId, 0, 1);
  }
}
// рисует фигуру в слой (или в экран для предпросмотра)
function paintShape(sh, target){
  const modeId = sh.tool === 'eraser' ? 3 : 0;
  const r = sh.width * dpr / 2;
  for(const pl of shapePolylines(sh.tool, sh.a, sh.b)) strokePolyline(pl, r, modeId);
  flushOverride = {color: sh.color, opacity: sh.opacity, modeId};
  if(target === 'screen'){
    flushStampsScreen(modeId);
  } else flushStamps();
  flushOverride = null;
}
function flushStampsScreen(modeId){
  if(!stampCount) return;
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.viewport(0,0,W,H);
  gl.useProgram(stampP.p);
  gl.bindBuffer(gl.ARRAY_BUFFER, stampBuf);
  gl.bufferData(gl.ARRAY_BUFFER, stampData.subarray(0, stampCount * VERTS * FLOATS), gl.DYNAMIC_DRAW);
  const stride = FLOATS * 4;
  const aC = gl.getAttribLocation(stampP.p, 'aCorner'), aP = gl.getAttribLocation(stampP.p, 'aPos'), aD = gl.getAttribLocation(stampP.p, 'aData');
  gl.enableVertexAttribArray(aC); gl.vertexAttribPointer(aC, 2, gl.FLOAT, false, stride, 0);
  gl.enableVertexAttribArray(aP); gl.vertexAttribPointer(aP, 2, gl.FLOAT, false, stride, 8);
  gl.enableVertexAttribArray(aD); gl.vertexAttribPointer(aD, 4, gl.FLOAT, false, stride, 16);
  gl.uniform2f(stampP.u.uRes, W, H);
  gl.uniform3fv(stampP.u.uColor, flushOverride.color);
  gl.uniform1f(stampP.u.uOpacity, flushOverride.opacity * 0.85);
  gl.uniform1f(stampP.u.uRainbow, 0);
  gl.enable(gl.BLEND);
  gl.blendEquation(gl.FUNC_ADD);
  if(modeId === 3) gl.blendFuncSeparate(gl.ZERO, gl.ONE_MINUS_SRC_COLOR, gl.ZERO, gl.ONE); // предпросмотр ластика: затемнение
  else gl.blendFuncSeparate(gl.ONE, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE);
  gl.drawArrays(gl.TRIANGLES, 0, stampCount * VERTS);
  gl.disable(gl.BLEND);
  stampCount = 0;
}

// ---- измерение в клетках сетки ----
function measureText(tool, a, b){
  const g = state.gridStep * dpr;
  const f = v => (Math.round(v * 100) / 100).toString().replace('.', ',');
  if(tool === 'line') return 'Длина: ' + f(Math.hypot(b[0]-a[0], b[1]-a[1]) / g) + ' кл.';
  if(tool === 'rect') return 'Ш × В: ' + f(Math.abs(b[0]-a[0]) / g) + ' × ' + f(Math.abs(b[1]-a[1]) / g) + ' кл.';
  if(tool === 'circle'){
    const rx = Math.abs(b[0]-a[0]) / g, ry = Math.abs(b[1]-a[1]) / g;
    return Math.abs(rx-ry) < 1e-6 ? 'Радиус: ' + f(rx) + ' кл.' : 'Полуоси: ' + f(rx) + ' × ' + f(ry) + ' кл.';
  }
  return '';
}
let measureTimer = 0;
function showMeasure(text, x, y, sticky){
  const m = $('measure'); if(!text){ m.style.display = 'none'; return; }
  m.textContent = text; m.style.display = 'block';
  const cx = x / dpr, cy = y / dpr;
  m.style.left = Math.max(4, Math.min(window.innerWidth - m.offsetWidth - 4, cx + 16)) + 'px';
  m.style.top = Math.max(60, cy - 44) + 'px';
  clearTimeout(measureTimer);
  if(sticky) measureTimer = setTimeout(() => { m.style.display = 'none'; }, 2500);
}
function drawPreview(){
  if(!preview) return;
  paintShape(preview, 'screen');
}

// ---- ввод в режиме «Чертёж» ----
const draftPtrs = new Map();
function draftColor(){ return state.color; }
function draftDown(e, x, y){
  const tool = state.tool;
  if(isShape(tool)){
    const a = snapPt(x, y);
    draftPtrs.set(e.pointerId, {kind:'shape', tool, a, b:a, t0: nowISO(), start:[x,y]});
    preview = {tool, a, b:a, width: state.size, color: state.color.slice(), opacity: state.opacity};
    showMeasure(measureText(tool, a, a), x, y);
    return;
  }
  // карандаш / ластик — свободный штрих без симметрии
  pushUndo(); opsPushUndo();
  const mode = tool === 'eraser' ? 'eraser' : 'normal';
  const s = {kind:'free', x, y, r: state.size * dpr / 2, dist: 0, mode,
             op: {type:'stroke', tool, app:'draft', brush: mode, color: hexOf(state.color), width: state.size, opacity: state.opacity,
                  pointerType: e.pointerType, t0: nowISO(), points: [cssP(x, y, e.pointerType === 'pen' ? e.pressure : null)]}};
  draftPtrs.set(e.pointerId, s);
  flushOverride = {color: state.color, opacity: state.opacity, modeId: MODE_ID[mode]};
  addStamp(x, y, s.r, MODE_ID[mode], 0, 1);
  flushStamps(); flushOverride = null;
}
function draftMove(e, x, y){
  const s = draftPtrs.get(e.pointerId); if(!s) return;
  if(s.kind === 'shape'){
    let b = snapPt(x, y);
    if(s.tool === 'circle' && state.snap){ /* центр и край на сетке */ }
    if(e.shiftKey && s.tool !== 'line'){ const d = Math.max(Math.abs(b[0]-s.a[0]), Math.abs(b[1]-s.a[1])); b = [s.a[0] + Math.sign(b[0]-s.a[0] || 1) * d, s.a[1] + Math.sign(b[1]-s.a[1] || 1) * d]; }
    s.b = b;
    preview = {tool: s.tool, a: s.a, b, width: state.size, color: state.color.slice(), opacity: state.opacity};
    showMeasure(measureText(s.tool, s.a, b), x, y);
    return;
  }
  const dx = x - s.x, dy = y - s.y, len = Math.hypot(dx, dy);
  if(len === 0) return;
  const modeId = MODE_ID[s.mode];
  const step = Math.max(0.8 * dpr, s.r * 0.18);
  let next = step - s.dist, last = -1;
  while(next <= len){ const t = next / len; addStamp(s.x + dx*t, s.y + dy*t, s.r, modeId, 0, 1); last = next; next += step; }
  s.dist = last < 0 ? s.dist + len : len - last;
  s.x = x; s.y = y;
  s.op.points.push(cssP(x, y, e.pointerType === 'pen' ? e.pressure : null));
  flushOverride = {color: state.color, opacity: state.opacity, modeId};
  flushStamps(); flushOverride = null;
}
function draftUp(id, cancel){
  const s = draftPtrs.get(id); if(!s) return;
  draftPtrs.delete(id);
  if(s.kind === 'shape'){
    preview = null;
    const a = s.a, b = s.b;
    if(cancel || (Math.abs(a[0]-b[0]) < 1 && Math.abs(a[1]-b[1]) < 1)){ showMeasure(''); return; }
    pushUndo(); opsPushUndo();
    const sh = {tool: s.tool, a, b, width: state.size, color: state.color.slice(), opacity: state.opacity};
    paintShape(sh, 'paint');
    const g = state.gridStep * dpr;
    const op = {type:'shape', tool: s.tool, app:'draft', color: hexOf(state.color), width: state.size, opacity: state.opacity,
                t0: s.t0, t1: nowISO(), snapped: state.snap, gridStep: state.gridStep};
    if(s.tool === 'line'){
      op.points = [cssP(a[0],a[1]), cssP(b[0],b[1])];
      op.lengthGrid = r2(Math.hypot(b[0]-a[0], b[1]-a[1]) / g);
    } else if(s.tool === 'rect'){
      op.points = [cssP(Math.min(a[0],b[0]), Math.min(a[1],b[1])), cssP(Math.max(a[0],b[0]), Math.max(a[1],b[1]))];
      op.sizeGrid = [r2(Math.abs(b[0]-a[0]) / g), r2(Math.abs(b[1]-a[1]) / g)];
    } else {
      op.center = cssP(a[0],a[1]); op.points = [cssP(a[0],a[1]), cssP(b[0],b[1])];
      op.radiusGrid = [r2(Math.abs(b[0]-a[0]) / g), r2(Math.abs(b[1]-a[1]) / g)];
    }
    ops.push(op);
    showMeasure(measureText(s.tool, a, b), b[0], b[1], true);
    return;
  }
  s.op.t1 = nowISO();
  ops.push(s.op);
}

// запись штрихов кистей
function brushOpStart(e, x, y){
  opsPushUndo();
  return {type:'stroke', tool: state.mode === 'eraser' ? 'eraser' : 'brush', app:'brush', brush: state.mode, color: hexOf(state.color),
          width: state.size, opacity: state.opacity, rainbow: state.rainbow && state.mode !== 'eraser', mirror: state.mirror, kaleido: state.kaleido,
          pointerType: e ? e.pointerType : 'mouse', t0: nowISO(), points:[cssP(x, y, e && e.pointerType === 'pen' ? e.pressure : null)]};
}

// ---- ZIP без сжатия (PNG + JSON одним файлом) ----
const CRC_T = (() => { const t = new Uint32Array(256); for(let n=0;n<256;n++){ let c=n; for(let k=0;k<8;k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n]=c>>>0; } return t; })();
function crc32(u8){ let c = 0xFFFFFFFF; for(let i=0;i<u8.length;i++) c = CRC_T[(c ^ u8[i]) & 0xFF] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; }
function makeZip(files){
  const enc = new TextEncoder(); const parts = [], central = []; let off = 0;
  const d = new Date();
  const dosTime = (d.getHours()<<11) | (d.getMinutes()<<5) | (d.getSeconds()>>1);
  const dosDate = ((d.getFullYear()-1980)<<9) | ((d.getMonth()+1)<<5) | d.getDate();
  for(const f of files){
    const name = enc.encode(f.name), data = f.data, crc = crc32(data);
    const lh = new DataView(new ArrayBuffer(30));
    lh.setUint32(0, 0x04034b50, true); lh.setUint16(4, 20, true); lh.setUint16(6, 0x0800, true); lh.setUint16(8, 0, true);
    lh.setUint16(10, dosTime, true); lh.setUint16(12, dosDate, true); lh.setUint32(14, crc, true);
    lh.setUint32(18, data.length, true); lh.setUint32(22, data.length, true); lh.setUint16(26, name.length, true); lh.setUint16(28, 0, true);
    parts.push(new Uint8Array(lh.buffer), name, data);
    const ch = new DataView(new ArrayBuffer(46));
    ch.setUint32(0, 0x02014b50, true); ch.setUint16(4, 20, true); ch.setUint16(6, 20, true); ch.setUint16(8, 0x0800, true); ch.setUint16(10, 0, true);
    ch.setUint16(12, dosTime, true); ch.setUint16(14, dosDate, true); ch.setUint32(16, crc, true);
    ch.setUint32(20, data.length, true); ch.setUint32(24, data.length, true); ch.setUint16(28, name.length, true);
    ch.setUint32(42, off, true);
    central.push(new Uint8Array(ch.buffer), name);
    off += 30 + name.length + data.length;
  }
  let cdSize = 0; central.forEach(c => cdSize += c.length);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true);
  end.setUint32(12, cdSize, true); end.setUint32(16, off, true);
  return new Blob([...parts, ...central, new Uint8Array(end.buffer)], {type:'application/zip'});
}
function datasetJSON(base){
  return {
    format: 'chertezh-1-klik-dataset', version: 1, app: 'Чертёж 1 клик',
    createdAt: nowISO(), image: base + '.png',
    canvas: {width: W, height: H, cssWidth: r2(W / dpr), cssHeight: r2(H / dpr), dpr},
    coordinates: 'CSS-пиксели холста, начало — левый верхний угол, ось Y вниз; пиксели холста = CSS × dpr',
    view: {app: state.app, theme: state.theme, background: THEMES[state.theme].hex, gridVisible: state.app === 'draft' && state.grid,
           gridStep: state.gridStep, gridOrigin: [r2(originX / dpr), r2(originY / dpr)], snap: state.snap},
    note: 'operations — операции в порядке рисования с учётом отмен; clear очищает холст. Для штрихов кистей с mirror/kaleido симметричные копии в points не записаны (см. флаги).',
    operations: ops
  };
}
function stamp(){ const d = new Date(), pad = n => String(n).padStart(2,'0'); return d.getFullYear() + pad(d.getMonth()+1) + pad(d.getDate()) + '-' + pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds()); }
function downloadBlob(blob, name){
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a'); a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}
async function saveDataset(){
  preview = null;
  const base = 'chertezh-' + stamp();
  const png = await exportPNG();
  if(!png){ toast('Не удалось сохранить'); return; }
  const json = JSON.stringify(datasetJSON(base), null, 2);
  const zip = makeZip([{name: base + '.png', data: new Uint8Array(await png.arrayBuffer())}, {name: base + '.json', data: new TextEncoder().encode(json)}]);
  const file = new File([zip], base + '.zip', {type:'application/zip'});
  if(navigator.canShare && navigator.canShare({files:[file]}) && /Android|iPhone|iPad/i.test(navigator.userAgent)){
    try { await navigator.share({files:[file], title:'Чертёж для датасета'}); return; } catch(e){ if(e && e.name === 'AbortError') return; }
  }
  downloadBlob(zip, base + '.zip');
  toast('Сохранено для датасета: PNG + JSON');
}

// ---- переключение режимов приложения ----
function setApp(app){
  if(state.app === app) return;
  if(state.app === 'draft') state.draftSize = state.size; else state.brushSize = state.size;
  state.app = app;
  $('mDraft').classList.toggle('on', app === 'draft');
  $('mBrush').classList.toggle('on', app === 'brush');
  $('dtools').hidden = app !== 'draft';
  $('modes').hidden = app !== 'brush';
  $('size').value = app === 'draft' ? state.draftSize : state.brushSize; updSize();
  preview = null; showMeasure('');
}
function setTool(t){ state.tool = t; document.querySelectorAll('#dtools [data-tool]').forEach(b => b.classList.toggle('on', b.dataset.tool === t)); }
function applyTheme(){
  BG = THEMES[state.theme].bg;
  document.body.classList.toggle('blueprint', state.theme === 'blueprint');
  document.querySelector('meta[name=theme-color]').setAttribute('content', THEMES[state.theme].hex);
  $('theme').classList.toggle('on', state.theme === 'blueprint');
}

// ---------- Export PNG ----------
function exportPNG(){
  render();
  return new Promise(res => canvas.toBlob(b => res(b), 'image/png'));
}
async function savePNG(){
  const blob = await exportPNG();
  if(!blob){ toast('Не удалось сохранить'); return; }
  const d = new Date(), pad = n => String(n).padStart(2,'0');
  const name = 'chertezh-' + d.getFullYear() + pad(d.getMonth()+1) + pad(d.getDate()) + '-' + pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds()) + '.png';
  const file = new File([blob], name, {type:'image/png'});
  if(navigator.canShare && navigator.canShare({files:[file]}) && /Android|iPhone|iPad/i.test(navigator.userAgent)){
    try { await navigator.share({files:[file], title:'Рисунок'}); return; } catch(e){ if(e && e.name === 'AbortError') return; }
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a'); a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
  toast('PNG сохранён');
}

// ---------- UI ----------
const PALETTE = ['#ffffff','#ff3b3b','#ff8a1f','#ffe23b','#3bff6a','#22e6ff','#3b7bff','#8a6bff','#ff3fd1','#ff9ad5','#8b5a2b','#101018'];
function hexToRgb(h){ const n = parseInt(h.slice(1),16); return [((n>>16)&255)/255, ((n>>8)&255)/255, (n&255)/255]; }
const pal = $('palette');
PALETTE.forEach(c => {
  const b = document.createElement('button'); b.className = 'swatch' + (c === '#22e6ff' ? ' on' : ''); b.style.background = c; b.style.setProperty('--c', c);
  b.dataset.color = c; b.setAttribute('aria-label', 'Цвет ' + c);
  b.onclick = () => setColor(c);
  pal.appendChild(b);
});
function setColor(c){
  state.color = hexToRgb(c); $('color').value = c;
  document.querySelectorAll('.swatch').forEach(s => s.classList.toggle('on', s.dataset.color.toLowerCase() === c.toLowerCase()));
  if(state.mode === 'eraser') setMode('normal');
}
$('color').addEventListener('input', e => setColor(e.target.value));

function setMode(m){ state.mode = m; document.querySelectorAll('#modes [data-mode]').forEach(b => b.classList.toggle('on', b.dataset.mode === m)); }
document.querySelectorAll('#modes [data-mode]').forEach(b => b.onclick = () => setMode(b.dataset.mode));
function toggle(id, key){ $(id).onclick = () => { state[key] = !state[key]; $(id).classList.toggle('on', state[key]); }; }
toggle('rainbow','rainbow'); toggle('mirror','mirror'); toggle('kaleido','kaleido');

function updSize(){ state.size = +$('size').value; $('sizeVal').textContent = state.size; const d = Math.max(3, Math.min(26, state.size/160*26)); const i = $('sizeDot').firstElementChild; i.style.width = d+'px'; i.style.height = d+'px'; }
$('size').addEventListener('input', updSize); updSize();
$('opacity').addEventListener('input', e => { state.opacity = +e.target.value/100; $('opVal').textContent = e.target.value + '%'; });

$('undo').onclick = () => {
  if(!undoStack.length) return;
  if(opUndo.length){ opRedo.push(ops.slice()); ops.length = 0; ops.push(...opUndo.pop()); }
  redoStack.push(snapshot(paint)); trimStack(redoStack);
  restore(undoStack.pop()); updateButtons();
};
$('redo').onclick = () => {
  if(!redoStack.length) return;
  if(opRedo.length){ opUndo.push(ops.slice()); ops.length = 0; ops.push(...opRedo.pop()); }
  undoStack.push(snapshot(paint)); trimStack(undoStack);
  restore(redoStack.pop()); updateButtons();
};
$('clear').onclick = () => { pushUndo(); opsPushUndo(); ops.push({type:'clear', t0: nowISO()}); clearTarget(paint); gl.bindFramebuffer(gl.FRAMEBUFFER, null); neonUsed = false; toast('Холст очищен'); };
$('save').onclick = savePNG;
$('dataset').onclick = saveDataset;
$('mDraft').onclick = () => setApp('draft');
$('mBrush').onclick = () => setApp('brush');
document.querySelectorAll('#dtools [data-tool]').forEach(b => b.onclick = () => setTool(b.dataset.tool));
$('snap').onclick = () => { state.snap = !state.snap; $('snap').classList.toggle('on', state.snap); };
$('gridBtn').onclick = () => { state.grid = !state.grid; $('gridBtn').classList.toggle('on', state.grid); };
$('theme').onclick = () => { state.theme = state.theme === 'blueprint' ? 'dark' : 'blueprint'; applyTheme(); };
const GRID_STEPS = [16, 24, 32, 48, 64];
$('gridSize').onclick = () => { state.gridStep = GRID_STEPS[(GRID_STEPS.indexOf(state.gridStep) + 1) % GRID_STEPS.length]; $('gridSize').textContent = 'Шаг ' + state.gridStep; };
applyTheme();
$('fs').onclick = () => {
  const el = document.documentElement;
  if(!document.fullscreenElement && !document.webkitFullscreenElement){
    const f = el.requestFullscreen || el.webkitRequestFullscreen;
    if(f){ Promise.resolve(f.call(el)).catch(()=>toast('Полный экран недоступен')); } else toast('Полный экран недоступен в этом браузере');
  } else { (document.exitFullscreen || document.webkitExitFullscreen).call(document); }
};
window.addEventListener('keydown', e => {
  const k = e.key.toLowerCase();
  if((e.ctrlKey || e.metaKey) && (k === 'z' || k === 'я')){ e.preventDefault(); (e.shiftKey ? $('redo') : $('undo')).click(); }
  if((e.ctrlKey || e.metaKey) && (k === 'y' || k === 'н')){ e.preventDefault(); $('redo').click(); }
  if(k === 'e' || k === 'у') setMode(state.mode === 'eraser' ? 'normal' : 'eraser');
  if(e.key === '[') { $('size').value = Math.max(2, state.size - 4); updSize(); }
  if(e.key === ']') { $('size').value = Math.min(160, state.size + 4); updSize(); }
});

canvas.addEventListener('webglcontextlost', e => { e.preventDefault(); toast('Контекст WebGL потерян'); });

resize();
updateButtons();
requestAnimationFrame(loop);

// API для автотестов
window.GPUPaint = {
  info: () => ({webgl2: isGL2, gpu: gpuName, width: W, height: H, dpr, undo: undoStack.length, redo: redoStack.length, neonUsed, fps, maxUndo: MAX_UNDO}),
  state, setMode, setColor,
  set: (k,v) => { state[k] = v; },
  stroke(points, opts){
    opts = opts || {};
    const id = 'test' + Math.random();
    const sc = dpr;
    startStroke(id, points[0][0]*sc, points[0][1]*sc, opts.pressure || 0.5, opts.type || 'mouse');
    for(let i=1;i<points.length;i++) moveStroke(id, points[i][0]*sc, points[i][1]*sc, (points[i][2] != null ? points[i][2] : (opts.pressure || 0.5)), opts.type || 'mouse');
    endStroke(id);
  },
  undo: () => $('undo').click(), redo: () => $('redo').click(), clear: () => $('clear').click(),
  coverage(){
    render();
    const px = new Uint8Array(W*H*4);
    gl.bindFramebuffer(gl.FRAMEBUFFER, paint.fb); gl.readPixels(0,0,W,H,gl.RGBA,gl.UNSIGNED_BYTE,px); gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    let n = 0; for(let i=3;i<px.length;i+=4) if(px[i] > 8) n++;
    return n / (W*H);
  },
  exportPNG,
  ops: () => JSON.parse(JSON.stringify(ops)), datasetJSON: () => datasetJSON('test'),
  setApp, setTool,
  draft(points){ // имитация: точки в CSS px
    const id = 'd' + Math.random(); const sc = dpr;
    draftDown({pointerId:id, pointerType:'mouse'}, points[0][0]*sc, points[0][1]*sc);
    for(let i=1;i<points.length;i++) draftMove({pointerId:id, pointerType:'mouse', shiftKey:false}, points[i][0]*sc, points[i][1]*sc);
    draftUp(id, false);
  },
  async datasetZip(){ const png = await exportPNG(); const json = JSON.stringify(datasetJSON('t'), null, 2); const z = makeZip([{name:'t.png', data:new Uint8Array(await png.arrayBuffer())},{name:'t.json', data:new TextEncoder().encode(json)}]); const u = new Uint8Array(await z.arrayBuffer()); let s=''; for(let i=0;i<u.length;i++) s += String.fromCharCode(u[i]); return btoa(s); },
};
})();
