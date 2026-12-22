const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const SOUNDS_DIR = path.join(__dirname, '..', 'sounds');
const SETTINGS_PATH = path.join(__dirname, '..', 'data', 'audio.json');
const DEVICE = 'plughw:CARD=MAX98357A,DEV=0';
const CUE_NAME = /^[a-z0-9_-]+\/[a-z0-9_-]+$/;

function scaleWav(buffer, gain) {
  if (buffer.length < 44) return null;
  if (buffer.toString('ascii', 0, 4) !== 'RIFF') return null;
  if (buffer.toString('ascii', 8, 12) !== 'WAVE') return null;
  let offset = 12;
  let format = 0;
  let bits = 0;
  let dataAt = -1;
  let dataSize = 0;
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString('ascii', offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (id === 'fmt ' && size >= 16) {
      format = buffer.readUInt16LE(body);
      bits = buffer.readUInt16LE(body + 14);
    } else if (id === 'data') {
      dataAt = body;
      dataSize = size;
      break;
    }
    offset = body + size + (size & 1);
  }
  if (format !== 1 || bits !== 16 || dataAt < 0) return null;
  const out = Buffer.from(buffer);
  const end = Math.min(out.length, dataAt + dataSize);
  for (let i = dataAt; i + 1 < end; i += 2) {
    const sample = out.readInt16LE(i);
    const next = Math.round(sample * gain);
    out.writeInt16LE(Math.max(-32768, Math.min(32767, next)), i);
  }
  return out;
}

class Audio {
  constructor() {
    this.proc = null;
    this.disabled = false;
    this.volume = 100;
    this.pending = null;
    this.listener = null;
    this.saveTimer = null;
    this.load();
  }

  load() {
    try {
      const raw = JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf8'));
      const volume = Math.round(Number(raw.volume));
      if (volume >= 0 && volume <= 100) this.volume = volume;
    } catch (err) {
      this.volume = 100;
    }
  }

  start() {
    this.play('common/new_year');
  }

  snapshot() {
    return {
      volume: this.volume,
      hardware: this.disabled ? 'off' : 'ok',
    };
  }

  onChange(listener) {
    this.listener = listener;
  }

  notify() {
    if (this.listener) this.listener(this.snapshot());
  }

  apply(payload) {
    const data = payload && typeof payload === 'object' ? payload : {};
    const volume = Math.round(Number(data.volume));
    if (!Number.isFinite(volume) || volume < 0 || volume > 100) {
      return { ok: false, error: 'Громкость от 0 до 100' };
    }
    this.volume = volume;
    this.persistSoon();
    if (volume === 0) this.release();
    this.notify();
    return { ok: true };
  }

  play(name, onDone) {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (this.pending === finish) this.pending = null;
      if (typeof onDone === 'function') onDone();
    };
    if (this.disabled || this.volume === 0) {
      finish();
      return;
    }
    if (typeof name !== 'string' || !CUE_NAME.test(name)) {
      console.log('Неизвестный звук: ' + name);
      finish();
      return;
    }
    const fileName = name + '.wav';
    const file = path.join(SOUNDS_DIR, ...name.split('/')) + '.wav';
    if (!fs.existsSync(file)) {
      console.log('Нет файла звука: sounds/' + fileName);
      finish();
      return;
    }

    this.stopPlayback();
    const level = this.volume === 100 ? '' : ', ' + this.volume + '%';
    console.log('Звук: ' + name + level);
    if (this.volume === 100) {
      this.begin(['-q', '-D', DEVICE, file], finish, null);
      return;
    }

    let wav = null;
    try {
      wav = scaleWav(fs.readFileSync(file), this.volume / 100);
    } catch (err) {
      console.log('Не прочитался звук: ' + err.message);
      finish();
      return;
    }
    if (!wav) {
      console.log('Необычный формат, играю как есть: sounds/' + fileName);
      this.begin(['-q', '-D', DEVICE, file], finish, null);
      return;
    }
    this.begin(['-q', '-D', DEVICE, '-'], finish, wav);
  }

  begin(args, finish, wav) {
    const proc = spawn('aplay', args, {
      stdio: [wav ? 'pipe' : 'ignore', 'ignore', 'pipe'],
    });
    this.proc = proc;
    this.pending = finish;
    let note = '';

    if (wav) {
      proc.stdin.on('error', () => {});
      proc.stdin.end(wav);
    }
    proc.stderr.on('data', (chunk) => {
      note = (note + chunk.toString()).trim().slice(-240);
    });
    proc.stderr.on('error', () => {});
    proc.on('error', (err) => {
      if (this.proc === proc) this.proc = null;
      const reason = err.code === 'ENOENT' ? 'не найден aplay' : err.message;
      this.disable(reason);
      finish();
    });
    proc.on('exit', (code) => {
      if (this.proc !== proc) return;
      this.proc = null;
      if (code) this.disable(note || 'нет карты MAX98357A');
      finish();
    });
  }

  release() {
    const done = this.pending;
    this.pending = null;
    this.stopPlayback();
    if (done) done();
  }

  stop() {
    this.pending = null;
    this.stopPlayback();
  }

  stopPlayback() {
    const proc = this.proc;
    this.proc = null;
    if (!proc) return;
    try {
      proc.kill('SIGTERM');
    } catch {
      return;
    }
  }

  disable(reason) {
    if (this.disabled) return;
    this.disabled = true;
    this.stopPlayback();
    console.log('Звук выключен: ' + reason);
    this.notify();
  }

  persistSoon() {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.save();
    }, 400);
    this.saveTimer.unref();
  }

  save() {
    try {
      fs.mkdirSync(path.dirname(SETTINGS_PATH), { recursive: true });
      const tmp = SETTINGS_PATH + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify({ volume: this.volume }));
      fs.renameSync(tmp, SETTINGS_PATH);
    } catch (err) {
      console.log('Не сохранилась громкость: ' + err.message);
    }
  }
}

module.exports = { Audio };
