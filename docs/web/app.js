/* 山地河谷科创城市 · P0 交互灰盒（Three.js）
 * 数据来自 data.js（由 docs/p0/*.csv 生成）；坐标：米，+X 东，+Y 北；three 内 y 轴为海拔，z = -Y。
 */
(function () {
  'use strict';

  const CITY = window.CITY;
  const $ = (id) => document.getElementById(id);
  const DEG = Math.PI / 180;
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const lerp = (a, b, t) => a + (b - a) * t;
  const smoothstep = (e0, e1, x) => {
    const t = clamp((x - e0) / (e1 - e0), 0, 1);
    return t * t * (3 - 2 * t);
  };

  function fail(message) {
    const box = $('error');
    box.textContent = '加载失败：' + message;
    box.classList.remove('hidden');
    $('loading').classList.add('done');
    console.error(message);
  }
  window.addEventListener('error', (event) => fail(event.message + ' @ app.js:' + event.lineno));

  // ---------------------------------------------------------------- 基础
  const canvas = $('scene');
  let renderer;
  try {
    renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
  } catch (err) {
    fail('当前浏览器无法创建 WebGL 上下文（' + err.message + '）');
    return;
  }
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 0.9;
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.info.autoReset = false;

  const scene = new THREE.Scene();
  // ---- 轻量 Bloom：场景 → 亮部提取 → 两遍高斯模糊 → 合成（无外部依赖） ----
  const fsGeo = new THREE.PlaneGeometry(2, 2);
  const fsCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  const FS_VERT = 'varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }';
  const rtOpts = { type: THREE.HalfFloatType, depthBuffer: false };
  const blackTex = new THREE.DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1);
  blackTex.needsUpdate = true;
  let rtScene = null, rtA = null, rtB = null, bloomW = 0, bloomH = 0;
  const bloomScene = new THREE.Scene();
  const bloomQuad = new THREE.Mesh(fsGeo, null);
  bloomQuad.frustumCulled = false;
  bloomScene.add(bloomQuad);

  const brightMat = new THREE.ShaderMaterial({
    uniforms: { tDiffuse: { value: null }, threshold: { value: 0.9 }, knee: { value: 0.38 } },
    vertexShader: FS_VERT,
    fragmentShader: [
      'uniform sampler2D tDiffuse; uniform float threshold; uniform float knee; varying vec2 vUv;',
      'void main(){',
      '  vec3 c = texture2D(tDiffuse, vUv).rgb;',
      '  float l = max(max(c.r, c.g), c.b);',
      '  float w = smoothstep(threshold, threshold + knee, l);',
      '  gl_FragColor = vec4(c * w, 1.0);',
      '}',
    ].join('\n'),
    depthTest: false, depthWrite: false, toneMapped: false,
  });

  const blurMat = new THREE.ShaderMaterial({
    uniforms: { tDiffuse: { value: null }, dir: { value: new THREE.Vector2(1, 0) }, texel: { value: new THREE.Vector2() } },
    vertexShader: FS_VERT,
    fragmentShader: [
      'uniform sampler2D tDiffuse; uniform vec2 dir; uniform vec2 texel; varying vec2 vUv;',
      'void main(){',
      '  vec3 sum = texture2D(tDiffuse, vUv).rgb * 0.227;',
      '  vec2 o1 = dir * texel * 1.3846;',
      '  vec2 o2 = dir * texel * 3.2308;',
      '  sum += (texture2D(tDiffuse, vUv + o1).rgb + texture2D(tDiffuse, vUv - o1).rgb) * 0.3162;',
      '  sum += (texture2D(tDiffuse, vUv + o2).rgb + texture2D(tDiffuse, vUv - o2).rgb) * 0.0702;',
      '  gl_FragColor = vec4(sum, 1.0);',
      '}',
    ].join('\n'),
    depthTest: false, depthWrite: false, toneMapped: false,
  });

  const compMat = new THREE.ShaderMaterial({
    uniforms: { tScene: { value: null }, tBloom: { value: null }, tAO: { value: null }, strength: { value: 0.78 } },
    vertexShader: FS_VERT,
    fragmentShader: [
      'uniform sampler2D tScene; uniform sampler2D tBloom; uniform sampler2D tAO; uniform float strength; varying vec2 vUv;',
      'void main(){',
      '  float ao = texture2D(tAO, vUv).r;',
      '  vec3 c = texture2D(tScene, vUv).rgb * mix(0.72, 1.0, ao);',
      '  c += texture2D(tBloom, vUv).rgb * strength;',
      '  gl_FragColor = vec4(pow(max(c, 0.0), vec3(1.0 / 2.2)), 1.0);',
      '}',
    ].join('\n'),
    depthTest: false, depthWrite: false, toneMapped: false,
  });

  const whiteTex = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
  whiteTex.needsUpdate = true;

  const SSAO_KERNEL = [];
  (function buildKernel() {
    let seed = 7;
    const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
    for (let i = 0; i < 12; i++) {
      const v = new THREE.Vector3(rnd() * 2 - 1, rnd() * 2 - 1, rnd());
      v.normalize();
      const scale = 0.1 + (i / 12) * 0.9;
      SSAO_KERNEL.push(v.clone().multiplyScalar(scale));
    }
  })();

  const ssaoMat = new THREE.ShaderMaterial({
    uniforms: {
      tDepth: { value: null },
      uProj: { value: new THREE.Matrix4() },
      uProjInv: { value: new THREE.Matrix4() },
      uKernel: { value: SSAO_KERNEL },
      uRadius: { value: 5.5 },
    },
    vertexShader: FS_VERT,
    fragmentShader: [
      'uniform sampler2D tDepth; uniform mat4 uProj; uniform mat4 uProjInv;',
      'uniform vec3 uKernel[12]; uniform float uRadius; varying vec2 vUv;',
      'float hash(vec2 p){ return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }',
      'void main(){',
      '  float d = texture2D(tDepth, vUv).x;',
      '  if (d >= 0.99999) { gl_FragColor = vec4(1.0); return; }',
      '  vec4 clip = vec4(vUv * 2.0 - 1.0, d * 2.0 - 1.0, 1.0);',
      '  vec4 vp = uProjInv * clip;',
      '  vec3 P = vp.xyz / vp.w;',
      '  vec3 N = normalize(cross(dFdx(P), dFdy(P)));',
      '  if (dot(N, -P) < 0.0) N = -N;',
      '  float ang = hash(vUv) * 6.28318;',
      '  vec3 rnd = vec3(cos(ang), sin(ang), 0.0);',
      '  vec3 T = normalize(rnd - N * dot(rnd, N));',
      '  vec3 B = cross(N, T);',
      '  mat3 TBN = mat3(T, B, N);',
      '  float occ = 0.0;',
      '  for (int i = 0; i < 12; i++) {',
      '    vec3 s = TBN * uKernel[i];',
      '    vec3 SP = P + s * uRadius;',
      '    vec4 sc = uProj * vec4(SP, 1.0);',
      '    vec2 suv = sc.xy / sc.w * 0.5 + 0.5;',
      '    if (suv.x < 0.0 || suv.x > 1.0 || suv.y < 0.0 || suv.y > 1.0) continue;',
      '    float sd = texture2D(tDepth, suv).x;',
      '    vec4 sc2 = vec4(suv * 2.0 - 1.0, sd * 2.0 - 1.0, 1.0);',
      '    vec4 sp2 = uProjInv * sc2;',
      '    float sampledZ = (sp2.xyz / sp2.w).z;',
      '    float bias = 0.03 + 0.0015 * abs(P.z);',
      '    if (sampledZ > SP.z + bias) occ += 1.0;',
      '  }',
      '  float ao = 1.0 - occ / 12.0 * 1.35;',
      '  gl_FragColor = vec4(clamp(ao, 0.0, 1.0), 0.0, 0.0, 1.0);',
      '}',
    ].join('\n'),
    depthTest: false, depthWrite: false, toneMapped: false,
    extensions: { derivatives: true },
  });

  let rtAO = null, rtAO2 = null;

  function resizeBloom() {
    const size = renderer.getDrawingBufferSize(new THREE.Vector2());
    if (size.x === bloomW && size.y === bloomH) return;
    bloomW = size.x; bloomH = size.y;
    [rtScene, rtA, rtB, rtAO, rtAO2].forEach((rt) => { if (rt) rt.dispose(); });
    rtScene = new THREE.WebGLRenderTarget(bloomW, bloomH, { type: THREE.HalfFloatType, samples: 4 });
    const hw = Math.max(1, bloomW >> 1), hh = Math.max(1, bloomH >> 1);
    rtA = new THREE.WebGLRenderTarget(hw, hh, rtOpts);
    rtB = new THREE.WebGLRenderTarget(hw, hh, rtOpts);
    rtAO = new THREE.WebGLRenderTarget(hw, hh, { type: THREE.HalfFloatType, depthBuffer: false });
    rtAO2 = new THREE.WebGLRenderTarget(hw, hh, { type: THREE.HalfFloatType, depthBuffer: false });
  }

  function renderBloom() {
    renderer.info.reset();
    resizeBloom();
    renderer.setRenderTarget(rtScene);
    renderer.render(scene, activeCam);

    let bloomTex = blackTex;
    if (bloomEnabled) {
      bloomQuad.material = brightMat;
      brightMat.uniforms.tDiffuse.value = rtScene.texture;
      renderer.setRenderTarget(rtA);
      renderer.render(bloomScene, fsCam);

      bloomQuad.material = blurMat;
      blurMat.uniforms.tDiffuse.value = rtA.texture;
      blurMat.uniforms.dir.value.set(1, 0);
      blurMat.uniforms.texel.value.set(1 / rtA.width, 1 / rtA.height);
      renderer.setRenderTarget(rtB);
      renderer.render(bloomScene, fsCam);

      blurMat.uniforms.tDiffuse.value = rtB.texture;
      blurMat.uniforms.dir.value.set(0, 1);
      renderer.setRenderTarget(rtA);
      renderer.render(bloomScene, fsCam);
      bloomTex = rtA.texture;
    }

    let aoTex = whiteTex;
    if (ssaoEnabled && rtScene.depthTexture) {
      bloomQuad.material = ssaoMat;
      ssaoMat.uniforms.tDepth.value = rtScene.depthTexture;
      ssaoMat.uniforms.uProj.value.copy(activeCam.projectionMatrix);
      ssaoMat.uniforms.uProjInv.value.copy(activeCam.projectionMatrixInverse);
      ssaoMat.uniforms.uRadius.value = mode === 'ortho' ? 3.0 : 5.5;
      renderer.setRenderTarget(rtAO);
      renderer.render(bloomScene, fsCam);

      bloomQuad.material = blurMat;
      blurMat.uniforms.tDiffuse.value = rtAO.texture;
      blurMat.uniforms.dir.value.set(1, 0);
      blurMat.uniforms.texel.value.set(1 / rtAO.width, 1 / rtAO.height);
      renderer.setRenderTarget(rtAO2);
      renderer.render(bloomScene, fsCam);

      blurMat.uniforms.tDiffuse.value = rtAO2.texture;
      blurMat.uniforms.dir.value.set(0, 1);
      renderer.setRenderTarget(rtAO);
      renderer.render(bloomScene, fsCam);
      aoTex = rtAO.texture;
    }

    bloomQuad.material = compMat;
    compMat.uniforms.tScene.value = rtScene.texture;
    compMat.uniforms.tBloom.value = bloomTex;
    compMat.uniforms.tAO.value = aoTex;
    renderer.setRenderTarget(null);
    renderer.render(bloomScene, fsCam);
  }

  scene.fog = new THREE.Fog(0xcfe0ea, 1800, 6200);

  const persp = new THREE.PerspectiveCamera(55, window.innerWidth / window.innerHeight, 1, 20000);
  const ortho = new THREE.OrthographicCamera(-1, 1, 1, -1, 1, 20000);
  let activeCam = persp;
  let mode = 'persp';

  const orbit = {
    target: new THREE.Vector3(0, 6, -20),
    yaw: 0.55,
    pitch: 0.60,
    dist: 2500,
  };
  const orthoState = { zoom: 1 };

  // ---------------------------------------------------------------- 天空
  const skyUniforms = {
    topColor: { value: new THREE.Color('#2f6fa8') },
    horizonColor: { value: new THREE.Color('#c3dcef') },
    sunColor: { value: new THREE.Color('#fff6e8') },
    sunDir: { value: new THREE.Vector3(0, 1, 0) },
  };
  const sky = new THREE.Mesh(
    new THREE.SphereGeometry(12000, 32, 16),
    new THREE.ShaderMaterial({
      uniforms: skyUniforms,
      side: THREE.BackSide,
      depthWrite: false,
      fog: false,
      vertexShader: [
        'varying vec3 vWorld;',
        'void main() {',
        '  vWorld = (modelMatrix * vec4(position, 1.0)).xyz;',
        '  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);',
        '}',
      ].join('\n'),
      fragmentShader: [
        'uniform vec3 topColor; uniform vec3 horizonColor; uniform vec3 sunColor; uniform vec3 sunDir;',
        'varying vec3 vWorld;',
        'void main() {',
        '  vec3 dir = normalize(vWorld - cameraPosition);',
        '  float h = clamp(dir.y, -0.15, 1.0);',
        '  vec3 col = mix(horizonColor, topColor, pow(clamp(h, 0.0, 1.0), 0.62));',
        '  if (h < 0.0) col = mix(horizonColor, horizonColor * 0.72, clamp(-h * 6.0, 0.0, 1.0));',
        '  float sd = max(dot(dir, sunDir), 0.0);',
        '  col += sunColor * pow(sd, 900.0) * 3.2;',
        '  col += sunColor * pow(sd, 10.0) * 0.14;',
        '  gl_FragColor = vec4(max(col, 0.0), 1.0);',
        '}',
      ].join('\n'),
    })
  );
  sky.renderOrder = -10;
  scene.add(sky);

  const sun = new THREE.DirectionalLight(0xfff6e8, 2.6);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  sun.shadow.camera.left = -2500;
  sun.shadow.camera.right = 2500;
  sun.shadow.camera.top = 2000;
  sun.shadow.camera.bottom = -2000;
  sun.shadow.camera.near = 200;
  sun.shadow.camera.far = 9000;
  sun.shadow.bias = -0.0004;
  sun.shadow.normalBias = 1.4;
  scene.add(sun);
  scene.add(sun.target);

  const hemi = new THREE.HemisphereLight(0xcfe4f2, 0x5a5142, 0.62);
  scene.add(hemi);

  // 环境反射：同一片天空烘成 PMREM，给水面、金属与玻璃提供间接光
  const pmrem = new THREE.PMREMGenerator(renderer);
  const envSkyUniforms = {
    topColor: { value: new THREE.Color() },
    horizonColor: { value: new THREE.Color() },
    sunColor: { value: new THREE.Color() },
    sunDir: { value: new THREE.Vector3(0, 1, 0) },
  };
  const envSkyMat = sky.material.clone();
  envSkyMat.uniforms = envSkyUniforms;
  let envRT = null;
  let envDirty = true;
  let lastEnvBake = 0;
  function refreshEnvironment() {
    const now = performance.now();
    if (now - lastEnvBake < 260) return;
    lastEnvBake = now;
    if (envRT) { envRT.dispose(); envRT = null; }
    envSkyUniforms.topColor.value.copy(skyUniforms.topColor.value).multiplyScalar(0.42);
    envSkyUniforms.horizonColor.value.copy(skyUniforms.horizonColor.value).multiplyScalar(0.5);
    envSkyUniforms.sunColor.value.copy(skyUniforms.sunColor.value).multiplyScalar(0.22);
    envSkyUniforms.sunDir.value.copy(skyUniforms.sunDir.value);
    const envScene = new THREE.Scene();
    const envSky = new THREE.Mesh(new THREE.SphereGeometry(6000, 24, 12), envSkyMat);
    envScene.add(envSky);
    envRT = pmrem.fromScene(envScene, 0, 1, 20000);
    [waterMaterial, railMaterial, poleMaterial, lampHeadMaterialBase, storefrontMat, finMat, ...glassWalls].forEach((mat) => {
      if (mat) { mat.envMap = envRT.texture; mat.needsUpdate = true; }
    });
    envSky.geometry.dispose();
    envDirty = false;
  }

  // 星空
  function makeStars() {
    const count = 1200;
    const positions = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) {
      const u = Math.random() * Math.PI * 2;
      const v = Math.acos(0.05 + Math.random() * 0.95);
      const r = 11000;
      positions[i * 3] = Math.sin(v) * Math.cos(u) * r;
      positions[i * 3 + 1] = Math.cos(v) * r;
      positions[i * 3 + 2] = Math.sin(v) * Math.sin(u) * r;
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    const mat = new THREE.PointsMaterial({
      color: 0xdfe9ff, size: 2.2, sizeAttenuation: false,
      transparent: true, opacity: 0, depthWrite: false, fog: false,
    });
    const points = new THREE.Points(geo, mat);
    points.frustumCulled = false;
    return points;
  }
  const stars = makeStars();
  scene.add(stars);

  // 云层：柔边精灵，白天可见、随风漂移，夜间随日光淡出
  const cloudTexture = canvasTexture(256, 256, (g, w, h) => {
    g.clearRect(0, 0, w, h);
    const blob = (cx, cy, r, a) => {
      const gr = g.createRadialGradient(cx, cy, 0, cx, cy, r);
      gr.addColorStop(0, 'rgba(255,255,255,' + a + ')');
      gr.addColorStop(0.6, 'rgba(255,255,255,' + (a * 0.55) + ')');
      gr.addColorStop(1, 'rgba(255,255,255,0)');
      g.fillStyle = gr;
      g.fillRect(0, 0, w, h);
    };
    blob(72, 120, 74, 0.85); blob(150, 88, 62, 0.8); blob(122, 152, 66, 0.7);
    blob(204, 140, 48, 0.6); blob(36, 182, 44, 0.5); blob(100, 52, 40, 0.5);
  });
  const cloudPlaneGeo = new THREE.PlaneGeometry(1, 1);
  const clouds = [];
  for (let i = 0; i < 9; i++) {
    const sp = new THREE.Mesh(cloudPlaneGeo, new THREE.MeshBasicMaterial({
      map: cloudTexture, transparent: true, opacity: 0, depthWrite: false, fog: false, toneMapped: false, side: THREE.DoubleSide,
    }));
    sp.position.set(-2900 + i * 720, 2400 + (i % 3) * 820, -2900 + (i % 4) * 1500);
    const sc = 3200 + (i % 4) * 1100;
    sp.scale.set(sc, sc * 0.40, 1);
    sp.material.opacity = 0;
    sp.userData.vx = 2.5 + (i % 3) * 1.4;
    scene.add(sp);
    clouds.push(sp);
  }

  // ---------------------------------------------------------------- 纹理
  function canvasTexture(w, h, draw) {
    const node = document.createElement('canvas');
    node.width = w;
    node.height = h;
    draw(node.getContext('2d'), w, h);
    const tex = new THREE.CanvasTexture(node);
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  }

  const glowTexture = canvasTexture(128, 128, (g, w, h) => {
    const grad = g.createRadialGradient(w / 2, h / 2, 0, w / 2, h / 2, w / 2);
    grad.addColorStop(0, 'rgba(255,235,200,1)');
    grad.addColorStop(0.25, 'rgba(255,214,150,0.55)');
    grad.addColorStop(1, 'rgba(255,190,110,0)');
    g.fillStyle = grad;
    g.fillRect(0, 0, w, h);
  });

  const poolTexture = canvasTexture(256, 256, (g, w, h) => {
    const grad = g.createRadialGradient(w / 2, h / 2, 0, w / 2, h / 2, w / 2);
    grad.addColorStop(0, 'rgba(255,220,160,0.55)');
    grad.addColorStop(0.5, 'rgba(255,205,140,0.18)');
    grad.addColorStop(1, 'rgba(255,190,120,0)');
    g.fillStyle = grad;
    g.fillRect(0, 0, w, h);
  });

  const rainTexture = canvasTexture(16, 64, (g, w, h) => {
    const grad = g.createLinearGradient(0, 0, 0, h);
    grad.addColorStop(0, 'rgba(200,225,245,0)');
    grad.addColorStop(0.5, 'rgba(200,225,245,0.75)');
    grad.addColorStop(1, 'rgba(200,225,245,0)');
    g.fillStyle = grad;
    g.fillRect(w / 2 - 1.5, 0, 3, h);
  });

  function makeWindowTexture() {
    return canvasTexture(128, 256, (g, w, h) => {
      g.fillStyle = '#000000';
      g.fillRect(0, 0, w, h);
      const cols = 4, rows = 8;
      const cw = w / cols, rh = h / rows;
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          if (Math.random() < 0.62) {
            const warm = 210 + Math.floor(Math.random() * 45);
            g.fillStyle = 'rgb(' + warm + ',' + Math.floor(warm * 0.84) + ',' + Math.floor(warm * 0.58) + ')';
            g.fillRect(c * cw + 3, r * rh + 5, cw - 6, rh - 10);
          }
        }
      }
    });
  }
  const windowTexture = makeWindowTexture();

  function makeSparseWindowTexture() {
    return canvasTexture(128, 256, (g, w, h) => {
      g.fillStyle = '#000000';
      g.fillRect(0, 0, w, h);
      const cols = 4, rows = 8;
      const cw = w / cols, rh = h / rows;
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          if (Math.random() < 0.24) {
            const warm = 205 + Math.floor(Math.random() * 50);
            g.fillStyle = 'rgb(' + warm + ',' + Math.floor(warm * 0.82) + ',' + Math.floor(warm * 0.55) + ')';
            g.fillRect(c * cw + 3, r * rh + 5, cw - 6, rh - 10);
          }
        }
      }
    });
  }
  const sparseWindowTexture = makeSparseWindowTexture();

  // 白天可见的立面：窗洞 + 楼板线，用 map 与建筑色相乘
  function makeFacadeTexture() {
    return canvasTexture(128, 256, (g, w, h) => {
      g.fillStyle = '#ffffff';
      g.fillRect(0, 0, w, h);
      const cols = 4, rows = 8;
      const cw = w / cols, rh = h / rows;
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          g.fillStyle = '#9aa3ab';
          g.fillRect(c * cw + 5, r * rh + 7, cw - 10, rh - 14);
          g.fillStyle = '#c9d1d7';
          g.fillRect(c * cw + 5, r * rh + 7, cw - 10, 3);
          g.fillStyle = 'rgba(255,255,255,0.16)';
          g.fillRect(c * cw + 5, r * rh + 7, 3, rh - 14);
        }
        g.fillStyle = '#8b939a';
        g.fillRect(0, r * rh, w, 3);
      }
      for (let c = 0; c <= cols; c++) {
        g.fillStyle = '#787f86';
        g.fillRect(c * cw - 1, 0, 2, h);
      }
    });
  }
  const facadeTexture = makeFacadeTexture();

  function makeBrickTexture() {
    return canvasTexture(128, 128, (g, w, h) => {
      g.fillStyle = '#b6a48e'; g.fillRect(0, 0, w, h);
      const rows = 7, cols = 4;
      const bw = w / cols, bh = h / rows;
      for (let r = 0; r < rows; r++) {
        const off = (r % 2) * (bw / 2);
        for (let c = -1; c < cols; c++) {
          const v = 158 + Math.floor(Math.random() * 52);
          g.fillStyle = 'rgb(' + (v + 16) + ',' + (v - 6) + ',' + (v - 22) + ')';
          g.fillRect(c * bw + off + 1, r * bh + 1, bw - 2, bh - 2);
          g.fillStyle = 'rgba(92,80,66,0.35)';
          g.fillRect(c * bw + off + 1, r * bh + 1, bw - 2, 1);
        }
      }
    });
  }
  const brickTexture = makeBrickTexture();

  function makeWaterNormalTexture() {
    const size = 256;
    const height = new Float32Array(size * size);
    const tau = Math.PI * 2;
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const u = x / size, v = y / size;
        height[y * size + x] =
          Math.sin(tau * (3 * u + 2 * v)) * 0.5 +
          Math.sin(tau * (5 * u - 3 * v) + 1.7) * 0.32 +
          Math.sin(tau * (2 * u + 7 * v) + 3.1) * 0.18;
      }
    }
    const node = document.createElement('canvas');
    node.width = size;
    node.height = size;
    const g = node.getContext('2d');
    const img = g.createImageData(size, size);
    const strength = 2.2;
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const xm = (x - 1 + size) % size, xp = (x + 1) % size;
        const ym = (y - 1 + size) % size, yp = (y + 1) % size;
        const dx = (height[y * size + xp] - height[y * size + xm]) * strength;
        const dy = (height[yp * size + x] - height[ym * size + x]) * strength;
        const len = Math.hypot(dx, dy, 1);
        const i = (y * size + x) * 4;
        img.data[i] = ((dx / len) * 0.5 + 0.5) * 255;
        img.data[i + 1] = ((dy / len) * 0.5 + 0.5) * 255;
        img.data[i + 2] = ((1 / len) * 0.5 + 0.5) * 255;
        img.data[i + 3] = 255;
      }
    }
    g.putImageData(img, 0, 0);
    const tex = new THREE.CanvasTexture(node);
    tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
    tex.repeat.set(90, 4);
    return tex;
  }
  const waterNormal = makeWaterNormalTexture();

  // ---------------------------------------------------------------- 地形
  const RIVER = CITY.meta.river;
  const BED = -2.6;
  const CITY_FLOOR = 3.2;
  const HALF = 3400;
  const SEG = 300;

  function hash2(ix, iy) {
    let h = (ix * 374761393 + iy * 668265263) | 0;
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    h ^= h >>> 16;
    return (h >>> 0) / 4294967295;
  }

  function vnoise(x, y) {
    const x0 = Math.floor(x), y0 = Math.floor(y);
    const fx = x - x0, fy = y - y0;
    const sx = fx * fx * (3 - 2 * fx), sy = fy * fy * (3 - 2 * fy);
    const a = hash2(x0, y0), b = hash2(x0 + 1, y0), c = hash2(x0, y0 + 1), d = hash2(x0 + 1, y0 + 1);
    return a + (b - a) * sx + (c - a) * sy + (a - b - c + d) * sx * sy;
  }

  function distToSegment(px, py, ax, ay, bx, by) {
    const dx = bx - ax, dy = by - ay;
    const len2 = dx * dx + dy * dy;
    const t = len2 === 0 ? 0 : clamp(((px - ax) * dx + (py - ay) * dy) / len2, 0, 1);
    return { dist: Math.hypot(px - (ax + dx * t), py - (ay + dy * t)), t: t };
  }

  function roadInfoAt(x, y) {
    let best = null;
    for (const road of CITY.roads) {
      if (road.id === 'B1') continue;
      const pts = road.points;
      for (let i = 0; i < pts.length - 1; i++) {
        const a = pts[i], b = pts[i + 1];
        const hit = distToSegment(x, y, a.x, a.y, b.x, b.y);
        const limit = road.width / 2 + 3;
        if (hit.dist > limit + 18) continue;
        const mask = 1 - smoothstep(limit, limit + 16, hit.dist);
        if (mask <= 0) continue;
        const el = lerp(a.el, b.el, hit.t);
        if (!best || mask > best.mask) best = { mask: mask, el: el };
      }
    }
    return best;
  }

  function fbm(x, z) {
    let amp = 0.5, freq = 1, sum = 0;
    for (let o = 0; o < 4; o++) {
      sum += amp * vnoise(x * freq, z * freq);
      freq *= 2.07;
      amp *= 0.5;
    }
    return sum;
  }

  function mountainHeight(x, y) {
    const north = smoothstep(1150, 1420, y);
    const south = 1 - smoothstep(-1440, -1150, y);
    const ridge = 0.74 + 0.3 * Math.sin(x * 0.0017 + 1.3) + 0.12 * Math.sin(x * 0.0043 + 0.4);
    const n1 = vnoise(x * 0.0042, y * 0.0042);
    const n2 = vnoise(x * 0.011 + 5.3, y * 0.011 + 9.1);
    const hN = north > 0 ? CITY_FLOOR + north * (112 + n1 * 58 + n2 * 20) * ridge : -Infinity;
    const hS = south > 0 ? CITY_FLOOR + south * (92 + n1 * 42 + n2 * 14) * ridge : -Infinity;
    return Math.max(hN, hS);
  }

  function heightAt(x, y) {
    let h = CITY_FLOOR;
    const riverMask =
      smoothstep(RIVER.minY - 46, RIVER.minY - 8, y) *
      (1 - smoothstep(RIVER.maxY + 8, RIVER.maxY + 46, y));
    if (riverMask > 0) h = h + (BED - h) * riverMask;
    h = Math.max(h, mountainHeight(x, y));

    let cityMask = 0;
    for (const zone of CITY.zones) {
      if (zone.type !== 'Plateau') continue;
      const m = smoothstep(zone.minX - 70, zone.minX, x) *
        (1 - smoothstep(zone.maxX, zone.maxX + 70, x)) *
        smoothstep(zone.minY - 70, zone.minY, y) *
        (1 - smoothstep(zone.maxY, zone.maxY + 70, y));
      if (m > 0) {
        h = lerp(h, zone.el, m);
        cityMask = Math.max(cityMask, m);
      }
    }
    if (cityMask < 0.999) {
      const detail = (fbm(x * 0.017 + 11.3, y * 0.017 + 4.7) - 0.5) * 5.4;
      h += detail * (1 - cityMask) * (1 - riverMask);
    }

    const road = roadInfoAt(x, y);
    if (road) h = lerp(h, road.el, road.mask);
    return h;
  }

  function makeGroundDetailTexture() {
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 256;
    const g = canvas.getContext('2d');
    g.fillStyle = '#dfe0d2';
    g.fillRect(0, 0, 256, 256);
    for (let i = 0; i < 9000; i++) {
      const x = Math.random() * 256, y = Math.random() * 256;
      const v = 150 + Math.floor(Math.random() * 92);
      g.fillStyle = 'rgba(' + v + ',' + (v + 4) + ',' + (v - 14) + ',' + (0.12 + Math.random() * 0.3).toFixed(2) + ')';
      g.beginPath();
      g.arc(x, y, 0.5 + Math.random() * 2.2, 0, Math.PI * 2);
      g.fill();
    }
    for (let i = 0; i < 60; i++) {
      const x = Math.random() * 256, y = Math.random() * 256;
      const r = 12 + Math.random() * 30;
      const grad = g.createRadialGradient(x, y, 0, x, y, r);
      grad.addColorStop(0, Math.random() > 0.5 ? 'rgba(90,96,74,0.10)' : 'rgba(230,232,214,0.10)');
      grad.addColorStop(1, 'rgba(0,0,0,0)');
      g.fillStyle = grad;
      g.beginPath();
      g.arc(x, y, r, 0, Math.PI * 2);
      g.fill();
    }
    const tex = new THREE.CanvasTexture(canvas);
    tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
    tex.repeat.set(70, 70);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 4;
    return tex;
  }
  const groundDetail = makeGroundDetailTexture();

  function buildTerrain() {
    const nx = SEG + 1;
    const positions = new Float32Array(nx * nx * 3);
    const colors = new Float32Array(nx * nx * 3);
    const indices = new Uint32Array(SEG * SEG * 6);
    const grass = new THREE.Color('#6f8a55');
    const meadow = new THREE.Color('#8d9a66');
    const high = new THREE.Color('#5c6a52');
    const bed = new THREE.Color('#3e4a38');
    const sand = new THREE.Color('#b9ac8d');
    const rockColor = new THREE.Color('#6b665c');
    const col = new THREE.Color();

    for (let iz = 0; iz < nx; iz++) {
      const z = -HALF + (iz / SEG) * HALF * 2;
      for (let ix = 0; ix < nx; ix++) {
        const x = -HALF + (ix / SEG) * HALF * 2;
        const h = heightAt(x, -z);
        const index = iz * nx + ix;
        positions[index * 3] = x;
        positions[index * 3 + 1] = h;
        positions[index * 3 + 2] = z;

        const sx = heightAt(x + 8, -z) - heightAt(x - 8, -z);
        const sz = heightAt(x, -z + 8) - heightAt(x, -z - 8);
        const slope = Math.hypot(sx, sz) / 16;
        if (h < 0.35) col.copy(bed);
        else if (h < 1.4 && Math.abs(-z) > 30 && Math.abs(-z) < 260) {
          col.copy(sand).lerp(grass, clamp((h - 0.4) / 1.0, 0, 1));
        } else {
          const patch = clamp((vnoise(x * 0.0042 + 3.1, z * 0.0042 + 7.7) - 0.34) * 2.4, 0, 1);
          col.copy(grass).lerp(meadow, patch * 0.65);
          col.lerp(high, clamp((h - 45) / 140, 0, 1) * 0.8);
          const rock = clamp((slope - 0.30) / 0.5, 0, 1);
          if (rock > 0) col.lerp(rockColor, rock * 0.85);
        }
        const tint = 0.9 + 0.18 * vnoise(x * 0.013, z * 0.013);
        colors[index * 3] = col.r * tint;
        colors[index * 3 + 1] = col.g * tint;
        colors[index * 3 + 2] = col.b * tint;
      }
    }

    let k = 0;
    for (let iz = 0; iz < SEG; iz++) {
      for (let ix = 0; ix < SEG; ix++) {
        const a = iz * nx + ix;
        const b = a + 1;
        const c = a + nx;
        const d = c + 1;
        indices[k++] = a; indices[k++] = c; indices[k++] = b;
        indices[k++] = b; indices[k++] = c; indices[k++] = d;
      }
    }

    const geo = new THREE.BufferGeometry();
    const uv = new Float32Array(nx * nx * 2);
    for (let iz = 0; iz < nx; iz++) {
      for (let ix = 0; ix < nx; ix++) {
        const i = iz * nx + ix;
        uv[i * 2] = ix / SEG;
        uv[i * 2 + 1] = iz / SEG;
      }
    }
    geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    geo.setIndex(new THREE.BufferAttribute(indices, 1));
    geo.computeVertexNormals();

    const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 1, metalness: 0, map: groundDetail, bumpMap: groundDetail, bumpScale: 1.1 });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.receiveShadow = true;
    scene.add(mesh);
    return mesh;
  }
  buildTerrain();

  // 分区着色 + 标签
  const ZONE_COLORS = { A: '#5b8db8', B: '#e08a3c', C: '#6fa85a', D: '#a97fa8', F: '#d26a6a' };

  function makeLabelSprite(text, color, sub) {
    const node = document.createElement('canvas');
    const w = 1024, h = 256;
    node.width = w;
    node.height = h;
    const g = node.getContext('2d');
    g.fillStyle = 'rgba(10,16,24,0.62)';
    g.beginPath();
    g.roundRect(8, 40, w - 16, 176, 34);
    g.fill();
    g.strokeStyle = color;
    g.lineWidth = 5;
    g.stroke();
    g.fillStyle = color;
    g.font = '600 78px "Noto Sans CJK SC", "PingFang SC", "Microsoft YaHei", sans-serif';
    g.textBaseline = 'middle';
    g.fillText(text, 48, 132);
    if (sub) {
      g.fillStyle = 'rgba(255,255,255,0.62)';
      g.font = '400 44px "Noto Sans CJK SC", sans-serif';
      g.fillText(sub, 48 + g.measureText(text).width + 18, 136);
    }
    const tex = new THREE.CanvasTexture(node);
    tex.colorSpace = THREE.SRGBColorSpace;
    const mat = new THREE.SpriteMaterial({ map: tex, transparent: true, depthWrite: false, depthTest: true });
    const sprite = new THREE.Sprite(mat);
    sprite.scale.set(230, 58, 1);
    return sprite;
  }

  const zoneLabels = [];
  CITY.zones.forEach((zone) => {
    if (zone.type === 'Mountain') {
      const sprite = makeLabelSprite(zone.id + ' ' + zone.name, '#cbd6c4', 'EL ' + zone.el.toFixed(0));
      sprite.position.set(zone.minX + 420, heightAt(zone.minX + 420, zone.minY + 120) + 60, -(zone.minY + 120));
      scene.add(sprite);
      zoneLabels.push(sprite);
      return;
    }
    const color = ZONE_COLORS[zone.id] || '#9aa4a0';
    const w = zone.maxX - zone.minX;
    const d = zone.maxY - zone.minY;
    const geo = new THREE.PlaneGeometry(w, d);
    geo.rotateX(-Math.PI / 2);
    const mat = new THREE.MeshStandardMaterial({
      color: color, emissive: new THREE.Color(color), emissiveIntensity: 0.1,
      transparent: true, opacity: 0.26, roughness: 1,
      depthWrite: false, polygonOffset: true, polygonOffsetFactor: -1,
    });
    const plane = new THREE.Mesh(geo, mat);
    plane.position.set((zone.minX + zone.maxX) / 2, zone.el + 0.12, -(zone.minY + zone.maxY) / 2);
    scene.add(plane);

    const pts = [
      new THREE.Vector3(zone.minX, zone.el + 0.2, -zone.minY),
      new THREE.Vector3(zone.maxX, zone.el + 0.2, -zone.minY),
      new THREE.Vector3(zone.maxX, zone.el + 0.2, -zone.maxY),
      new THREE.Vector3(zone.minX, zone.el + 0.2, -zone.maxY),
      new THREE.Vector3(zone.minX, zone.el + 0.2, -zone.minY),
    ];
    const border = new THREE.Line(
      new THREE.BufferGeometry().setFromPoints(pts),
      new THREE.LineBasicMaterial({ color: color, transparent: true, opacity: 0.65 })
    );
    scene.add(border);

    const label = makeLabelSprite(zone.id + ' ' + zone.name, color, 'EL ' + zone.el.toFixed(1));
    label.position.set(zone.minX + 300, zone.el + 46, -(zone.minY + 110));
    scene.add(label);
    zoneLabels.push(label);
  });

  // ---------------------------------------------------------------- 道路与桥
  const roadMaterial = new THREE.MeshStandardMaterial({ color: '#3a3f45', roughness: 0.95, metalness: 0.02 });
  const bridgeMaterial = new THREE.MeshStandardMaterial({ color: '#464b50', roughness: 0.92, metalness: 0.03 });
  const railMaterial = new THREE.MeshStandardMaterial({ color: '#b9c1c7', roughness: 0.5, metalness: 0.4 });

  function segmentBox(a, b, width, thickness, material, lift) {
    const from = new THREE.Vector3(a.x, a.el + (lift || 0), -a.y);
    const to = new THREE.Vector3(b.x, b.el + (lift || 0), -b.y);
    const dir = new THREE.Vector3().subVectors(to, from);
    const len = dir.length();
    if (len < 0.01) return null;
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), material);
    mesh.position.copy(from).addScaledVector(dir, 0.5);
    mesh.position.y -= thickness / 2;
    mesh.scale.set(width, thickness, len);
    mesh.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), dir.clone().normalize());
    mesh.receiveShadow = true;
    mesh.castShadow = true;
    return mesh;
  }

  const roadsGroup = new THREE.Group();
  CITY.roads.forEach((road) => {
    const isBridge = road.id === 'B1';
    const material = isBridge ? bridgeMaterial : roadMaterial;
    const thickness = isBridge ? 1.7 : 0.55;
    for (let i = 0; i < road.points.length - 1; i++) {
      const a = road.points[i], b = road.points[i + 1];
      const deck = segmentBox(a, b, road.width, thickness, material, isBridge ? 0.12 : 0.14);
      if (deck) roadsGroup.add(deck);
      if (isBridge) {
        const dir = new THREE.Vector3(b.x - a.x, 0, -(b.y - a.y)).normalize();
        const side = new THREE.Vector3().crossVectors(dir, new THREE.Vector3(0, 1, 0)).normalize();
        for (const sign of [-1, 1]) {
          const rail = new THREE.Mesh(new THREE.BoxGeometry(0.4, 1.35, 1), railMaterial);
          const mid = new THREE.Vector3((a.x + b.x) / 2, (a.el + b.el) / 2, -(a.y + b.y) / 2);
          rail.position.copy(mid).addScaledVector(side, sign * (road.width / 2 - 0.6));
          rail.position.y += 0.7;
          rail.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1),
            new THREE.Vector3(b.x - a.x, b.el - a.el, -(b.y - a.y)).normalize());
          const len = Math.hypot(b.x - a.x, b.y - a.y);
          rail.scale.z = len;
          rail.castShadow = true;
          roadsGroup.add(rail);
        }
      }
    }
  });

  // ---------------------------------------------------------------- 道路标线与行道树
  const markingMat = new THREE.MeshBasicMaterial({ color: '#dfe5e9', transparent: true, opacity: 0.85, depthWrite: false });
  const dashGeo = new THREE.BoxGeometry(1, 0.03, 1);
  const dashList = [];
  function sampleRoad(road, step) {
    const pts = [];
    for (let i = 0; i < road.points.length - 1; i++) {
      const a = road.points[i], b = road.points[i + 1];
      const seg = Math.hypot(b.x - a.x, b.y - a.y);
      const n = Math.max(1, Math.floor(seg / step));
      for (let k = 0; k < n; k++) {
        const t = k / n;
        pts.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, el: a.el + (b.el - a.el) * t });
      }
    }
    return pts;
  }
  const roadDirs = {};
  CITY.roads.forEach((road) => {
    if (road.id === 'B1') return;
    const a = road.points[0], b = road.points[road.points.length - 1];
    const L = Math.hypot(b.x - a.x, b.y - a.y) || 1;
    const dir = { dx: (b.x - a.x) / L, dy: (b.y - a.y) / L };
    roadDirs[road.id] = dir;
    const pts = sampleRoad(road, 14);
    for (let i = 0; i < pts.length; i += 2) dashList.push(Object.assign({ yaw: Math.atan2(dir.dx, -dir.dy) }, pts[i]));
  });
  const dashMesh = new THREE.InstancedMesh(dashGeo, markingMat, dashList.length);
  const dashDummy = new THREE.Object3D();
  dashList.forEach((pt, i) => {
    dashDummy.position.set(pt.x, pt.el + 0.24, -pt.y);
    dashDummy.rotation.set(0, pt.yaw, 0);
    dashDummy.scale.set(0.26, 1, 3.8);
    dashDummy.updateMatrix();
    dashMesh.setMatrixAt(i, dashDummy.matrix);
  });
  dashMesh.instanceMatrix.needsUpdate = true;
  dashMesh.renderOrder = 2;
  scene.add(dashMesh);

  // 行道树：四条主路两侧规则列植
  const streetSpots = [];
  CITY.roads.forEach((road) => {
    if (road.id === 'B1') return;
    const dir = roadDirs[road.id];
    const nx = -dir.dy, ny = dir.dx;
    const pts = sampleRoad(road, 40);
    pts.forEach((pt, idx) => {
      if (idx % 2) return;
      for (const sgn of [-1, 1]) {
        const off = road.width / 2 + 3.2;
        const x = pt.x + nx * off * sgn, y = pt.y + ny * off * sgn;
        if (roadInfoAt(x, y)) continue;
        if (CITY.buildings.some((b) => Math.abs(b.x - x) < b.sx / 2 + 6 && Math.abs(b.y - y) < b.sy / 2 + 6)) continue;
        streetSpots.push({ x: x, y: y, s: 0.9 + ((Math.round(x) * 13 + Math.round(y) * 17) % 5) * 0.04, rot: ((Math.round(x + y) % 9) - 4) * 0.35 });
      }
    });
  });
  const streetTrunkGeo = new THREE.CylinderGeometry(0.24, 0.38, 3.0, 6);
  const streetCanopyGeo = new THREE.IcosahedronGeometry(2.8, 0);
  const streetTrunk = new THREE.InstancedMesh(streetTrunkGeo, new THREE.MeshStandardMaterial({ color: '#6b5238', roughness: 0.95 }), streetSpots.length);
  const streetCanopy = new THREE.InstancedMesh(streetCanopyGeo, new THREE.MeshStandardMaterial({ color: '#5f7a4a', roughness: 0.9 }), streetSpots.length);
  const streetDummy = new THREE.Object3D();
  streetSpots.forEach((sp, i) => {
    const h = heightAt(sp.x, sp.y);
    streetDummy.position.set(sp.x, h + 1.2, -sp.y);
    streetDummy.rotation.set(0, sp.rot, 0);
    streetDummy.scale.setScalar(sp.s);
    streetDummy.updateMatrix();
    streetTrunk.setMatrixAt(i, streetDummy.matrix);
    streetDummy.position.y = h + 3.0;
    streetDummy.updateMatrix();
    streetCanopy.setMatrixAt(i, streetDummy.matrix);
  });
  streetTrunk.instanceMatrix.needsUpdate = true;
  streetCanopy.instanceMatrix.needsUpdate = true;
  streetTrunk.castShadow = true; streetTrunk.receiveShadow = true;
  streetCanopy.castShadow = true; streetCanopy.receiveShadow = true;
  scene.add(streetTrunk); scene.add(streetCanopy);

  // 桥墩（保留中部两根，承托斜拉塔）
  const pierMaterial = new THREE.MeshStandardMaterial({ color: '#9aa0a2', roughness: 0.9 });
  [-60, -110, -160].forEach((y) => {
    const pier = new THREE.Mesh(new THREE.CylinderGeometry(5, 6.5, 19, 12), pierMaterial);
    pier.position.set(-250, 4.5, -y);
    pier.castShadow = true;
    pier.receiveShadow = true;
    roadsGroup.add(pier);
  });

  // 斜拉桥：双塔、双索面、桥面人行道、护栏立柱、桥灯
  const bridgeConcrete = new THREE.MeshStandardMaterial({ color: '#c8cbc6', roughness: 0.93, metalness: 0.02 });
  const cableMat = new THREE.MeshStandardMaterial({ color: '#e2e6e9', roughness: 0.34, metalness: 0.65 });
  const bridgeGroup = new THREE.Group();
  const DECK_Y = 16.0;
  const BRIDGE_Z0 = -30, BRIDGE_Z1 = 250;
  const TOWER_TOP = DECK_Y + 54;
  const pylonZs = [60, 160];
  const cableAnchors = [];

  pylonZs.forEach((pz) => {
    const base = new THREE.Mesh(new THREE.BoxGeometry(17, 21, 10), bridgeConcrete);
    base.position.set(-250, DECK_Y - 10.5, pz);
    base.castShadow = true;
    base.receiveShadow = true;
    bridgeGroup.add(base);

    [-1, 1].forEach((sx) => {
      const leg = new THREE.Mesh(new THREE.BoxGeometry(2.6, TOWER_TOP - DECK_Y, 2.8), bridgeConcrete);
      leg.position.set(-250 + sx * 9.4, (DECK_Y + TOWER_TOP) / 2, pz);
      leg.castShadow = true;
      leg.receiveShadow = true;
      bridgeGroup.add(leg);
    });

    [TOWER_TOP - 2.5, DECK_Y + 28].forEach((cy) => {
      const beam = new THREE.Mesh(new THREE.BoxGeometry(21.4, 2.2, 3.0), bridgeConcrete);
      beam.position.set(-250, cy, pz);
      beam.castShadow = true;
      bridgeGroup.add(beam);
    });

    [-1, 1].forEach((sz) => {
      for (let i = 1; i <= 9; i++) {
        const zA = pz + sz * (12 + i * 9);
        if (zA < BRIDGE_Z0 + 8 || zA > BRIDGE_Z1 - 8) continue;
        [-1, 1].forEach((sx) => {
          cableAnchors.push({
            from: new THREE.Vector3(-250 + sx * 9.4, TOWER_TOP - 1 - i * 0.9, pz),
            to: new THREE.Vector3(-250 + sx * 11.6, DECK_Y + 1.3, zA),
          });
        });
      }
    });
  });

  const cableGeo = new THREE.CylinderGeometry(0.16, 0.16, 1, 6);
  const cableMesh = new THREE.InstancedMesh(cableGeo, cableMat, cableAnchors.length);
  const cableDummy = new THREE.Object3D();
  cableAnchors.forEach((anchor, i) => {
    const dir = new THREE.Vector3().subVectors(anchor.to, anchor.from);
    const len = dir.length();
    cableDummy.position.copy(anchor.from).addScaledVector(dir, 0.5);
    cableDummy.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir.clone().normalize());
    cableDummy.scale.set(1, len, 1);
    cableDummy.updateMatrix();
    cableMesh.setMatrixAt(i, cableDummy.matrix);
  });
  cableMesh.castShadow = false;
  bridgeGroup.add(cableMesh);

  // 桥面边梁（侧向轮廓）
  [-1, 1].forEach((sx) => {
    const girder = new THREE.Mesh(new THREE.BoxGeometry(1.8, 1.6, BRIDGE_Z1 - BRIDGE_Z0), bridgeConcrete);
    girder.position.set(-250 + sx * 13.0, DECK_Y - 0.55, (BRIDGE_Z0 + BRIDGE_Z1) / 2);
    girder.castShadow = true;
    bridgeGroup.add(girder);
  });

  // 桥面人行道与护栏立柱
  [-1, 1].forEach((sx) => {
    const walk = new THREE.Mesh(new THREE.BoxGeometry(2.4, 0.36, BRIDGE_Z1 - BRIDGE_Z0), bridgeConcrete);
    walk.position.set(-250 + sx * 11.5, DECK_Y + 0.34, (BRIDGE_Z0 + BRIDGE_Z1) / 2);
    walk.castShadow = true;
    walk.receiveShadow = true;
    bridgeGroup.add(walk);

    const postGeo = new THREE.BoxGeometry(0.13, 1.15, 0.13);
    const posts = new THREE.InstancedMesh(postGeo, railMaterial, 70);
    const pd = new THREE.Object3D();
    for (let i = 0; i < 70; i++) {
      pd.position.set(-250 + sx * 12.9, DECK_Y + 0.92, BRIDGE_Z0 + 2 + i * 4);
      pd.updateMatrix();
      posts.setMatrixAt(i, pd.matrix);
    }
    bridgeGroup.add(posts);
  });

  // 桥灯（沿桥面两侧交错）
  const poleMat = new THREE.MeshStandardMaterial({ color: '#4a5158', roughness: 0.6, metalness: 0.4 });
  const bridgeLampMat = new THREE.MeshStandardMaterial({ color: '#2c3238', emissive: '#ffcf94', emissiveIntensity: 0.15, roughness: 0.4 });
  const bridgeLampZ = [10, 45, 80, 115, 150, 185, 220, 245];
  bridgeLampZ.forEach((bz, idx) => {
    const side = idx % 2 === 0 ? -1 : 1;
    const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.11, 0.14, 7.2, 8), poleMat);
    pole.position.set(-250 + side * 12.4, DECK_Y + 3.9, bz);
    pole.castShadow = true;
    bridgeGroup.add(pole);
    const head = new THREE.Mesh(new THREE.BoxGeometry(0.9, 0.18, 0.5), bridgeLampMat);
    head.position.set(-250 + side * 11.9, DECK_Y + 7.55, bz);
    bridgeGroup.add(head);
  });

  // 塔顶航空障碍灯
  const aviationMat = new THREE.MeshStandardMaterial({ color: '#3a1414', emissive: '#ff3b30', emissiveIntensity: 0.6 });
  pylonZs.forEach((pz) => {
    const lamp = new THREE.Mesh(new THREE.SphereGeometry(0.9, 10, 8), aviationMat);
    lamp.position.set(-250, TOWER_TOP + 1.4, pz);
    bridgeGroup.add(lamp);
  });

  scene.add(bridgeGroup);
  scene.add(roadsGroup);

  // 车道虚线（单个 InstancedMesh）
  (function buildLaneDashes() {
    const items = [];
    CITY.roads.forEach((road) => {
      if (road.id === 'B1') return;
      for (let i = 0; i < road.points.length - 1; i++) {
        const a = road.points[i], b = road.points[i + 1];
        const len = Math.hypot(b.x - a.x, b.y - a.y);
        const dir = new THREE.Vector3(b.x - a.x, b.el - a.el, -(b.y - a.y)).normalize();
        const flat = new THREE.Vector3(dir.x, 0, dir.z).normalize();
        for (let d = 10; d < len - 10; d += 16) {
          const t = d / len;
          items.push({
            p: new THREE.Vector3(lerp(a.x, b.x, t), lerp(a.el, b.el, t) + 0.2, -lerp(a.y, b.y, t)),
            dir: dir, flat: flat,
          });
        }
      }
    });
    const geo = new THREE.BoxGeometry(0.3, 0.05, 3.4);
    const mat = new THREE.MeshBasicMaterial({ color: 0xdfe6e8, transparent: true, opacity: 0.5 });
    const mesh = new THREE.InstancedMesh(geo, mat, items.length);
    const dummy = new THREE.Object3D();
    items.forEach((item, i) => {
      dummy.position.copy(item.p).addScaledVector(item.flat, 0.01);
      dummy.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), item.dir);
      dummy.updateMatrix();
      mesh.setMatrixAt(i, dummy.matrix);
    });
    mesh.instanceMatrix.needsUpdate = true;
    scene.add(mesh);
  })();

  // ---------------------------------------------------------------- 水面
  const waterGeo = new THREE.PlaneGeometry(6800, 130);
  waterGeo.rotateX(-Math.PI / 2);
  const waterMaterial = new THREE.MeshStandardMaterial({
    color: 0x24506b,
    roughness: 0.045,
    metalness: 0.08,
    envMapIntensity: 1.6,
    transparent: true,
    opacity: 0.94,
    normalMap: waterNormal,
    normalScale: new THREE.Vector2(0.55, 0.55),
  });
  const water = new THREE.Mesh(waterGeo, waterMaterial);
  water.position.set(0, 0.04, 110);
  water.receiveShadow = true;
  scene.add(water);
  const waterState = { level: 0.04, target: 0.04, spread: 1, targetSpread: 1, flow: 0.8, targetFlow: 0.8, color: new THREE.Color('#2e5f7a'), targetColor: new THREE.Color('#2e5f7a') };

  // 岸边泡沫：两条随水位移动的细带，避免水面与岸线生硬相接
  const foamCanvas = document.createElement('canvas');
  foamCanvas.width = 256; foamCanvas.height = 32;
  const foamCtx = foamCanvas.getContext('2d');
  foamCtx.clearRect(0, 0, 256, 32);
  foamCtx.fillStyle = 'rgba(228, 242, 248, 0.10)';
  foamCtx.fillRect(0, 0, 256, 32);
  for (let i = 0; i < 170; i++) {
    const x = Math.random() * 256, y = 4 + Math.random() * 24;
    const w = 6 + Math.random() * 26, h = 0.6 + Math.random() * 1.8;
    foamCtx.fillStyle = 'rgba(235, 246, 250, ' + (0.18 + Math.random() * 0.5).toFixed(2) + ')';
    foamCtx.fillRect(x, y, w, h);
  }
  const foamTex = new THREE.CanvasTexture(foamCanvas);
  foamTex.wrapS = foamTex.wrapT = THREE.RepeatWrapping;
  foamTex.repeat.set(30, 1);
  foamTex.colorSpace = THREE.SRGBColorSpace;
  const foamMat = new THREE.MeshBasicMaterial({ map: foamTex, transparent: true, depthWrite: false, opacity: 0.42, color: 0xe8f4f8 });
  const foamGeo = new THREE.PlaneGeometry(4200, 5.5);
  const foams = [52, 168].map((z) => {
    const mesh = new THREE.Mesh(foamGeo, foamMat);
    mesh.rotation.x = -Math.PI / 2;
    mesh.position.set(0, 0.1, z);
    scene.add(mesh);
    return mesh;
  });

  // 河谷薄雾：低透明度大 sprite 沿河漂移
  const mistCanvas = document.createElement('canvas');
  mistCanvas.width = 256;
  mistCanvas.height = 128;
  const mistCtx = mistCanvas.getContext('2d');
  const mistGrad = mistCtx.createRadialGradient(128, 64, 4, 128, 64, 126);
  mistGrad.addColorStop(0, 'rgba(235,244,250,0.55)');
  mistGrad.addColorStop(0.55, 'rgba(228,240,248,0.22)');
  mistGrad.addColorStop(1, 'rgba(220,236,246,0)');
  mistCtx.fillStyle = mistGrad;
  mistCtx.fillRect(0, 0, 256, 128);
  const mistTex = new THREE.CanvasTexture(mistCanvas);
  mistTex.colorSpace = THREE.SRGBColorSpace;
  const mists = [];
  for (let i = 0; i < 5; i++) {
    const mat = new THREE.SpriteMaterial({
      map: mistTex, transparent: true, opacity: 0.10, depthWrite: false, color: 0xe4f2fa,
    });
    const sp = new THREE.Sprite(mat);
    sp.scale.set(340, 90, 1);
    sp.position.set(lerp(-2100, 2100, Math.random()), 2.5 + Math.random() * 4, 58 + Math.random() * 104);
    scene.add(sp);
    mists.push(sp);
  }

  // ---------------------------------------------------------------- 硬质驳岸
  const stoneCanvas = document.createElement('canvas');
  stoneCanvas.width = 256;
  stoneCanvas.height = 64;
  const stoneCtx = stoneCanvas.getContext('2d');
  stoneCtx.fillStyle = '#8d8779';
  stoneCtx.fillRect(0, 0, 256, 64);
  for (let r = 0; r < 4; r++) {
    for (let c = 0; c < 16; c++) {
      const shade = 118 + Math.floor(Math.random() * 44);
      stoneCtx.fillStyle = 'rgb(' + shade + ',' + (shade - 6) + ',' + (shade - 16) + ')';
      stoneCtx.fillRect(c * 16 + 1, r * 16 + 1, 14, 14);
      stoneCtx.fillStyle = 'rgba(255,255,255,0.10)';
      stoneCtx.fillRect(c * 16 + 1, r * 16 + 1, 14, 2);
    }
  }
  const stoneTex = new THREE.CanvasTexture(stoneCanvas);
  stoneTex.wrapS = stoneTex.wrapT = THREE.RepeatWrapping;
  stoneTex.repeat.set(120, 1.5);
  stoneTex.colorSpace = THREE.SRGBColorSpace;
  const stoneMat = new THREE.MeshStandardMaterial({ map: stoneTex, bumpMap: stoneTex, bumpScale: 1.2, roughness: 0.9, metalness: 0.03 });
  const wallGeo = new THREE.BoxGeometry(4200, 2.2, 1.6);
  [49.4, 170.6].forEach((z) => {
    const wall = new THREE.Mesh(wallGeo, stoneMat);
    wall.position.set(0, 0.62, z);
    wall.castShadow = true;
    wall.receiveShadow = true;
    scene.add(wall);
  });
  const stepMat = new THREE.MeshStandardMaterial({ color: '#a9a294', roughness: 0.88 });
  const stepGeo = new THREE.BoxGeometry(12, 0.34, 1.25);
  [-1250, -250, 980].forEach((x) => {
    for (let i = 0; i < 4; i++) {
      const step = new THREE.Mesh(stepGeo, stepMat);
      step.position.set(x, 1.02 - i * 0.28, 48.4 - i * 1.2);
      step.castShadow = true;
      step.receiveShadow = true;
      scene.add(step);
    }
  });
  const riprapGeo = new THREE.DodecahedronGeometry(1, 0);
  const riprapMat = new THREE.MeshStandardMaterial({ color: '#9a948a', roughness: 0.95, metalness: 0.02, flatShading: true });
  const riprap = new THREE.InstancedMesh(riprapGeo, riprapMat, 160);
  const riprapDummy = new THREE.Object3D();
  for (let i = 0; i < 160; i++) {
    const north = i % 2 === 0;
    const x = -2050 + Math.random() * 4100;
    const z = north ? 50.2 + Math.random() * 5.2 : 169.8 - Math.random() * 5.2;
    const s = 0.7 + Math.random() * 1.4;
    riprapDummy.position.set(x, 0.12 + Math.random() * 0.72, z);
    riprapDummy.rotation.set(Math.random() * 3, Math.random() * 3, Math.random() * 3);
    riprapDummy.scale.set(s, s * (0.6 + Math.random() * 0.5), s);
    riprapDummy.updateMatrix();
    riprap.setMatrixAt(i, riprapDummy.matrix);
  }
  riprap.castShadow = true;
  riprap.receiveShadow = true;
  scene.add(riprap);

  // ---------------------------------------------------------------- 建筑
  const BUILDING_COLORS = {
    Tower: '#a7c6da', Office: '#a9c1d1', DataCenter: '#8a969e', Exhibition: '#d9c59f',
    Civic: '#d0b9d6', Residential: '#c9a087', Retail: '#e2b37c', Toll: '#9aa4ad',
  };
  const DISTRICT_TINT = { A: '#dbe6f0', B: '#f0dcc4', D: '#e3d2e8', F: '#d3d9dd', C: '#e6e4d8' };
  function districtAt(x, y) {
    for (const z of CITY.zones) {
      if (x >= z.minX && x <= z.maxX && y >= z.minY && y <= z.maxY) return z.id;
    }
    return null;
  }
  const edgeMaterial = new THREE.LineBasicMaterial({ color: 0x2f3a44, transparent: true, opacity: 0.35 });
  const unitBox = new THREE.BoxGeometry(1, 1, 1);
  const buildingMeshes = [];
  // 楼底接触阴影（伪 AO）：一张径向渐变贴片，补足方向光阴影缺失的暗部
  const contactCanvas = document.createElement('canvas');
  contactCanvas.width = 128; contactCanvas.height = 128;
  const contactCtx = contactCanvas.getContext('2d');
  const contactGrad = contactCtx.createRadialGradient(64, 64, 8, 64, 64, 62);
  contactGrad.addColorStop(0, 'rgba(0, 0, 0, 0.62)');
  contactGrad.addColorStop(0.62, 'rgba(0, 0, 0, 0.32)');
  contactGrad.addColorStop(1, 'rgba(0, 0, 0, 0)');
  contactCtx.fillStyle = contactGrad;
  contactCtx.fillRect(0, 0, 128, 128);
  const contactTex = new THREE.CanvasTexture(contactCanvas);
  contactTex.colorSpace = THREE.SRGBColorSpace;
  const contactMat = new THREE.MeshBasicMaterial({ map: contactTex, transparent: true, depthWrite: false, opacity: 0.55 });
  const contactGeo = new THREE.PlaneGeometry(1, 1);

  function makeSignTexture(text) {
    const canvas = document.createElement('canvas');
    canvas.width = 512;
    canvas.height = 128;
    const g = canvas.getContext('2d');
    g.clearRect(0, 0, 512, 128);
    g.fillStyle = 'rgba(16,22,28,0.94)';
    g.beginPath();
    g.moveTo(18, 8); g.lineTo(494, 8); g.quadraticCurveTo(504, 8, 504, 18);
    g.lineTo(504, 110); g.quadraticCurveTo(504, 120, 494, 120); g.lineTo(18, 120);
    g.quadraticCurveTo(8, 120, 8, 110); g.lineTo(8, 18); g.quadraticCurveTo(8, 8, 18, 8);
    g.closePath();
    g.fill();
    g.strokeStyle = 'rgba(255,207,135,0.75)';
    g.lineWidth = 3;
    g.stroke();
    g.fillStyle = '#ffe2ae';
    g.font = 'bold 52px "Noto Sans CJK SC", "PingFang SC", sans-serif';
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.fillText(text, 256, 66);
    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  }
  const SIGN_TEXT = { 'B-11': '山谷里 · 商业街', 'B-06': '市民服务中心' };
  const buildings = [];
  const signMat = new THREE.MeshBasicMaterial({ color: '#ffcf87' });
  const detailEntrances = [];
  const detailStorefronts = [];
  const detailSolar = [];
  const glassWalls = [];

  CITY.buildings.forEach((building, index) => {
    const baseColor = BUILDING_COLORS[building.type] || '#d8d4cc';
    const district = districtAt(building.x, building.y);
    const color = new THREE.Color(baseColor).multiply(new THREE.Color(DISTRICT_TINT[district] || '#ffffff')).getStyle();
    const isBrick = building.type === 'Residential';
    const winTex = windowTexture.clone();
    winTex.needsUpdate = true;
    winTex.wrapS = winTex.wrapT = THREE.RepeatWrapping;
    winTex.repeat.set(clamp(building.sx / 14, 0.45, 2.6), clamp(building.h / 28, 0.45, 2.6));
    winTex.colorSpace = THREE.SRGBColorSpace;

    const faceTex = facadeTexture.clone();
    faceTex.needsUpdate = true;
    faceTex.wrapS = faceTex.wrapT = THREE.RepeatWrapping;
    faceTex.repeat.copy(winTex.repeat);
    let faceMap = faceTex;
    if (isBrick) {
      faceMap = brickTexture.clone();
      faceMap.wrapS = faceMap.wrapT = THREE.RepeatWrapping;
      faceMap.repeat.set(clamp(building.sx / 10, 0.5, 3.0), clamp(building.h / 10, 0.5, 2.4));
      faceMap.needsUpdate = true;
    }
    const wall = new THREE.MeshStandardMaterial({
      color: color, map: faceMap, bumpMap: faceMap, bumpScale: 0.22, roughness: 0.78, metalness: 0.04,
      emissive: new THREE.Color('#ffd39a'), emissiveMap: winTex, emissiveIntensity: 0,
    });
    if (['Tower', 'Office', 'DataCenter'].includes(building.type)) {
      wall.roughness = 0.22; wall.metalness = 0.7; wall.envMapIntensity = 1.05;
      glassWalls.push(wall);
    }
    const roof = new THREE.MeshStandardMaterial({ color: new THREE.Color(color).multiplyScalar(0.70), roughness: 0.9 });

    const group = new THREE.Group();
    group.position.set(building.x, building.baseEL, -building.y);
    group.rotation.y = building.yaw * DEG;
    scene.add(group);

    const mesh = new THREE.Mesh(unitBox, [wall, wall, roof, roof, wall, wall]);
    mesh.scale.set(building.sx, building.h, building.sy);
    mesh.position.y = building.h / 2;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.userData.pick = { type: 'building', id: building.id };
    group.add(mesh);

    const edges = new THREE.LineSegments(new THREE.EdgesGeometry(unitBox), edgeMaterial);
    mesh.add(edges);
    mesh.userData.edges = edges;

    // 裙房、屋顶女儿墙与设备
    const podiumH = building.type === 'Tower' ? 6.5 : 3.4;
    const podium = new THREE.Mesh(unitBox, new THREE.MeshStandardMaterial({
      color: new THREE.Color(color).multiplyScalar(0.9), roughness: 0.84,
    }));
    podium.scale.set(building.sx * 1.16, podiumH, building.sy * 1.16);
    podium.position.y = podiumH / 2;
    podium.castShadow = true;
    podium.receiveShadow = true;
    podium.userData.pick = mesh.userData.pick;
    group.add(podium);

    if (building.type === 'Retail' || building.type === 'Civic') {
      const label = SIGN_TEXT[building.id];
      if (label) {
        const sign = new THREE.Mesh(
          new THREE.PlaneGeometry(building.sx * 0.56, 1.2),
          new THREE.MeshBasicMaterial({ map: makeSignTexture(label), transparent: true, depthWrite: false })
        );
        sign.position.set(0, 5.5, building.sy / 2 + 0.5);
        group.add(sign);
      }
    }

    const trimMat = new THREE.MeshStandardMaterial({ color: new THREE.Color(color).multiplyScalar(0.72), roughness: 0.9 });
    const t = 0.7, ph = 0.95;
    [[0, building.sy / 2 + t / 2, building.sx + t * 2, t],
      [0, -building.sy / 2 - t / 2, building.sx + t * 2, t],
      [building.sx / 2 + t / 2, 0, t, building.sy + t * 2],
      [-building.sx / 2 - t / 2, 0, t, building.sy + t * 2]].forEach(([px, pz, w, d]) => {
      const parapet = new THREE.Mesh(unitBox, trimMat);
      parapet.scale.set(w, ph, d);
      parapet.position.set(px, building.h + ph / 2, pz);
      parapet.castShadow = true;
      group.add(parapet);
    });

    if (building.type !== 'Tower') {
      const unitMat = new THREE.MeshStandardMaterial({ color: '#b7bdc1', roughness: 0.82 });
      for (let k = 0; k < 2; k++) {
        const unit = new THREE.Mesh(unitBox, unitMat);
        unit.scale.set(building.sx * (0.2 + 0.06 * k), 2.1 + k * 0.7, building.sy * (0.16 + 0.05 * k));
        unit.position.set(building.sx * (k === 0 ? -0.2 : 0.22), building.h + 1.05 + k * 0.5, building.sy * (k === 0 ? 0.18 : -0.2));
        unit.castShadow = true;
        group.add(unit);
      }
    }

    // 塔楼冠部机房 + 航空障碍灯（挂在未缩放的 group 上，避免继承建筑缩放）
    if (building.type === 'Tower') {
      const crown = new THREE.Mesh(new THREE.BoxGeometry(building.sx * 0.42, 8, building.sy * 0.42),
        new THREE.MeshStandardMaterial({ color: '#cfd4d6', roughness: 0.7 }));
      crown.position.y = building.h + 4;
      crown.castShadow = true;
      group.add(crown);

      const beacon = new THREE.Mesh(new THREE.SphereGeometry(1.2, 8, 8),
        new THREE.MeshBasicMaterial({ color: 0xff4a3d }));
      beacon.position.y = building.h + 8.4;
      group.add(beacon);
      mesh.userData.beacon = beacon;
    }

    const contact = new THREE.Mesh(contactGeo, contactMat);
    contact.rotation.x = -Math.PI / 2;
    contact.position.y = 0.09;
    contact.scale.set(building.sx * 1.9, building.sy * 1.9, 1);
    group.add(contact);

    detailEntrances.push(building);
    detailStorefronts.push(building);
    if (building.type === 'Residential') detailSolar.push(building);

    buildingMeshes.push(mesh);
    buildings.push({
      data: building, mesh: mesh, podium: podium, wall: wall, index: index,
      delay: index * 0.07, windows: 0,
    });
  });

  // 建筑近地细节：入口雨棚、首层玻璃带、屋顶光伏
  function detailTransform(building, lx, ly, lz, sx, sy, sz) {
    const c = Math.cos(building.yaw * DEG), sn = Math.sin(building.yaw * DEG);
    const dummy = new THREE.Object3D();
    dummy.position.set(building.x + lx * c + lz * sn, building.baseEL + ly, -building.y - lx * sn + lz * c);
    dummy.rotation.set(0, building.yaw * DEG, 0);
    dummy.scale.set(sx, sy, sz);
    dummy.updateMatrix();
    return dummy.matrix;
  }
  function buildDetails(list, sx, sy, sz, ly, lzExtra, material, colorFn) {
    if (!list.length) return;
    const mesh = new THREE.InstancedMesh(unitBox, material, list.length);
    list.forEach((b, i) => {
      const w = colorFn ? colorFn(b, sx) : sx;
      mesh.setMatrixAt(i, detailTransform(b, 0, ly, b.sy / 2 + lzExtra, w, sy, sz));
    });
    mesh.castShadow = true;
    scene.add(mesh);
  }
  buildDetails(detailEntrances, 6.5, 4.0, 3.0, 2.0, 1.5,
    new THREE.MeshStandardMaterial({ color: '#2c343c', roughness: 0.35, metalness: 0.35 }),
    (b) => Math.min(b.sx * 0.3, 7.5));
  const storefrontMat = new THREE.MeshStandardMaterial({
    color: '#33414c', roughness: 0.18, metalness: 0.62,
    emissive: new THREE.Color('#ffd9a0'), emissiveIntensity: 0,
  });
  buildDetails(detailStorefronts, 0, 3.0, 0.5, 1.6, 0.3, storefrontMat, (b) => b.sx * 0.82);
  // 幕墙竖梃（塔楼与研发楼）
  const finMat = new THREE.MeshStandardMaterial({ color: '#c5cbd0', roughness: 0.4, metalness: 0.55 });
  const finList = [];
  CITY.buildings.forEach((b) => {
    if (!['Tower', 'Office', 'Civic', 'DataCenter', 'Exhibition'].includes(b.type)) return;
    const step = b.type === 'Tower' || b.type === 'Office' ? 6 : 9;
    for (let x = -b.sx / 2 + step; x < b.sx / 2; x += step) {
      finList.push([b, x, b.sy / 2 + 0.25]);
      finList.push([b, x, -b.sy / 2 - 0.25]);
    }
    for (let z = -b.sy / 2 + step; z < b.sy / 2; z += step) {
      finList.push([b, b.sx / 2 + 0.25, z]);
      finList.push([b, -b.sx / 2 - 0.25, z]);
    }
  });
  if (finList.length) {
    const fins = new THREE.InstancedMesh(unitBox, finMat, finList.length);
    finList.forEach(([b, lx, lz], i) => {
      fins.setMatrixAt(i, detailTransform(b, lx, b.h / 2, lz, 0.45, b.h, 0.45));
    });
    fins.castShadow = true;
    scene.add(fins);
  }

  // 住宅阳台
  const balconyMat = new THREE.MeshStandardMaterial({ color: '#d9d2c6', roughness: 0.9 });
  const balconyList = [];
  CITY.buildings.forEach((b) => {
    if (b.type !== 'Residential') return;
    const floors = Math.floor(b.h / 3.1);
    for (let f = 2; f < floors; f += 2) balconyList.push({ b, y: f * 3.1 });
  });
  if (balconyList.length) {
    const balconies = new THREE.InstancedMesh(unitBox, balconyMat, balconyList.length);
    balconyList.forEach((item, i) => {
      balconies.setMatrixAt(i, detailTransform(item.b, 0, item.y, item.b.sy / 2 + 1.0, item.b.sx * 0.72, 0.26, 2.0));
    });
    balconies.castShadow = true;
    scene.add(balconies);
  }

  if (detailSolar.length) {
    const panels = [];
    detailSolar.forEach((b) => { panels.push(b, b, b); });
    const mesh = new THREE.InstancedMesh(unitBox, new THREE.MeshStandardMaterial({ color: '#1f3550', roughness: 0.42, metalness: 0.5 }), panels.length);
    let k = 0;
    detailSolar.forEach((b) => {
      [-0.24, 0, 0.24].forEach((off) => {
        mesh.setMatrixAt(k++, detailTransform(b, b.sx * off, b.h + 0.75, b.sy * 0.05, b.sx * 0.2, 0.12, b.sy * 0.32));
      });
    });
    mesh.castShadow = true;
    scene.add(mesh);
  }

  // 窗框几何：只给近处可见的塔楼/研发/市政/展示楼，远处整体隐藏（LOD）
  const frameShape = new THREE.Shape();
  frameShape.moveTo(-0.5, -0.5);
  frameShape.lineTo(0.5, -0.5);
  frameShape.lineTo(0.5, 0.5);
  frameShape.lineTo(-0.5, 0.5);
  frameShape.closePath();
  const frameHole = new THREE.Path();
  frameHole.moveTo(-0.38, -0.38);
  frameHole.lineTo(0.38, -0.38);
  frameHole.lineTo(0.38, 0.38);
  frameHole.lineTo(-0.38, 0.38);
  frameHole.closePath();
  frameShape.holes.push(frameHole);
  const frameGeo = new THREE.ExtrudeGeometry(frameShape, { depth: 0.14, bevelEnabled: false });
  frameGeo.translate(0, 0, 0.02);
  const frameList = [];
  const FACE_DEFS = [
    [0, 0, 1, 0],
    [0, 0, -1, Math.PI],
    [1, 0, 0, Math.PI / 2],
    [-1, 0, 0, -Math.PI / 2],
  ];
  CITY.buildings.forEach((b) => {
    if (!['Tower', 'Office', 'Civic', 'Exhibition'].includes(b.type)) return;
    const cols = Math.max(2, Math.round(4 * clamp(b.sx / 14, 0.45, 2.6)));
    const rows = Math.max(2, Math.round(8 * clamp(b.h / 28, 0.45, 2.6)));
    const cw = b.sx / cols;
    const rh = b.h / rows;
    for (let j = 0; j < rows; j++) {
      const ly = (j + 0.5) * rh;
      for (let i = 0; i < cols; i++) {
        const along = -b.sx / 2 + (i + 0.5) * cw;
        FACE_DEFS.forEach((face) => {
          const nx = face[0], nz = face[2];
          const lx = nx === 0 ? along : nx * (b.sx / 2 + 0.04);
          const lz = nx === 0 ? nz * (b.sy / 2 + 0.04) : -b.sy / 2 + (i + 0.5) * (b.sy / cols);
          frameList.push({ b: b, lx: lx, ly: ly, lz: lz, extra: face[3], w: cw * 0.72, h: rh * 0.6 });
        });
      }
    }
  });
  const facadeFrameMat = new THREE.MeshStandardMaterial({ color: '#7f878e', roughness: 0.65, metalness: 0.18 });
  const facadeFrames = new THREE.InstancedMesh(frameGeo, facadeFrameMat, frameList.length);
  const frameDummy = new THREE.Object3D();
  frameList.forEach((f, i) => {
    const yaw = f.b.yaw * DEG;
    const c = Math.cos(yaw), sn = Math.sin(yaw);
    frameDummy.position.set(f.b.x + f.lx * c + f.lz * sn, f.b.baseEL + f.ly, -f.b.y - f.lx * sn + f.lz * c);
    frameDummy.rotation.set(0, yaw + f.extra, 0);
    frameDummy.scale.set(f.w, f.h, 1);
    frameDummy.updateMatrix();
    facadeFrames.setMatrixAt(i, frameDummy.matrix);
  });
  facadeFrames.castShadow = true;
  scene.add(facadeFrames);

  // ---------------------------------------------------------------- 填充体块
  // 只补城市肌理：不可交互、不可拾取，避开命名建筑与道路。
  function makeFillerMaterial(repeatX, repeatY) {
    const win = sparseWindowTexture.clone();
    win.needsUpdate = true;
    win.wrapS = win.wrapT = THREE.RepeatWrapping;
    win.repeat.set(repeatX, repeatY);
    win.colorSpace = THREE.SRGBColorSpace;
    const face = facadeTexture.clone();
    face.needsUpdate = true;
    face.wrapS = face.wrapT = THREE.RepeatWrapping;
    face.repeat.set(repeatX, repeatY);
    return new THREE.MeshStandardMaterial({
      color: '#c9ced1', map: face, bumpMap: face, bumpScale: 0.18, roughness: 0.9, metalness: 0.02,
      emissive: new THREE.Color('#ffdca8'), emissiveMap: win, emissiveIntensity: 0,
    });
  }
  const fillerMatLow = makeFillerMaterial(2, 1);
  const fillerMatTall = makeFillerMaterial(2, 2);
  const FILLER_RULES = {
    A: { step: 128, hMin: 16, hMax: 52, sMin: 26, sMax: 44, skip: 0.18 },
    B: { step: 124, hMin: 24, hMax: 64, sMin: 24, sMax: 42, skip: 0.14 },
    D: { step: 116, hMin: 8, hMax: 18, sMin: 30, sMax: 52, skip: 0.30 },
    F: { step: 132, hMin: 9, hMax: 16, sMin: 26, sMax: 40, skip: 0.35 },
  };
  const fillerList = [];
  CITY.zones.forEach((zone) => {
    const rule = FILLER_RULES[zone.id];
    if (!rule) return;
    for (let x = zone.minX + 80; x <= zone.maxX - 80; x += rule.step) {
      for (let y = zone.minY + 80; y <= zone.maxY - 80; y += rule.step) {
        if (Math.random() < rule.skip) continue;
        const cx = x + (Math.random() - 0.5) * rule.step * 0.35;
        const cy = y + (Math.random() - 0.5) * rule.step * 0.35;
        if (CITY.buildings.some((b) => Math.hypot(b.x - cx, b.y - cy) < Math.max(b.sx, b.sy) / 2 + 30)) continue;
        if ((CITY.markers || []).some((m) => Math.hypot(m.x - cx, m.y - cy) < 36)) continue;
        let blocked = false;
        for (const road of CITY.roads) {
          for (let i = 0; i < road.points.length - 1 && !blocked; i++) {
            const a = road.points[i], b = road.points[i + 1];
            if (distToSegment(cx, cy, a.x, a.y, b.x, b.y).dist < road.width / 2 + 18) blocked = true;
          }
          if (blocked) break;
        }
        if (blocked) continue;
        const sx = rule.sMin + Math.random() * (rule.sMax - rule.sMin);
        const sy = rule.sMin + Math.random() * (rule.sMax - rule.sMin);
        const h = rule.hMin + Math.random() * (rule.hMax - rule.hMin);
        fillerList.push({ x: cx, y: cy, sx: sx, sy: sy, h: h, rot: (Math.random() - 0.5) * 0.16, el: zone.el, zoneId: zone.id });
      }
    }
  });
  const FILLER_HSL = {
    A: [0.56, 0.06, 0.80],
    B: [0.085, 0.15, 0.76],
    D: [0.73, 0.05, 0.82],
    F: [0.58, 0.03, 0.72],
  };
  const fillerDummy = new THREE.Object3D();
  const fillerColor = new THREE.Color();
  const lowList = fillerList.filter((f) => f.h < 26);
  const tallList = fillerList.filter((f) => f.h >= 26);
  const plantFillers = (list, material) => {
    const mesh = new THREE.InstancedMesh(unitBox, material, list.length);
    list.forEach((f, i) => {
      fillerDummy.position.set(f.x, f.el + f.h / 2, -f.y);
      fillerDummy.rotation.set(0, f.rot, 0);
      fillerDummy.scale.set(f.sx, f.h, f.sy);
      fillerDummy.updateMatrix();
      mesh.setMatrixAt(i, fillerDummy.matrix);
      const base = FILLER_HSL[f.zoneId] || FILLER_HSL.A;
      fillerColor.setHSL(
        base[0] + (Math.random() - 0.5) * 0.03,
        clamp(base[1] + (Math.random() - 0.5) * 0.04, 0.02, 0.24),
        clamp(base[2] + (Math.random() - 0.5) * 0.12, 0.58, 0.9)
      );
      mesh.setColorAt(i, fillerColor);
    });
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    scene.add(mesh);
    return mesh;
  };
  plantFillers(lowList, fillerMatLow);
  plantFillers(tallList, fillerMatTall);

  // 裙房基座
  const podiumList = fillerList.filter((f) => f.h >= 18);
  const fillerPodium = new THREE.InstancedMesh(
    unitBox,
    new THREE.MeshStandardMaterial({ color: '#b6bbbf', roughness: 0.9, metalness: 0.03 }),
    podiumList.length
  );
  podiumList.forEach((f, i) => {
    fillerDummy.position.set(f.x, f.el + 2.0, -f.y);
    fillerDummy.rotation.set(0, f.rot, 0);
    fillerDummy.scale.set(f.sx * 1.14, 4.0, f.sy * 1.14);
    fillerDummy.updateMatrix();
    fillerPodium.setMatrixAt(i, fillerDummy.matrix);
  });
  fillerPodium.castShadow = true;
  fillerPodium.receiveShadow = true;
  scene.add(fillerPodium);

  // 屋顶设备
  const roofList = [];
  tallList.forEach((f) => {
    for (let k = 0; k < 2; k++) {
      roofList.push({
        f: f,
        ox: (Math.random() - 0.5) * f.sx * 0.45,
        oz: (Math.random() - 0.5) * f.sy * 0.45,
        w: 2 + Math.random() * 3,
        d: 2 + Math.random() * 3,
        hh: 1 + Math.random() * 2.2,
      });
    }
  });
  const roofUnits = new THREE.InstancedMesh(
    unitBox,
    new THREE.MeshStandardMaterial({ color: '#a9aeb2', roughness: 0.92 }),
    roofList.length
  );
  roofList.forEach((r, i) => {
    const c = Math.cos(r.f.rot), s2 = Math.sin(r.f.rot);
    fillerDummy.position.set(r.f.x + r.ox * c - r.oz * s2, r.f.el + r.f.h + r.hh / 2, -r.f.y + r.ox * s2 + r.oz * c);
    fillerDummy.rotation.set(0, r.f.rot, 0);
    fillerDummy.scale.set(r.w, r.hh, r.d);
    fillerDummy.updateMatrix();
    roofUnits.setMatrixAt(i, fillerDummy.matrix);
  });
  roofUnits.castShadow = true;
  scene.add(roofUnits);

  // 高层填充楼的四角柱
  const finMatFiller = new THREE.MeshStandardMaterial({ color: '#b2b7bb', roughness: 0.6, metalness: 0.25 });
  const fillerFins = new THREE.InstancedMesh(unitBox, finMatFiller, tallList.length * 4);
  let finIndex = 0;
  tallList.forEach((f) => {
    [[-1, -1], [1, -1], [-1, 1], [1, 1]].forEach((pair) => {
      const lx = pair[0] * f.sx / 2, lz = pair[1] * f.sy / 2;
      const c = Math.cos(f.rot), s2 = Math.sin(f.rot);
      fillerDummy.position.set(f.x + lx * c - lz * s2, f.el + f.h / 2, -f.y + lx * s2 + lz * c);
      fillerDummy.rotation.set(0, f.rot, 0);
      fillerDummy.scale.set(0.5, f.h, 0.5);
      fillerDummy.updateMatrix();
      fillerFins.setMatrixAt(finIndex++, fillerDummy.matrix);
    });
  });
  fillerFins.castShadow = true;
  scene.add(fillerFins);

  const capMesh = new THREE.InstancedMesh(unitBox, new THREE.MeshStandardMaterial({ color: '#b9bec2', roughness: 0.92 }), fillerList.length);
  const capColor = new THREE.Color();
  fillerList.forEach((f, i) => {
    fillerDummy.position.set(f.x, f.el + f.h + 0.45, -f.y);
    fillerDummy.rotation.set(0, f.rot, 0);
    fillerDummy.scale.set(f.sx * 1.03, 0.9, f.sy * 1.03);
    fillerDummy.updateMatrix();
    capMesh.setMatrixAt(i, fillerDummy.matrix);
    const base = FILLER_HSL[f.zoneId] || FILLER_HSL.A;
    capColor.setHSL(base[0], clamp(base[1] + 0.02, 0.02, 0.26), clamp(base[2] - 0.22, 0.4, 0.7));
    capMesh.setColorAt(i, capColor);
  });
  capMesh.castShadow = true;
  scene.add(capMesh);


  // ---------------------------------------------------------------- 连接道路与园路
  function edgeToward(b, tx, ty) {
    const dx = tx - b.x, dy = ty - b.y;
    const L = Math.hypot(dx, dy) || 1;
    const ux = dx / L, uy = dy / L;
    const ex = (b.sx / 2 + 2) / Math.max(0.2, Math.abs(ux));
    const ey = (b.sy / 2 + 2) / Math.max(0.2, Math.abs(uy));
    const t = Math.min(ex, ey);
    return { x: b.x + ux * t, y: b.y + uy * t };
  }

  function nearestRoadPoint(x, y) {
    let best = null;
    CITY.roads.forEach((road) => {
      if (road.id === 'B1') return;
      const pts = road.points;
      for (let i = 0; i < pts.length - 1; i++) {
        const a = pts[i], b = pts[i + 1];
        const vx = b.x - a.x, vy = b.y - a.y;
        const len2 = vx * vx + vy * vy || 1;
        let t = ((x - a.x) * vx + (y - a.y) * vy) / len2;
        t = Math.max(0, Math.min(1, t));
        const px = a.x + vx * t, py = a.y + vy * t;
        const d = Math.hypot(px - x, py - y);
        if (!best || d < best.d) best = { x: px, y: py, d: d, width: road.width || 24 };
      }
    });
    return best;
  }

  function curvePts(ctrl, n) {
    const curve = new THREE.CatmullRomCurve3(
      ctrl.map((p) => new THREE.Vector3(p.x, 0, -p.y)), false, 'centripetal', 0.5,
    );
    return curve.getPoints(n).map((v) => ({ x: v.x, y: -v.z }));
  }

  function pushOutside(p) {
    const blocks = CITY.buildings.concat(fillerList);
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i];
      const hx = (b.sx || 12) / 2 + 3.5;
      const hy = (b.sy || 12) / 2 + 3.5;
      const dx = p.x - b.x, dy = p.y - b.y;
      if (Math.abs(dx) < hx && Math.abs(dy) < hy) {
        const px = hx - Math.abs(dx), py = hy - Math.abs(dy);
        if (px < py) p.x = b.x + (dx >= 0 ? hx : -hx);
        else p.y = b.y + (dy >= 0 ? hy : -hy);
      }
    }
    return p;
  }

  function jitteredCurve(a, b, width) {
    const dx = b.x - a.x, dy = b.y - a.y;
    const L = Math.hypot(dx, dy) || 1;
    const nx = -dy / L, ny = dx / L;
    const amp = Math.min(26, L * 0.16);
    const sign = (a.x + a.y) % 2 > 1 ? 1 : -1;
    const m1 = { x: a.x + dx * 0.34 + nx * amp * sign, y: a.y + dy * 0.34 + ny * amp * sign };
    const m2 = { x: a.x + dx * 0.68 - nx * amp * sign, y: a.y + dy * 0.68 - ny * amp * sign };
    const raw = curvePts([a, m1, m2, b], 30);
    raw.forEach((p, i) => {
      if (i === 0 || i === raw.length - 1) return;
      pushOutside(p);
    });
    return raw;
  }

  const pathSpecs = [];
  const zonePaths = [
    { zone: 'A', width: 5.2, color: '#565c61', curb: true },
    { zone: 'B', width: 4.4, color: '#5c6166', curb: true },
    { zone: 'D', width: 6.6, color: '#7d8079', curb: true },
    { zone: 'F', width: 6.8, color: '#565b5f', curb: true },
  ];
  zonePaths.forEach((def) => {
    const list = CITY.buildings.filter((b) => b.zone === def.zone).sort((a, b) => a.x - b.x);
    if (!list.length) return;
    for (let i = 0; i < list.length - 1; i++) {
      const a = list[i], b = list[i + 1];
      const pa = edgeToward(a, b.x, b.y);
      const pb = edgeToward(b, a.x, a.y);
      pathSpecs.push({ pts: jitteredCurve(pa, pb, def.width), width: def.width, color: def.color, curb: true });
    }
    [list[0], list[list.length - 1]].forEach((b) => {
      const road = nearestRoadPoint(b.x, b.y);
      if (!road || road.d > 420) return;
      const from = edgeToward(b, road.x, road.y);
      const to = { x: road.x + ((b.x - road.x) / (road.d || 1)) * (road.width * 0.5 + 2), y: road.y + ((b.y - road.y) / (road.d || 1)) * (road.width * 0.5 + 2) };
      pathSpecs.push({ pts: jitteredCurve(from, to, Math.min(def.width, 4.6)), width: Math.min(def.width, 4.6), color: def.color, curb: true });
    });
  });

  // 公园蜿蜒步道（C 绿心）
  const parkA = { x: 860, y: -260 };
  const parkB = { x: -260, y: -930 };
  const board = { x: 420, y: -620 };
  pathSpecs.push({ pts: jitteredCurve(parkA, board, 3.2), width: 3.2, color: '#a89b85', curb: false });
  pathSpecs.push({ pts: jitteredCurve(board, parkB, 3.2), width: 3.2, color: '#a89b85', curb: false });
  pathSpecs.push({ pts: jitteredCurve({ x: -240, y: -300 }, { x: 700, y: -980 }, 2.8), width: 2.8, color: '#9d917c', curb: false });

  function buildPathGeometry(specs, yOffset, widthDelta, overrideColor) {
    const pos = [];
    const col = [];
    const idx = [];
    let base = 0;
    specs.forEach((spec) => {
      const pts = spec.pts;
      const color = new THREE.Color(overrideColor || spec.color);
      const hw = Math.max(0.6, spec.width + widthDelta) / 2;
      for (let i = 0; i < pts.length; i++) {
        const p = pts[i];
        const prev = pts[Math.max(0, i - 1)], next = pts[Math.min(pts.length - 1, i + 1)];
        let tx = next.x - prev.x, ty = next.y - prev.y;
        const L = Math.hypot(tx, ty) || 1;
        tx /= L; ty /= L;
        const nx = -ty, ny = tx;
        const lx = p.x - nx * hw, ly = p.y - ny * hw;
        const rx = p.x + nx * hw, ry = p.y + ny * hw;
        pos.push(lx, heightAt(lx, ly) + yOffset, -ly);
        pos.push(rx, heightAt(rx, ry) + yOffset, -ry);
        const shade = 0.9 + Math.random() * 0.14;
        col.push(color.r * shade, color.g * shade, color.b * shade);
        col.push(color.r * shade, color.g * shade, color.b * shade);
      }
      for (let i = 0; i < pts.length - 1; i++) {
        const a = base + i * 2;
        idx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
      }
      base += pts.length * 2;
    });
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geo.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
    geo.setIndex(idx);
    geo.computeVertexNormals();
    return geo;
  }

  const pathMat = new THREE.MeshStandardMaterial({
    vertexColors: true, roughness: 0.95, metalness: 0, side: THREE.DoubleSide,
    polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
  });
  const curbMat = new THREE.MeshStandardMaterial({
    vertexColors: true, roughness: 0.98, metalness: 0, side: THREE.DoubleSide,
    polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1,
  });

  const curbSpecs = pathSpecs.filter((spec) => spec.curb);
  const curbMesh = new THREE.Mesh(buildPathGeometry(curbSpecs, 0.06, 1.8, '#a6a79f'), curbMat);
  curbMesh.receiveShadow = true;
  scene.add(curbMesh);

  const pathMesh = new THREE.Mesh(buildPathGeometry(pathSpecs, 0.12, 0), pathMat);
  pathMesh.receiveShadow = true;
  scene.add(pathMesh);

  // 主干道人行道与路缘石
  (function buildSidewalks() {
    const walks = [];
    const curbs = [];
    const crossX = [-1200, -250];
    CITY.roads.forEach((road) => {
      if (road.id === 'B1') return;
      const pts = road.points;
      for (let i = 0; i < pts.length - 1; i++) {
        const a = pts[i], b = pts[i + 1];
        const dx = b.x - a.x, dy = b.y - a.y;
        const len = Math.hypot(dx, dy);
        const ux = dx / len, uy = dy / len;
        const nx = -uy, ny = ux;
        const step = 10;
        for (let d = 0; d < len - 1; d += step) {
          const cx = a.x + dx * (d / len), cy = a.y + dy * (d / len);
          if ((road.id === 'R1' || road.id === 'R2') && crossX.some((x) => Math.abs(cx - x) < 18)) continue;
          if ((road.id === 'R3' || road.id === 'R4') && Math.abs(cy + 10) < 18) continue;
          const segLen = Math.min(step, len - d) + 0.35;
          const ang = Math.atan2(dy, dx);
          [-1, 1].forEach((side) => {
            const offCurb = road.width / 2 + 0.3;
            const offWalk = road.width / 2 + 1.7;
            const cxp = cx + nx * offCurb * side, cyp = cy + ny * offCurb * side;
            const wxp = cx + nx * offWalk * side, wyp = cy + ny * offWalk * side;
            curbs.push({ x: cxp, y: heightAt(cxp, cyp) + 0.16, z: -cyp, rot: ang, len: segLen });
            walks.push({ x: wxp, y: heightAt(wxp, wyp) + 0.10, z: -wyp, rot: ang, len: segLen });
          });
        }
      }
    });
    const unit = new THREE.BoxGeometry(1, 1, 1);
    const pavingTex = canvasTexture(128, 128, (g, w, h) => {
      g.fillStyle = '#b2b4ac';
      g.fillRect(0, 0, w, h);
      for (let i = 0; i < 900; i++) {
        const v = 150 + Math.floor(Math.random() * 40);
        g.fillStyle = 'rgba(' + v + ',' + v + ',' + (v - 4) + ',0.35)';
        g.fillRect(Math.random() * w, Math.random() * h, 2, 2);
      }
      g.strokeStyle = 'rgba(90,92,88,0.55)';
      g.lineWidth = 2;
      for (let i = 0; i <= 4; i++) {
        g.beginPath(); g.moveTo(i * w / 4, 0); g.lineTo(i * w / 4, h); g.stroke();
        g.beginPath(); g.moveTo(0, i * h / 4); g.lineTo(w, i * h / 4); g.stroke();
      }
    });
    pavingTex.wrapS = THREE.RepeatWrapping;
    pavingTex.wrapT = THREE.RepeatWrapping;
    pavingTex.repeat.set(3, 2);
    const walkMat = new THREE.MeshStandardMaterial({ color: '#c2c4bb', map: pavingTex, bumpMap: pavingTex, bumpScale: 0.08, roughness: 0.96, metalness: 0 });
    const curbMat = new THREE.MeshStandardMaterial({ color: '#8f938c', roughness: 0.95, metalness: 0 });
    const walkMesh = new THREE.InstancedMesh(unit, walkMat, walks.length);
    const curbMesh = new THREE.InstancedMesh(unit, curbMat, curbs.length);
    const dummy = new THREE.Object3D();
    walks.forEach((w, i) => {
      dummy.position.set(w.x, w.y, w.z);
      dummy.rotation.set(0, w.rot, 0);
      dummy.scale.set(w.len, 0.2, 2.4);
      dummy.updateMatrix();
      walkMesh.setMatrixAt(i, dummy.matrix);
    });
    curbs.forEach((c, i) => {
      dummy.position.set(c.x, c.y, c.z);
      dummy.rotation.set(0, c.rot, 0);
      dummy.scale.set(c.len, 0.32, 0.42);
      dummy.updateMatrix();
      curbMesh.setMatrixAt(i, dummy.matrix);
    });
    walkMesh.receiveShadow = true;
    curbMesh.castShadow = true;
    scene.add(curbMesh);
    scene.add(walkMesh);
  })();

  // ---------------------------------------------------------------- 路灯
  const poleMaterial = new THREE.MeshStandardMaterial({ color: '#4a5158', roughness: 0.6, metalness: 0.4 });
  const lampHeadMaterialBase = new THREE.MeshStandardMaterial({
    color: '#ffe9c4', emissive: new THREE.Color('#ffd9a0'), emissiveIntensity: 0, roughness: 0.4,
  });
  const lampGlowMaterial = new THREE.SpriteMaterial({
    map: glowTexture, color: 0xffd8a0, transparent: true, opacity: 0,
    blending: THREE.AdditiveBlending, depthWrite: false,
  });
  const poolMaterial = new THREE.MeshBasicMaterial({
    map: poolTexture, transparent: true, opacity: 0, blending: THREE.AdditiveBlending,
    depthWrite: false, side: THREE.DoubleSide,
  });

  const lamps = [];
  function addLamp(x, y, height, interactiveNode) {
    const group = new THREE.Group();
    const base = heightAt(x, y);
    group.position.set(x, base, -y);

    const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.26, 0.4, 9, 7), poleMaterial);
    pole.position.y = 4.5;
    pole.castShadow = true;
    group.add(pole);

    const headMat = lampHeadMaterialBase.clone();
    const head = new THREE.Mesh(new THREE.BoxGeometry(1.9, 0.5, 0.85), headMat);
    head.position.set(0.7, 9.1, 0);
    head.castShadow = true;
    group.add(head);

    const glow = new THREE.Sprite(lampGlowMaterial.clone());
    glow.position.set(0.7, 9.0, 0);
    glow.scale.set(34, 34, 1);
    group.add(glow);

    const pool = new THREE.Mesh(new THREE.CircleGeometry(11, 24), poolMaterial.clone());
    pool.rotation.x = -Math.PI / 2;
    pool.position.y = 0.12;
    group.add(pool);

    if (interactiveNode) {
      head.userData.pick = { type: 'node', id: interactiveNode };
      pole.userData.pick = { type: 'node', id: interactiveNode };
      group.userData.node = interactiveNode;
    }
    scene.add(group);
    lamps.push({ group: group, head: head, glow: glow, pool: pool, base: base, on: true, brightness: 0.8, y: y, x: x });
  }

  // 近景点光池：只照亮相机最近的几盏路灯，避免全城实时光源
  const lampLights = [];
  for (let i = 0; i < 3; i++) {
    const light = new THREE.PointLight(0xffcf9a, 0, 260, 2);
    scene.add(light);
    lampLights.push(light);
  }

  for (let x = -2000; x <= 2000; x += 360) addLamp(x, -30, 3.2);
  addLamp(-1150, 480, 4.0, 'OBJ-02');
  addLamp(-700, -600, 2.8);
  addLamp(300, -350, 2.2);
  addLamp(1500, -600, 3.5);

  // ---------------------------------------------------------------- 树
  const treeSway = { value: 0 };
  function buildTrees() {
    let seed = 7;
    const rnd = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 4294967296;
    };
    function mergeColored(parts) {
      const pos = [], nor = [], col = [];
      const color = new THREE.Color();
      parts.forEach((part) => {
        const g = part.geo.toNonIndexed();
        g.applyMatrix4(part.matrix);
        const p = g.getAttribute('position');
        const n = g.getAttribute('normal');
        color.set(part.color);
        for (let i = 0; i < p.count; i++) {
          pos.push(p.getX(i), p.getY(i), p.getZ(i));
          nor.push(n.getX(i), n.getY(i), n.getZ(i));
          col.push(color.r, color.g, color.b);
        }
        g.dispose();
        part.geo.dispose();
      });
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
      geo.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
      geo.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
      return geo;
    }
    const T = (x, y, z) => new THREE.Matrix4().makeTranslation(x, y, z);
    const coniferGeo = mergeColored([
      { geo: new THREE.CylinderGeometry(0.24, 0.38, 2.4, 6), matrix: T(0, 1.2, 0), color: '#4b3d31' },
      { geo: new THREE.ConeGeometry(2.9, 3.6, 8), matrix: T(0, 2.7, 0), color: '#4f6b45' },
      { geo: new THREE.ConeGeometry(2.15, 3.1, 8), matrix: T(0, 4.4, 0), color: '#46613e' },
      { geo: new THREE.ConeGeometry(1.35, 2.5, 8), matrix: T(0, 6.0, 0), color: '#547350' },
    ]);
    const broadleafGeo = mergeColored([
      { geo: new THREE.CylinderGeometry(0.3, 0.48, 2.9, 6), matrix: T(0, 1.45, 0), color: '#5a4634' },
      { geo: new THREE.IcosahedronGeometry(2.5, 0), matrix: T(0, 4.3, 0), color: '#5f7a4a' },
      { geo: new THREE.IcosahedronGeometry(1.7, 0), matrix: T(1.1, 3.5, 0.5), color: '#557045' },
      { geo: new THREE.IcosahedronGeometry(1.5, 0), matrix: T(-1.0, 3.8, -0.5), color: '#647f4e' },
    ]);

    const spots = [];
    const addSpot = (zone, count, species) => {
      for (let i = 0; i < count; i++) {
        const x = lerp(zone.minX + 40, zone.maxX - 40, rnd());
        const y = lerp(zone.minY + 40, zone.maxY - 40, rnd());
        if (roadInfoAt(x, y)) continue;
        if (CITY.buildings.some((b) => Math.abs(b.x - x) < b.sx / 2 + 8 && Math.abs(b.y - y) < b.sy / 2 + 8)) continue;
        if (zone.type === 'Mountain' && vnoise(x * 0.0055 + 2.3, y * 0.0055 + 9.1) < 0.42) continue;
        spots.push({ x: x, y: y, s: 0.72 + rnd() * 0.6, rot: rnd() * 6.28, species: species });
      }
    };
    CITY.zones.forEach((zone) => {
      if (zone.type === 'Mountain') addSpot(zone, 950, 'conifer');
      else if (zone.id === 'C') {
        addSpot(zone, 80, 'conifer');
        addSpot(zone, 170, 'broad');
      } else if (zone.id === 'A' || zone.id === 'D') addSpot(zone, 40, 'conifer');
    });
    for (let i = 0; i < 220; i++) {
      const x = lerp(-2100, 2100, rnd());
      const y = rnd() < 0.5 ? lerp(-52, -20, rnd()) : lerp(-244, -212, rnd());
      if (roadInfoAt(x, y)) continue;
      spots.push({ x: x, y: y, s: 0.7 + rnd() * 0.5, rot: rnd() * 6.28, species: 'broad' });
    }

    const canopyShadowGeo = new THREE.PlaneGeometry(1, 1);
    canopyShadowGeo.rotateX(-Math.PI / 2);
    const plant = (geo, list) => {
      const mat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 1 });
      mat.onBeforeCompile = (shader) => {
        shader.uniforms.uTreeTime = treeSway;
        shader.vertexShader = 'uniform float uTreeTime;\n' + shader.vertexShader;
        shader.vertexShader = shader.vertexShader.replace(
          '#include <begin_vertex>',
          '#include <begin_vertex>\n' +
            'float swayPhase = uTreeTime * 1.4 + instanceMatrix[3][0] * 0.045 + instanceMatrix[3][2] * 0.06;\n' +
            'float swayAmt = max(position.y, 0.0) * 0.022;\n' +
            'transformed.x += sin(swayPhase) * swayAmt;\n' +
            'transformed.z += cos(swayPhase * 0.8) * swayAmt;'
        );
      };
      const mesh = new THREE.InstancedMesh(geo, mat, list.length);
      const shadowMesh = new THREE.InstancedMesh(
        canopyShadowGeo,
        new THREE.MeshBasicMaterial({ map: contactTex, transparent: true, depthWrite: false, opacity: 0.5 }),
        list.length
      );
      const dummy = new THREE.Object3D();
      const tint = new THREE.Color();
      list.forEach((spot, i) => {
        const h = heightAt(spot.x, spot.y);
        dummy.position.set(spot.x, h, -spot.y);
        dummy.rotation.set(0, spot.rot, 0);
        dummy.scale.setScalar(spot.s);
        dummy.updateMatrix();
        mesh.setMatrixAt(i, dummy.matrix);
        const shadowSize = (spot.species === 'conifer' ? 6.4 : 5.2) * spot.s;
        const sx = dummy.matrix.elements[0], sz = dummy.matrix.elements[10];
        dummy.scale.set(shadowSize, 1, shadowSize);
        dummy.position.y = h + 0.04;
        dummy.rotation.set(0, 0, 0);
        dummy.updateMatrix();
        shadowMesh.setMatrixAt(i, dummy.matrix);
        dummy.scale.set(sx, dummy.matrix.elements[5], sz);
        tint.setRGB(0.82 + rnd() * 0.3, 0.86 + rnd() * 0.24, 0.8 + rnd() * 0.3);
        mesh.setColorAt(i, tint);
      });
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      scene.add(mesh);
      shadowMesh.instanceMatrix.needsUpdate = true;
      scene.add(shadowMesh);
    };
    plant(coniferGeo, spots.filter((spot) => spot.species === 'conifer'));
    plant(broadleafGeo, spots.filter((spot) => spot.species === 'broad'));
  }
  buildTrees();

  // 草丛：交叉面片 + 透明贴图，沿公园与河岸铺一层低矮植被
  function buildGrass() {
    const canvas = document.createElement('canvas');
    canvas.width = 128;
    canvas.height = 128;
    const g = canvas.getContext('2d');
    g.clearRect(0, 0, 128, 128);
    for (let i = 0; i < 20; i++) {
      const bx = 12 + Math.random() * 104;
      const h = 40 + Math.random() * 78;
      const lean = (Math.random() - 0.5) * 36;
      const grad = g.createLinearGradient(bx, 128, bx + lean, 128 - h);
      grad.addColorStop(0, 'rgba(74,96,58,0.95)');
      grad.addColorStop(1, 'rgba(126,150,92,0.92)');
      g.fillStyle = grad;
      g.beginPath();
      g.moveTo(bx - 3.2, 128);
      g.quadraticCurveTo(bx - 2.2 + lean * 0.3, 128 - h * 0.55, bx + lean, 128 - h);
      g.quadraticCurveTo(bx + 2.2 + lean * 0.3, 128 - h * 0.55, bx + 3.2, 128);
      g.closePath();
      g.fill();
    }
    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;

    const quad = new THREE.PlaneGeometry(1.7, 1.15);
    quad.translate(0, 0.55, 0);
    const quadB = quad.clone();
    quadB.rotateY(Math.PI / 2);
    const mergeTwo = (a, b) => {
      const pos = [], nor = [], uv = [];
      [a, b].forEach((geo) => {
        const g2 = geo.toNonIndexed();
        const p = g2.getAttribute('position');
        const n = g2.getAttribute('normal');
        const u = g2.getAttribute('uv');
        for (let i = 0; i < p.count; i++) {
          pos.push(p.getX(i), p.getY(i), p.getZ(i));
          nor.push(n.getX(i), n.getY(i), n.getZ(i));
          uv.push(u.getX(i), u.getY(i));
        }
      });
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
      geo.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
      geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
      return geo;
    };
    const tuftGeo = mergeTwo(quad, quadB);
    const mat = new THREE.MeshStandardMaterial({
      map: tex, alphaTest: 0.45, side: THREE.DoubleSide, roughness: 1, metalness: 0,
    });
    mat.onBeforeCompile = (shader) => {
      shader.uniforms.uTreeTime = treeSway;
      shader.vertexShader = 'uniform float uTreeTime;\n' + shader.vertexShader;
      shader.vertexShader = shader.vertexShader.replace(
        '#include <begin_vertex>',
        '#include <begin_vertex>\n' +
          'transformed.x += sin(uTreeTime * 2.1 + instanceMatrix[3][0] * 0.3) * position.y * 0.04;'
      );
    };
    const zoneC = CITY.zones.find((z) => z.id === 'C');
    const spots = [];
    for (let i = 0; i < 2600; i++) {
      const inPark = i < 1300;
      let x, y;
      if (inPark) {
        x = lerp(zoneC.minX + 30, zoneC.maxX - 30, Math.random());
        y = lerp(zoneC.minY + 30, zoneC.maxY - 30, Math.random());
      } else {
        x = lerp(-2000, 2000, Math.random());
        y = Math.random() < 0.6 ? lerp(-56, -20, Math.random()) : lerp(-248, -212, Math.random());
      }
      if (roadInfoAt(x, y)) continue;
      if (CITY.buildings.some((b) => Math.abs(b.x - x) < b.sx / 2 + 3 && Math.abs(b.y - y) < b.sy / 2 + 3)) continue;
      spots.push({ x: x, y: y, s: 1.0 + Math.random() * 1.1, rot: Math.random() * 6.28 });
    }
    const mesh = new THREE.InstancedMesh(tuftGeo, mat, spots.length);
    const dummy = new THREE.Object3D();
    const tint = new THREE.Color();
    spots.forEach((spot, i) => {
      const h = heightAt(spot.x, spot.y);
      dummy.position.set(spot.x, h, -spot.y);
      dummy.rotation.set(0, spot.rot, 0);
      dummy.scale.setScalar(spot.s);
      dummy.updateMatrix();
      mesh.setMatrixAt(i, dummy.matrix);
      tint.setRGB(0.8 + Math.random() * 0.28, 0.88 + Math.random() * 0.2, 0.72 + Math.random() * 0.22);
      mesh.setColorAt(i, tint);
    });
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    scene.add(mesh);
  }
  buildGrass();

  // 山坡散石，补足地形的近景细节
  function buildRocks() {
    let seed = 21;
    const rnd = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 4294967296;
    };
    const list = [];
    for (let i = 0; i < 150; i++) {
      const x = lerp(-2100, 2100, rnd());
      const y = rnd() < 0.5 ? lerp(1170, 1580, rnd()) : lerp(-1600, -1170, rnd());
      list.push({ x: x, y: y, s: 1.3 + rnd() * 3.2, rot: rnd() * 6.28 });
    }
    const mesh = new THREE.InstancedMesh(
      new THREE.DodecahedronGeometry(1, 0),
      new THREE.MeshStandardMaterial({ color: '#7d776b', roughness: 1 }),
      list.length
    );
    const dummy = new THREE.Object3D();
    list.forEach((r, i) => {
      dummy.position.set(r.x, heightAt(r.x, r.y) - r.s * 0.2, -r.y);
      dummy.rotation.set(r.rot * 0.2, r.rot, r.rot * 0.13);
      dummy.scale.set(r.s, r.s * 0.68, r.s);
      dummy.updateMatrix();
      mesh.setMatrixAt(i, dummy.matrix);
    });
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    scene.add(mesh);
  }
  buildRocks();

  // 山间步道与灌木
  function buildTrails() {
    const mat = new THREE.MeshStandardMaterial({ color: '#b3a483', roughness: 1, polygonOffset: true, polygonOffsetFactor: -1 });
    const trails = [
      [[-950, 1170], [-560, 1240], [-120, 1205], [340, 1290], [820, 1235]],
      [[-720, -1180], [-320, -1250], [180, -1190], [690, -1245]],
    ];
    trails.forEach((pts) => {
      const positions = [], indices = [];
      const half = 2.4;
      pts.forEach((p, i) => {
        const prev = pts[Math.max(0, i - 1)], next = pts[Math.min(pts.length - 1, i + 1)];
        const dx = next[0] - prev[0], dy = next[1] - prev[1];
        const len = Math.hypot(dx, dy) || 1;
        const nx = -dy / len * half, ny = dx / len * half;
        const h = heightAt(p[0], p[1]) + 0.12;
        positions.push(p[0] + nx, h, -(p[1] + ny), p[0] - nx, h, -(p[1] - ny));
        if (i < pts.length - 1) {
          const a = i * 2;
          indices.push(a, a + 2, a + 1, a + 1, a + 2, a + 3);
        }
      });
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
      geo.setIndex(indices);
      geo.computeVertexNormals();
      const mesh = new THREE.Mesh(geo, mat);
      mesh.receiveShadow = true;
      scene.add(mesh);
    });
  }
  buildTrails();

  function buildShrubs() {
    let seed = 33;
    const rnd = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 4294967296;
    };
    const list = [];
    const park = CITY.zones.find((z) => z.id === 'C');
    for (let i = 0; i < 420; i++) {
      let x, y;
      if (i % 3 === 0) {
        x = lerp(park.minX + 30, park.maxX - 30, rnd());
        y = lerp(park.minY + 30, park.maxY - 30, rnd());
      } else {
        x = lerp(-2100, 2100, rnd());
        y = rnd() < 0.5 ? lerp(-60, -18, rnd()) : lerp(-250, -205, rnd());
      }
      if (roadInfoAt(x, y)) continue;
      list.push({ x: x, y: y, s: 0.8 + rnd() * 1.3, rot: rnd() * 6.28 });
    }
    const mesh = new THREE.InstancedMesh(
      new THREE.IcosahedronGeometry(1, 0),
      new THREE.MeshStandardMaterial({ color: '#5c7448', roughness: 1 }),
      list.length
    );
    const dummy = new THREE.Object3D();
    list.forEach((b, i) => {
      dummy.position.set(b.x, heightAt(b.x, b.y) + b.s * 0.35, -b.y);
      dummy.rotation.set(0, b.rot, 0);
      dummy.scale.set(b.s, b.s * 0.7, b.s);
      dummy.updateMatrix();
      mesh.setMatrixAt(i, dummy.matrix);
    });
    mesh.castShadow = true;
    scene.add(mesh);
  }
  buildShrubs();

  // ---------------------------------------------------------------- 车流
  const cars = [];
  let carShadowMesh = null;
  let carHeadMesh = null;
  let carTailMesh = null;
  const buses = [];
  let busMesh = null;
  let busBandMesh = null;
  const trafficLights = [];

  // 低多边形车辆：车身 + 深色车窗 + 四个车轮 + 前后灯位，合并成一个带顶点色的几何体
  function makeCarGeometry() {
    const parts = [];
    const add = (geo, x, y, z, color, rot) => {
      const m = new THREE.Matrix4().compose(
        new THREE.Vector3(x, y, z),
        rot || new THREE.Quaternion(),
        new THREE.Vector3(1, 1, 1)
      );
      parts.push({ geo: geo, matrix: m, color: color });
    };
    const quatX = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), Math.PI / 2);

    // 下车身：带前脸/尾部折线的侧轮廓，沿 z 挤出成实体
    const bodyShape = new THREE.Shape();
    bodyShape.moveTo(2.2, 0.32);
    bodyShape.lineTo(2.24, 0.64);
    bodyShape.lineTo(2.16, 0.8);
    bodyShape.lineTo(1.3, 0.88);
    bodyShape.lineTo(-2.14, 0.9);
    bodyShape.lineTo(-2.2, 0.64);
    bodyShape.lineTo(-2.2, 0.32);
    bodyShape.closePath();
    const bodyGeo = new THREE.ExtrudeGeometry(bodyShape, { depth: 1.8, bevelEnabled: false, steps: 1 });
    bodyGeo.translate(0, 0, -0.9);
    add(bodyGeo, 0, 0, 0, '#f2f4f6');

    // 座舱：深色玻璃体，前挡/后窗由斜面自然形成
    const cabinShape = new THREE.Shape();
    cabinShape.moveTo(0.72, 0.88);
    cabinShape.lineTo(0.56, 1.4);
    cabinShape.lineTo(-0.8, 1.42);
    cabinShape.lineTo(-1.26, 0.88);
    cabinShape.closePath();
    const cabinGeo = new THREE.ExtrudeGeometry(cabinShape, { depth: 1.64, bevelEnabled: false, steps: 1 });
    cabinGeo.translate(0, 0, -0.82);
    add(cabinGeo, 0, 0, 0, '#242c36');

    // 车顶盖 + 后视镜
    add(new THREE.BoxGeometry(1.44, 0.06, 1.66), -0.12, 1.44, 0, '#e8ecee');
    add(new THREE.BoxGeometry(0.14, 0.1, 0.2), 0.66, 1.02, 0.94, '#d8dde0');
    add(new THREE.BoxGeometry(0.14, 0.1, 0.2), 0.66, 1.02, -0.94, '#d8dde0');

    // 四轮
    [1.4, -1.42].forEach((wx) => {
      [0.92, -0.92].forEach((wz) => {
        add(new THREE.CylinderGeometry(0.36, 0.36, 0.28, 14), wx, 0.37, wz, '#15181c', quatX);
      });
    });

    // 前照灯 / 尾灯 / 格栅
    add(new THREE.BoxGeometry(0.1, 0.16, 0.42), 2.2, 0.68, 0.56, '#fff0c9');
    add(new THREE.BoxGeometry(0.1, 0.16, 0.42), 2.2, 0.68, -0.56, '#fff0c9');
    add(new THREE.BoxGeometry(0.1, 0.15, 0.36), -2.2, 0.7, 0.56, '#ff4a3d');
    add(new THREE.BoxGeometry(0.1, 0.15, 0.36), -2.2, 0.7, -0.56, '#ff4a3d');
    add(new THREE.BoxGeometry(0.06, 0.14, 1.14), 2.24, 0.46, 0, '#2a3036');

    const pos = [], nor = [], uv = [], col = [];
    const color = new THREE.Color();
    parts.forEach((part) => {
      const g = part.geo.toNonIndexed();
      g.applyMatrix4(part.matrix);
      const p = g.getAttribute('position');
      const n = g.getAttribute('normal');
      const u = g.getAttribute('uv');
      color.set(part.color);
      for (let i = 0; i < p.count; i++) {
        pos.push(p.getX(i), p.getY(i), p.getZ(i));
        nor.push(n.getX(i), n.getY(i), n.getZ(i));
        uv.push(u ? u.getX(i) : 0, u ? u.getY(i) : 0);
        col.push(color.r, color.g, color.b);
      }
      g.dispose();
      part.geo.dispose();
    });
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geo.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
    geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
    geo.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
    return geo;
  }

  function buildCars() {
    const count = 70;
    const bodyGeo = makeCarGeometry();
    const bodyMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.48, metalness: 0.32 });
    const carMesh = new THREE.InstancedMesh(bodyGeo, bodyMat, count);
    carMesh.castShadow = true;
    carMesh.receiveShadow = true;
    const palette = ['#d8dde2', '#2f3a44', '#8c2f2f', '#33506b', '#c9b06a', '#5c6a5c'];
    const usable = CITY.roads.filter((r) => r.id !== 'B1');
    const dummy = new THREE.Object3D();
    for (let i = 0; i < count; i++) {
      const road = usable[i % usable.length];
      const a = road.points[0], b = road.points[road.points.length - 1];
      const dir = i % 2 === 0 ? 1 : -1;
      const lane = dir > 0 ? road.width * 0.22 : -road.width * 0.22;
      cars.push({ road: road, dir: dir, lane: lane, s: (i * 0.1379 + 0.05) % 1, speed: 9 + (i % 7) * 1.35 });
      carMesh.setColorAt(i, new THREE.Color(palette[i % palette.length]));
    }
    carMesh.instanceColor.needsUpdate = true;
    scene.add(carMesh);
    carShadowMesh = new THREE.InstancedMesh(
      new THREE.PlaneGeometry(5.2, 2.4),
      new THREE.MeshBasicMaterial({ map: contactTex, transparent: true, depthWrite: false, opacity: 0.5 }),
      count
    );
    carShadowMesh.renderOrder = 3;
    scene.add(carShadowMesh);

    // 公交：更长更慢的一层车流
    const busGeo = new THREE.BoxGeometry(10, 2.9, 2.5);
    busGeo.translate(0, 1.45, 0);
    const busBandGeo = new THREE.BoxGeometry(9.4, 0.95, 2.56);
    busBandGeo.translate(0, 1.95, 0);
    const BUS_COUNT = 10;
    busMesh = new THREE.InstancedMesh(busGeo, new THREE.MeshStandardMaterial({ color: '#dfe6ea', roughness: 0.6, metalness: 0.2 }), BUS_COUNT);
    busBandMesh = new THREE.InstancedMesh(busBandGeo, new THREE.MeshStandardMaterial({ color: '#2a343d', roughness: 0.5, metalness: 0.1 }), BUS_COUNT);
    busMesh.castShadow = true;
    busMesh.receiveShadow = true;
    for (let i = 0; i < BUS_COUNT; i++) {
      const road = usable[i % usable.length];
      const dir = i % 2 === 0 ? 1 : -1;
      const a0 = road.points[0], b0 = road.points[road.points.length - 1];
      buses.push({
        road: road, dir: dir, lane: dir > 0 ? road.width * 0.22 : -road.width * 0.22,
        s: (i * 0.211 + 0.35) % 1, speed: 6.5 + (i % 3) * 0.8,
        roadLength: Math.hypot(b0.x - a0.x, b0.y - a0.y),
      });
    }
    scene.add(busMesh);
    scene.add(busBandMesh);

    // 斑马线
    const zebraGeo = new THREE.BoxGeometry(0.7, 0.02, 27);
    const zebraMat = new THREE.MeshStandardMaterial({ color: '#e8ecef', roughness: 0.9 });
    const zebra = new THREE.InstancedMesh(zebraGeo, zebraMat, 14);
    const zebraDummy = new THREE.Object3D();
    let zebraIndex = 0;
    [-1200, -250].forEach((ix) => {
      for (let i = 0; i < 7; i++) {
        zebraDummy.position.set(ix - 10 + i * 1.3, 3.38, 10);
        zebraDummy.updateMatrix();
        zebra.setMatrixAt(zebraIndex++, zebraDummy.matrix);
      }
    });
    zebra.receiveShadow = true;
    scene.add(zebra);

    // 信号灯：红/黄/绿循环
    const tlPoleGeo = new THREE.CylinderGeometry(0.16, 0.2, 6.4, 8);
    const tlPoleMat = new THREE.MeshStandardMaterial({ color: '#3b4249', roughness: 0.6, metalness: 0.4 });
    const tlHeadGeo = new THREE.BoxGeometry(0.5, 1.3, 0.5);
    [-1200, -250].forEach((ix, idx) => {
      const ground = heightAt(ix + 18, -27.6);
      const group = new THREE.Group();
      group.position.set(ix + 18, ground, 27.6);
      group.rotation.y = Math.PI;
      const pole = new THREE.Mesh(tlPoleGeo, tlPoleMat);
      pole.position.y = 3.2;
      pole.castShadow = true;
      group.add(pole);
      const head = new THREE.Mesh(tlHeadGeo, tlPoleMat);
      head.position.y = 6.15;
      group.add(head);
      const mats = ['#ff4b3a', '#ffc23a', '#4be07a'].map((c) => new THREE.MeshStandardMaterial({
        color: c, emissive: new THREE.Color(c), emissiveIntensity: 0.05,
      }));
      mats.forEach((mat, i) => {
        const bulb = new THREE.Mesh(new THREE.SphereGeometry(0.16, 8, 6), mat);
        bulb.position.set(0, 6.55 - i * 0.4, 0.28);
        group.add(bulb);
      });
      scene.add(group);
      trafficLights.push({ mats: mats, offset: idx * 12 });
    });

    carHeadMesh = new THREE.InstancedMesh(
      new THREE.BoxGeometry(0.08, 0.13, 1.5),
      new THREE.MeshBasicMaterial({ color: 0xfff3cf }),
      count
    );
    carTailMesh = new THREE.InstancedMesh(
      new THREE.BoxGeometry(0.08, 0.11, 1.4),
      new THREE.MeshBasicMaterial({ color: 0xff3b30 }),
      count
    );
    scene.add(carHeadMesh);
    scene.add(carTailMesh);
    return carMesh;
  }
  const carMesh = buildCars();

  // ---------------------------------------------------------------- 行人
  const peds = [];
  let pedMesh = null;
  let pedHeadMesh = null;
  function buildPedestrians(count = 120) {
    const palette = ['#c9d4dc', '#8d6e63', '#4a6b8a', '#b05a5a', '#d8c9a3', '#5c6a5c'];
    pedMesh = new THREE.InstancedMesh(
      new THREE.CapsuleGeometry(0.2, 0.82, 3, 8),
      new THREE.MeshStandardMaterial({ roughness: 0.78 }),
      count
    );
    pedHeadMesh = new THREE.InstancedMesh(
      new THREE.SphereGeometry(0.16, 10, 8),
      new THREE.MeshStandardMaterial({ color: '#e6d2bd', roughness: 0.85 }),
      count
    );
    const usable = CITY.roads.filter((r) => r.id !== 'B1');
    for (let i = 0; i < count; i++) {
      const road = usable[i % usable.length];
      const a = road.points[0], b = road.points[road.points.length - 1];
      const len = Math.hypot(b.x - a.x, b.y - a.y) || 1;
      const side = i % 2 === 0 ? 1 : -1;
      peds.push({
        road: road,
        a: a,
        b: b,
        len: len,
        lane: side * (road.width * 0.5 + 2.6),
        dir: side,
        s: (i * 0.0871 + 0.11) % 1,
        speed: 0.85 + (i % 5) * 0.22,
        phase: i * 1.7,
      });
      pedMesh.setColorAt(i, new THREE.Color(palette[i % palette.length]));
    }
    pedMesh.instanceColor.needsUpdate = true;
    pedMesh.castShadow = true;
    scene.add(pedMesh);
    scene.add(pedHeadMesh);
  }
  buildPedestrians();

  // ---------------------------------------------------------------- 锚点
  const markerMaterial = new THREE.MeshStandardMaterial({
    color: '#ffcf80', emissive: new THREE.Color('#ffb347'), emissiveIntensity: 1.1, roughness: 0.35,
  });
  const markerRingMaterial = new THREE.MeshBasicMaterial({
    color: 0xffc25c, transparent: true, opacity: 0.5, side: THREE.DoubleSide, depthWrite: false,
  });
  const markers = [];
  CITY.markers.forEach((marker, i) => {
    const h = marker.z;
    const group = new THREE.Group();
    group.position.set(marker.x, h, -marker.y);
    const gem = new THREE.Mesh(new THREE.OctahedronGeometry(9, 0), markerMaterial);
    gem.position.y = 22;
    gem.userData.pick = { type: 'node', id: marker.nodeId };
    group.add(gem);
    const ring = new THREE.Mesh(new THREE.RingGeometry(13, 18, 32), markerRingMaterial);
    ring.rotation.x = -Math.PI / 2;
    ring.position.y = 0.4;
    group.add(ring);
    group.userData.phase = i * 1.7;
    scene.add(group);
    markers.push({ group: group, gem: gem, marker: marker });
  });

  // ---------------------------------------------------------------- 雨
  const RAIN_COUNT = 2200;
  const rainPositions = new Float32Array(RAIN_COUNT * 3);
  for (let i = 0; i < RAIN_COUNT; i++) {
    rainPositions[i * 3] = (Math.random() - 0.5) * 4600;
    rainPositions[i * 3 + 1] = Math.random() * 900;
    rainPositions[i * 3 + 2] = (Math.random() - 0.5) * 3400;
  }
  const rainGeo = new THREE.BufferGeometry();
  rainGeo.setAttribute('position', new THREE.BufferAttribute(rainPositions, 3));
  const rainMaterial = new THREE.PointsMaterial({
    map: rainTexture, color: 0xc6dcec, size: 11, transparent: true, opacity: 0,
    depthWrite: false, sizeAttenuation: true,
  });
  const rain = new THREE.Points(rainGeo, rainMaterial);
  rain.visible = false;
  scene.add(rain);

  // ---------------------------------------------------------------- 环境预设
  const TIMES = {
    dawn: {
      skyTop: '#2c4a68', horizon: '#f2b184', sunColor: '#ffc38a', sunI: 2.1, hemi: 0.55,
      fog: '#e6c4ac', fogNear: 2600, fogFar: 10000, exposure: 1.02, sunEl: 13, sunAz: 78,
      lamp: 0.45, windows: 0.25, stars: 0.05, ground: '#7d8a78',
    },
    noon: {
      skyTop: '#2f6fa8', horizon: '#c3dcef', sunColor: '#fff6e8', sunI: 3.6, hemi: 0.78,
      fog: '#c9dde9', fogNear: 4200, fogFar: 13000, exposure: 0.94, sunEl: 60, sunAz: 165,
      lamp: 0.0, windows: 0.0, stars: 0.0, ground: '#74905c',
    },
    dusk: {
      skyTop: '#243450', horizon: '#ee9a66', sunColor: '#ff9955', sunI: 2.0, hemi: 0.45,
      fog: '#df9f7d', fogNear: 2200, fogFar: 9000, exposure: 1.05, sunEl: 9, sunAz: 252,
      lamp: 0.8, windows: 0.6, stars: 0.1, ground: '#7b8272',
    },
    rainy_night: {
      skyTop: '#08101c', horizon: '#1c2c3e', sunColor: '#93aec9', sunI: 0.42, hemi: 0.3,
      fog: '#16232f', fogNear: 900, fogFar: 8200, exposure: 1.26, sunEl: 55, sunAz: 200,
      lamp: 1.0, windows: 1.0, stars: 0.0, ground: '#5c6b66',
    },
    night: {
      skyTop: '#060c18', horizon: '#16283c', sunColor: '#8ea8c8', sunI: 0.5, hemi: 0.34,
      fog: '#101c2a', fogNear: 1100, fogFar: 9500, exposure: 1.3, sunEl: 48, sunAz: 210,
      lamp: 1.0, windows: 1.0, stars: 1.0, ground: '#55625f',
    },
  };

  const HOUR_ANCHORS = [
    [0, 'night'], [4.6, 'night'], [6.2, 'dawn'], [9.5, 'noon'],
    [15.5, 'noon'], [18.2, 'dusk'], [20.6, 'rainy_night'], [24, 'night'],
  ];
  const HOUR_OF = { dawn: 6.2, noon: 12, dusk: 18.2, rainy_night: 20.6, night: 22.5 };

  function mixTime(a, b, k) {
    const c = (x, y) => new THREE.Color(x).lerp(new THREE.Color(y), k);
    return {
      sunI: lerp(a.sunI, b.sunI, k), hemi: lerp(a.hemi, b.hemi, k),
      fogNear: lerp(a.fogNear, b.fogNear, k), fogFar: lerp(a.fogFar, b.fogFar, k),
      exposure: lerp(a.exposure, b.exposure, k), sunEl: lerp(a.sunEl, b.sunEl, k), sunAz: lerp(a.sunAz, b.sunAz, k),
      lamp: lerp(a.lamp, b.lamp, k), windows: lerp(a.windows, b.windows, k), stars: lerp(a.stars, b.stars, k),
      skyTop: c(a.skyTop, b.skyTop), horizon: c(a.horizon, b.horizon),
      sunColor: c(a.sunColor, b.sunColor), fog: c(a.fog, b.fog), ground: c(a.ground, b.ground),
    };
  }

  function envBaseAt(hour) {
    const h = ((hour % 24) + 24) % 24;
    let a = HOUR_ANCHORS[0], b = HOUR_ANCHORS[HOUR_ANCHORS.length - 1];
    for (let i = 0; i < HOUR_ANCHORS.length - 1; i++) {
      if (h >= HOUR_ANCHORS[i][0] && h <= HOUR_ANCHORS[i + 1][0]) {
        a = HOUR_ANCHORS[i]; b = HOUR_ANCHORS[i + 1]; break;
      }
    }
    const t = (h - a[0]) / Math.max(0.001, b[0] - a[0]);
    return mixTime(TIMES[a[1]], TIMES[b[1]], t * t * (3 - 2 * t));
  }

  const WEATHERS = {
    clear: { sun: 1.0, hemi: 1.0, fogNear: 1.0, fogFar: 1.0, rain: 0, sky: '#cfe4f2', sunAz: 0 },
    cloudy: { sun: 0.55, hemi: 0.9, fogNear: 0.75, fogFar: 0.8, rain: 0, sky: '#c3cdd6', sunAz: 0 },
    drizzle: { sun: 0.42, hemi: 0.8, fogNear: 0.6, fogFar: 0.7, rain: 1, sky: '#b5c3cc', sunAz: 0 },
    mist: { sun: 0.5, hemi: 0.85, fogNear: 0.30, fogFar: 0.58, rain: 0, sky: '#dfe6e6', sunAz: 0 },
  };

  const state = {
    time: 'noon', hour: 12, hourMode: false, weather: 'clear', traffic: true, flood: false, nightShow: false,
    nightShowStart: 0, lampManual: true, lampBrightness: 0.8,
  };

  const envCur = {
    sunI: 3.3, hemi: 0.95, fogNear: 4200, fogFar: 13000, exposure: 1.0,
    lamp: 0, windows: 0, stars: 0, sunEl: 60, sunAz: 165,
    skyTop: new THREE.Color('#4b86c4'), horizon: new THREE.Color('#d5e7f4'),
    sunColor: new THREE.Color('#fff6e8'), fogColor: new THREE.Color('#c9dde9'),
    ground: new THREE.Color('#74905c'),
  };
  const envTgt = { ...envCur, skyTop: envCur.skyTop.clone(), horizon: envCur.horizon.clone(), sunColor: envCur.sunColor.clone(), fogColor: envCur.fogColor.clone(), ground: envCur.ground.clone() };

  function computeEnvTarget() {
    const t = state.hourMode ? envBaseAt(state.hour) : TIMES[state.time];
    const w = WEATHERS[state.weather];
    return {
      sunI: t.sunI * w.sun, hemi: t.hemi * w.hemi,
      fogNear: t.fogNear * w.fogNear, fogFar: t.fogFar * w.fogFar,
      exposure: t.exposure, sunEl: t.sunEl, sunAz: t.sunAz + w.sunAz,
      lamp: Math.max(t.lamp, 0), windows: t.windows, stars: t.stars,
      skyTop: new THREE.Color(t.skyTop), horizon: new THREE.Color(state.weather === 'clear' ? t.horizon : w.sky),
      sunColor: new THREE.Color(t.sunColor), fogColor: new THREE.Color(state.weather === 'clear' ? t.fog : w.sky),
      ground: new THREE.Color(t.ground),
    };
  }

  function sunDirection(elDeg, azDeg) {
    const el = elDeg * DEG, az = azDeg * DEG;
    return new THREE.Vector3(
      Math.sin(az) * Math.cos(el),
      Math.sin(el),
      -Math.cos(az) * Math.cos(el)
    ).normalize();
  }

  function refreshEnv() {
    const t = computeEnvTarget();
    envTgt.sunI = t.sunI;
    envTgt.hemi = t.hemi;
    envTgt.fogNear = t.fogNear;
    envTgt.fogFar = t.fogFar;
    envTgt.exposure = t.exposure;
    envTgt.sunEl = t.sunEl;
    envTgt.sunAz = t.sunAz;
    envTgt.lamp = t.lamp;
    envTgt.windows = t.windows;
    envTgt.stars = t.stars;
    envTgt.skyTop.copy(t.skyTop);
    envTgt.horizon.copy(t.horizon);
    envTgt.sunColor.copy(t.sunColor);
    envTgt.fogColor.copy(t.fogColor);
    envTgt.ground.copy(t.ground);
    rain.visible = wRain();
    envDirty = true;
  }
  function wRain() {
    return state.weather === 'drizzle' || (!state.hourMode && state.time === 'rainy_night');
  }

  function updateEnvironment(dt, now) {
    const k = 1 - Math.exp(-dt * 2.2);
    envCur.sunI = lerp(envCur.sunI, envTgt.sunI, k);
    envCur.hemi = lerp(envCur.hemi, envTgt.hemi, k);
    envCur.fogNear = lerp(envCur.fogNear, envTgt.fogNear, k);
    envCur.fogFar = lerp(envCur.fogFar, envTgt.fogFar, k);
    envCur.exposure = lerp(envCur.exposure, envTgt.exposure, k);
    envCur.lamp = lerp(envCur.lamp, envTgt.lamp, k);
    envCur.windows = lerp(envCur.windows, envTgt.windows, k);
    envCur.stars = lerp(envCur.stars, envTgt.stars, k);
    envCur.sunEl = lerp(envCur.sunEl, envTgt.sunEl, k);
    envCur.sunAz = lerp(envCur.sunAz, envTgt.sunAz, k);
    envCur.skyTop.lerp(envTgt.skyTop, k);
    envCur.horizon.lerp(envTgt.horizon, k);
    envCur.sunColor.lerp(envTgt.sunColor, k);
    envCur.fogColor.lerp(envTgt.fogColor, k);
    envCur.ground.lerp(envTgt.ground, k);

    renderer.toneMappingExposure = envCur.exposure;
    hemi.intensity = envCur.hemi;
    hemi.color.copy(envCur.horizon);
    hemi.groundColor.copy(envCur.ground);
    sun.color.copy(envCur.sunColor);
    sun.intensity = envCur.sunI;
    const dir = sunDirection(envCur.sunEl, envCur.sunAz);
    sun.position.copy(dir).multiplyScalar(4200);
    sun.target.position.set(0, 0, 0);
    skyUniforms.sunDir.value.copy(dir);
    skyUniforms.topColor.value.copy(envCur.skyTop);
    skyUniforms.horizonColor.value.copy(envCur.horizon);
    skyUniforms.sunColor.value.copy(envCur.sunColor);

    scene.fog.color.copy(envCur.fogColor);
    scene.fog.near = envCur.fogNear;
    scene.fog.far = envCur.fogFar;

    stars.material.opacity = envCur.stars * 0.85;
    stars.visible = envCur.stars > 0.02;

    rainMaterial.opacity = wRain() ? 0.7 : 0;
    rain.visible = wRain();

    // 路灯
    lamps.forEach((lamp, i) => {
      let factor = envCur.lamp;
      if (state.nightShow) {
        const delay = i * 0.06;
        factor *= clamp((now - state.nightShowStart) / 900 - delay, 0, 1);
      }
      const e = lamp.on ? factor * lamp.brightness : 0;
      lamp.head.material.emissiveIntensity = e * 2.6;
      lamp.head.material.emissive.setRGB(1, 0.82, 0.55);
      lamp.glow.material.opacity = e * 0.95;
      lamp.pool.material.opacity = e * 0.6;
    });

    // 建筑窗光
    buildings.forEach((b) => {
      let factor = envCur.windows;
      if (state.nightShow) {
        factor *= clamp((now - state.nightShowStart) / 1000 - b.delay, 0, 1);
      }
      b.windowFactor = factor;
      b.wall.emissiveIntensity = factor * 3.0;
      if (b.mesh.userData.beacon) {
        const blink = (Math.sin(now * 0.004 + b.index) > 0.4) ? 1 : 0.15;
        b.mesh.userData.beacon.material.opacity = 1;
        b.mesh.userData.beacon.material.color.setRGB(1 * blink, 0.25 * blink, 0.2 * blink);
      }
    });

    // 水面
    waterState.level = lerp(waterState.level, waterState.target, k);
    waterState.spread = lerp(waterState.spread, waterState.targetSpread, k);
    waterState.flow = lerp(waterState.flow, waterState.targetFlow, k);
    waterState.color.lerp(waterState.targetColor, k);
    water.position.y = waterState.level;
    water.scale.z = waterState.spread;
    waterMaterial.color.copy(waterState.color);
    waterMaterial.opacity = lerp(0.9, 0.96, clamp(waterState.level / 2.4, 0, 1));
    waterMaterial.normalMap.offset.x += waterState.flow * dt * 0.02;
    waterMaterial.normalMap.offset.y += waterState.flow * dt * 0.006;
  }

  // ---------------------------------------------------------------- 相机
  function updatePersp() {
    const cp = Math.cos(orbit.pitch), sp = Math.sin(orbit.pitch);
    persp.position.set(
      orbit.target.x + orbit.dist * cp * Math.sin(orbit.yaw),
      orbit.target.y + orbit.dist * sp,
      orbit.target.z + orbit.dist * cp * Math.cos(orbit.yaw)
    );
    persp.lookAt(orbit.target);
    persp.fov = 55;
    persp.updateProjectionMatrix();
  }

  function updateOrtho() {
    const aspect = window.innerWidth / window.innerHeight;
    const halfH = Math.max(1750, 2300 / aspect) * orthoState.zoom;
    const halfW = halfH * aspect;
    ortho.left = -halfW;
    ortho.right = halfW;
    ortho.top = halfH;
    ortho.bottom = -halfH;
    ortho.position.set(orbit.target.x, 5200, orbit.target.z);
    ortho.up.set(0, 0, -1);
    ortho.lookAt(orbit.target.x, 0, orbit.target.z);
    ortho.updateProjectionMatrix();
  }

  function setMode(next) {
    mode = next;
    if (mode === 'ortho') {
      activeCam = ortho;
      updateOrtho();
    } else {
      activeCam = persp;
      updatePersp();
    }
    updateCamButtons();
  }

  let flight = null;
  function flyTo(spec) {
    camTween = null;
    const pos = new THREE.Vector3(spec.x, spec.z, -spec.y);
    const yaw = spec.yaw * DEG, pitch = spec.pitch * DEG;
    const dir = new THREE.Vector3(
      Math.cos(pitch) * Math.cos(yaw), Math.sin(pitch), -Math.cos(pitch) * Math.sin(yaw)
    );
    const dist = Math.min(Math.max(pos.y * 2.4, 220), 900);
    const target = pos.clone().addScaledVector(dir, dist);
    target.y = Math.max(target.y, 2);
    setMode('persp');
    flight = {
      fromPos: persp.position.clone(), fromTarget: orbit.target.clone(),
      toPos: pos, toTarget: target, t: 0, dur: spec.duration || 1.8,
    };
  }

  function updateFlight(dt) {
    if (!flight) return;
    flight.t = Math.min(1, flight.t + dt / flight.dur);
    const e = flight.t * flight.t * (3 - 2 * flight.t);
    persp.position.lerpVectors(flight.fromPos, flight.toPos, e);
    const target = new THREE.Vector3().lerpVectors(flight.fromTarget, flight.toTarget, e);
    persp.lookAt(target);
    if (flight.t >= 1) {
      orbit.target.copy(target);
      const offset = persp.position.clone().sub(target);
      orbit.dist = offset.length();
      orbit.yaw = Math.atan2(offset.x, offset.z);
      orbit.pitch = Math.asin(clamp(offset.y / orbit.dist, -0.99, 0.99));
      flight = null;
    }
  }

  const HOME = { target: new THREE.Vector3(-120, 10, -330), yaw: 0.55, pitch: 0.60, dist: 2500 };

  // ---------------------------------------------------------------- 输入
  let drag = null;
  let lastHover = 0;

  function ndc(event) {
    const rect = canvas.getBoundingClientRect();
    return new THREE.Vector2(
      ((event.clientX - rect.left) / rect.width) * 2 - 1,
      -((event.clientY - rect.top) / rect.height) * 2 + 1
    );
  }

  const raycaster = new THREE.Raycaster();

  function pickables() {
    const list = [];
    buildings.forEach((b) => { list.push(b.mesh); if (b.podium) list.push(b.podium); });
    lamps.forEach((lamp) => {
      if (lamp.group.userData.node) {
        lamp.group.traverse((child) => {
          if (child.isMesh && child.userData.pick) list.push(child);
        });
      }
    });
    markers.forEach((m) => list.push(m.gem));
    return list;
  }
  const pickList = pickables();

  // ---------------------------------------------------------------- 反馈：悬停 / 选中 / 面板锚点
  const ACCENT = 0x7fd0ff;

  function pickTarget(pick) {
    if (!pick) return null;
    if (pick.type === 'building') {
      const b = CITY.buildings.find((x) => x.id === pick.id);
      return b ? { title: b.name, nodeId: null } : null;
    }
    const node = CITY.nodes[pick.id];
    return node ? { title: node.name, nodeId: pick.id } : null;
  }

  function sceneBuilding(id) {
    const hit = buildings.find((x) => x.data.id === id);
    return hit ? hit.mesh : null;
  }

  function objectForNode(id) {
    if (id === 'OBJ-01') return sceneBuilding('B-01');
    if (id === 'OBJ-02') {
      const lamp = lamps.find((l) => l.group.userData.node === 'OBJ-02');
      return lamp ? lamp.group : null;
    }
    const marker = markers.find((m) => m.marker.nodeId === id);
    return marker ? marker.group : null;
  }

  function objectForPick(pick, fallback) {
    if (!pick) return fallback || null;
    if (pick.type === 'building') {
      return sceneBuilding(pick.id) || fallback || null;
    }
    return objectForNode(pick.id) || fallback || null;
  }

  const ringGeo = new THREE.RingGeometry(0.82, 1, 72);
  function makeRing(color, opacity) {
    const mesh = new THREE.Mesh(ringGeo, new THREE.MeshBasicMaterial({
      color: color, transparent: true, opacity: opacity, depthWrite: false, side: THREE.DoubleSide,
    }));
    mesh.rotation.x = -Math.PI / 2;
    mesh.renderOrder = 3;
    mesh.visible = false;
    scene.add(mesh);
    return mesh;
  }
  const hoverRing = makeRing(ACCENT, 0.4);
  const selRing = makeRing(ACCENT, 0.9);

  function boundsOf(obj) {
    const box = new THREE.Box3().setFromObject(obj);
    const sphere = box.getBoundingSphere(new THREE.Sphere());
    return {
      center: sphere.center.clone(),
      radius: Math.max(sphere.radius, 6),
      top: box.max.y,
      bottom: box.min.y,
    };
  }

  function ringBase(obj, b) {
    const isMarker = markers.some((m) => m.group === obj);
    return isMarker ? 0.9 : b.bottom + 0.6;
  }

  function placeRing(ring, obj) {
    const b = boundsOf(obj);
    ring.position.set(b.center.x, ringBase(obj, b), b.center.z);
    ring.scale.setScalar(clamp(b.radius * 0.55, 5, 22));
  }

  const hoverCanvas = document.createElement('canvas');
  hoverCanvas.width = 512; hoverCanvas.height = 128;
  const hoverTex = new THREE.CanvasTexture(hoverCanvas);
  hoverTex.colorSpace = THREE.SRGBColorSpace;
  const hoverLabel = new THREE.Sprite(new THREE.SpriteMaterial({
    map: hoverTex, transparent: true, depthTest: false, depthWrite: false,
  }));
  hoverLabel.center.set(0.5, 0);
  hoverLabel.visible = false;
  hoverLabel.renderOrder = 5;
  scene.add(hoverLabel);

  function drawHoverLabel(text) {
    const ctx = hoverCanvas.getContext('2d');
    const w = hoverCanvas.width, h = hoverCanvas.height;
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = 'rgba(8, 16, 24, 0.9)';
    ctx.strokeStyle = 'rgba(127, 208, 255, 0.6)';
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.roundRect(10, 26, w - 20, 76, 22);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = '#eaf6ff';
    ctx.font = '600 38px "Noto Sans CJK SC", "PingFang SC", "Microsoft YaHei", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, w / 2, 64);
    hoverTex.needsUpdate = true;
  }

  let hoverObj = null;
  function setHover(obj, title) {
    if (obj === hoverObj) return;
    hoverObj = obj;
    if (!obj) {
      hoverLabel.visible = false;
      hoverRing.visible = false;
      return;
    }
    const b = boundsOf(obj);
    drawHoverLabel(title || '');
    hoverLabel.position.set(b.center.x, b.top + 12, b.center.z);
    hoverLabel.visible = true;
    hoverRing.visible = true;
    placeRing(hoverRing, obj);
  }

  function setHoverFromHit(hit) {
    if (!hit) { setHover(null); return; }
    const pick = hit.object.userData.pick;
    const target = pickTarget(pick);
    if (!target) { setHover(null); return; }
    setHover(objectForPick(pick, hit.object), target.title);
  }

  let selectedObj = null;
  function setSelected(obj, title) {
    selectedObj = obj || null;
    if (!obj) { selRing.visible = false; return; }
    selRing.visible = true;
    placeRing(selRing, obj);
  }

  let camTween = null;
  function frameObject(obj, instant) {
    if (!obj) return;
    const b = boundsOf(obj);
    if (mode === 'ortho') {
      orbit.target.copy(b.center);
      orbit.target.y = Math.max(orbit.target.y, 0);
      updateOrtho();
      return;
    }
    const fov = (persp.fov * Math.PI) / 180;
    const minDist = b.radius < 4 ? 170 : b.radius > 12 ? 300 : 90;
    const dist = clamp((b.radius / Math.tan(fov / 2)) * 2.0, minDist, 2600);
    const pitch = clamp(orbit.pitch < 0.35 ? 0.5 : orbit.pitch, 0.3, 0.9);
    if (instant) {
      orbit.target.copy(b.center);
      orbit.dist = dist;
      orbit.pitch = pitch;
      updatePersp();
      return;
    }
    camTween = {
      t: 0, dur: 1.1,
      fromT: orbit.target.clone(), toT: b.center.clone(),
      fromD: orbit.dist, toD: dist,
      fromP: orbit.pitch, toP: pitch,
    };
  }

  const panelLink = document.getElementById('panel-link');
  const panelLine = document.getElementById('panel-link-line');
  const panelDot = document.getElementById('panel-link-dot');
  const PANEL_GAP = 54;

  function resetPanelPosition() {
    panel.style.left = '';
    panel.style.top = '';
    panel.style.right = '';
  }

  function updatePanelAnchor() {
    if (!selectedObj || panel.classList.contains('hidden')) {
      panelLink.classList.add('hidden');
      return;
    }
    const b = boundsOf(selectedObj);
    const p = b.center.clone();
    p.y = b.top;
    p.project(activeCam);
    const behind = p.z > 1;
    const vw = window.innerWidth, vh = window.innerHeight;
    const sx = (p.x * 0.5 + 0.5) * vw;
    const sy = (-p.y * 0.5 + 0.5) * vh;
    const rect = panel.getBoundingClientRect();
    const w = rect.width || 336;
    const h = rect.height || 300;
    let left = sx + PANEL_GAP;
    if (left + w > vw - 12) left = sx - w - PANEL_GAP;
    left = clamp(left, 12, vw - w - 12);
    const top = clamp(sy - 96, 74, Math.max(74, vh - h - 12));
    panel.style.right = 'auto';
    panel.style.left = left + 'px';
    panel.style.top = top + 'px';
    if (behind) { panelLink.classList.add('hidden'); return; }
    panelLink.classList.remove('hidden');
    const anchorX = clamp(sx, 0, vw);
    const anchorY = clamp(sy, 0, vh);
    const edgeX = left > anchorX ? left : left + w;
    const edgeY = clamp(anchorY, top + 16, top + h - 16);
    panelLine.setAttribute('x1', edgeX);
    panelLine.setAttribute('y1', edgeY);
    panelLine.setAttribute('x2', anchorX);
    panelLine.setAttribute('y2', anchorY);
    panelDot.setAttribute('cx', anchorX);
    panelDot.setAttribute('cy', anchorY);
  }

  // HUD
  const hudEl = document.getElementById('hud');
  let hudPrimed = false;
  let hudOn = false;
  let hudFrames = 0, hudTime = 0;

  function updateHud(dt) {
    if (!hudOn) return;
    hudFrames++;
    hudTime += dt;
    if (hudTime < 0.5) return;
    const info = renderer.info;
    hudEl.textContent = 'FPS ' + Math.round(hudFrames / hudTime)
      + '\ndraw ' + info.render.calls
      + '\ntris ' + (info.render.triangles / 1000).toFixed(0) + 'k'
      + '\ngeo ' + info.memory.geometries + '  tex ' + info.memory.textures
      + '\ndpr ' + renderer.getPixelRatio().toFixed(2);
    hudFrames = 0;
    hudTime = 0;
  }

  function raycastAt(event) {
    raycaster.setFromCamera(ndc(event), activeCam);
    return raycaster.intersectObjects(pickList, false);
  }

  function onPointerDown(event) {
    if (event.button !== 0 && event.button !== 2) return;
    camTween = null;
    canvas.setPointerCapture(event.pointerId);
    drag = { x: event.clientX, y: event.clientY, button: event.button, moved: 0 };
  }

  function onPointerMove(event) {
    if (!drag) {
      const now = performance.now();
      if (now - lastHover > 90) {
        lastHover = now;
        const hit = raycastAt(event)[0];
        canvas.style.cursor = hit ? 'pointer' : 'grab';
        setHoverFromHit(hit);
      }
      return;
    }
    const dx = event.clientX - drag.x;
    const dy = event.clientY - drag.y;
    drag.moved += Math.abs(dx) + Math.abs(dy);
    drag.x = event.clientX;
    drag.y = event.clientY;
    if (event.buttons === 0) { drag = null; return; }
    if (mode === 'ortho') {
      pan(dx, dy);
    } else if (drag.button === 2 || event.shiftKey) {
      pan(dx, dy);
    } else {
      orbit.yaw -= dx * 0.005;
      orbit.pitch = clamp(orbit.pitch + dy * 0.004, 0.05, 1.45);
      updatePersp();
    }
  }

  function pan(dx, dy) {
    const scale = (mode === 'ortho' ? orthoState.zoom * 3.6 : orbit.dist * 0.0011);
    const right = new THREE.Vector3();
    const up = new THREE.Vector3();
    const cam = activeCam;
    right.setFromMatrixColumn(cam.matrixWorld, 0);
    up.setFromMatrixColumn(cam.matrixWorld, 1);
    if (mode === 'ortho') {
      orbit.target.addScaledVector(right, -dx * scale);
      orbit.target.addScaledVector(up, dy * scale);
      updateOrtho();
    } else {
      const ground = new THREE.Vector3(-Math.sin(orbit.yaw), 0, -Math.cos(orbit.yaw));
      orbit.target.addScaledVector(right, -dx * scale);
      orbit.target.addScaledVector(ground, dy * scale * 1.4);
      orbit.target.y = Math.max(0, orbit.target.y);
      updatePersp();
    }
  }

  function onPointerUp(event) {
    if (!drag) return;
    const wasClick = drag.moved < 6 && drag.button === 0;
    drag = null;
    if (!wasClick) return;
    const hit = raycastAt(event)[0];
    if (!hit) return;
    const pick = hit.object.userData.pick;
    if (!pick) return;
    setHover(null);
    if (pick.type === 'building') openBuilding(pick.id);
    else if (pick.type === 'node') openNode(pick.id);
  }

  function onWheel(event) {
    event.preventDefault();
    camTween = null;
    const factor = Math.exp(event.deltaY * 0.0012);
    if (mode === 'ortho') {
      orthoState.zoom = clamp(orthoState.zoom * factor, 0.34, 2.6);
      updateOrtho();
    } else {
      orbit.dist = clamp(orbit.dist * factor, 260, 9500);
      updatePersp();
    }
  }

  canvas.addEventListener('pointerdown', onPointerDown);
  canvas.addEventListener('pointermove', onPointerMove);
  canvas.addEventListener('pointerup', onPointerUp);
  canvas.addEventListener('pointercancel', () => { drag = null; });
  canvas.addEventListener('pointerleave', () => setHover(null));
  canvas.addEventListener('contextmenu', (event) => event.preventDefault());
  canvas.addEventListener('wheel', onWheel, { passive: false });

  window.addEventListener('resize', () => {
    renderer.setSize(window.innerWidth, window.innerHeight);
    resizeBloom();
    persp.aspect = window.innerWidth / window.innerHeight;
    persp.updateProjectionMatrix();
    if (mode === 'ortho') updateOrtho();
  });

  // ---------------------------------------------------------------- UI
  const hourInput = $('hour');
  const hourLabel = $('hour-label');
  function fmtHour(h) {
    const total = Math.round(((h % 24) + 24) % 24 * 60) % 1440;
    return String(Math.floor(total / 60)).padStart(2, '0') + ':' + String(total % 60).padStart(2, '0');
  }
  function syncHourUI() {
    if (hourInput) hourInput.value = String(state.hour);
    if (hourLabel) hourLabel.textContent = fmtHour(state.hour);
  }

  const panel = $('panel');
  const panelBody = $('panel-body');

  function openPanel(html) {
    panelBody.innerHTML = html;
    panel.classList.remove('hidden');
  }
  function closePanel() {
    panel.classList.add('hidden');
    resetPanelPosition();
    panelLink.classList.add('hidden');
    setSelected(null);
  }
  $('panel-close').addEventListener('click', closePanel);
  window.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') closePanel();
  });

  function nodeById(id) {
    return CITY.nodes[id];
  }

  function openNode(id, opts) {
    const node = nodeById(id);
    if (!node) return;
    if (id === 'OBJ-01') openTower(node);
    else if (id === 'OBJ-02') openLamp(node);
    else if (id === 'OBJ-03') openWater(node);
    else openGenericNode(node);
    const obj = objectForNode(id);
    setSelected(obj);
    if (obj && (!opts || opts.frame !== false)) frameObject(obj, opts && opts.instant);
    updatePanelAnchor();
  }

  function openBuilding(id, opts) {
    const b = CITY.buildings.find((x) => x.id === id);
    if (!b) return;
    if (id === 'B-01') {
      openTower(nodeById('OBJ-01'));
    } else {
      openPanel(
      '<h2>' + b.name + '</h2>' +
      '<div class="sub">' + b.id + ' · ' + b.zone + ' 区 · ' + b.type + '</div>' +
      '<dl class="kv">' +
      '<dt>尺寸</dt><dd>' + b.sx + ' × ' + b.sy + ' m</dd>' +
      '<dt>高度</dt><dd>' + b.h + ' m / ' + b.floors + ' 层</dd>' +
      '<dt>基底</dt><dd>EL ' + b.baseEL.toFixed(1) + '</dd>' +
      '<dt>说明</dt><dd>' + b.notes + '</dd>' +
      '</dl>'
      );
    }
    const mesh = sceneBuilding(id);
    setSelected(mesh);
    if (mesh && (!opts || opts.frame !== false)) frameObject(mesh, opts && opts.instant);
    updatePanelAnchor();
  }

  function openTower(node) {
    openPanel(
      '<h2>科创大楼</h2><div class="sub">B-01 · A 科创园区 · 78 m / 18F</div>' +
      '<div class="tabs">' +
      '<button data-tab="intro" class="active">简介</button>' +
      '<button data-tab="floors">楼层</button>' +
      '<button data-tab="energy">能耗</button>' +
      '</div><div id="tab-body"></div>'
    );
    const body = $('tab-body');
    const tabs = panelBody.querySelectorAll('.tabs button');
    const intro = '<p class="note">园区地标，78 m / 18 层。裙房 12 m 做展厅与会议；塔楼 6–16 层为研发办公，17 层设备层，18 层观景层。<br><br>点击楼体即弹本面板；时间、天气、灯光、汛期等全局控制在顶栏。</p>';
    const floors = '<div class="floors">' + [
      ['18F', '观景层 · 城市展厅'], ['17F', '设备层 / 屋顶花园'], ['12–16F', '研发办公 · 实验室'],
      ['7–11F', '研发办公'], ['6F', '会议中心'], ['2–5F', '共享实验室 · 孵化器'], ['1F', '大堂 · 展厅'],
      ['B1', '车库 · 设备机房'],
    ].map((row) => '<div><span>' + row[0] + '</span><b>' + row[1] + '</b></div>').join('') + '</div>';
    const energy = '<div class="bars">' + [
      ['空调用电', 46], ['照明插座', 22], ['实验设备', 18], ['电梯水泵', 9], ['其他', 5],
    ].map((row) => '<div class="bar"><span>' + row[0] + '</span><i style="width:' + row[1] + '%"></i><span>' + row[1] + '%</span></div>').join('') +
      '</div><p class="note" style="margin-top:10px">今日 42.7 MWh · 屋顶光伏 18% · 较昨日 −3.2%<br>数据为演示占位，接入能耗平台后替换。</p>';
    const render = (tab) => {
      body.innerHTML = tab === 'intro' ? intro : tab === 'floors' ? floors : energy;
      tabs.forEach((t) => t.classList.toggle('active', t.dataset.tab === tab));
    };
    tabs.forEach((t) => t.addEventListener('click', () => render(t.dataset.tab)));
    render('intro');
  }

  function openLamp(node) {
    const lamp = lamps.find((l) => l.group.userData.node === 'OBJ-02');
    openPanel(
      '<h2>路灯 · OBJ-02</h2><div class="sub">园区广场东侧 · 单灯控制</div>' +
      '<div class="row"><span>开关</span><button id="lamp-toggle" class="toggle ' + (lamp && lamp.on ? 'active' : '') + '">' + (lamp && lamp.on ? '开' : '关') + '</button></div>' +
      '<div class="row"><span>亮度</span><span id="lamp-val">' + Math.round((lamp ? lamp.brightness : 0.8) * 100) + '%</span></div>' +
      '<input id="lamp-range" type="range" min="0" max="100" value="' + Math.round((lamp ? lamp.brightness : 0.8) * 100) + '">' +
      '<p class="note">夜间（黄昏/雨夜/夜晚）路灯自动开启；点灯杆或灯泡也能选中。亮度只影响这一盏。</p>'
    );
    const toggle = $('lamp-toggle');
    const range = $('lamp-range');
    const val = $('lamp-val');
    toggle.addEventListener('click', () => {
      if (!lamp) return;
      lamp.on = !lamp.on;
      toggle.classList.toggle('active', lamp.on);
      toggle.textContent = lamp.on ? '开' : '关';
      lamp.head.material.emissiveIntensity = lamp.on ? 2 : 0;
      lamp.glow.material.opacity = lamp.on ? 0.7 : 0;
      lamp.pool.material.opacity = lamp.on ? 0.5 : 0;
    });
    range.addEventListener('input', () => {
      if (!lamp) return;
      lamp.brightness = Number(range.value) / 100;
      val.textContent = range.value + '%';
    });
  }

  function openWater(node) {
    openPanel(
      '<h2>亲水平台 · OBJ-03</h2><div class="sub">桥南岸 · 水位与流速控制</div>' +
      '<div class="row"><span>水位</span><span class="seg">' +
      '<button id="water-normal" class="' + (state.flood ? '' : 'active') + '">常态</button>' +
      '<button id="water-flood" class="' + (state.flood ? 'active' : '') + '">汛期</button></span></div>' +
      '<div class="row"><span>流速</span><span id="flow-val">' + waterState.targetFlow.toFixed(1) + ' m/s</span></div>' +
      '<input id="flow-range" type="range" min="8" max="25" value="' + Math.round(waterState.targetFlow * 10) + '">' +
      '<p class="note">常态水位 EL 0，汛期 +2.40 m。切换后水面、水色与流速同步变化，岸边警示灯转红。</p>'
    );
    $('water-normal').addEventListener('click', () => setFlood(false));
    $('water-flood').addEventListener('click', () => setFlood(true));
    const range = $('flow-range');
    range.addEventListener('input', () => {
      waterState.targetFlow = Number(range.value) / 10;
      $('flow-val').textContent = waterState.targetFlow.toFixed(1) + ' m/s';
    });
  }

  function openGenericNode(node) {
    openPanel(
      '<h2>' + node.name + '</h2><div class="sub">' + node.nodeId + ' · ' + node.category + '</div>' +
      '<dl class="kv"><dt>触发</dt><dd>' + node.trigger + '</dd>' +
      '<dt>反馈</dt><dd>' + node.feedback + '</dd>' +
      '<dt>状态</dt><dd>' + (node.enabled ? '启用' : '停用') + '</dd></dl>' +
      (node.params ? '<pre class="note" style="white-space:pre-wrap">' + JSON.stringify(node.params, null, 2) + '</pre>' : '')
    );
  }

  const toast = $('toast');
  let toastTimer = 0;
  function showToast(text, ms) {
    toast.textContent = text;
    toast.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.classList.add('hidden'), ms || 4200);
  }

  function setFlood(on) {
    state.flood = on;
    waterState.target = on ? 2.44 : 0.04;
    waterState.targetSpread = on ? 2.7 : 1;
    waterState.targetFlow = on ? 2.5 : 0.8;
    waterState.targetColor.set(on ? '#6b6146' : '#24506b');
    $('flood-btn').classList.toggle('active', on);
    $('flood-btn').classList.toggle('flood', on);
    if (on) showToast('汛期模拟：水位 +2.40 m，滨河步道与亲水平台封闭');
    const normal = $('water-normal'), flood = $('water-flood');
    if (normal && flood) {
      normal.classList.toggle('active', !on);
      flood.classList.toggle('active', on);
    }
  }

  function setTime(name) {
    state.hourMode = false;
    state.time = name;
    if (HOUR_OF[name] != null) state.hour = HOUR_OF[name];
    syncHourUI();
    document.querySelectorAll('#time-group button').forEach((b) => b.classList.toggle('active', b.dataset.time === name));
    refreshEnv();
  }

  function setWeather(name) {
    state.weather = name;
    document.querySelectorAll('#weather-group button').forEach((b) => b.classList.toggle('active', b.dataset.weather === name));
    refreshEnv();
  }

  document.querySelectorAll('#time-group button').forEach((b) => b.addEventListener('click', () => setTime(b.dataset.time)));
  function setHour(h) {
    state.hourMode = true;
    state.hour = ((h % 24) + 24) % 24;
    document.querySelectorAll('#time-group button').forEach((b) => b.classList.remove('active'));
    syncHourUI();
    refreshEnv();
  }
  if (hourInput) hourInput.addEventListener('input', () => setHour(parseFloat(hourInput.value)));
  document.querySelectorAll('#weather-group button').forEach((b) => b.addEventListener('click', () => setWeather(b.dataset.weather)));

  $('traffic-btn').addEventListener('click', () => {
    state.traffic = !state.traffic;
    carMesh.visible = state.traffic;
    $('traffic-btn').classList.toggle('active', state.traffic);
  });

  $('flood-btn').addEventListener('click', () => setFlood(!state.flood));

  $('nightshow-btn').addEventListener('click', () => {
    state.nightShow = !state.nightShow;
    $('nightshow-btn').classList.toggle('active', state.nightShow);
    if (state.nightShow) {
      state.nightShowStart = performance.now();
      setTime('night');
      showToast('夜景模式：建筑内光与路灯依次点亮');
    } else {
      setTime('noon');
    }
  });

  $('reset-btn').addEventListener('click', () => {
    setMode('persp');
    orbit.target.copy(HOME.target);
    orbit.yaw = HOME.yaw;
    orbit.pitch = HOME.pitch;
    orbit.dist = HOME.dist;
    updatePersp();
  });

  const CAM_BUTTONS = {
    ortho: () => { setMode('ortho'); orbit.target.set(0, 0, 0); updateOrtho(); },
  };
  CITY.cameras.forEach((cam) => {
    if (cam.type === 'BoardOrtho' || cam.type === 'BoardPersp' || cam.type === 'JumpPersp') {
      CAM_BUTTONS[cam.id] = () => flyTo(cam);
    }
  });
  document.querySelectorAll('#cams button').forEach((btn) => {
    btn.addEventListener('click', () => {
      const key = btn.dataset.cam;
      if (key === 'ortho') setMode('ortho');
      else flyTo(CITY.cameras.find((c) => c.id === key));
      updateCamButtons(key);
    });
  });
  function updateCamButtons(activeKey) {
    document.querySelectorAll('#cams button').forEach((b) => {
      if (activeKey) b.classList.toggle('active', b.dataset.cam === activeKey);
    });
  }

  // ---------------------------------------------------------------- 循环
  const clock = new THREE.Clock();
  const carDummy = new THREE.Object3D();
  const carShadowDummy = new THREE.Object3D();
  const carLightDummy = new THREE.Object3D();
  const pedDummy = new THREE.Object3D();
  const pedHeadDummy = new THREE.Object3D();
  const qTilt = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), -Math.PI / 2);
  let elapsed = 0;
  let hideLoading = false;

  function frame() {
    const dt = Math.min(clock.getDelta(), 0.05);
    elapsed += dt;
    const now = performance.now();

    updateFlight(dt);
    if (camTween) {
      camTween.t = Math.min(1, camTween.t + dt / camTween.dur);
      const e = smoothstep(0, 1, camTween.t);
      orbit.target.lerpVectors(camTween.fromT, camTween.toT, e);
      orbit.dist = lerp(camTween.fromD, camTween.toD, e);
      orbit.pitch = lerp(camTween.fromP, camTween.toP, e);
      updatePersp();
      if (camTween.t >= 1) camTween = null;
    }
    if (mode === 'persp' && !flight) {
      // orbit 在交互时直接更新；这里不重复计算
    }

    updateEnvironment(dt, now);

    // 车流
    if (state.traffic) {
      cars.forEach((car, i) => {
        let hold = false;
        const signalIdx = car.road.id === 'R3' ? 0 : car.road.id === 'R4' ? 1 : -1;
        if (signalIdx >= 0) {
          const a0 = car.road.points[0], b0 = car.road.points[car.road.points.length - 1];
          const t0 = car.dir > 0 ? car.s : 1 - car.s;
          const py0 = lerp(a0.y, b0.y, t0);
          const cycle = (elapsed + signalIdx * 12) % 24;
          const red = cycle < 10 || cycle >= 22;
          const goingY = (b0.y - a0.y) * car.dir;
          const toCross = -10 - py0;
          hold = red && Math.abs(toCross) < 18 && goingY * toCross > 0;
        }
        if (!hold) car.s += (car.speed * dt * car.dir) / car.roadLength;
        if (car.s > 1) car.s -= 1;
        if (car.s < 0) car.s += 1;
        const a = car.road.points[0], b = car.road.points[car.road.points.length - 1];
        const dx = b.x - a.x, dy = b.y - a.y;
        const len = Math.hypot(dx, dy) || 1;
        const t = car.dir > 0 ? car.s : 1 - car.s;
        const px = lerp(a.x, b.x, t), py = lerp(a.y, b.y, t);
        const nx = -dy / len, ny = dx / len;
        const x = px + nx * car.lane, y = py + ny * car.lane;
        const el = lerp(a.el, b.el, t);
        carDummy.position.set(x, el + 0.14, -y);
        const heading = new THREE.Vector3(dx / len * car.dir, 0, -dy / len * car.dir);
        carDummy.quaternion.setFromUnitVectors(new THREE.Vector3(1, 0, 0), heading);
        carDummy.updateMatrix();
        carMesh.setMatrixAt(i, carDummy.matrix);
        if (carShadowMesh) {
          carShadowDummy.position.set(x, el + 0.135, -y);
          carShadowDummy.quaternion.copy(carDummy.quaternion).multiply(qTilt);
          carShadowDummy.updateMatrix();
          carShadowMesh.setMatrixAt(i, carShadowDummy.matrix);
        }
        if (carHeadMesh) {
          carLightDummy.quaternion.copy(carDummy.quaternion);
          carLightDummy.position.set(x + heading.x * 2.24, el + 0.72, -y + heading.z * 2.24);
          carLightDummy.updateMatrix();
          carHeadMesh.setMatrixAt(i, carLightDummy.matrix);
          carLightDummy.position.set(x - heading.x * 2.24, el + 0.7, -y - heading.z * 2.24);
          carLightDummy.updateMatrix();
          carTailMesh.setMatrixAt(i, carLightDummy.matrix);
        }
      });
      carMesh.instanceMatrix.needsUpdate = true;
      if (carShadowMesh) carShadowMesh.instanceMatrix.needsUpdate = true;
      if (carHeadMesh) {
        carHeadMesh.instanceMatrix.needsUpdate = true;
        carTailMesh.instanceMatrix.needsUpdate = true;
        const nf = clamp(envCur.stars, 0, 1);
        const f = 0.55 + 0.45 * nf;
        carHeadMesh.material.color.setRGB(1 * f, 0.95 * f, 0.78 * f);
        carTailMesh.material.color.setRGB(1 * f, 0.24 * f, 0.2 * f);
      }
      if (busMesh) {
        buses.forEach((bus, i) => {
          let hold = false;
          const signalIdx = bus.road.id === 'R3' ? 0 : bus.road.id === 'R4' ? 1 : -1;
          if (signalIdx >= 0) {
            const a0 = bus.road.points[0], b0 = bus.road.points[bus.road.points.length - 1];
            const t0 = bus.dir > 0 ? bus.s : 1 - bus.s;
            const py0 = lerp(a0.y, b0.y, t0);
            const cycle = (elapsed + signalIdx * 12) % 24;
            const red = cycle < 10 || cycle >= 22;
            const goingY = (b0.y - a0.y) * bus.dir;
            const toCross = -10 - py0;
            hold = red && Math.abs(toCross) < 18 && goingY * toCross > 0;
          }
          if (!hold) bus.s += (bus.speed * dt * bus.dir) / bus.roadLength;
          if (bus.s > 1) bus.s -= 1;
          if (bus.s < 0) bus.s += 1;
          const a = bus.road.points[0], b = bus.road.points[bus.road.points.length - 1];
          const dx = b.x - a.x, dy = b.y - a.y;
          const len = Math.hypot(dx, dy) || 1;
          const t = bus.dir > 0 ? bus.s : 1 - bus.s;
          const px = lerp(a.x, b.x, t), py = lerp(a.y, b.y, t);
          const nx = -dy / len, ny = dx / len;
          const x = px + nx * bus.lane, y = py + ny * bus.lane;
          const el = lerp(a.el, b.el, t);
          carDummy.position.set(x, el + 0.16, -y);
          carDummy.quaternion.setFromUnitVectors(new THREE.Vector3(1, 0, 0), new THREE.Vector3(dx / len * bus.dir, 0, -dy / len * bus.dir));
          carDummy.updateMatrix();
          busMesh.setMatrixAt(i, carDummy.matrix);
          busBandMesh.setMatrixAt(i, carDummy.matrix);
        });
        busMesh.instanceMatrix.needsUpdate = true;
        busBandMesh.instanceMatrix.needsUpdate = true;
      }
    }

    trafficLights.forEach((light) => {
      const cycle = (elapsed + light.offset) % 24;
      const state = cycle < 10 ? 0 : (cycle < 22 ? 2 : 1);
      light.mats.forEach((mat, i) => { mat.emissiveIntensity = i === state ? 1.6 : 0.05; });
    });

    // 行人
    if (pedMesh) {
      const pick = new THREE.Vector3(1, 0, 0);
      peds.forEach((ped, i) => {
        ped.s += (ped.speed * dt * ped.dir) / ped.len;
        if (ped.s > 1) ped.s -= 1;
        if (ped.s < 0) ped.s += 1;
        const t = ped.dir > 0 ? ped.s : 1 - ped.s;
        const dx = ped.b.x - ped.a.x, dy = ped.b.y - ped.a.y;
        const nx = -dy / ped.len, ny = dx / ped.len;
        const x = lerp(ped.a.x, ped.b.x, t) + nx * ped.lane;
        const y = lerp(ped.a.y, ped.b.y, t) + ny * ped.lane;
        const el = lerp(ped.a.el, ped.b.el, t);
        const bob = Math.sin(elapsed * 5.2 + ped.phase) * 0.035;
        pedDummy.position.set(x, el + 0.62 + bob, -y);
        const heading = new THREE.Vector3((dx / ped.len) * ped.dir, 0, (-dy / ped.len) * ped.dir);
        pedDummy.quaternion.setFromUnitVectors(pick, heading);
        pedDummy.updateMatrix();
        pedMesh.setMatrixAt(i, pedDummy.matrix);
        pedHeadDummy.position.set(x, el + 1.34 + bob, -y);
        pedHeadDummy.quaternion.copy(pedDummy.quaternion);
        pedHeadDummy.updateMatrix();
        pedHeadMesh.setMatrixAt(i, pedHeadDummy.matrix);
      });
      pedMesh.instanceMatrix.needsUpdate = true;
      pedHeadMesh.instanceMatrix.needsUpdate = true;
    }

    // 雨
    if (rain.visible) {
      const pos = rain.geometry.attributes.position;
      for (let i = 0; i < RAIN_COUNT; i++) {
        pos.array[i * 3 + 1] -= dt * 160;
        if (pos.array[i * 3 + 1] < 0) pos.array[i * 3 + 1] += 900;
      }
      pos.needsUpdate = true;
    }

    treeSway.value += dt;
    aviationMat.emissiveIntensity = 0.35 + 0.35 * (0.5 + 0.5 * Math.sin(elapsed * 1.6));
    bridgeLampMat.emissiveIntensity = 0.12 + envCur.lamp * 2.2;
    mists.forEach((sp) => { sp.position.x += dt * 3.5; if (sp.position.x > 2250) sp.position.x = -2250; });
    const mistBase = state.weather === 'mist' ? 0.07 : (state.weather === 'drizzle' ? 0.05 : 0.03);
    mists.forEach((sp, i) => { sp.material.opacity = mistBase * (0.7 + 0.3 * Math.sin(elapsed * 0.25 + i)); });
    const cloudBase = state.weather === 'cloudy' ? 0.55 : (state.weather === 'drizzle' ? 0.36 : (state.weather === 'mist' ? 0.18 : 0.38));
    clouds.forEach((sp) => {
      sp.lookAt(activeCam.position);
      sp.position.x += sp.userData.vx * dt * 6;
      if (sp.position.x > 2950) sp.position.x = -2950;
      sp.material.opacity = cloudBase * clamp(envCur.sun * 1.6, 0, 1);
    });
    if (facadeFrames) facadeFrames.visible = activeCam.position.distanceTo(new THREE.Vector3(-1500, 0, -560)) < 2200;


    fillerMatLow.emissiveIntensity = envCur.windows * 1.15;
    fillerMatTall.emissiveIntensity = envCur.windows * 1.15;
    storefrontMat.emissiveIntensity = envCur.windows * 1.1;

    // 近处路灯的真实照明：按距离选 3 盏，夜间/黄昏渐亮
    if (lampLights.length) {
      const cam = activeCam.position;
      const near = lamps
        .map((lamp) => ({ lamp: lamp, d: (lamp.x + 0.7 - cam.x) ** 2 + (-lamp.y - cam.z) ** 2 }))
        .sort((a, b) => a.d - b.d);
      for (let i = 0; i < lampLights.length; i++) {
        const light = lampLights[i];
        const item = near[i];
        if (!item || envCur.lamp < 0.04) { light.intensity = 0; continue; }
        const lamp = item.lamp;
        light.position.set(lamp.x + 0.7, lamp.base + 9.0, -lamp.y);
        light.intensity = envCur.lamp * (lamp.on ? lamp.brightness : 0) * 180;
      }
    }
    foams.forEach((mesh) => { mesh.position.y = waterState.level + 0.06; });
    foamTex.offset.x -= dt * 0.02 * waterState.flow;
    waterMaterial.normalMap.offset.x -= dt * 0.010 * waterState.flow;
    waterMaterial.normalMap.offset.y += dt * 0.003;
    if (envDirty) refreshEnvironment();

    // 悬停标签随距离缩放，保持屏幕尺寸稳定
    if (hoverLabel.visible) {
      const hd = activeCam.position.distanceTo(hoverLabel.position);
      const hs = clamp(hd * 0.075, 16, 240);
      hoverLabel.scale.set(hs, hs * 0.25, 1);
    }
    if (selRing.visible) {
      selRing.material.opacity = 0.72 + Math.sin(elapsed * 3.2) * 0.16;
    }
    updatePanelAnchor();
    updateHud(dt);

    // 分区标签：近景淡出，避免大牌子糊脸
    zoneLabels.forEach((sprite) => {
      const d = activeCam.position.distanceTo(sprite.position);
      sprite.material.opacity = clamp((d - 520) / 720, 0.03, 0.92) * (selectedObj ? 0.35 : 1);
    });

    // 锚点浮动
    markers.forEach((m) => {
      const bob = Math.sin(elapsed * 1.6 + m.group.userData.phase) * 3;
      m.gem.position.y = 22 + bob;
      m.gem.rotation.y += dt * 0.9;
    });

    compMat.uniforms.strength.value = 0.78 * (1 - envCur.stars * 0.42);
    renderBloom();
    if (hudOn && !hudPrimed) { hudPrimed = true; updateHud(0.6); }

    if (!hideLoading) {
      hideLoading = true;
      $('loading').classList.add('done');
    }
    requestAnimationFrame(frame);
  }

  cars.forEach((car) => {
    const a = car.road.points[0], b = car.road.points[car.road.points.length - 1];
    car.roadLength = Math.hypot(b.x - a.x, b.y - a.y);
  });

  const params = new URLSearchParams(window.location.search);
  const bloomEnabled = params.get('bloom') !== '0';
  const ssaoEnabled = false;
  if (TIMES[params.get('time')]) setTime(params.get('time'));
  if (params.has('hour')) setHour(parseFloat(params.get('hour')));
  if (WEATHERS[params.get('weather')]) setWeather(params.get('weather'));
  if (params.get('flood') === '1') setFlood(true);
  if (params.get('open')) {
    setTimeout(() => openNode(params.get('open'), { frame: !params.get('view'), instant: true }), 30);
  }
  if (params.get('hud') === '1') {
    hudOn = true;
    hudEl.classList.remove('hidden');
  }
  const viewParam = params.get('view');
  if (viewParam === 'ortho') {
    setMode('ortho');
  } else if (viewParam) {
    const cam = CITY.cameras.find((c) => c.id === viewParam);
    if (cam) {
      flyTo(cam);
      if (flight) flight.dur = 0.01;
    }
  }

  refreshEnv();
  // 首帧前同步烘焙环境贴图并给云层初值，保证无头/首屏即有玻璃与水面反射、云可见
  refreshEnvironment();
  const _cloudBase = state.weather === 'cloudy' ? 0.55 : (state.weather === 'drizzle' ? 0.36 : (state.weather === 'mist' ? 0.18 : 0.38));
  clouds.forEach((sp) => { sp.lookAt(activeCam.position); sp.material.opacity = _cloudBase * clamp(envCur.sun * 1.6, 0, 1); });
  if (params.has('time') || params.has('weather') || params.has('flood') || params.has('hour')) {
    envCur.sunI = envTgt.sunI; envCur.hemi = envTgt.hemi;
    envCur.fogNear = envTgt.fogNear; envCur.fogFar = envTgt.fogFar;
    envCur.exposure = envTgt.exposure; envCur.lamp = envTgt.lamp;
    envCur.windows = envTgt.windows; envCur.stars = envTgt.stars;
    envCur.sunEl = envTgt.sunEl; envCur.sunAz = envTgt.sunAz;
    envCur.skyTop.copy(envTgt.skyTop); envCur.horizon.copy(envTgt.horizon);
    envCur.sunColor.copy(envTgt.sunColor); envCur.fogColor.copy(envTgt.fogColor);
    envCur.ground.copy(envTgt.ground);
    waterState.level = waterState.target; waterState.spread = waterState.targetSpread;
    waterState.flow = waterState.targetFlow; waterState.color.copy(waterState.targetColor);
  }
  updatePersp();
  updateCamButtons(null);
  requestAnimationFrame(frame);
})();
