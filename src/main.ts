import * as THREE from 'three';

type PipeMode = 'water' | 'thermal';

interface SimulationOptions {
  target?: number;
  onUpdate?: (pressure: number) => void;
  onComplete?: () => void;
}

class RenderTargetPair {
  public read: THREE.WebGLRenderTarget;
  public write: THREE.WebGLRenderTarget;

  constructor(read: THREE.WebGLRenderTarget, write: THREE.WebGLRenderTarget) {
    this.read = read;
    this.write = write;
  }

  swap(): void {
    const tmp = this.read;
    this.read = this.write;
    this.write = tmp;
  }
}

class FluidPipeSimulation {
  private readonly simWidth = 512;
  private readonly simHeight = 192;
  private readonly deltaTime = 1 / 60;
  private readonly viscosity = 0.00012;
  private readonly dyeDissipation = 0.0015;
  private readonly pipeLength = 4.6;
  private readonly pipeRadius = 0.55;
  private readonly particleResolution = 256; // sqrt of particle count (~65k)

  private renderer: THREE.WebGLRenderer;
  private scene: THREE.Scene;
  private camera: THREE.PerspectiveCamera;
  private offscreenScene: THREE.Scene;
  private offscreenCamera: THREE.OrthographicCamera;
  private fullscreenMesh: THREE.Mesh;

  private velocity: RenderTargetPair;
  private pressure: RenderTargetPair;
  private dye: RenderTargetPair;
  private particlePositions: RenderTargetPair;
  private divergence: THREE.WebGLRenderTarget;
  private stress: THREE.WebGLRenderTarget;

  private advectMaterial: THREE.ShaderMaterial;
  private diffuseMaterial: THREE.ShaderMaterial;
  private divergenceMaterial: THREE.ShaderMaterial;
  private jacobiMaterial: THREE.ShaderMaterial;
  private gradientMaterial: THREE.ShaderMaterial;
  private stressMaterial: THREE.ShaderMaterial;
  private velocityForceMaterial: THREE.ShaderMaterial;
  private dyeForceMaterial: THREE.ShaderMaterial;
  private particleAdvectMaterial: THREE.ShaderMaterial;

  private pipeMaterial: THREE.ShaderMaterial;
  private particleMaterial: THREE.ShaderMaterial;

  private pipeGroup: THREE.Group;
  private fluidShell: THREE.Mesh;
  private particlePoints: THREE.Points;

  private pointer = new THREE.Vector2(0.5, 0.5);
  private previousPointer = new THREE.Vector2(0.5, 0.5);
  private injecting = false;
  private orbiting = false;

  private cameraTheta = Math.PI * 0.18;
  private cameraPhi = Math.PI * 0.42;
  private cameraRadius = 5.2;

  private pumpStrength = 0;
  private pumpTarget = 0;
  private pumpActive = false;

  private animationActive = false;
  private animationTime = 0;
  private animationDuration = 2.4;
  private basePressureValue = 3.8;
  private targetPressureValue = 4.4;
  private currentPressureValue = 3.8;

  private callbacks: SimulationOptions | null = null;

  private requestId: number | null = null;
  private destroyed = false;

