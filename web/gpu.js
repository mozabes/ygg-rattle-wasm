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
export function gpuImports({ canvas, context, device, format }, memory) {
  // Wasm's memory is a new buffer each time it grows, so this is looked up at each use.
  const bytes = (at, size) => new Uint8Array(memory().buffer, at, size);
  const words = (at, count) => new Uint32Array(memory().buffer.slice(at, at + 4 * count));
  const text = (at, size) => new TextDecoder().decode(bytes(at, size));

  const objects = [null], free = [];
  const keep = (object) => {
    const number = free.pop() ?? objects.length;
    objects[number] = object;
    return number;
  };
  let encoder = null, pass = null;

  return {
    js_log: (at, size) => console.log(text(at, size)),
    gpu_width: () => canvas.width,
    gpu_height: () => canvas.height,
    gpu_shader: (at, size) => keep(device.createShaderModule({ code: text(at, size) })),
    gpu_buffer: (size, usage) => keep(device.createBuffer({ size: Math.ceil(size / 16) * 16, usage: usage | COPY_DST })),
    gpu_write: (buffer, offset, from, size) => device.queue.writeBuffer(objects[buffer], offset, memory().buffer, from, size),
    gpu_render_pipeline(shader, blend, topology, attributes, count) {
      const buffers = [];
      const numbers = words(attributes, 5 * count);
      for (let i = 0; i < count; i++) {
        const [slot, kind, offset, stride, perInstance] = numbers.subarray(5 * i, 5 * i + 5);
        buffers[slot] ??= { arrayStride: stride, stepMode: perInstance ? "instance" : "vertex", attributes: [] };
        buffers[slot].attributes.push({ shaderLocation: i, offset, format: FORMATS[kind] });
      }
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
    gpu_free(number) {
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
