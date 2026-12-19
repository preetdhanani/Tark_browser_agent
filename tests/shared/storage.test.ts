import test from 'node:test';
import assert from 'node:assert/strict';
import type { JsonObject } from '../../src/shared/json.ts';

// Mock global chrome object before loading storage module
const mockStorageData: JsonObject = {};
// Only storage.local get and set exist here, so the mock is not a full chrome namespace.
globalThis.chrome = {
  storage: {
    local: {
      get: (keys: Array<string>, cb: (items: JsonObject) => void) => {
        const result: JsonObject = {};
        keys.forEach(k => { result[k] = mockStorageData[k]; });
        cb(result);
      },
      set: (items: JsonObject, cb?: () => void) => {
        Object.assign(mockStorageData, items);
        if (cb) cb();
      }
    }
  }
} as unknown as typeof chrome;

const { Storage, DEFAULT_SETTINGS, DEFAULT_PROVIDER_CONFIGS, saveCustomProvider } = await import('../../src/shared/storage.ts');

test('Storage - DEFAULT_SETTINGS sanity check', () => {
  assert.equal(DEFAULT_SETTINGS.provider, 'ollama');
  assert.equal(DEFAULT_SETTINGS.developerMode, false);
  assert.equal(DEFAULT_SETTINGS.maxSteps, 250);
  assert.equal(DEFAULT_SETTINGS.effortDefault, 'medium');
  assert.ok(DEFAULT_SETTINGS.providerConfigs);
  assert.equal(DEFAULT_PROVIDER_CONFIGS.nvidia.baseUrl, 'https://integrate.api.nvidia.com/v1');
  assert.equal(DEFAULT_PROVIDER_CONFIGS.nvidia.model, 'meta/llama-3.3-70b-instruct');
  assert.equal(DEFAULT_PROVIDER_CONFIGS.nvidia.llmTimeoutMs, 300_000);
  assert.equal(DEFAULT_PROVIDER_CONFIGS.ollama.model, 'qwen3.8:27b-mlx');
});

test('Storage - an old stored execute_js opt-in is dropped (there is no execute_js tool)', async () => {
  assert.equal('allowExecuteJs' in DEFAULT_SETTINGS, false);
  mockStorageData['agent_settings'] = { provider: 'openrouter', maxSteps: 250, allowExecuteJs: true };
  assert.equal('allowExecuteJs' in (await Storage.getSettings()), false);
  delete mockStorageData['agent_settings'];
});

test('Storage - removed built-in providers migrate to the default provider', async () => {
  for (const provider of ['agent_router', 'openai_compatible']) {
    mockStorageData['agent_settings'] = { provider };
    assert.equal((await Storage.getSettings()).provider, DEFAULT_SETTINGS.provider, provider);
  }
  delete mockStorageData['agent_settings'];
});

test('Storage - screenshots is always on', async () => {
  // Every page load gets an image; there is no off/auto/vision toggle anymore.
  assert.equal(DEFAULT_SETTINGS.screenshots, true);
  mockStorageData['agent_settings'] = { provider: 'openrouter', maxSteps: 250 };
  assert.equal((await Storage.getSettings()).screenshots, true);
  delete mockStorageData['agent_settings'];
});

test('Storage - getSettings & saveSettings roundtrip', async () => {
  const initial = await Storage.getSettings();
  assert.equal(initial.maxSteps, 250);
  assert.equal(initial.effortDefault, 'medium');

  await Storage.saveSettings({ maxSteps: 300, effortDefault: 'high' });
  const updated = await Storage.getSettings();
  assert.equal(updated.maxSteps, 300);
  assert.equal(updated.effortDefault, 'high');
});

test('Storage - one-time migration from maxSteps 25 to 250', async () => {
  // Simulate legacy stored settings with maxSteps: 25
  mockStorageData['agent_settings'] = { maxSteps: 25, provider: 'openrouter' };
  const settings = await Storage.getSettings();
  assert.equal(settings.maxSteps, 250);
});

