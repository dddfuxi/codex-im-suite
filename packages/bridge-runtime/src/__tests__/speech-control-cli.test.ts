import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

import { resolveSpeechControlTtsTimeoutMs, resolveSpeechSkillRoot } from '../speech/speech-control-cli.js';
import { openSpeechSettingsWriter } from '../speech/speech-settings-file.js';
import { loadSpeechRuntimeConfig, speechConfigToEnvEntries } from '../speech/runtime-config.js';

describe('speech settings preservation', () => {
  function fixture() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cti-speech-settings-'));
    const file = path.join(root, 'config.env');
    const prefix = '\uFEFF# 自定义名称\r\nCTI_BOT_NAME=测试\nCTI_BOT_PINNED_HARNESS=true\r\nCTI_SINGING_API_TOKEN=dummy\r\nFOO="a=b"\r\n';
    fs.writeFileSync(file, prefix + 'CTI_SPEECH_OUTPUT_ENABLED=false\ncti_speech_output_enabled=false\r\n');
    const entries = speechConfigToEnvEntries({ ...loadSpeechRuntimeConfig(new Map()), outputEnabled: true });
    return { root, file, prefix, entries };
  }
  it('only replaces known editable voice fields without rewriting bot, credential, BOM or unknown lines', () => {
    const { root, file, prefix, entries } = fixture();
    try {
      openSpeechSettingsWriter(file)(entries);
      const content = fs.readFileSync(file, 'utf8');
      assert.ok(content.startsWith(prefix));
      assert.equal((content.match(/^CTI_SPEECH_OUTPUT_ENABLED=/gim) || []).length, 1);
      assert.match(content, /^CTI_SPEECH_OUTPUT_ENABLED=true$/m);
      assert.deepEqual(fs.readdirSync(root), ['config.env']);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  it('refuses stale saves, lock contention, injected lines and hard-linked profiles', () => {
    const { root, file, entries } = fixture();
    try {
      const write = openSpeechSettingsWriter(file);
      fs.writeFileSync(file + '.speech.lock', 'busy');
      assert.throws(() => write(entries), /EEXIST/);
      assert.equal(fs.readFileSync(file + '.speech.lock', 'utf8'), 'busy');
      fs.unlinkSync(file + '.speech.lock');
      fs.appendFileSync(file, 'CTI_BOT_ID=newer\n');
      const edited = fs.readFileSync(file);
      assert.throws(() => write(entries), /speech_config_changed/);
      assert.throws(() => openSpeechSettingsWriter(file)([...entries, ['CTI_SPEECH_CHANNELS', 'feishu\nCTI_HOME=ignored']]), /values_invalid/);
      fs.linkSync(file, path.join(root, 'copy.env'));
      assert.throws(() => openSpeechSettingsWriter(file), /path_invalid/);
      assert.deepEqual(fs.readFileSync(file), edited);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});

describe('speech control CLI root resolution', () => {
  it('resolves both source and dist entrypoints to the package root', () => {
    const root = path.resolve(path.sep, 'tmp', 'claude-to-im-skill');
    assert.equal(resolveSpeechSkillRoot(path.join(root, 'src', 'speech', 'speech-control-cli.ts')), root);
    assert.equal(resolveSpeechSkillRoot(path.join(root, 'dist', 'speech-control-cli.mjs')), root);
  });

  it('uses the independent TTS synthesis ceiling instead of the short request timeout', () => {
    assert.equal(resolveSpeechControlTtsTimeoutMs({ synthesisTimeoutMs: 600_000 }), 610_000);
    assert.equal(resolveSpeechControlTtsTimeoutMs({ synthesisTimeoutMs: 900_000 }), 14 * 60_000);
  });
});
