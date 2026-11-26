#!/usr/bin/env node
/**
 * magi2aivideo (alias: magi2) — command-line client for the MAGI-2 AI Video API.
 * https://magi2aivideo.net/magi-2-api
 *
 * No dependencies: Node.js 18+ (fetch, FormData, Blob are built in).
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, extname, join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';

const VERSION = '1.0.0';
const DEFAULT_BASE_URL = 'https://magi2aivideo.net';
const CONFIG_PATH = join(
  process.env.XDG_CONFIG_HOME || join(homedir(), '.config'),
  'magi2',
  'config.json'
);
const MEDIA_TYPES = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
};

const HELP = `magi2aivideo ${VERSION} — MAGI-2 AI video from your terminal (${DEFAULT_BASE_URL})

Run with npx magi2aivideo <command>, or install once (npm i -g magi2aivideo)
and use the short command magi2.

Usage:
  magi2 login [key]                 Save your API key (from ${DEFAULT_BASE_URL}/settings/api-keys)
  magi2 logout                      Remove the saved key
  magi2 generate "<prompt>" [options]
  magi2 status <id>                 Show a video's status
  magi2 wait <id> [--out file]      Wait until a video finishes (and download it)
  magi2 download <id> [--out file]  Download a finished video
  magi2 list [--limit n]            Recent videos
  magi2 credits                     Available Credits
  magi2 estimate <seconds>          Credits a video of that length costs
  magi2 mcp                         Print MCP setup for Claude Code, Cursor and Claude Desktop

Generate options:
  --duration, -d <4-30>     Seconds (default 5)
  --ratio, -r <ratio>       16:9 9:16 1:1 4:3 3:4 21:9 (default 16:9)
  --no-audio                Turn off native sound
  --first-frame <file|url>  Image to video: opening frame
  --last-frame <file|url>   Image to video: closing frame
  --image <file|url>        Reference image (repeat up to 10) → @Image1, @Image2…
  --video <file|url>        Reference video (repeat up to 5)  → @Video1…
  --audio <file|url>        Reference audio (repeat up to 5)  → @Audio1…
  --mode <mode>             text-to-video | image-to-video | reference-to-video
  --wait, -w                Wait for the result (10-20 min typical)
  --out, -o <file>          With --wait: save the MP4 here
  --json                    Print raw JSON

Environment: MAGI2_API_KEY overrides the saved key; MAGI2_BASE_URL changes the server.
Pricing: 20 Credits per second, paid from your subscription or Credit packs.`;

class CliError extends Error {}

function parseArgs(argv) {
  const positional = [];
  const options = { image: [], video: [], audio: [] };
  const aliases = { d: 'duration', r: 'ratio', w: 'wait', o: 'out' };
  const flags = new Set(['wait', 'json', 'no-audio', 'help', 'version']);
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith('-') || arg === '-') {
      positional.push(arg);
      continue;
    }
    let name = arg.replace(/^--?/, '');
    let value;
    if (name.includes('=')) [name, value] = name.split(/=(.*)/s);
    name = aliases[name] ?? name;
    if (flags.has(name)) {
      options[name] = true;
      continue;
    }
    if (value === undefined) {
      value = argv[index + 1];
      index += 1;
      if (value === undefined) throw new CliError(`--${name} needs a value.`);
    }
    if (Array.isArray(options[name])) options[name].push(value);
    else options[name] = value;
  }
  return { positional, options };
}

async function readConfig() {
  try {
    return JSON.parse(await readFile(CONFIG_PATH, 'utf8'));
  } catch {
    return {};
  }
}

async function writeConfig(config) {
  await mkdir(dirname(CONFIG_PATH), { recursive: true });
  await writeFile(CONFIG_PATH, `${JSON.stringify(config, null, 2)}\n`, {
    mode: 0o600,
  });
}

async function client() {
  const config = await readConfig();
  const key = process.env.MAGI2_API_KEY || config.apiKey;
  const baseUrl = (
    process.env.MAGI2_BASE_URL ||
    config.baseUrl ||
    DEFAULT_BASE_URL
  ).replace(/\/+$/, '');
  if (!key) {
    throw new CliError(
      `No API key. Run "magi2 login" or set MAGI2_API_KEY. Create a key at ${DEFAULT_BASE_URL}/settings/api-keys`
    );
  }
  async function request(path, init = {}) {
    const response = await fetch(`${baseUrl}${path}`, {
      ...init,
      headers: {
        Authorization: `Bearer ${key}`,
        'User-Agent': `magi2aivideo-cli/${VERSION}`,
        ...(init.headers ?? {}),
      },
    });
    const text = await response.text();
    let data;
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { error: { message: text.slice(0, 300) } };
    }
    if (!response.ok) {
      const error = data?.error ?? {};
      const extra = error.buy_url ? `\nBuy Credits: ${error.buy_url}` : '';
      throw new CliError(
        `${error.message ?? `HTTP ${response.status}`}${extra}`
      );
    }
    return data;
  }
  return { request, baseUrl };
}

async function resolveMedia(api, value) {
  if (/^https:\/\//i.test(value) || /^flow_input_/.test(value)) return value;
  if (/^http:\/\//i.test(value)) {
    throw new CliError(`Media URLs must use https:// (${value}).`);
  }
  let bytes;
  try {
    bytes = await readFile(value);
  } catch {
    throw new CliError(`Cannot read file: ${value}`);
  }
  const type = MEDIA_TYPES[extname(value).toLowerCase()];
  if (!type) throw new CliError(`Unsupported file type: ${value}`);
  const form = new FormData();
  form.append('file', new Blob([bytes], { type }), basename(value));
  process.stderr.write(`Uploading ${basename(value)}…\n`);
  const upload = await api.request('/api/v1/uploads', {
    method: 'POST',
    body: form,
  });
  return upload.id;
}

function printVideo(video, json) {
  if (json) {
    console.log(JSON.stringify(video, null, 2));
    return;
  }
  const lines = [
    `id:       ${video.id}`,
    `status:   ${video.status}${video.progress ? ` (${video.progress}%)` : ''}`,
    `mode:     ${video.mode}`,
    `credits:  ${video.credits}`,
  ];
  if (video.video_url) lines.push(`video:    ${video.video_url}`);
  if (video.error) lines.push(`error:    ${video.error}`);
  console.log(lines.join('\n'));
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(api, id, json) {
  const started = Date.now();
  let last = '';
  while (true) {
    const video = await api.request(`/api/v1/videos/${encodeURIComponent(id)}`);
    if (['succeeded', 'failed', 'expired'].includes(video.status)) return video;
    const minutes = Math.floor((Date.now() - started) / 60_000);
    const line = `${video.status}${video.progress ? ` ${video.progress}%` : ''} · ${minutes} min`;
    if (!json && line !== last && stdout.isTTY) {
      process.stderr.write(`\r${line}   `);
      last = line;
    }
    if (Date.now() - started > 60 * 60_000) {
      throw new CliError(
        `Still rendering after 60 min. Check later: magi2 status ${id}`
      );
    }
    await sleep(15_000);
  }
}

async function download(video, out) {
  if (!video.video_url) throw new CliError('This video has no file yet.');
  const target = out || `${video.id}.mp4`;
  const response = await fetch(video.video_url);
  if (!response.ok)
    throw new CliError(`Download failed (HTTP ${response.status}).`);
  await writeFile(target, Buffer.from(await response.arrayBuffer()));
  console.log(`Saved ${target}`);
}

async function main() {
  const { positional, options } = parseArgs(process.argv.slice(2));
  const [command = 'help', ...rest] = positional;
  if (options.version || command === 'version') {
    console.log(VERSION);
    return;
  }
  if (options.help || command === 'help') {
    console.log(HELP);
    return;
  }
  if (command === 'login') {
    let key = rest[0];
    if (!key) {
      const rl = createInterface({ input: stdin, output: stdout });
      key = (
        await rl.question(
          `API key (from ${DEFAULT_BASE_URL}/settings/api-keys): `
        )
      ).trim();
      rl.close();
    }
    if (!/^m2v_[0-9A-Za-z]{40}$/.test(key)) {
      throw new CliError('That does not look like a MAGI-2 API key (m2v_…).');
    }
    const config = await readConfig();
    config.apiKey = key;
    await writeConfig(config);
    process.env.MAGI2_API_KEY = key;
    const credits = await (await client()).request('/api/v1/credits');
    console.log(
      `Saved to ${CONFIG_PATH}. Available Credits: ${credits.available}`
    );
    return;
  }
  if (command === 'logout') {
    const config = await readConfig();
    delete config.apiKey;
    await writeConfig(config);
    console.log('API key removed.');
    return;
  }
  if (command === 'mcp') {
    const config = await readConfig();
    const key = process.env.MAGI2_API_KEY || config.apiKey || 'm2v_your_key';
    const url = `${(process.env.MAGI2_BASE_URL || config.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, '')}/mcp`;
    const remote = {
      mcpServers: {
        magi2: { url, headers: { Authorization: `Bearer ${key}` } },
      },
    };
    const desktop = {
      mcpServers: {
        magi2: {
          command: 'npx',
          args: [
            '-y',
            'mcp-remote',
            url,
            '--header',
            `Authorization: Bearer ${key}`,
          ],
        },
      },
    };
    console.log(`Claude Code (run this once):
  claude mcp add --transport http magi2 ${url} --header "Authorization: Bearer ${key}"

Cursor / Windsurf / other remote-MCP clients (mcp.json):
${JSON.stringify(remote, null, 2)}

Claude Desktop (claude_desktop_config.json):
${JSON.stringify(desktop, null, 2)}
${key === 'm2v_your_key' ? '\nRun "magi2 login" first to fill in your key.' : '\nThese contain your API key — keep them private.'}`);
    return;
  }
  if (command === 'estimate') {
    const seconds = Number(rest[0]);
    if (!Number.isInteger(seconds) || seconds < 4 || seconds > 30) {
      throw new CliError('Usage: magi2 estimate <4-30>');
    }
    console.log(`${seconds}s → ${seconds * 20} Credits`);
    return;
  }

  const api = await client();
  switch (command) {
    case 'generate':
    case 'gen': {
      const prompt = rest.join(' ').trim();
      if (!prompt)
        throw new CliError('Usage: magi2 generate "<prompt>" [options]');
      const body = {
        prompt,
        aspect_ratio: options.ratio ?? '16:9',
        duration: options.duration ? Number(options.duration) : 5,
        generate_audio: !options['no-audio'],
        ...(options.mode ? { mode: options.mode } : {}),
      };
      if (options['first-frame'])
        body.first_frame = await resolveMedia(api, options['first-frame']);
      if (options['last-frame'])
        body.last_frame = await resolveMedia(api, options['last-frame']);
      for (const kind of ['image', 'video', 'audio']) {
        if (options[kind].length) {
          body[`${kind}s`] = [];
          for (const value of options[kind])
            body[`${kind}s`].push(await resolveMedia(api, value));
        }
      }
      const video = await api.request('/api/v1/videos', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (!options.wait) {
        printVideo(video, options.json);
        if (!options.json) {
          console.log(
            `\nRendering takes about 10-20 minutes. Check with: magi2 wait ${video.id} --out video.mp4`
          );
        }
        return;
      }
      if (!options.json)
        console.error(
          `Started ${video.id} (${video.credits} Credits). Waiting…`
        );
      const done = await waitFor(api, video.id, options.json);
      if (stdout.isTTY && !options.json) process.stderr.write('\n');
      printVideo(done, options.json);
      if (done.status === 'succeeded' && options.out)
        await download(done, options.out);
      if (done.status !== 'succeeded') process.exitCode = 1;
      return;
    }
    case 'status': {
      if (!rest[0]) throw new CliError('Usage: magi2 status <id>');
      printVideo(
        await api.request(`/api/v1/videos/${encodeURIComponent(rest[0])}`),
        options.json
      );
      return;
    }
    case 'wait': {
      if (!rest[0]) throw new CliError('Usage: magi2 wait <id> [--out file]');
      const done = await waitFor(api, rest[0], options.json);
      if (stdout.isTTY && !options.json) process.stderr.write('\n');
      printVideo(done, options.json);
      if (done.status === 'succeeded' && options.out)
        await download(done, options.out);
      if (done.status !== 'succeeded') process.exitCode = 1;
      return;
    }
    case 'download': {
      if (!rest[0])
        throw new CliError('Usage: magi2 download <id> [--out file]');
      await download(
        await api.request(`/api/v1/videos/${encodeURIComponent(rest[0])}`),
        options.out
      );
      return;
    }
    case 'list': {
      const limit = options.limit ? Number(options.limit) : 10;
      const { videos } = await api.request(`/api/v1/videos?limit=${limit}`);
      if (options.json) {
        console.log(JSON.stringify(videos, null, 2));
        return;
      }
      if (!videos.length) console.log('No videos yet.');
      for (const video of videos) {
        console.log(
          `${video.created_at.slice(0, 16).replace('T', ' ')}  ${video.status.padEnd(10)} ${String(video.credits).padStart(5)} cr  ${video.id}`
        );
      }
      return;
    }
    case 'credits': {
      const credits = await api.request('/api/v1/credits');
      if (options.json) console.log(JSON.stringify(credits, null, 2));
      else
        console.log(
          `${credits.available} Credits (≈ ${credits.seconds_of_video_available}s of video). Buy more: ${credits.buy_more_url}`
        );
      return;
    }
    default:
      throw new CliError(`Unknown command "${command}". Run "magi2 help".`);
  }
}

main().catch((error) => {
  console.error(
    `magi2: ${error instanceof CliError ? error.message : error?.stack || error}`
  );
  process.exitCode = 1;
});