test('Storage - Per-Provider API Key Isolation', async () => {
  // Configure OpenRouter Key
  await Storage.saveSettings({
    provider: 'openrouter',
    apiKey: 'sk-or-v1-openrouter-test-key-12345',
    baseUrl: 'https://openrouter.ai/api/v1',
    model: 'anthropic/claude-3.5-sonnet'
  });

  // Switch to Gemini and set Gemini Key
  await Storage.saveSettings({
    provider: 'gemini',
    apiKey: 'AIzaSyGeminiTestKey67890',
    baseUrl: '',
    model: 'gemini-1.5-flash'
  });

  // Switch to NVIDIA and set NVIDIA Key
  await Storage.saveSettings({
    provider: 'nvidia',
    apiKey: 'nvapi-nvidia-test-key-54321',
    baseUrl: 'https://integrate.api.nvidia.com/v1',
    model: 'meta/llama-3.3-70b-instruct'
  });

  const settings = await Storage.getSettings();
  assert.equal(settings.providerConfigs.openrouter.apiKey, 'sk-or-v1-openrouter-test-key-12345');
  assert.equal(settings.providerConfigs.gemini.apiKey, 'AIzaSyGeminiTestKey67890');
  assert.equal(settings.providerConfigs.nvidia.apiKey, 'nvapi-nvidia-test-key-54321');
  assert.equal(settings.providerConfigs.openrouter.model, 'anthropic/claude-3.5-sonnet');
  assert.equal(settings.providerConfigs.gemini.model, 'gemini-1.5-flash');
  assert.equal(settings.providerConfigs.nvidia.model, 'meta/llama-3.3-70b-instruct');
});

test('Storage - Model Caching per provider cacheKey', async () => {
  const cacheKey = 'openrouter_https://openrouter.ai/api/v1_key123';
  const modelsList = ['anthropic/claude-3.5-sonnet', 'deepseek/deepseek-r1', 'meta-llama/llama-3.3-70b-instruct'];

  await Storage.saveCachedModels(cacheKey, modelsList);
  const retrieved = await Storage.getCachedModels(cacheKey);

  assert.deepEqual(retrieved, modelsList);
});

test('Storage - one-time migration for nvidia default timeout', async () => {
  mockStorageData['agent_settings'] = {
    provider: 'nvidia',
    providerConfigs: {
      nvidia: { baseUrl: 'https://integrate.api.nvidia.com/v1', apiKey: '', model: 'meta/llama-3.3-70b-instruct' }
    }
  };
  const settings = await Storage.getSettings();
  assert.equal(settings.providerConfigs.nvidia.llmTimeoutMs, 300_000);
});

test('Storage - saveSettings does not leak per-provider llmTimeoutMs to non-nvidia providers (BUG-06)', async () => {
  // Saving global llmTimeoutMs under openai should NOT write llmTimeoutMs into openai providerConfig
  await Storage.saveSettings({ provider: 'openai', llmTimeoutMs: 65_000 });
  const settings = await Storage.getSettings();
  assert.equal(settings.llmTimeoutMs, 65_000);
  assert.equal(settings.providerConfigs.openai.llmTimeoutMs, undefined);

  // Saving for nvidia updates nvidia providerConfig, but does NOT pollute top-level global llmTimeoutMs
  await Storage.saveSettings({ provider: 'nvidia', llmTimeoutMs: 250_000 });
  const nvidiaSettings = await Storage.getSettings();
  assert.equal(nvidiaSettings.providerConfigs.nvidia.llmTimeoutMs, 250_000);
  assert.equal(nvidiaSettings.llmTimeoutMs, 65_000, 'saving nvidia provider timeout must not overwrite global timeout');

  // Switching back to openai preserves the 65000 global timeout
  await Storage.saveSettings({ provider: 'openai' });
  const restoredSettings = await Storage.getSettings();
  assert.equal(restoredSettings.llmTimeoutMs, 65_000, 'global timeout is preserved when switching back');
});

test('Storage - systemInstructions defaults to Tark and migrates legacy Tarka default only', async () => {
  assert.ok(DEFAULT_SETTINGS.systemInstructions.startsWith('You are Tark,'));

  mockStorageData['agent_settings'] = {
    provider: 'ollama',
    systemInstructions: 'You are Tarka, an autonomous web browsing AI agent. Your goal is to help the user complete tasks on the web efficiently and accurately.'
  };
  assert.equal((await Storage.getSettings()).systemInstructions, DEFAULT_SETTINGS.systemInstructions);

  mockStorageData['agent_settings'] = { provider: 'ollama' };
  assert.equal((await Storage.getSettings()).systemInstructions, DEFAULT_SETTINGS.systemInstructions);

  mockStorageData['agent_settings'] = { provider: 'ollama', systemInstructions: '' };
  assert.equal((await Storage.getSettings()).systemInstructions, '');

  mockStorageData['agent_settings'] = { provider: 'ollama', systemInstructions: 'Custom prompt for Tarka test' };
  assert.equal((await Storage.getSettings()).systemInstructions, 'Custom prompt for Tarka test');

  delete mockStorageData['agent_settings'];
});

