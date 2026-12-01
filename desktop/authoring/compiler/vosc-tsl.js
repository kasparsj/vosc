// SPDX-License-Identifier: AGPL-3.0-only
import { glslFn, wgslFn } from 'three/tsl'
import { emitSignalFunction } from './tsl/export-signal.js'
import { tslTransforms } from './tsl/transforms.js'

const historyReference = 'o0'
const sampleGlsl = 'vec4 voscPrevious(vec2 st) { return texture(u_vosc_previous, st); }'
const sampleWgsl = `fn voscPrevious(st: vec2f) -> vec4f {
    let size = vec2i(textureDimensions(voscHistory));
    let uv = clamp(vec2f(st.x, 1.0 - st.y), vec2f(0.0), vec2f(1.0));
    let pixel = uv * vec2f(size) - 0.5;
    let base = vec2i(floor(pixel));
    let low = clamp(base, vec2i(0), size - 1);
    let high = clamp(base + 1, vec2i(0), size - 1);
    let weight = fract(pixel);
    return mix(mix(textureLoad(voscHistory, low, 0), textureLoad(voscHistory, vec2i(high.x, low.y), 0), weight.x),
        mix(textureLoad(voscHistory, vec2i(low.x, high.y), 0), textureLoad(voscHistory, high, 0), weight.x), weight.y);
}`
const registry = new Map(tslTransforms.map(transform => [transform.name, transform]))
// VOSC history clamps to the edge, including coordinates outside the frame.
registry.set('src', { ...registry.get('src'), node: (st, sample) => sample(st) })

function floatLiteral(value) {
  const text = String(Math.fround(value))
  return /[.e]/.test(text) ? text : `${text}.0`
}

function describeInputs(graph, defaults) {
  const used = new Map()
  let history = false
  function walk(branch) {
    for (const { inputs } of branch.operations) {
      for (const { value } of inputs) {
        if (value.kind === 'signal') walk(value.graph)
        else if (value.kind === 'texture') {
          if (value.reference !== historyReference) throw new Error('Unsupported Hydra texture reference.')
          history = true
        } else if (value.kind === 'constant' && typeof value.value?.binding === 'string') {
          const id = value.value.binding
          if (!defaults.has(id)) throw new Error('Unknown Hydra parameter.')
          used.set(id, { name: `u_hydra_${id}`, value: defaults.get(id) })
        }
      }
    }
  }
  walk(graph)
  return { history, controls: [...used.values()].sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0) }
}

export function compileVoscTsl(graph, defaults) {
  const { history, controls } = describeInputs(graph, defaults)
  const layout = { name: 'voscShade', type: 'vec4', inputs: [
    { name: 'st', type: 'vec2' }, { name: 'time', type: 'float' }, { name: 'resolution', type: 'vec2' },
    ...controls.map(({ name }) => ({ name, type: 'float' })),
  ] }
  function emit(language) {
    const sample = language === 'glsl' ? glslFn(sampleGlsl) : wgslFn(sampleWgsl)
    return emitSignalFunction(graph, { language, layout, registry, bindings: parameters => ({
      coordinates: parameters.st, frame: { time: parameters.time, resolution: parameters.resolution },
      sampleReference: reference => {
        if (reference !== historyReference) throw new Error('Unsupported Hydra texture reference.')
        return st => sample(st)
      },
      resolveConstant: value => typeof value?.binding === 'string' ?
        parameters[`u_hydra_${value.binding}`].clamp(0, 1) : undefined,
    }) })
  }
  const names = controls.map(({ name }) => name)
  const glsl = [
    '#version 330',
    ...(history ? ['#ifndef VOSC_SELF_FEEDBACK', '#error VOSC self-feedback requires a matching renderer',
      '#endif', 'uniform sampler2D u_vosc_previous;'] : []),
    'uniform float time;', 'uniform vec2 resolution;',
    ...controls.map(({ name, value }) => `uniform float ${name} = ${floatLiteral(value)};`),
    'out vec4 hydraColor;', '', emit('glsl'), '', 'void main() {',
    `    hydraColor = voscShade(gl_FragCoord.xy / resolution, time, resolution${names.map(name => `, ${name}`).join('')});`,
    '}', '',
  ].join('\n')
  const values = controls.map(({ name, value }) => `${name}=${floatLiteral(value)}`).join(',')
  const wgsl = [
    `// VOSC Hydra defaults:${values ? ` ${values}` : ''}`,
    'struct VoscFrame { resolution: vec2f, time: f32, }',
    '@group(0) @binding(0) var<uniform> voscFrame: VoscFrame;',
    ...(controls.length ? ['struct VoscControls {',
      ...names.map(name => `    @align(16) ${name}: f32,`), '}',
      '@group(0) @binding(1) var<uniform> voscControls: VoscControls;'] : []),
    ...(history ? ['@group(0) @binding(2) var voscHistory: texture_2d<f32>;'] : []),
    '', emit('wgsl'), '', '@fragment fn fs_main(@builtin(position) position: vec4f) -> @location(0) vec4f {',
    '    let st = vec2f(position.x, voscFrame.resolution.y - position.y) / voscFrame.resolution;',
    `    return voscShade(st, voscFrame.time, voscFrame.resolution${names.map(name => `, voscControls.${name}`).join('')});`,
    '}', '',
  ].join('\n')
  return { glsl, wgsl }
}
