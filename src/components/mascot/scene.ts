import { Color, Euler, Matrix3, Matrix4, SphereGeometry, Vector3 } from "three"
import { colors, sculpt, type Look, type Painter } from "./look"

// One surface and one draw call. Take centered differences along the two
// sphere tangents to get smooth normals across the UV seam and poles.
function geometry(shape: Look["shape"]) {
  const mesh = new SphereGeometry(1, 64, 40)
  const { position, normal } = mesh.attributes
  const point = new Vector3(),
    t = new Vector3(),
    b = new Vector3()
  const a = new Vector3(),
    c = new Vector3()
  function slope(direction: Vector3) {
    a.copy(point).addScaledVector(direction, 0.001).normalize()
    c.copy(point).addScaledVector(direction, -0.001).normalize()
    a.fromArray(sculpt(shape, a.x, a.y, a.z))
    c.fromArray(sculpt(shape, c.x, c.y, c.z))
    direction.subVectors(a, c)
  }
  for (let i = 0; i < position.count; i++) {
    point.fromBufferAttribute(position, i)
    t.set(0, 1, 0)
    if (Math.abs(point.y) > 0.99) t.set(1, 0, 0)
    t.cross(point).normalize()
    b.crossVectors(point, t)
    slope(t)
    slope(b)
    t.cross(b).normalize()
    const [x, y, z] = sculpt(shape, point.x, point.y, point.z)
    position.setXYZ(i, x, y, z)
    normal.setXYZ(i, t.x, t.y, t.z)
  }
  return mesh
}

const vertexShader = `#version 300 es
  layout(location=0) in vec3 position;
  layout(location=1) in vec3 normal;
  uniform mat4 model;
  uniform mat3 normalMatrix;
  out vec3 local;
  out vec3 surfaceNormal;
  void main() {
    local = position;
    surfaceNormal = normalMatrix * normal;
    vec3 v = (model * vec4(position, 1.0)).xyz;
    gl_Position = vec4(v.xy / 1.46, -v.z * 0.5, 1.0);
  }
`
const fragmentShader = `#version 300 es
  precision highp float;
  out vec4 pixel;
  uniform vec3 tint;
  uniform vec3 highlight;
  uniform vec2 gaze;
  uniform float blink;
  uniform float joy;
  in vec3 local;
  in vec3 surfaceNormal;

  float ink(float d) {
    float aa = max(fwidth(d) * 0.60, 0.001);
    return 1.0 - smoothstep(-aa, aa, d);
  }

  // Signed distances on the surface keep the eyes sharp at any pixel ratio.
  float eye(vec2 p, float closed) {
    float x = clamp(p.x, -0.082, 0.082);
    float arch = 0.078 * joy * (1.0 - x*x/0.006724);
    float y = clamp(p.y, -0.072, 0.072);
    return length(p - vec2(x * closed, mix(y,arch,closed))) - mix(0.082,0.032,closed);
  }

  void main() {
    vec3 n = normalize(surfaceNormal);
    vec3 key = normalize(vec3(-0.48, 0.81, 0.55));
    float diffuse = clamp(0.62 * dot(n, key) + 0.38, 0.0, 1.0);
    vec3 color = tint * (0.26 + 0.78 * diffuse);
    color = mix(color, highlight, 0.85 * pow(diffuse, 3.5));
    vec3 halfDir = normalize(key + vec3(0.0,0.0,1.0));
    color += vec3(0.18) * pow(max(dot(n,halfDir), 0.0), 22.0);
    float fresnel = pow(max(0.0,1.0 - n.z),3.0);
    float rim = pow(max(dot(n,normalize(vec3(0.93,0.25,0.24))),0.0),8.0);
    color += highlight * (0.44 * fresnel + 0.36 * rim);
    color += tint * 0.28 * pow(max(0.0,-n.y), 4.0);

    vec2 face = local.xy - gaze;
    vec2 p = vec2(abs(face.x) - 0.315, face.y);
    float closed = max(blink, joy);
    float d = eye(p, closed);
    float mask = ink(d) * step(0.0,local.z);
    vec3 pupil = vec3(0.004,0.009,0.026) + vec3(0.016) * smoothstep(0.0,0.16,p.y);
    vec2 glint = p - vec2(-0.019 * sign(face.x), 0.072);
    pupil += vec3(0.71,0.82,0.96) * ink(length(glint) - 0.022) * (1.0 - closed);
    color = mix(color,pupil,mask);
    vec3 srgb = mix(12.92 * color, 1.055 * pow(color, vec3(1.0/2.4)) - 0.055,
                    step(vec3(0.0031308), color));
    pixel = vec4(srgb,1.0);
  }
`

