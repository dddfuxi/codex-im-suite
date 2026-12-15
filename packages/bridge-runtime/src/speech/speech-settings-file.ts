import fs from 'node:fs';
import path from 'node:path';
import { writeUtf8TextAtomic } from '../atomic-text-file.js';

// Only SpeechControlService's editable fields. Never reserialize credentials,
// installation options, bot identities, or unknown fields via Config defaults.
const editable = new Set([
  'CTI_SPEECH_INPUT_ENABLED', 'CTI_SPEECH_OUTPUT_ENABLED', 'CTI_SPEECH_CHANNELS',
  'CTI_SPEECH_REPLY_POLICY', 'CTI_SPEECH_DELIVERY_MODE', 'CTI_SPEECH_ASR_PROVIDER',
  'CTI_SPEECH_TTS_PROVIDER', 'CTI_SPEECH_TTS_MODEL_ID', 'CTI_SPEECH_TONE_POLICY',
  'CTI_SPEECH_VOICE_PROFILE', 'CTI_SINGING_ENABLED', 'CTI_SINGING_PROVIDER', 'CTI_SINGING_VOICE_PROFILE',
]);

function readSpeechSettingsSnapshot(file: string): string | undefined {
  if (!path.isAbsolute(file)) throw new Error('speech_config_path_invalid');
  const directory = path.dirname(file);
  if (path.relative(directory, fs.realpathSync.native(directory)) !== '') throw new Error('speech_config_path_invalid');
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 4 * 1024 * 1024) {
    throw new Error('speech_config_path_invalid');
  }
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(fs.readFileSync(file));
}

/** Capture before loading the model list. A stale panel may not replace a newer profile. */
export function openSpeechSettingsWriter(file: string) {
  const snapshot = readSpeechSettingsSnapshot(file);
  return (entries: readonly [string, string][]): void => {
    const updates = new Map(entries.filter(([key]) => editable.has(key)));
    if (updates.size !== editable.size || [...updates.values()].some(value => typeof value !== 'string' || /[\r\n\0]/u.test(value))) {
      throw new Error('speech_config_values_invalid');
    }
    const source = snapshot ?? '';
    const bom = source.startsWith('\uFEFF') ? '\uFEFF' : '';
    const newline = source.includes('\r\n') ? '\r\n' : '\n';
    const preserved = source.slice(bom.length).split(/(?<=\n)/u).filter(line => {
      const key = /^\s*([a-z_][a-z0-9_]*)\s*=/iu.exec(line)?.[1]?.toUpperCase();
      return !key || (!editable.has(key) && key !== 'CTI_SPEECH_ACTIVE_VOICE_PROFILE_ID');
    }).join('');
    const output = bom + preserved + (preserved && !preserved.endsWith('\n') ? newline : '')
      + [...updates].filter(([, value]) => value !== '').map(([key, value]) => key + '=' + value + newline).join('');
    const lock = file + '.speech.lock';
    const descriptor = fs.openSync(lock, 'wx', 0o600);
    try {
      if (readSpeechSettingsSnapshot(file) !== snapshot) throw new Error('speech_config_changed');
      writeUtf8TextAtomic(file, output);
    } finally {
      fs.closeSync(descriptor);
      fs.unlinkSync(lock);
    }
  };
}
