// Media generation via provider HTTP APIs. Each tool needs its provider key in
// the environment; nothing is bundled. image_gen and audio_gen use OpenAI,
// video_gen uses OpenAI's video endpoint, model3d_gen uses Tripo.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { stateDir } from './state.mjs';

function mediaDir() {
  return stateDir('media');
}

function outputPath(prefix, ext, out) {
  return resolve(out || join(mediaDir(), prefix + '-' + Date.now() + '.' + ext));
}

async function readError(response) {
  const text = await response.text();
  return 'HTTP ' + response.status + ': ' + text.slice(0, 400);
}

const IMAGE_SIZES = { square: '1024x1024', landscape: '1536x1024', wide: '1536x1024', portrait: '1024x1536', tall: '1024x1536' };

export async function imageGen(prompt, options = {}) {
  if (!prompt) throw new Error('image_gen needs a prompt');
  const key = process.env.OPENAI_API_KEY;
  if (!key) throw new Error('image_gen needs OPENAI_API_KEY in the environment (or call image_gen inside Superbot).');
  const model = options.model || process.env.SBT_IMAGE_MODEL || 'gpt-image-1';
  const size = IMAGE_SIZES[options.size] || options.size || '1024x1024';
  let response;
  if (options.image) {
    const form = new FormData();
    form.append('model', model);
    form.append('prompt', prompt);
    form.append('size', size);
    const image = Buffer.from((await import('node:fs')).readFileSync(resolve(options.image)));
    form.append('image', new Blob([image], { type: options.mime || 'image/png' }), options.filename || 'image.png');
    response = await fetch('https://api.openai.com/v1/images/edits', { method: 'POST', headers: { Authorization: 'Bearer ' + key }, body: form });
  } else {
    response = await fetch('https://api.openai.com/v1/images/generations', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, prompt, size, n: 1 }),
    });
  }
  if (!response.ok) throw new Error('image_gen failed: ' + await readError(response));
  const data = await response.json();
  const item = data.data?.[0];
  const out = outputPath('image', 'png', options.out);
  mkdirSync(dirname(out), { recursive: true });
  if (item?.b64_json) writeFileSync(out, Buffer.from(item.b64_json, 'base64'));
  else if (item?.url) { const r = await fetch(item.url); writeFileSync(out, Buffer.from(await r.arrayBuffer())); }
  else throw new Error('image_gen: provider returned no image');
  return { path: out, bytes: (await import('node:fs')).statSync(out).size, provider: 'openai', model, prompt };
}

export async function audioGen(text, options = {}) {
  if (!text) throw new Error('audio_gen needs text or a prompt');
  const key = process.env.OPENAI_API_KEY;
  if (!key) throw new Error('audio_gen needs OPENAI_API_KEY in the environment (or call audio_gen inside Superbot).');
  const model = options.model || process.env.SBT_AUDIO_MODEL || 'gpt-4o-mini-tts';
  const voice = options.voice || 'alloy';
  const response = await fetch('https://api.openai.com/v1/audio/speech', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, voice, input: text, response_format: options.format || 'mp3' }),
  });
  if (!response.ok) throw new Error('audio_gen failed: ' + await readError(response));
  const out = outputPath('audio', options.format || 'mp3', options.out);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, Buffer.from(await response.arrayBuffer()));
  return { path: out, bytes: (await import('node:fs')).statSync(out).size, provider: 'openai', model, voice };
}

async function pollVideo(key, id, timeoutMs, pollMs = 5000) {
  const base = process.env.SBT_VIDEO_BASE_URL || 'https://api.openai.com/v1';
  const deadline = Date.now() + timeoutMs;
  let status = 'queued';
  while (Date.now() < deadline) {
    const res = await fetch(base + '/videos/' + id, { headers: { Authorization: 'Bearer ' + key } });
    if (!res.ok) throw new Error('video_gen poll failed: ' + await readError(res));
    const data = await res.json();
    status = data.status;
    if (status === 'completed' || status === 'failed') return data;
    await new Promise((r) => setTimeout(r, pollMs));
  }
  throw new Error('video_gen timed out after ' + timeoutMs + 'ms; last status ' + status + ', request id ' + id);
}

export async function videoGen(prompt, options = {}) {
  if (!prompt) throw new Error('video_gen needs a prompt');
  const key = process.env.OPENAI_API_KEY;
  if (!key) throw new Error('video_gen needs OPENAI_API_KEY in the environment (or call video_gen inside Superbot; it needs a paid plan or credits there).');
  const base = process.env.SBT_VIDEO_BASE_URL || 'https://api.openai.com/v1';
  const model = options.model || process.env.SBT_VIDEO_MODEL || 'sora-2';
  const body = { model, prompt, seconds: options.seconds || 4, size: options.size || '1280x720' };
  const response = await fetch(base + '/videos', { method: 'POST', headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (!response.ok) throw new Error('video_gen failed: ' + await readError(response));
  const created = await response.json();
  const id = created.id || created.request_id;
  if (!id) throw new Error('video_gen: provider returned no video id');
  const done = await pollVideo(key, id, options.timeoutMs || 300000, options.pollMs || 5000);
  if (done.status === 'failed') throw new Error('video_gen failed: ' + JSON.stringify(done.error || done));
  const content = await fetch(base + '/videos/' + id + '/content', { headers: { Authorization: 'Bearer ' + key } });
  if (!content.ok) throw new Error('video_gen download failed: ' + await readError(content));
  const out = outputPath('video', 'mp4', options.out);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, Buffer.from(await content.arrayBuffer()));
  return { path: out, bytes: (await import('node:fs')).statSync(out).size, provider: 'openai', model, id, status: done.status };
}

export async function model3dGen(prompt, options = {}) {
  if (!prompt) throw new Error('model3d_gen needs a prompt');
  const key = process.env.TRIPO_API_KEY;
  if (!key) throw new Error('model3d_gen needs TRIPO_API_KEY in the environment (or call model3d_gen inside Superbot).');
  const base = 'https://api.tripo3d.ai/v2/openapi';
  const created = await fetch(base + '/task', { method: 'POST', headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' }, body: JSON.stringify({ type: 'text_to_model', prompt }) });
  if (!created.ok) throw new Error('model3d_gen failed: ' + await readError(created));
  const task = await created.json();
  const taskId = task.data?.task_id;
  if (!taskId) throw new Error('model3d_gen: provider returned no task id');
  const deadline = Date.now() + (options.timeoutMs || 300000);
  let result = null;
  while (Date.now() < deadline) {
    const res = await fetch(base + '/task/' + taskId, { headers: { Authorization: 'Bearer ' + key } });
    if (!res.ok) throw new Error('model3d_gen poll failed: ' + await readError(res));
    const data = await res.json();
    if (data.data?.status === 'success') { result = data.data; break; }
    if (data.data?.status === 'failed' || data.data?.status === 'cancelled') throw new Error('model3d_gen failed: ' + JSON.stringify(data.data));
    await new Promise((r) => setTimeout(r, options.pollMs || 5000));
  }
  if (!result) throw new Error('model3d_gen timed out');
  const modelUrl = result.output?.pbr_model || result.output?.model;
  if (!modelUrl) throw new Error('model3d_gen: no model URL in provider output');
  const dl = await fetch(modelUrl);
  if (!dl.ok) throw new Error('model3d_gen download failed: ' + await readError(dl));
  const out = outputPath('model', 'glb', options.out);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, Buffer.from(await dl.arrayBuffer()));
  return { path: out, bytes: (await import('node:fs')).statSync(out).size, provider: 'tripo', taskId };
}
