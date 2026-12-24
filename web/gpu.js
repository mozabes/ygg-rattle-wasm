// The page's half of `ygg_web::gpu`. It keeps the GPU's objects, and a compiled program calls it
// straight from wasm, on the page's own thread.
import { createHost } from "../src/host.js";

const FORMATS = { 1: "float32", 2: "float32x2", 3: "float32x3", 4: "float32x4", 5: "sint32", 6: "sint32x2", 7: "sint32x3", 8: "sint32x4" };
const TOPOLOGIES = ["triangle-list", "triangle-strip", "line-list", "point-list"];
const BLENDS = [
  undefined,
  { color: { srcFactor: "src-alpha", dstFactor: "one-minus-src-alpha" }, alpha: { srcFactor: "one", dstFactor: "one-minus-src-alpha" } },
  { color: { srcFactor: "src-alpha", dstFactor: "one" }, alpha: { srcFactor: "one", dstFactor: "one" } },
];
const COPY_DST = 8;
const FACTORS = ["zero", "one", "src-alpha", "one-minus-src-alpha", "dst-alpha", "one-minus-dst-alpha"];
const TESTS = ["always", "equal", "not-equal"];
const CHANGES = ["keep", "zero", "replace", "invert", "increment-wrap", "decrement-wrap"];
const TEXTURE = { read: 1 | 2 | 4 | 16, drawn: 16 }; // copied from and to, bound, and drawn to

/** What the stencil does, by the number that `gpu.rt` gives it. */
function stencilState(kind, mask) {
  const faces = (front, back = front) => ({ format: "stencil8", stencilFront: front, stencilBack: back, stencilReadMask: mask, stencilWriteMask: 0xff });
  if (kind === 5) {
    const act = (shift) => CHANGES[(mask >> shift) & 7], compare = TESTS[(mask >> 16) & 3];
    const face = (shift) => ({ compare, passOp: act(shift), failOp: act(24) });
    return { ...faces(face(18), face(21)), stencilReadMask: mask & 0xff, stencilWriteMask: (mask >> 8) & 0xff };
  }
  return [
    undefined,
    faces({}),
    faces({ passOp: "increment-wrap" }, { passOp: "decrement-wrap" }),
    faces({ passOp: "invert" }),
    faces({ compare: "not-equal", passOp: "zero" }),
  ][kind];
}

/** Turns the numbers of `push_attributes` into vertex buffers. */
function vertexBuffers(numbers, count) {
  const buffers = [];
  for (let i = 0; i < count; i++) {
    const [slot, kind, offset, stride, perInstance] = numbers.subarray(5 * i, 5 * i + 5);
    buffers[slot] ??= { arrayStride: stride, stepMode: perInstance ? "instance" : "vertex", attributes: [] };
    buffers[slot].attributes.push({ shaderLocation: i, offset, format: FORMATS[kind] });
  }
  return buffers;
}

/** Gets the GPU ready to draw to a canvas. `null` means that the browser has no WebGPU. */
export async function openGpu(canvas) {
  const adapter = await navigator.gpu?.requestAdapter({ powerPreference: "high-performance" });
  if (!adapter) return null;
  const device = await adapter.requestDevice();
  const format = navigator.gpu.getPreferredCanvasFormat();
  const context = canvas.getContext("webgpu");
  context.configure({ device, format, alphaMode: "premultiplied" });
  return { canvas, context, device, format };
}

