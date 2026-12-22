// Dictation: speech to text with a Whisper model, run on this device in WebAssembly.
// The same file is in the desktop app (desktop/src/dictation) and on the website (web/public/js).
//
// Messages in:  {type:'load', id, runtime, wasm, host, template, mapTo, cache, model, revision, dtype, threads}
//               {type:'transcribe', id, audio: Float32Array (16 kHz mono), language}
// Messages out: {type:'progress', file, loaded, total}   while model files arrive
//               {type:'ready', id, threads, ms}           the model is loaded and warmed up
//               {type:'result', id, text, ms}
//               {type:'error', id, message}
//
// runtime: the folder with transformers.web.min.js and ort.webgpu.bundle.min.js; wasm: the address of the
// onnxruntime wasm file, always our own copy (never a CDN).
// host/template: where the model files come from (host + template + file). mapTo: an optional real base for host.
// transformers.js only checks that a file exists at an http(s) address, so the desktop app names a stand-in https
// host and every request for it is answered from mapTo, its own files; a 1-byte probe is answered from a HEAD.
let tf = null;
let asr = null;
let threads = 1;

const post = (msg) => self.postMessage(msg);

function mappedFetch(host, mapTo) {
  return async (url, init = {}) => {
    const s = String(url);
    if (!mapTo || !s.startsWith(host)) return fetch(url, init);
    const real = mapTo + s.slice(host.length);
    const headers = new Headers(init.headers || {});
    if (headers.get('Range') === 'bytes=0-0') {
      const head = await fetch(real, { method: 'HEAD' });
      if (!head.ok) return new Response(null, { status: head.status });
      const size = head.headers.get('content-length') || '0';
      return new Response(new Uint8Array(1), { status: 206, headers: { 'content-range': `bytes 0-0/${size}`, 'content-length': '1' } });
    }
    return fetch(real, { method: init.method || 'GET' });
  };
}

async function runtime(msg) {
  if (tf) return tf;
  // onnxruntime first, so its wasm comes from our own copy before transformers.js picks its CDN default.
  const ort = await import(msg.runtime + 'ort.webgpu.bundle.min.js');
  ort.env.wasm.wasmPaths = { wasm: msg.wasm };
  // Several threads need a cross-origin isolated page (the desktop app's hidden window); elsewhere one.
  threads = self.crossOriginIsolated ? Math.max(1, Math.min(Number(msg.threads) || 4, navigator.hardwareConcurrency || 1)) : 1;
  ort.env.wasm.numThreads = threads;
  tf = await import(msg.runtime + 'transformers.web.min.js');
  const env = tf.env;
  env.useWasmCache = false;
  env.allowLocalModels = false;
  env.allowRemoteModels = true;
  env.remoteHost = msg.host;
  // The revision goes into the template itself: transformers.js 4.3.2 reads the model's config.json once at "main"
  // before it uses the revision it was given (pipeline -> get_pipeline_files), and "main" can change any day.
  env.remotePathTemplate = (msg.template || '{model}/resolve/{revision}/').replaceAll('{revision}', encodeURIComponent(msg.revision || 'main'));
  env.useBrowserCache = Boolean(msg.cache);
  env.fetch = mappedFetch(msg.host, msg.mapTo || '');
  return tf;
}

async function load(msg) {
  const t0 = performance.now();
  await runtime(msg);
  if (asr) {
    await asr.dispose();
    asr = null;
  }
  const progress = (p) => {
    if (p && p.status === 'progress') post({ type: 'progress', file: p.file, loaded: p.loaded, total: p.total });
  };
  asr = await tf.pipeline('automatic-speech-recognition', msg.model, {
    device: 'wasm', dtype: msg.dtype || 'q8', revision: msg.revision, progress_callback: progress,
  });
  // One short pass, so the first real request does not pay for setting up.
  await asr(new Float32Array(16000), { language: 'en', task: 'transcribe' });
  post({ type: 'ready', id: msg.id, threads, ms: Math.round(performance.now() - t0) });
}

async function transcribe(msg) {
  if (!asr) throw new Error('The speech model is not loaded.');
  const t0 = performance.now();
  const out = await asr(msg.audio, {
    language: msg.language || 'en', task: 'transcribe', chunk_length_s: 30, stride_length_s: 5,
  });
  const text = String((out && out.text) || '').replace(/\s+/g, ' ').trim();
  post({ type: 'result', id: msg.id, text, ms: Math.round(performance.now() - t0) });
}

self.onmessage = async (e) => {
  const msg = e.data || {};
  try {
    if (msg.type === 'load') await load(msg);
    else if (msg.type === 'transcribe') await transcribe(msg);
  } catch (err) {
    post({ type: 'error', id: msg.id, message: String((err && err.message) || err).slice(0, 500) });
  }
};
