// Linux + PipeWire: share "everything the computer plays except DuoCall itself".
//
// System loopback (the monitor of the default output) also contains the call, so friends
// would hear themselves; subtracting it afterwards is unreliable on PipeWire (its adaptive
// resampling jitters the path). PipeWire can link one stream to several places, so instead:
//   - create a virtual source "DuoCall-share" (shows up as an input device),
//   - whenever a new playback stream appears (pactl subscribe; plus a slow safety poll), link
//     the output ports of every playback stream that is NOT DuoCall to it.
// Apps keep playing to the speakers exactly as before (no added latency); the capture simply
// never contains the call. Needs pactl, pw-dump and pw-link (standard on PipeWire desktops).
const { execFile, spawn } = require('child_process');

const NODE_NAME = 'duocall_share';
const LABEL = 'DuoCall-share';

function run(cmd, args, timeout = 4000) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout, maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) { err.stderr = stderr; reject(err); } else resolve(stdout);
    });
  });
}

// Which input channel of our stereo source a playback channel goes to.
const CHANNEL_MAP = {
  FL: ['FL'], FR: ['FR'], MONO: ['FL', 'FR'], FC: ['FL', 'FR'],
  RL: ['FL'], RR: ['FR'], SL: ['FL'], SR: ['FR'], LFE: [],
};

class PipeWireShare {
  constructor({ isOwnStream, log = () => {} }) {
    this.isOwnStream = isOwnStream; // (props) => true for DuoCall's own playback
    this.log = log;
    this.moduleId = null;
    this.timer = null;
    this.busy = false;
  }

  static async available() {
    if (process.platform !== 'linux') return false;
    try {
      const info = await run('pactl', ['info']);
      if (!/PipeWire/i.test(info)) return false;
      await run('pw-link', ['--version']);
      await run('pw-dump', ['--version']);
      return true;
    } catch {
      return false;
    }
  }

  static async removeLeftovers() {
    try {
      const out = await run('pactl', ['list', 'short', 'modules']);
      for (const line of out.split('\n')) {
        if (line.includes(`sink_name=${NODE_NAME}`)) await run('pactl', ['unload-module', line.split('\t')[0]]).catch(() => {});
      }
    } catch {}
  }

  async start() {
    await PipeWireShare.removeLeftovers();
    const id = await run('pactl', ['load-module', 'module-null-sink',
      'media.class=Audio/Source/Virtual', `sink_name=${NODE_NAME}`,
      'channel_map=front-left,front-right', `sink_properties=device.description=${LABEL}`]);
    this.moduleId = id.trim();
    await this.sync();
    const kick = () => {
      clearTimeout(this.kickTimer);
      this.kickTimer = setTimeout(() => this.sync().catch((e) => this.log('pipewire sync failed', e.message)), 120);
    };
    // React to new/changed playback streams right away instead of polling pw-dump constantly.
    try {
      this.sub = spawn('pactl', ['subscribe'], { stdio: ['ignore', 'pipe', 'ignore'] });
      this.sub.stdout.on('data', (d) => { if (/sink-input/.test(String(d))) kick(); });
      this.sub.on('error', () => {});
    } catch {}
    this.timer = setInterval(kick, 3000); // safety net
    return { label: LABEL };
  }

  async stop() {
    clearInterval(this.timer);
    clearTimeout(this.kickTimer);
    this.timer = null;
    try { this.sub?.kill(); } catch {}
    this.sub = null;
    if (this.moduleId) await run('pactl', ['unload-module', this.moduleId]).catch(() => {});
    this.moduleId = null;
  }

  async sync() {
    if (this.busy) { this.again = true; return; }
    this.busy = true;
    this.again = false;
    try {
      const objs = JSON.parse(await run('pw-dump', []));
      const nodes = new Map();
      const ports = [];
      const links = new Set();
      for (const o of objs) {
        if (o.type === 'PipeWire:Interface:Node') nodes.set(o.id, o.info?.props || {});
        else if (o.type === 'PipeWire:Interface:Port') ports.push({ id: o.id, ...(o.info?.props || {}), direction: o.info?.direction });
        else if (o.type === 'PipeWire:Interface:Link') links.add(`${o.info?.['output-port-id']}>${o.info?.['input-port-id']}`);
      }
      const targetId = [...nodes].find(([, p]) => p['node.name'] === NODE_NAME)?.[0];
      if (targetId == null) return;
      const inPorts = {};
      for (const p of ports) {
        if (p['node.id'] === targetId && p.direction === 'input') inPorts[p['audio.channel']] = p.id;
      }
      for (const p of ports) {
        if (p.direction !== 'output') continue;
        const props = nodes.get(p['node.id']);
        if (!props || props['media.class'] !== 'Stream/Output/Audio') continue;
        if (this.isOwnStream(props)) continue;
        for (const ch of CHANNEL_MAP[p['audio.channel']] || ['FL', 'FR']) {
          const dst = inPorts[ch];
          if (dst == null || links.has(`${p.id}>${dst}`)) continue;
          await run('pw-link', [String(p.id), String(dst)]).catch((e) => {
            if (!/exist/i.test(e.stderr || '')) this.log('pw-link failed', e.stderr || e.message);
          });
        }
      }
    } finally {
      this.busy = false;
      if (this.again && this.moduleId) setTimeout(() => this.sync().catch(() => {}), 50);
    }
  }
}

module.exports = { PipeWireShare, LABEL };
