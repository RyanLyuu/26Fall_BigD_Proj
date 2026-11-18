import type { CustomLayerInterface, CustomRenderMethodInput, Map } from 'maplibre-gl';

const vertexSource = `#version 300 es
in vec2 a_position;
out vec2 v_position;
void main() {
  v_position = a_position;
  gl_Position = vec4(a_position, 0.0, 1.0);
}`;

const fragmentSource = `#version 300 es
precision highp float;
in vec2 v_position;
uniform mat4 u_inverse_mvp;
uniform mat4 u_model_view;
uniform float u_surface;
uniform float u_opacity;
out vec4 fragColor;
void main() {
  // Intersect the camera ray with MapLibre's unit globe. Using the actual
  // camera matrices keeps the lighting attached during rotation and zoom.
  vec4 near4 = u_inverse_mvp * vec4(v_position, -1.0, 1.0);
  vec4 far4 = u_inverse_mvp * vec4(v_position, 1.0, 1.0);
  vec3 origin = near4.xyz / near4.w;
  vec3 ray = normalize(far4.xyz / far4.w - origin);
  float b = dot(origin, ray);
  float discriminant = b * b - dot(origin, origin) + 1.0;
  if (discriminant <= 0.0) {
    // A very thin outer falloff softens the silhouette against a white page.
    // Its radius comes from the same ray/sphere geometry, not a CSS circle.
    float altitude = sqrt(1.0 - discriminant) - 1.0;
    float halo = (1.0 - smoothstep(0.0, 0.012, altitude)) * 0.28;
    fragColor = vec4(vec3(0.52, 0.72, 1.0) * halo, halo) * u_opacity;
    return;
  }
  float distance = -b - sqrt(discriminant);
  if (distance <= 0.0) discard;
  vec3 normal = normalize(origin + distance * ray);
  vec3 viewNormal = normalize(mat3(u_model_view) * normal);
  float facing = clamp(dot(normal, -ray), 0.0, 1.0);
  float rim = 1.0 - facing;
  // A fixed studio light gives depth without a night side obscuring events.
  float diffuse = max(dot(viewNormal, normalize(vec3(-0.35, 0.45, 1.0))), 0.0);
  vec3 base = mix(vec3(0.055, 0.095, 0.165), vec3(0.27, 0.40, 0.57), pow(rim, 3.0));
  base += diffuse * vec3(0.018, 0.025, 0.035);

  float shadow = (1.0 - diffuse) * 0.035 + pow(rim, 1.8) * 0.08;
  float haze = pow(rim, 4.0) * 0.82;
  vec3 surfaceColor = vec3(0.065, 0.11, 0.19) * shadow * (1.0 - haze)
    + vec3(0.52, 0.72, 1.0) * haze;
  float surfaceAlpha = shadow + haze * (1.0 - shadow);
  // Premultiplied alpha is required by MapLibre's custom-layer compositor.
  fragColor = mix(vec4(base, 1.0), vec4(surfaceColor, surfaceAlpha), u_surface) * u_opacity;
}`;

type LightingResources = {
  program: WebGLProgram;
  buffer: WebGLBuffer;
  vao: WebGLVertexArrayObject;
  inverseMvp: WebGLUniformLocation | null;
  modelView: WebGLUniformLocation | null;
  surface: WebGLUniformLocation | null;
  opacity: WebGLUniformLocation | null;
};

function compile(gl: WebGL2RenderingContext, type: number, source: string) {
  const shader = gl.createShader(type);
  if (!shader) throw new Error('Unable to create globe lighting shader');
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const message = gl.getShaderInfoLog(shader);
    gl.deleteShader(shader);
    throw new Error(`Globe lighting: ${message}`);
  }
  return shader;
}

/** Surface finish only; MapLibre renders the outer Rayleigh/Mie atmosphere. */
export function createGlobeLighting() {
  let resources: LightingResources | undefined;
  let revealAt: number | undefined;
  let map: Map;

  const dispose = () => { resources = undefined; };
  const initialize = () => {
    const gl = map.getCanvas().getContext('webgl2');
    if (!gl || gl.isContextLost()) return;
    const vertex = compile(gl, gl.VERTEX_SHADER, vertexSource);
    const fragment = compile(gl, gl.FRAGMENT_SHADER, fragmentSource);
    const program = gl.createProgram();
    const buffer = gl.createBuffer();
    const vao = gl.createVertexArray();
    if (!program || !buffer || !vao) throw new Error('Unable to create globe lighting resources');
    gl.attachShader(program, vertex);
    gl.attachShader(program, fragment);
    gl.linkProgram(program);
    gl.deleteShader(vertex);
    gl.deleteShader(fragment);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      const message = gl.getProgramInfoLog(program);
      gl.deleteProgram(program);
      gl.deleteBuffer(buffer);
      gl.deleteVertexArray(vao);
      throw new Error(`Globe lighting: ${message}`);
    }
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    const position = gl.getAttribLocation(program, 'a_position');
    gl.enableVertexAttribArray(position);
    gl.vertexAttribPointer(position, 2, gl.FLOAT, false, 0, 0);
    gl.bindVertexArray(null);
    resources = {
      program, buffer, vao,
      inverseMvp: gl.getUniformLocation(program, 'u_inverse_mvp'),
      modelView: gl.getUniformLocation(program, 'u_model_view'),
      surface: gl.getUniformLocation(program, 'u_surface'),
      opacity: gl.getUniformLocation(program, 'u_opacity'),
    };
  };

  const layer: CustomLayerInterface = {
    id: 'globe-lighting', type: 'custom', renderingMode: '2d',
    onAdd(owningMap) {
      map = owningMap;
      initialize();
      map.on('webglcontextlost', dispose);
      map.on('webglcontextrestored', initialize);
    },
    render(context, input: CustomRenderMethodInput) {
      if (!resources || !(context instanceof WebGL2RenderingContext)) return;
      // The analytical sphere is only valid for the globe projection. Fade
      // it out before the local map view, where quantitative colors matter.
      const opacity = input.defaultProjectionData.projectionTransition
        * Math.max(0, Math.min(1, (4.5 - map.getZoom()) / 1.3));
      if (opacity === 0) return;
      const mvp = new DOMMatrix(Array.from(input.modelViewProjectionMatrix));
      const projection = new DOMMatrix(Array.from(input.projectionMatrix));
      const surface = revealAt === undefined ? 0 : Math.min(1, (performance.now() - revealAt) / 650);
      const gl = context;
      gl.useProgram(resources.program);
      gl.bindVertexArray(resources.vao);
      gl.disable(gl.DEPTH_TEST);
      gl.disable(gl.STENCIL_TEST);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      gl.uniformMatrix4fv(resources.inverseMvp, false, mvp.inverse().toFloat32Array());
      gl.uniformMatrix4fv(resources.modelView, false, projection.inverse().multiply(mvp).toFloat32Array());
      gl.uniform1f(resources.surface, surface);
      gl.uniform1f(resources.opacity, opacity);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.bindVertexArray(null);
      if (revealAt !== undefined && surface < 1) map.triggerRepaint();
    },
    onRemove(_map, context) {
      map.off('webglcontextlost', dispose);
      map.off('webglcontextrestored', initialize);
      if (resources && context instanceof WebGL2RenderingContext) {
        context.deleteProgram(resources.program);
        context.deleteBuffer(resources.buffer);
        context.deleteVertexArray(resources.vao);
      }
      dispose();
    },
  };

  return {
    layer,
    revealSurface() {
      revealAt ??= performance.now();
      map?.triggerRepaint();
    },
  };
}