  constructor(private readonly container: HTMLElement) {
    this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'high-performance' });
    if (!this.renderer.capabilities.isWebGL2) {
      throw new Error('WebGL2 is required for the fluid simulation.');
    }

    this.renderer.setClearColor(0x000000, 0);
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.1;
    this.renderer.autoClear = false;
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));

    Object.assign(this.renderer.domElement.style, {
      position: 'absolute',
      inset: '0',
      width: '100%',
      height: '100%',
      display: 'block'
    });

    this.container.appendChild(this.renderer.domElement);

    this.scene = new THREE.Scene();
    this.scene.fog = new THREE.FogExp2('#02060d', 0.22);

    this.camera = new THREE.PerspectiveCamera(40, 1, 0.1, 50);
    this.updateCamera();

    this.offscreenScene = new THREE.Scene();
    this.offscreenCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    this.fullscreenMesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.MeshBasicMaterial({ color: 0 }));
    this.offscreenScene.add(this.fullscreenMesh);

    this.velocity = this.createRenderTargetPair(this.simWidth, this.simHeight);
    this.pressure = this.createRenderTargetPair(this.simWidth, this.simHeight);
    this.dye = this.createRenderTargetPair(this.simWidth, this.simHeight);
    this.particlePositions = this.createRenderTargetPair(this.particleResolution, this.particleResolution);
    this.divergence = this.createRenderTarget(this.simWidth, this.simHeight);
    this.stress = this.createRenderTarget(this.simWidth, this.simHeight);

    this.advectMaterial = this.createAdvectMaterial();
    this.diffuseMaterial = this.createDiffuseMaterial();
    this.divergenceMaterial = this.createDivergenceMaterial();
    this.jacobiMaterial = this.createJacobiMaterial();
    this.gradientMaterial = this.createGradientMaterial();
    this.stressMaterial = this.createStressMaterial();
    this.velocityForceMaterial = this.createForceMaterial(true);
    this.dyeForceMaterial = this.createForceMaterial(false);
    this.particleAdvectMaterial = this.createParticleAdvectMaterial();

    this.pipeMaterial = this.createPipeMaterial();
    this.particleMaterial = this.createParticleMaterial();

    this.pipeGroup = new THREE.Group();
    this.createPipeGeometry();
    this.createParticles();
    this.scene.add(this.pipeGroup);
    this.scene.add(this.particlePoints);

    this.seedSimulationTextures();
    this.attachEvents();
    this.handleResize();
    window.addEventListener('resize', this.handleResize);

    this.step();
  }

  destroy(): void {
    this.destroyed = true;
    if (this.requestId !== null) cancelAnimationFrame(this.requestId);
    window.removeEventListener('resize', this.handleResize);
    this.container.removeEventListener('pointerdown', this.pointerDown);
    this.container.removeEventListener('pointermove', this.pointerMove);
    this.container.removeEventListener('pointerup', this.pointerUp);
    this.container.removeEventListener('pointerleave', this.pointerUp);
    this.container.removeEventListener('wheel', this.onWheel, { passive: false } as EventListenerOptions);
    this.container.removeChild(this.renderer.domElement);
  }

  start(options: SimulationOptions = {}): void {
    this.callbacks = options;
    this.targetPressureValue = options.target ?? 4.4;
    this.animationTime = 0;
    this.animationActive = true;
    this.pumpTarget = 1;
    this.pumpActive = true;
  }

  setMode(_mode: PipeMode): void {
    // Thermal tone toggling removed; method kept for compatibility.
  }

  setPumpActive(active: boolean): void {
    this.pumpActive = active;
    this.pumpTarget = active ? 1 : 0;
  }

  private attachEvents(): void {
    this.container.addEventListener('pointerdown', this.pointerDown);
    this.container.addEventListener('pointermove', this.pointerMove);
    this.container.addEventListener('pointerup', this.pointerUp);
    this.container.addEventListener('pointerleave', this.pointerUp);
    this.container.addEventListener('wheel', this.onWheel, { passive: false });
  }

  private pointerDown = (event: PointerEvent) => {
    this.updatePointer(event);
    if (event.shiftKey) {
      this.injecting = true;
    } else {
      this.orbiting = true;
      this.previousPointer.set(event.clientX, event.clientY);
    }
    this.container.setPointerCapture(event.pointerId);
  };

  private pointerMove = (event: PointerEvent) => {
    if (!this.injecting && !this.orbiting) return;
    if (this.injecting) {
      const prev = this.pointer.clone();
      this.updatePointer(event);
      const force = this.pointer.clone().sub(prev).multiplyScalar(18);
      this.sprayFluid(this.pointer, force, 0.06);
    } else if (this.orbiting) {
      const dx = event.clientX - this.previousPointer.x;
      const dy = event.clientY - this.previousPointer.y;
      this.previousPointer.set(event.clientX, event.clientY);
      this.cameraTheta -= dx * 0.004;
      this.cameraPhi = THREE.MathUtils.clamp(this.cameraPhi - dy * 0.004, 0.12, Math.PI / 2.2);
      this.updateCamera();
    }
  };

  private pointerUp = (event: PointerEvent) => {
    this.injecting = false;
    this.orbiting = false;
    try {
      this.container.releasePointerCapture(event.pointerId);
    } catch (error) {
      /* noop */
    }
  };

  private onWheel = (event: WheelEvent) => {
    event.preventDefault();
    this.cameraRadius = THREE.MathUtils.clamp(this.cameraRadius + event.deltaY * 0.0015, 3.6, 9.2);
    this.updateCamera();
  };

  private updatePointer(event: PointerEvent): void {
    const rect = this.container.getBoundingClientRect();
    this.pointer.set((event.clientX - rect.left) / rect.width, 1 - (event.clientY - rect.top) / rect.height);
    this.pointer.clamp(new THREE.Vector2(0, 0), new THREE.Vector2(1, 1));
  }

  private updateCamera(): void {
    const phi = this.cameraPhi;
    const theta = this.cameraTheta;
    const radius = this.cameraRadius;
    const x = radius * Math.sin(phi) * Math.cos(theta);
    const y = radius * Math.cos(phi);
    const z = radius * Math.sin(phi) * Math.sin(theta);
    this.camera.position.set(x, y, z);
    this.camera.lookAt(0, 0, 0);
  }

  private handleResize = () => {
    const rect = this.container.getBoundingClientRect();
    const width = rect.width || 1;
    const height = rect.height || 1;
    this.renderer.setSize(width, height, false);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
  };

  private step = () => {
    if (this.destroyed) return;
    this.applyPumpFlow();

    this.advect(this.velocity, this.velocity.read, this.viscosity * 0.0);
    this.diffuse(this.velocity);
    this.computeDivergence();
    this.solvePressure();
    this.subtractGradient();
    this.advect(this.dye, this.velocity.read, this.dyeDissipation);
    this.computeStress();
    this.advectParticles();

    this.pipeMaterial.uniforms.dyeTex.value = this.dye.read.texture;
    this.pipeMaterial.uniforms.stressTex.value = this.stress.texture;
    this.particleMaterial.uniforms.posTex.value = this.particlePositions.read.texture;
    this.particleMaterial.uniforms.stressTex.value = this.stress.texture;

    this.pumpStrength += (this.pumpTarget - this.pumpStrength) * 0.05;

    if (this.animationActive) {
      this.animationTime += this.deltaTime;
      const t = THREE.MathUtils.clamp(this.animationTime / this.animationDuration, 0, 1);
      const eased = t * t * (3 - 2 * t);
      this.currentPressureValue = THREE.MathUtils.lerp(this.basePressureValue, this.targetPressureValue, eased);
      this.callbacks?.onUpdate?.(parseFloat(this.currentPressureValue.toFixed(3)));
      if (t >= 1) {
        this.animationActive = false;
        this.callbacks?.onComplete?.();
      }
    } else {
      this.currentPressureValue += (this.basePressureValue + this.pumpStrength * (this.targetPressureValue - this.basePressureValue) - this.currentPressureValue) * 0.03;
      this.callbacks?.onUpdate?.(parseFloat(this.currentPressureValue.toFixed(3)));
    }

    this.renderer.setRenderTarget(null);
    this.renderer.clear(true, true, true);
    this.renderer.render(this.scene, this.camera);

    this.requestId = requestAnimationFrame(this.step);
  };

  private applyPumpFlow(): void {
    if (!this.pumpActive && this.pumpStrength < 0.001) return;
    const force = new THREE.Vector2(0.8 + this.pumpStrength * 1.6, 0);
    this.applyVelocityImpulse(new THREE.Vector2(0.1, 0.5), force, 0.28);
    this.applyDyeImpulse(new THREE.Vector2(0.1, 0.5), new THREE.Color(0.18, 0.35, 0.8), 0.32);
  }

  private sprayFluid(pos: THREE.Vector2, force: THREE.Vector2, radius: number): void {
    this.applyVelocityImpulse(pos, force.multiplyScalar(0.8), radius);
    this.applyDyeImpulse(pos, new THREE.Color(0.15, 0.35, 0.95), radius * 1.2);
  }

  private advect(target: RenderTargetPair, velocity: THREE.WebGLRenderTarget, dissipation: number): void {
    this.advectMaterial.uniforms.resolution.value.set(this.simWidth, this.simHeight);
    this.advectMaterial.uniforms.dt.value = this.deltaTime;
    this.advectMaterial.uniforms.dissipation.value = dissipation;
    this.advectMaterial.uniforms.velocityMap.value = velocity.texture;
    this.advectMaterial.uniforms.quantity.value = target.read.texture;
    this.renderPass(this.advectMaterial, target.write);
    target.swap();
  }

  private diffuse(target: RenderTargetPair): void {
    this.diffuseMaterial.uniforms.resolution.value.set(this.simWidth, this.simHeight);
    this.diffuseMaterial.uniforms.alpha.value = this.viscosity;
    this.diffuseMaterial.uniforms.dt.value = this.deltaTime;
    this.diffuseMaterial.uniforms.inputMap.value = target.read.texture;
    this.renderPass(this.diffuseMaterial, target.write);
    target.swap();
  }

  private computeDivergence(): void {
    this.divergenceMaterial.uniforms.resolution.value.set(this.simWidth, this.simHeight);
    this.divergenceMaterial.uniforms.velocityMap.value = this.velocity.read.texture;
    this.renderPass(this.divergenceMaterial, this.divergence);
  }

  private solvePressure(): void {
    this.renderer.setRenderTarget(this.pressure.read);
    this.renderer.clear(true, true, true);
    this.renderer.setRenderTarget(this.pressure.write);
    this.renderer.clear(true, true, true);

    this.jacobiMaterial.uniforms.resolution.value.set(this.simWidth, this.simHeight);
    this.jacobiMaterial.uniforms.divergenceMap.value = this.divergence.texture;

    for (let i = 0; i < 18; i += 1) {
      this.jacobiMaterial.uniforms.pressureMap.value = this.pressure.read.texture;
      this.renderPass(this.jacobiMaterial, this.pressure.write);
      this.pressure.swap();
    }
  }

  private subtractGradient(): void {
    this.gradientMaterial.uniforms.resolution.value.set(this.simWidth, this.simHeight);
    this.gradientMaterial.uniforms.velocityMap.value = this.velocity.read.texture;
    this.gradientMaterial.uniforms.pressureMap.value = this.pressure.read.texture;
    this.renderPass(this.gradientMaterial, this.velocity.write);
    this.velocity.swap();
  }

  private computeStress(): void {
    this.stressMaterial.uniforms.resolution.value.set(this.simWidth, this.simHeight);
    this.stressMaterial.uniforms.velocityMap.value = this.velocity.read.texture;
    this.renderPass(this.stressMaterial, this.stress);
  }

  private advectParticles(): void {
    this.particleAdvectMaterial.uniforms.resolution.value.set(this.particleResolution, this.particleResolution);
    this.particleAdvectMaterial.uniforms.posMap.value = this.particlePositions.read.texture;
    this.particleAdvectMaterial.uniforms.velocityMap.value = this.velocity.read.texture;
    this.particleAdvectMaterial.uniforms.dt.value = this.deltaTime;
    this.particleAdvectMaterial.uniforms.simResolution.value.set(this.simWidth, this.simHeight);
    const baseFlow = 0.28 + this.pumpStrength * 0.45;
    this.particleAdvectMaterial.uniforms.baseFlow.value = baseFlow;
    this.renderPass(this.particleAdvectMaterial, this.particlePositions.write);
    this.particlePositions.swap();
  }

  private applyVelocityImpulse(position: THREE.Vector2, force: THREE.Vector2, radius: number): void {
    this.velocityForceMaterial.uniforms.resolution.value.set(this.simWidth, this.simHeight);
    this.velocityForceMaterial.uniforms.buffer.value = this.velocity.read.texture;
    this.velocityForceMaterial.uniforms.point.value.copy(position);
    this.velocityForceMaterial.uniforms.force.value.copy(force);
    this.velocityForceMaterial.uniforms.radius.value = radius;
    this.renderPass(this.velocityForceMaterial, this.velocity.write);
    this.velocity.swap();
  }

  private applyDyeImpulse(position: THREE.Vector2, color: THREE.Color, radius: number): void {
    this.dyeForceMaterial.uniforms.resolution.value.set(this.simWidth, this.simHeight);
    this.dyeForceMaterial.uniforms.buffer.value = this.dye.read.texture;
    this.dyeForceMaterial.uniforms.point.value.copy(position);
    this.dyeForceMaterial.uniforms.color.value.copy(color);
    this.dyeForceMaterial.uniforms.radius.value = radius;
    this.renderPass(this.dyeForceMaterial, this.dye.write);
    this.dye.swap();
  }

  private renderPass(material: THREE.ShaderMaterial, target: THREE.WebGLRenderTarget): void {
    this.fullscreenMesh.material = material;
    this.renderer.setRenderTarget(target);
    this.renderer.render(this.offscreenScene, this.offscreenCamera);
    this.renderer.setRenderTarget(null);
  }

  private createRenderTarget(width: number, height: number): THREE.WebGLRenderTarget {
    return new THREE.WebGLRenderTarget(width, height, {
      type: THREE.FloatType,
      format: THREE.RGBAFormat,
      depthBuffer: false,
      stencilBuffer: false,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      wrapS: THREE.ClampToEdgeWrapping,
      wrapT: THREE.ClampToEdgeWrapping
    });
  }

  private createRenderTargetPair(width: number, height: number): RenderTargetPair {
    return new RenderTargetPair(this.createRenderTarget(width, height), this.createRenderTarget(width, height));
  }

  private createAdvectMaterial(): THREE.ShaderMaterial {
    return new THREE.ShaderMaterial({
      uniforms: {
        resolution: { value: new THREE.Vector2(this.simWidth, this.simHeight) },
        dt: { value: this.deltaTime },
        dissipation: { value: 0 },
        velocityMap: { value: null },
        quantity: { value: null }
      },
      vertexShader: `varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position, 1.0); }`,
      fragmentShader: /* glsl */`
        precision highp float;
        varying vec2 vUv;
        uniform sampler2D quantity;
        uniform sampler2D velocityMap;
        uniform vec2 resolution;
        uniform float dt;
        uniform float dissipation;
        void main(){
          vec2 uv = vUv;
          vec2 vel = texture2D(velocityMap, uv).rg;
          vec2 back = uv - dt * vel / vec2(float(${this.simWidth}), float(${this.simHeight}));
          vec4 sample = texture2D(quantity, back);
          gl_FragColor = mix(sample, vec4(0.0), dissipation * dt);
        }
      `,
      depthTest: false,
      depthWrite: false
    });
  }

  private createDiffuseMaterial(): THREE.ShaderMaterial {
    return new THREE.ShaderMaterial({
      uniforms: {
        resolution: { value: new THREE.Vector2(this.simWidth, this.simHeight) },
        inputMap: { value: null },
        alpha: { value: this.viscosity },
        dt: { value: this.deltaTime }
      },
      vertexShader: `varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position, 1.0); }`,
      fragmentShader: /* glsl */`
        precision highp float;
        varying vec2 vUv;
        uniform sampler2D inputMap;
        uniform vec2 resolution;
        uniform float alpha;
        uniform float dt;
        void main(){
          vec2 texel = 1.0 / resolution;
          vec2 c = texture2D(inputMap, vUv).rg;
          vec2 l = texture2D(inputMap, vUv - vec2(texel.x, 0.0)).rg;
          vec2 r = texture2D(inputMap, vUv + vec2(texel.x, 0.0)).rg;
          vec2 b = texture2D(inputMap, vUv - vec2(0.0, texel.y)).rg;
          vec2 a = texture2D(inputMap, vUv + vec2(0.0, texel.y)).rg;
          vec2 diffused = (l + r + b + a + c * (1.0 - 4.0)) / (1.0 + 4.0 * alpha * dt);
          gl_FragColor = vec4(diffused, 0.0, 1.0);
        }
      `,
      depthTest: false,
      depthWrite: false
    });
  }

  private createDivergenceMaterial(): THREE.ShaderMaterial {
    return new THREE.ShaderMaterial({
      uniforms: {
        resolution: { value: new THREE.Vector2(this.simWidth, this.simHeight) },
        velocityMap: { value: null }
      },
      vertexShader: `varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position, 1.0); }`,
      fragmentShader: /* glsl */`
        precision highp float;
        varying vec2 vUv;
        uniform sampler2D velocityMap;
        uniform vec2 resolution;
        void main(){
          vec2 texel = 1.0 / resolution;
          float l = texture2D(velocityMap, vUv - vec2(texel.x, 0.0)).r;
          float r = texture2D(velocityMap, vUv + vec2(texel.x, 0.0)).r;
          float b = texture2D(velocityMap, vUv - vec2(0.0, texel.y)).g;
          float t = texture2D(velocityMap, vUv + vec2(0.0, texel.y)).g;
          float div = 0.5 * ((r - l) + (t - b));
          gl_FragColor = vec4(div, 0.0, 0.0, 1.0);
        }
      `,
      depthTest: false,
      depthWrite: false
    });
  }

  private createJacobiMaterial(): THREE.ShaderMaterial {
    return new THREE.ShaderMaterial({
      uniforms: {
        resolution: { value: new THREE.Vector2(this.simWidth, this.simHeight) },
        pressureMap: { value: null },
        divergenceMap: { value: null }
      },
      vertexShader: `varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position, 1.0); }`,
      fragmentShader: /* glsl */`
        precision highp float;
        varying vec2 vUv;
        uniform sampler2D pressureMap;
        uniform sampler2D divergenceMap;
        uniform vec2 resolution;
        void main(){
          vec2 texel = 1.0 / resolution;
          float l = texture2D(pressureMap, vUv - vec2(texel.x, 0.0)).r;
          float r = texture2D(pressureMap, vUv + vec2(texel.x, 0.0)).r;
          float b = texture2D(pressureMap, vUv - vec2(0.0, texel.y)).r;
          float t = texture2D(pressureMap, vUv + vec2(0.0, texel.y)).r;
          float d = texture2D(divergenceMap, vUv).r;
          float p = (l + r + b + t - d) * 0.25;
          gl_FragColor = vec4(p, 0.0, 0.0, 1.0);
        }
      `,
      depthTest: false,
      depthWrite: false
    });
  }

  private createGradientMaterial(): THREE.ShaderMaterial {
    return new THREE.ShaderMaterial({
      uniforms: {
        resolution: { value: new THREE.Vector2(this.simWidth, this.simHeight) },
        velocityMap: { value: null },
        pressureMap: { value: null }
      },
      vertexShader: `varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position, 1.0); }`,
      fragmentShader: /* glsl */`
        precision highp float;
        varying vec2 vUv;
        uniform sampler2D velocityMap;
        uniform sampler2D pressureMap;
        uniform vec2 resolution;
        void main(){
          vec2 texel = 1.0 / resolution;
          float l = texture2D(pressureMap, vUv - vec2(texel.x, 0.0)).r;
          float r = texture2D(pressureMap, vUv + vec2(texel.x, 0.0)).r;
          float b = texture2D(pressureMap, vUv - vec2(0.0, texel.y)).r;
          float t = texture2D(pressureMap, vUv + vec2(0.0, texel.y)).r;
          vec2 v = texture2D(velocityMap, vUv).rg - 0.5 * vec2(r - l, t - b);
          gl_FragColor = vec4(v, 0.0, 1.0);
        }
      `,
      depthTest: false,
      depthWrite: false
    });
  }

  private createStressMaterial(): THREE.ShaderMaterial {
    return new THREE.ShaderMaterial({
      uniforms: {
        resolution: { value: new THREE.Vector2(this.simWidth, this.simHeight) },
        velocityMap: { value: null }
      },
      vertexShader: `varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position, 1.0); }`,
      fragmentShader: /* glsl */`
        precision highp float;
        varying vec2 vUv;
        uniform sampler2D velocityMap;
        uniform vec2 resolution;
        float clamp01(float v){ return clamp(v, 0.0, 1.0); }
        void main(){
          vec2 texel = 1.0 / resolution;
          float uL = texture2D(velocityMap, vUv - vec2(texel.x, 0.0)).r;
          float uR = texture2D(velocityMap, vUv + vec2(texel.x, 0.0)).r;
          float vB = texture2D(velocityMap, vUv - vec2(0.0, texel.y)).g;
          float vT = texture2D(velocityMap, vUv + vec2(0.0, texel.y)).g;
          float uB = texture2D(velocityMap, vUv - vec2(0.0, texel.y)).r;
          float uT = texture2D(velocityMap, vUv + vec2(0.0, texel.y)).r;
          float vL = texture2D(velocityMap, vUv - vec2(texel.x, 0.0)).g;
          float vR = texture2D(velocityMap, vUv + vec2(texel.x, 0.0)).g;

          float du_dx = 0.5 * (uR - uL);
          float dv_dy = 0.5 * (vT - vB);
          float du_dy = 0.5 * (uT - uB);
          float dv_dx = 0.5 * (vR - vL);

          float sxx = du_dx;
          float syy = dv_dy;
          float sxy = 0.5 * (du_dy + dv_dx);
          float twoS = 2.0 * (sxx * sxx + syy * syy + 2.0 * sxy * sxy);
          float sigma = sqrt(max(twoS, 0.0));
          gl_FragColor = vec4(sigma, 0.0, 0.0, 1.0);
        }
      `,
      depthTest: false,
      depthWrite: false
    });
  }

  private createForceMaterial(isVelocity: boolean): THREE.ShaderMaterial {
    return new THREE.ShaderMaterial({
      uniforms: {
        resolution: { value: new THREE.Vector2(this.simWidth, this.simHeight) },
        buffer: { value: null },
        point: { value: new THREE.Vector2(0.5, 0.5) },
        force: { value: new THREE.Vector2(0, 0) },
        radius: { value: 0.05 },
        color: { value: new THREE.Color(0.2, 0.4, 1.0) },
        isVelocity: { value: isVelocity ? 1 : 0 }
      },
      vertexShader: `varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position, 1.0); }`,
      fragmentShader: /* glsl */`
        precision highp float;
        varying vec2 vUv;
        uniform sampler2D buffer;
        uniform vec2 point;
        uniform vec2 force;
        uniform float radius;
        uniform vec3 color;
        uniform int isVelocity;
        void main(){
          vec4 base = texture2D(buffer, vUv);
          float dist = distance(vUv, point);
          float influence = exp(-pow(dist / radius, 2.0));
          if(isVelocity == 1){
            base.rg += force * influence;
          } else {
            base.rgb = mix(base.rgb, color, influence * 0.65);
            base.a = max(base.a, influence);
          }
          gl_FragColor = base;
        }
      `,
      depthTest: false,
      depthWrite: false
    });
  }

  private createParticleAdvectMaterial(): THREE.ShaderMaterial {
    return new THREE.ShaderMaterial({
      uniforms: {
        resolution: { value: new THREE.Vector2(this.particleResolution, this.particleResolution) },
        posMap: { value: null },
        velocityMap: { value: null },
        dt: { value: this.deltaTime },
        simResolution: { value: new THREE.Vector2(this.simWidth, this.simHeight) },
        baseFlow: { value: 0.35 }
      },
      vertexShader: `varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position, 1.0); }`,
      fragmentShader: /* glsl */`
        precision highp float;
        varying vec2 vUv;
        uniform sampler2D posMap;
        uniform sampler2D velocityMap;
        uniform vec2 simResolution;
        uniform float dt;
        uniform float baseFlow;
        void main(){
          vec4 p = texture2D(posMap, vUv);
          vec2 uv = p.xy;
          vec2 vel = texture2D(velocityMap, uv).rg;
          vec2 next = uv + dt * vel / simResolution + vec2(baseFlow * dt, 0.0);
          next = mod(next + 1.0, 1.0);
          gl_FragColor = vec4(next, 0.0, 1.0);
        }
      `,
      depthTest: false,
      depthWrite: false
    });
  }

  private createPipeMaterial(): THREE.ShaderMaterial {
    return new THREE.ShaderMaterial({
      uniforms: {
        dyeTex: { value: null },
        stressTex: { value: null }
      },
      vertexShader: `varying vec2 vUv;
        void main(){
          vUv = vec2(uv.y, uv.x);
          gl_Position = projectionMatrix * viewMatrix * modelMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: /* glsl */`
        precision highp float;
        varying vec2 vUv;
        uniform sampler2D dyeTex;
        uniform sampler2D stressTex;
        void main(){
          vec2 sampleUv = vec2(fract(vUv.x), fract(vUv.y));
          vec3 dye = texture2D(dyeTex, sampleUv).rgb;
          float stress = texture2D(stressTex, sampleUv).r;
          float lift = smoothstep(0.1, 0.8, stress) * 0.12;
          vec3 color = clamp(dye + vec3(lift), 0.0, 1.0);
          gl_FragColor = vec4(color, 0.58);
        }
      `,
      side: THREE.DoubleSide,
      transparent: true,
      depthWrite: false
    });
  }

  private createParticleMaterial(): THREE.ShaderMaterial {
    return new THREE.ShaderMaterial({
      uniforms: {
        posTex: { value: null },
        stressTex: { value: null },
        pipeLength: { value: this.pipeLength },
        radius: { value: this.pipeRadius * 0.7 }
      },
      vertexShader: /* glsl */`
        precision highp float;
        uniform sampler2D posTex;
        uniform sampler2D stressTex;
        uniform float pipeLength;
        uniform float radius;
        attribute vec2 ref;
        varying float vStress;
        void main(){
          vec2 uv = texture2D(posTex, ref).xy;
          vStress = texture2D(stressTex, uv).r;
          float angle = uv.y * 6.2831853;
          float x = (uv.x - 0.5) * pipeLength;
          float r = radius * (0.92 + sin(uv.x * 20.0) * 0.03);
          vec3 pos = vec3(x, cos(angle) * r, sin(angle) * r);
          gl_Position = projectionMatrix * viewMatrix * modelMatrix * vec4(pos, 1.0);
          gl_PointSize = 2.1;
        }
      `,
      fragmentShader: /* glsl */`
        precision highp float;
        varying float vStress;
        void main(){
          vec2 d = gl_PointCoord - 0.5;
          float mask = smoothstep(0.25, 0.0, dot(d,d));
          float intensity = 0.65 + smoothstep(0.1, 1.0, vStress) * 0.4;
          vec3 color = vec3(0.45, 0.76, 1.0) * intensity;
          gl_FragColor = vec4(color, mask);
        }
      `,
      blending: THREE.AdditiveBlending,
      depthTest: false,
      depthWrite: false,
      transparent: true
    });
  }

  private createPipeGeometry(): void {
    const outerMaterial = new THREE.MeshPhysicalMaterial({
      color: '#0a1a33',
      metalness: 0.35,
      roughness: 0.18,
      clearcoat: 0.6,
      clearcoatRoughness: 0.1,
      transmission: 0.92,
      opacity: 0.08,
      thickness: 0.45,
      transparent: true,
      side: THREE.DoubleSide
    });

    const outer = new THREE.Mesh(new THREE.CylinderGeometry(this.pipeRadius, this.pipeRadius, this.pipeLength + 0.4, 128, 1, true), outerMaterial);
    outer.rotation.z = Math.PI / 2;

    this.fluidShell = new THREE.Mesh(new THREE.CylinderGeometry(this.pipeRadius * 0.94, this.pipeRadius * 0.94, this.pipeLength, 128, 1, true), this.pipeMaterial);
    this.fluidShell.rotation.z = Math.PI / 2;

    const endCapMaterial = new THREE.MeshPhysicalMaterial({
      color: '#091426',
      metalness: 0.4,
      roughness: 0.5,
      transmission: 0.5,
      opacity: 0.35,
      transparent: true
    });

    const capGeometry = new THREE.CircleGeometry(this.pipeRadius * 0.98, 64);
    const capA = new THREE.Mesh(capGeometry, endCapMaterial);
    const capB = capA.clone();
    capA.rotation.y = Math.PI / 2;
    capB.rotation.y = -Math.PI / 2;
    capA.position.x = this.pipeLength / 2;
    capB.position.x = -this.pipeLength / 2;

    this.pipeGroup.add(outer);
    this.pipeGroup.add(this.fluidShell);
    this.pipeGroup.add(capA);
    this.pipeGroup.add(capB);
  }

  private createParticles(): void {
    const count = this.particleResolution * this.particleResolution;
    const refs = new Float32Array(count * 2);
    for (let i = 0; i < count; i += 1) {
      const x = (i % this.particleResolution + 0.5) / this.particleResolution;
      const y = (Math.floor(i / this.particleResolution) + 0.5) / this.particleResolution;
      refs[i * 2] = x;
      refs[i * 2 + 1] = y;
    }
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('ref', new THREE.BufferAttribute(refs, 2));
    geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(count * 3), 3));
    this.particlePoints = new THREE.Points(geometry, this.particleMaterial);
    this.particlePoints.frustumCulled = false;
  }

  private seedSimulationTextures(): void {
    const size = this.simWidth * this.simHeight;
    const dyeData = new Float32Array(size * 4);
    for (let i = 0; i < size; i += 1) {
      dyeData[i * 4 + 0] = 0.12 + Math.random() * 0.02;
      dyeData[i * 4 + 1] = 0.32 + Math.random() * 0.03;
      dyeData[i * 4 + 2] = 0.68 + Math.random() * 0.03;
      dyeData[i * 4 + 3] = 1.0;
    }
    const dyeTexture = new THREE.DataTexture(dyeData, this.simWidth, this.simHeight, THREE.RGBAFormat, THREE.FloatType);
    dyeTexture.needsUpdate = true;

    const particleData = new Float32Array(this.particleResolution * this.particleResolution * 4);
    for (let i = 0; i < this.particleResolution * this.particleResolution; i += 1) {
      const u = Math.random();
      const v = Math.random();
      particleData[i * 4 + 0] = u;
      particleData[i * 4 + 1] = v;
      particleData[i * 4 + 2] = 0;
      particleData[i * 4 + 3] = 1;
    }
    const particleTexture = new THREE.DataTexture(particleData, this.particleResolution, this.particleResolution, THREE.RGBAFormat, THREE.FloatType);
    particleTexture.needsUpdate = true;

    const clearColor = new THREE.Color(0, 0, 0);
    this.renderer.setRenderTarget(this.velocity.read);
    this.renderer.setClearColor(clearColor, 0);
    this.renderer.clear(true, true, true);
    this.renderer.setRenderTarget(this.velocity.write);
    this.renderer.clear(true, true, true);

    this.renderer.setRenderTarget(this.pressure.read);
    this.renderer.clear(true, true, true);
    this.renderer.setRenderTarget(this.pressure.write);
    this.renderer.clear(true, true, true);

    this.renderer.setRenderTarget(this.dye.read);
    this.renderer.clear(true, true, true);
    this.renderer.copyTextureToTexture(new THREE.Vector2(0, 0), dyeTexture, this.dye.read.texture);
    this.renderer.setRenderTarget(this.dye.write);
    this.renderer.clear(true, true, true);
    this.renderer.copyTextureToTexture(new THREE.Vector2(0, 0), dyeTexture, this.dye.write.texture);

    this.renderer.setRenderTarget(this.particlePositions.read);
    this.renderer.clear(true, true, true);
    this.renderer.copyTextureToTexture(new THREE.Vector2(0, 0), particleTexture, this.particlePositions.read.texture);
    this.renderer.setRenderTarget(this.particlePositions.write);
    this.renderer.clear(true, true, true);
    this.renderer.copyTextureToTexture(new THREE.Vector2(0, 0), particleTexture, this.particlePositions.write.texture);
    this.renderer.setRenderTarget(null);
  }
}

const initVisuals = () => {
  const gradientCanvas = document.getElementById('gradient-canvas') as HTMLCanvasElement | null;
  if (gradientCanvas) {
    const renderer = new THREE.WebGLRenderer({ canvas: gradientCanvas, alpha: true, antialias: true });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    const scene = new THREE.Scene();
    const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    const geom = new THREE.PlaneGeometry(2, 2);
    const mat = new THREE.ShaderMaterial({
      uniforms: {
        time: { value: 0 },
        topColor: { value: new THREE.Color('#1c6bf2') },
        bottomColor: { value: new THREE.Color('#031028') },
        accentColor: { value: new THREE.Color('#1a9ad6') }
      },
      vertexShader: `varying vec2 vUv; void main(){ vUv=uv; gl_Position=vec4(position,1.0); }`,
      fragmentShader: /* glsl */`
        precision highp float;
        varying vec2 vUv;
        uniform float time;
        uniform vec3 topColor, bottomColor, accentColor;
        float wave(vec2 uv, float speed, float frequency, float amplitude){
          return sin((uv.y + uv.x * 0.35) * frequency + time * speed) * amplitude;
        }
        void main(){
          float ripple = wave(vUv, 0.28, 6.0, 0.05) + wave(vUv, -0.18, 3.5, 0.03);
          float swell = sin((vUv.x * 1.4 + time * 0.12)) * 0.04;
          float t = clamp(vUv.y + ripple + swell, 0.0, 1.0);
          vec3 base = mix(bottomColor, topColor, t);
          float glam = smoothstep(0.35, 0.6, t) * 0.2 + smoothstep(0.7, 0.95, t) * 0.35;
          vec3 color = base + accentColor * glam;
          gl_FragColor = vec4(color, 1.0);
        }
      `,
      depthTest: false,
      depthWrite: false
    });
    const mesh = new THREE.Mesh(geom, mat);
    scene.add(mesh);
    const clock = new THREE.Clock();
    const resize = () => {
      const width = window.innerWidth;
      const height = window.innerHeight;
      renderer.setSize(width, height, false);
    };
    resize();
    window.addEventListener('resize', resize);
    const renderLoop = () => {
      mat.uniforms.time.value = clock.getElapsedTime();
      renderer.render(scene, camera);
      requestAnimationFrame(renderLoop);
    };
    renderLoop();
  }

  const pipeContainer = document.getElementById('pressure-sim') as HTMLElement | null;
  if (!pipeContainer) return;
  try {
    const sim = new FluidPipeSimulation(pipeContainer);
    (window as typeof window & { pipeSim?: FluidPipeSimulation }).pipeSim = sim;
  } catch (error) {
    console.error('Pipe simulation initialisation failed:', error);
  }
};

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initVisuals, { once: true });
} else {
  initVisuals();
}
