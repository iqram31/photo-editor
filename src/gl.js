// Jalur GPU (WebGL 1): rumus sama persis dengan processImageData di pipeline.js,
// tapi dijalankan per-pixel di GPU sehingga slider terasa real-time.
import { computeParams } from './pipeline.js';

const VS = `
attribute vec2 a_pos;
varying vec2 v_uv;
void main() {
  v_uv = vec2((a_pos.x + 1.0) * 0.5, 1.0 - (a_pos.y + 1.0) * 0.5);
  gl_Position = vec4(a_pos, 0.0, 1.0);
}`;

const FS = `
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif
varying vec2 v_uv;
uniform sampler2D u_tex;
uniform vec2 u_size;
uniform float u_expMul, u_bri, u_cf, u_hi, u_sh, u_sat, u_vib, u_temp, u_tint;
uniform float u_fade, u_vig, u_grain, u_mono, u_sepia, u_splitAmt;
uniform vec3 u_splitS, u_splitH;

float lum(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }

void main() {
  vec4 t = texture2D(u_tex, v_uv);
  vec3 c = t.rgb * 255.0;

  c = c * u_expMul + u_bri;
  c.r += u_temp; c.b -= u_temp;
  c.g -= u_tint; c.r += u_tint * 0.5; c.b += u_tint * 0.5;

  float L = clamp(lum(c) / 255.0, 0.0, 1.0);
  c += u_sh * (1.0 - L) * (1.0 - L) * 80.0 + u_hi * L * L * 80.0;

  c = u_cf * (c - 128.0) + 128.0;

  float k = u_sat;
  if (u_vib != 0.0) {
    float mx = max(c.r, max(c.g, c.b));
    float mn = min(c.r, min(c.g, c.b));
    k *= 1.0 + u_vib * (1.0 - clamp((mx - mn) / 255.0, 0.0, 1.0));
  }
  float Ls = lum(c);
  c = Ls + (c - Ls) * k;

  c = mix(c, vec3(lum(c)), u_mono);

  vec3 sp = vec3(dot(c, vec3(0.393, 0.769, 0.189)),
                 dot(c, vec3(0.349, 0.686, 0.168)),
                 dot(c, vec3(0.272, 0.534, 0.131)));
  c = mix(c, sp, u_sepia);

  float L2 = clamp(lum(c) / 255.0, 0.0, 1.0);
  c += (u_splitS * (1.0 - L2) + u_splitH * L2) * u_splitAmt;

  c = u_fade + c * (1.0 - u_fade / 255.0);

  vec2 p = v_uv * u_size;
  vec2 ctr = u_size * 0.5;
  float dist = length(p - ctr) / length(ctr);
  c *= 1.0 - u_vig * 0.85 * smoothstep(0.35, 1.05, dist);

  if (u_grain > 0.0) {
    float n = fract(sin(dot(floor(p), vec2(12.9898, 78.233))) * 43758.5453) - 0.5;
    c += n * u_grain;
  }

  gl_FragColor = vec4(clamp(c / 255.0, 0.0, 1.0), t.a);
}`;

function compile(gl, type, src) {
  const s = gl.createShader(type);
  gl.shaderSource(s, src);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
    console.warn('Shader error:', gl.getShaderInfoLog(s));
    return null;
  }
  return s;
}

/** @returns {null | {canvas, maxSize, ok(): boolean, setSource(img): void, render(w,h,adj,preset,strength): HTMLCanvasElement}} */
export function createGLProcessor() {
  const canvas = document.createElement('canvas');
  const gl = canvas.getContext('webgl', {
    premultipliedAlpha: false,
    preserveDrawingBuffer: true,
    antialias: false,
  });
  if (!gl) return null;

  const vs = compile(gl, gl.VERTEX_SHADER, VS);
  const fs = compile(gl, gl.FRAGMENT_SHADER, FS);
  if (!vs || !fs) return null;
  const prog = gl.createProgram();
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) return null;
  gl.useProgram(prog);

  const buf = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, buf);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
  const loc = gl.getAttribLocation(prog, 'a_pos');
  gl.enableVertexAttribArray(loc);
  gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);

  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);

  const u = {};
  for (const name of ['tex', 'size', 'expMul', 'bri', 'cf', 'hi', 'sh', 'sat', 'vib', 'temp', 'tint',
    'fade', 'vig', 'grain', 'mono', 'sepia', 'splitAmt', 'splitS', 'splitH']) {
    u[name] = gl.getUniformLocation(prog, `u_${name}`);
  }
  gl.uniform1i(u.tex, 0);

  const vp = gl.getParameter(gl.MAX_VIEWPORT_DIMS);
  const maxSize = Math.min(gl.getParameter(gl.MAX_TEXTURE_SIZE), gl.getParameter(gl.MAX_RENDERBUFFER_SIZE), vp[0], vp[1]);

  let lost = false;
  let source = null;
  canvas.addEventListener('webglcontextlost', (e) => {
    e.preventDefault();
    lost = true;
  });

  return {
    canvas,
    maxSize,
    ok: () => !lost && !gl.isContextLost(),
    setSource(img) {
      if (img === source) return;
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
      source = img;
    },
    render(w, h, adj, preset, strength) {
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
      const P = computeParams(adj, preset, strength);
      gl.viewport(0, 0, w, h);
      gl.uniform2f(u.size, w, h);
      for (const k of ['expMul', 'bri', 'cf', 'hi', 'sh', 'sat', 'vib', 'temp', 'tint',
        'fade', 'vig', 'grain', 'mono', 'sepia', 'splitAmt']) {
        gl.uniform1f(u[k], P[k]);
      }
      gl.uniform3fv(u.splitS, P.splitShadow);
      gl.uniform3fv(u.splitH, P.splitHighlight);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      return canvas;
    },
  };
}