test('Storage - effortAdaptive defaults to true for fresh and legacy settings and preserves explicit false', async () => {
  delete mockStorageData['agent_settings'];
  assert.equal((await Storage.getSettings()).effortAdaptive, true);

  mockStorageData['agent_settings'] = { provider: 'nvidia', model: 'm' };
  assert.equal((await Storage.getSettings()).effortAdaptive, true);

  await Storage.saveSettings({ effortAdaptive: false });
  assert.equal((await Storage.getSettings()).effortAdaptive, false);

  delete mockStorageData['agent_settings'];
});

test('Storage - saveSettings rejects plain HTTP with API key on built-in non-loopback host, but allows unrelated saves', async () => {
  delete mockStorageData['agent_settings'];
  await assert.rejects(
    () => Storage.saveSettings({ provider: 'openai', baseUrl: 'http://remote.example/v1', apiKey: 'sk-secret' }),
    /plain HTTP/
  );
  await Storage.saveSettings({ provider: 'openai', baseUrl: 'http://127.0.0.1:8080/v1', apiKey: 'sk-secret' });
  mockStorageData['agent_settings'] = { provider: 'openai', baseUrl: 'http://legacy.example/v1', apiKey: 'sk-legacy' };
  const saved = await Storage.saveSettings({ developerMode: true });
  assert.equal(saved.developerMode, true);
  delete mockStorageData['agent_settings'];
});

test('Storage - concurrent saveSettings serialize, saveCustomProvider does not deadlock, and lastError rejects', async () => {
  delete mockStorageData['agent_settings'];
  const origLocal = (globalThis.chrome as any).storage.local;
  const origRuntime = (globalThis.chrome as any).runtime;
  try {
    (globalThis.chrome as any).storage.local = {
      get: (keys: Array<string>, cb: (items: JsonObject) => void) => {
        setTimeout(() => {
          const result: JsonObject = {};
          keys.forEach((k) => { result[k] = mockStorageData[k]; });
          cb(result);
        }, 5);
      },
      set: (items: JsonObject, cb?: () => void) => {
        setTimeout(() => {
          Object.assign(mockStorageData, items);
          if (cb) cb();
        }, 5);
      },
      remove: (keys: Array<string>, cb?: () => void) => {
        setTimeout(() => {
          for (const k of keys) delete mockStorageData[k];
          if (cb) cb();
        }, 5);
      }
    };

    const [a, b] = await Promise.all([
      Storage.saveSettings({ maxSteps: 111 }),
      Storage.saveSettings({ developerMode: true })
    ]);
    assert.ok(a.maxSteps === 111 || b.maxSteps === 111);
    const merged = await Storage.getSettings();
    assert.equal(merged.maxSteps, 111);
    assert.equal(merged.developerMode, true);

    const cp = await saveCustomProvider({
      id: 'local-gw',
      displayName: 'Local Gateway',
      protocol: 'openai',
      baseUrl: 'https://gw.example/v1',
      models: ['m1'],
      keyMode: 'apiKey',
      apiKey: 'k1'
    });
    assert.equal(cp.ok, true);
    assert.ok(cp.settings?.customProviders?.['local-gw']);

    (globalThis.chrome as any).runtime = { lastError: { message: 'QUOTA_BYTES exceeded' } };
    await assert.rejects(() => Storage.getSettings(), /QUOTA_BYTES/);
    await assert.rejects(() => Storage.saveSettings({ maxSteps: 50 }), /QUOTA_BYTES/);
    await assert.rejects(() => Storage.deleteSession('c1'), /QUOTA_BYTES/);
    (globalThis.chrome as any).runtime = { lastError: null };
    const prevRemove = (globalThis.chrome as any).storage.local.remove;
    (globalThis.chrome as any).storage.local.remove = (_keys: Array<string>, cb?: () => void) => {
      (globalThis.chrome as any).runtime = { lastError: { message: 'REMOVE_FAILED' } };
      if (cb) cb();
    };
    await assert.rejects(() => Storage.deleteSession('c1'), /REMOVE_FAILED/);
    (globalThis.chrome as any).storage.local.remove = prevRemove;
  } finally {
    (globalThis.chrome as any).storage.local = origLocal;
    (globalThis.chrome as any).runtime = origRuntime;
    delete mockStorageData['agent_settings'];
  }
});