/** The functions that `gpu.rt` declares. `memory` gives the program's memory. */
export function gpuImports(gpu, memory) {
  const { canvas, context, device, format } = gpu;
  // Wasm's memory is a new buffer each time it grows, so this is looked up at each use.
  const bytes = (at, size) => new Uint8Array(memory().buffer, at, size);
  const words = (at, count) => new Uint32Array(memory().buffer.slice(at, at + 4 * count));
  const text = (at, size) => new TextDecoder().decode(bytes(at, size).slice());

  const objects = [null], free = [];
  const keep = (object) => {
    const number = free.pop() ?? objects.length;
    objects[number] = object;
    return number;
  };
  let encoder = null, pass = null;
  const formats = [format, "rgba8unorm", "stencil8"];
  const view = (number) => (number ? objects[number].view : context.getCurrentTexture().createView());
  // A texture that an unsent pass uses can't be destroyed until it is sent.
  const unused = [];
  const destroyUnused = () => unused.splice(0).forEach((it) => it.texture.destroy());
  const keepTexture = (texture) => keep({ texture, view: texture.createView() });

  /** Keeps an image, canvas or video frame as a texture, and gives the number for `Texture::from_js`. */
  gpu.addTexture = (source, width, height) => {
    const texture = device.createTexture({ size: [width, height], format: "rgba8unorm", usage: TEXTURE.read });
    device.queue.copyExternalImageToTexture({ source }, { texture, premultipliedAlpha: true }, [width, height]);
    return keepTexture(texture);
  };
  /** The same for a texture of this device. The program destroys it when it is done with it. */
  gpu.takeTexture = keepTexture;

  return {
    js_log: (at, size) => console.log(text(at, size)),
    gpu_width: () => canvas.width,
    gpu_height: () => canvas.height,
    gpu_shader: (at, size) => keep(device.createShaderModule({ code: text(at, size) })),
    gpu_buffer: (size, usage) => keep(device.createBuffer({ size: Math.ceil(size / 16) * 16, usage: usage | COPY_DST })),
    gpu_write: (buffer, offset, from, size) => device.queue.writeBuffer(objects[buffer], offset, memory().buffer, from, size),
    gpu_render_pipeline(shader, blend, topology, attributes, count) {
      const buffers = vertexBuffers(words(attributes, 5 * count), count);
      const module = objects[shader];
      return keep(device.createRenderPipeline({
        layout: "auto",
        vertex: { module, entryPoint: "vertex", buffers },
        fragment: { module, entryPoint: "fragment", targets: [{ format, blend: BLENDS[blend] }] },
        primitive: { topology: TOPOLOGIES[topology] },
      }));
    },
    gpu_compute_pipeline: (shader) =>
      keep(device.createComputePipeline({ layout: "auto", compute: { module: objects[shader], entryPoint: "compute" } })),
    gpu_bind_group: (pipeline, buffers, count) =>
      keep(device.createBindGroup({
        layout: objects[pipeline].getBindGroupLayout(0),
        entries: [...words(buffers, count)].map((it, binding) => ({ binding, resource: { buffer: objects[it] } })),
      })),
    gpu_dispatch(pipeline, group, x, y, z) {
      const own = device.createCommandEncoder();
      const compute = own.beginComputePass();
      compute.setPipeline(objects[pipeline]);
      compute.setBindGroup(0, objects[group]);
      compute.dispatchWorkgroups(x, y, z);
      compute.end();
      device.queue.submit([own.finish()]);
    },
    gpu_begin(r, g, b, a) {
      encoder = device.createCommandEncoder();
      pass = encoder.beginRenderPass({
        colorAttachments: [{ view: context.getCurrentTexture().createView(), loadOp: "clear", storeOp: "store", clearValue: { r, g, b, a } }],
      });
    },
    gpu_set_pipeline: (it) => pass.setPipeline(objects[it]),
    gpu_set_bind_group: (it) => pass.setBindGroup(0, objects[it]),
    gpu_set_vertex_buffer: (slot, it) => pass.setVertexBuffer(slot, objects[it]),
    gpu_draw: (vertices, instances) => pass.draw(vertices, instances),
    gpu_end() {
      pass.end();
      device.queue.submit([encoder.finish()]);
      encoder = pass = null;
    },
    gpu_layout(kinds, count) {
      const numbers = words(kinds, 2 * count);
      const both = GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT;
      const entries = Array.from({ length: count }, (_, binding) => {
        const [kind, minBindingSize] = numbers.subarray(2 * binding);
        const what = [
          { buffer: { type: "uniform" } },
          { buffer: { type: "uniform", hasDynamicOffset: true, minBindingSize } },
          { buffer: { type: "read-only-storage" } },
          { sampler: {} },
          { texture: {} },
          { texture: { sampleType: "unfilterable-float" } },
        ][kind];
        return { binding, visibility: kind < 3 ? both : GPUShaderStage.FRAGMENT, ...what };
      });
      const group = device.createBindGroupLayout({ entries });
      return keep({ group, whole: device.createPipelineLayout({ bindGroupLayouts: [group] }) });
    },
    gpu_pipeline(shader, entry, entrySize, layout, numbers, count) {
      const [kind, samples, blends, source, target, writes, stencil, mask, ...rest] = words(numbers, 8 + 5 * count);
      const blend = { srcFactor: FACTORS[source], dstFactor: FACTORS[target] };
      const module = objects[shader];
      return keep(device.createRenderPipeline({
        layout: objects[layout].whole,
        vertex: { module, entryPoint: "vertex", buffers: vertexBuffers(Uint32Array.from(rest), count) },
        fragment: {
          module, entryPoint: text(entry, entrySize),
          targets: [{ format: formats[kind], blend: blends ? { color: blend, alpha: blend } : undefined, writeMask: writes ? 0xf : 0 }],
        },
        depthStencil: stencilState(stencil, mask),
        multisample: { count: samples },
      }));
    },
    gpu_bind_group_of(layout, items, count) {
      const numbers = words(items, 2 * count);
      const entries = Array.from({ length: count }, (_, binding) => {
        const object = objects[numbers[2 * binding]], size = numbers[2 * binding + 1];
        const resource = object instanceof GPUBuffer ? { buffer: object, size: size || undefined } : (object.view ?? object);
        return { binding, resource };
      });
      return keep(device.createBindGroup({ layout: objects[layout].group, entries }));
    },
    gpu_texture: (width, height, kind, samples) =>
      keepTexture(device.createTexture({
        size: [width, height], format: formats[kind], sampleCount: samples,
        usage: samples > 1 || kind === 2 ? TEXTURE.drawn : TEXTURE.read,
      })),
    gpu_write_texture: (it, width, height, from, size) =>
      device.queue.writeTexture({ texture: objects[it].texture }, bytes(from, size), { bytesPerRow: 4 * width }, [width, height]),
    gpu_sampler(smooth) {
      const filter = smooth ? "linear" : "nearest";
      return keep(device.createSampler({ magFilter: filter, minFilter: filter }));
    },
    gpu_open: () => void (encoder = device.createCommandEncoder()),
    gpu_pass(target, resolve, clear, r, g, b, a, stencil) {
      pass = encoder.beginRenderPass({
        colorAttachments: [{
          view: view(target), resolveTarget: resolve ? view(resolve) : undefined,
          loadOp: clear ? "clear" : "load", storeOp: "store", clearValue: { r, g, b, a },
        }],
        depthStencilAttachment: stencil
          ? { view: view(stencil), stencilLoadOp: "clear", stencilStoreOp: "discard", stencilClearValue: 0 }
          : undefined,
      });
    },
    gpu_pass_end: () => void (pass.end(), (pass = null)),
    gpu_copy: (from, to, width, height) =>
      encoder.copyTextureToTexture({ texture: objects[from].texture }, { texture: objects[to].texture }, [width, height]),
    gpu_submit() {
      device.queue.submit([encoder.finish()]);
      encoder = null;
      destroyUnused();
    },
    gpu_draw_from: (vertices, first) => pass.draw(vertices, 1, first),
    gpu_set_bind_group_at: (it, offset) => pass.setBindGroup(0, objects[it], [offset]),
    gpu_set_stencil_reference: (value) => pass.setStencilReference(value),
    gpu_set_viewport: (x, y, width, height) => pass.setViewport(x, y, width, height, 0, 1),
    gpu_free(number) {
      if (objects[number].texture) {
        unused.push(objects[number]);
        if (!encoder) destroyUnused();
      }
      // The GPU may still use a buffer that is dropped, so freeing it is left to the browser.
      objects[number] = null;
      free.push(number);
    },
  };
}

/** Loads a compiled program that draws to this canvas. `source` is a response or its bytes. */
export async function load(source, gpu) {
  const host = createHost({ write: (fd, part) => (fd === 2 ? console.error : console.log)(new TextDecoder().decode(part).trimEnd()) });
  let memory;
  const imports = { rattle: host.rattle, env: gpuImports(gpu, () => memory) };
  const { instance } = source instanceof Response || source instanceof Promise
    ? await WebAssembly.instantiateStreaming(source, imports)
    : await WebAssembly.instantiate(source, imports);
  memory = instance.exports.memory;
  host.attach(memory);
  return instance.exports;
}
