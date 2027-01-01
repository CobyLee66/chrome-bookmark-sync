import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface MockChromeHandle {
  store: Map<string, unknown>;
  setEmail: (email: string | null) => void;
  getProfileUserInfo: ReturnType<typeof vi.fn>;
}

function createMockChrome(initialEmail: string | null): MockChromeHandle {
  const store = new Map<string, unknown>();
  let currentEmail: string | null = initialEmail;

  const getProfileUserInfo = vi.fn(async () => {
    return { email: currentEmail ?? '', id: 'mock-user-1' };
  });

  const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

  const local = {
    get: vi.fn(async (keys?: string | string[] | Record<string, unknown> | null) => {
      const out: Record<string, unknown> = {};
      if (typeof keys === 'string') {
        if (store.has(keys)) out[keys] = clone(store.get(keys));
        return out;
      }
      if (Array.isArray(keys)) {
        for (const k of keys) {
          if (store.has(k)) out[k] = clone(store.get(k));
        }
        return out;
      }
      if (keys && typeof keys === 'object') {
        for (const k of Object.keys(keys)) {
          out[k] = store.has(k) ? clone(store.get(k)) : keys[k];
        }
        return out;
      }
      for (const [k, v] of store.entries()) out[k] = clone(v);
      return out;
    }),
    set: vi.fn(async (items: Record<string, unknown>) => {
      for (const [k, v] of Object.entries(items)) {
        store.set(k, clone(v));
      }
    }),
    remove: vi.fn(async (keys: string | string[]) => {
      const list = Array.isArray(keys) ? keys : [keys];
      for (const k of list) store.delete(k);
    }),
  };

  const chromeMock = {
    storage: {
      local,
      onChanged: {
        addListener: vi.fn(),
        removeListener: vi.fn(),
      },
    },
    identity: {
      getProfileUserInfo,
    },
  };

  const result: MockChromeHandle = {
    store,
    setEmail: (email: string | null) => {
      currentEmail = email;
    },
    getProfileUserInfo,
  };
  return Object.assign(result, chromeMock);
}

describe('settings.ts profileLabel 自动获取与自定义标记', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('未手动改过名称时自动填入 Chrome 邮箱，切换账号后 loadSettings(true) 自动更新', async () => {
    const mock = createMockChrome('lucy.work@gmail.com');
    vi.stubGlobal('chrome', mock);

    const mod = await import('./settings');
    const first = await mod.loadSettings();
    expect(first.profileLabel).toBe('lucy.work@gmail.com');
    expect(first.profileLabelCustom).toBe(false);

    mock.setEmail('lucy.personal@gmail.com');
    const second = await mod.loadSettings(true);
    expect(second.profileLabel).toBe('lucy.personal@gmail.com');
    expect(second.profileLabelCustom).toBe(false);

    const saved = mock.store.get('settings') as { profileLabel?: string } | undefined;
    expect(saved?.profileLabel).toBe('lucy.personal@gmail.com');
  });

  it('手动改名后 profileLabelCustom 变为 true，之后 Chrome 邮箱变化也不覆盖自定义名称', async () => {
    const mock = createMockChrome('lucy.work@gmail.com');
    vi.stubGlobal('chrome', mock);

    const mod = await import('./settings');
    const beforeCustom = await mod.loadSettings();
    expect(beforeCustom.profileLabelCustom).toBe(false);

    const renamed = await mod.updateSettings({ profileLabel: '我的工作号' });
    expect(renamed.profileLabel).toBe('我的工作号');
    expect(renamed.profileLabelCustom).toBe(true);

    mock.setEmail('another.account@gmail.com');
    const afterSwitch = await mod.loadSettings(true);
    expect(afterSwitch.profileLabel).toBe('我的工作号');
    expect(afterSwitch.profileLabelCustom).toBe(true);

    const cachedToo = await mod.loadSettings(false);
    expect(cachedToo.profileLabel).toBe('我的工作号');
  });

  it('Chrome 未登录账号 (email="") 时使用非空回退名称，拿到邮箱后自动填入邮箱', async () => {
    const mock = createMockChrome('');
    vi.stubGlobal('chrome', mock);

    const mod = await import('./settings');
    const anon = await mod.loadSettings();
    expect(anon.profileLabel.trim().length).toBeGreaterThan(0);
    expect(anon.profileLabel.startsWith('本机·')).toBe(true);
    expect(anon.profileLabelCustom).toBe(false);

    mock.setEmail('later.signed.in@gmail.com');
    const signedIn = await mod.loadSettings(true);
    expect(signedIn.profileLabel).toBe('later.signed.in@gmail.com');
  });

  it('toPublicSettings 剥离 weiyunToken 与 weiyunEndpoint，保留 hasWeiyunToken 布尔值', async () => {
    const mock = createMockChrome('lucy.work@gmail.com');
    vi.stubGlobal('chrome', mock);

    const mod = await import('./settings');
    const updated = await mod.updateSettings({
      weiyunToken: 'fake-secret-token-xyz',
      weiyunEndpoint: 'https://custom-endpoint.example.test/mcp',
    });
    const pub = mod.toPublicSettings(updated) as unknown as Record<string, unknown>;
    expect('weiyunToken' in pub).toBe(false);
    expect('weiyunEndpoint' in pub).toBe(false);
    expect(pub.hasWeiyunToken).toBe(true);
    expect(JSON.stringify(pub).includes('fake-secret-token-xyz')).toBe(false);

    const cleared = await mod.updateSettings({ weiyunToken: '' });
    expect(mod.toPublicSettings(cleared).hasWeiyunToken).toBe(false);
  });

  it('chrome.identity.getProfileUserInfo 抛异常时不崩溃并走回退标签，恢复后仍能识别邮箱', async () => {
    const mock = createMockChrome('recover@gmail.com');
    vi.stubGlobal('chrome', mock);

    const mod = await import('./settings');
    mock.getProfileUserInfo.mockRejectedValueOnce(new Error('identity permission denied'));

    const fallback = await mod.loadSettings(true);
    expect(fallback.profileLabel.trim().length).toBeGreaterThan(0);
    expect(fallback.profileLabelCustom).toBe(false);

    const afterRecover = await mod.loadSettings(true);
    expect(afterRecover.profileLabel).toBe('recover@gmail.com');
  });

  it('移动设备书签（syncMobile）默认勾选为 true，已有明确 false 设置时尊重原值', async () => {
    const mock = createMockChrome('mobile-default@gmail.com');
    vi.stubGlobal('chrome', mock);
    const mod = await import('./settings');
    expect(mod.defaultSettings().syncMobile).toBe(true);
    expect(mod.enabledRootsFromSettings(mod.defaultSettings())).toEqual([
      'root:bar',
      'root:other',
      'root:mobile',
    ]);
    const fresh = await mod.loadSettings();
    expect(fresh.syncMobile).toBe(true);

    await mod.updateSettings({ syncMobile: false });
    const explicitOff = await mod.loadSettings(true);
    expect(explicitOff.syncMobile).toBe(false);
    expect(mod.enabledRootsFromSettings(explicitOff)).toEqual(['root:bar', 'root:other']);
  });
});