// Three supplies the mesh, transforms and linear colors. This single-material
// scene only needs a pair of vertex streams and an indexed WebGL draw.
export function scene(canvas: HTMLCanvasElement, gl: WebGL2RenderingContext): Painter {
  const program = gl.createProgram()!
  for (const [type, source] of [
    [gl.VERTEX_SHADER, vertexShader],
    [gl.FRAGMENT_SHADER, fragmentShader],
  ] as const) {
    const shader = gl.createShader(type)!
    gl.shaderSource(shader, source)
    gl.compileShader(shader)
    gl.attachShader(program, shader)
    gl.deleteShader(shader)
  }
  gl.linkProgram(program)
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const reason = gl.getProgramInfoLog(program)
    gl.deleteProgram(program)
    throw new Error(reason || "Could not start WebGL")
  }
  gl.useProgram(program)
  gl.enable(gl.CULL_FACE)
  gl.enable(gl.DEPTH_TEST)
  function attribute(index: number) {
    const buffer = gl.createBuffer()
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
    gl.enableVertexAttribArray(index)
    gl.vertexAttribPointer(index, 3, gl.FLOAT, false, 0, 0)
    return buffer
  }
  const positions = attribute(0),
    normals = attribute(1)
  const indices = gl.createBuffer()
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indices)
  let count = 0
  const uniform = (name: string) => gl.getUniformLocation(program, name)
  const model = uniform("model"),
    normal = uniform("normalMatrix")
  const blink = uniform("blink"),
    joy = uniform("joy"),
    gaze = uniform("gaze")
  const tint = uniform("tint"),
    highlight = uniform("highlight")
  const matrix = new Matrix4(),
    inverseTranspose = new Matrix3()
  const angles = new Euler(0, 0, 0, "YXZ"),
    scale = new Vector3()
  const color = new Color()
  let previous: Look | undefined

  return {
    draw(p, look, size) {
      if (canvas.width !== size || canvas.height !== size) {
        canvas.width = canvas.height = size
        gl.viewport(0, 0, size, size)
      }
      if (look.shape !== previous?.shape) {
        const mesh = geometry(look.shape)
        gl.bindBuffer(gl.ARRAY_BUFFER, positions)
        gl.bufferData(gl.ARRAY_BUFFER, mesh.attributes.position.array, gl.STATIC_DRAW)
        gl.bindBuffer(gl.ARRAY_BUFFER, normals)
        gl.bufferData(gl.ARRAY_BUFFER, mesh.attributes.normal.array, gl.STATIC_DRAW)
        if (!count) {
          count = mesh.index!.count
          gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, mesh.index!.array, gl.STATIC_DRAW)
        }
      }
      if (look.color !== previous?.color) {
        color.set(colors[look.color][0])
        gl.uniform3f(tint, color.r, color.g, color.b)
        color.set(colors[look.color][1])
        gl.uniform3f(highlight, color.r, color.g, color.b)
      }
      previous = look
      gl.uniform2f(gaze, p.eyeX, p.eyeY)
      gl.uniform1f(blink, p.blink)
      gl.uniform1f(joy, p.joy)
      matrix.makeRotationFromEuler(angles.set(-p.pitch, p.yaw, p.roll))
      matrix.scale(scale.set(1 / Math.sqrt(p.height), p.height, 1 / Math.sqrt(p.height)))
      gl.uniformMatrix4fv(model, false, matrix.elements)
      gl.uniformMatrix3fv(normal, false, inverseTranspose.getNormalMatrix(matrix).elements)
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT)
      gl.drawElements(gl.TRIANGLES, count, gl.UNSIGNED_SHORT, 0)
    },
    dispose() {
      gl.deleteBuffer(positions)
      gl.deleteBuffer(normals)
      gl.deleteBuffer(indices)
      gl.deleteProgram(program)
    },
  }
}
