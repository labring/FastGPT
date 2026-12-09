import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const documentRoot = path.resolve(scriptDir, '..');
const compiled = new Map();

function createRuntime({
  hostname = 'doc.fastgpt.cn',
  protocol = 'https:',
  initialCookie = '',
  initialStorage = {}
} = {}) {
  const storageValues = new Map(Object.entries(initialStorage));
  const localStorage = {
    getItem: (key) => (storageValues.has(key) ? storageValues.get(key) : null),
    setItem: (key, value) => {
      storageValues.set(key, String(value));
    },
    removeItem: (key) => {
      storageValues.delete(key);
    }
  };

  const writtenCookies = [];
  const cookieJar = new Map();
  if (initialCookie) {
    for (const part of initialCookie.split(';')) {
      const trimmed = part.trim();
      const eq = trimmed.indexOf('=');
      if (eq !== -1) {
        cookieJar.set(trimmed.slice(0, eq), trimmed.slice(eq + 1));
      }
    }
  }

  const rootAttrs = new Map();
  const documentElement = {
    setAttribute: (name, value) => rootAttrs.set(name, String(value)),
    getAttribute: (name) => rootAttrs.get(name) ?? null,
    removeAttribute: (name) => rootAttrs.delete(name)
  };

  const document = {
    documentElement,
    get cookie() {
      return [...cookieJar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
    },
    set cookie(raw) {
      writtenCookies.push(raw);
      const firstPart = String(raw).split(';')[0] ?? '';
      const eq = firstPart.indexOf('=');
      if (eq !== -1) {
        cookieJar.set(firstPart.slice(0, eq).trim(), firstPart.slice(eq + 1).trim());
      }
    }
  };

  const listeners = new Map();
  const window = {
    location: { hostname, protocol },
    localStorage,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatchStorage(key, newValue) {
      if (newValue === null) {
        storageValues.delete(key);
      } else {
        storageValues.set(key, newValue);
      }
      for (const fn of listeners.get('storage') ?? []) {
        fn({ key, newValue });
      }
    }
  };

  function load(relativePath) {
    const filename = path.resolve(documentRoot, relativePath);
    if (!compiled.has(filename)) {
      compiled.set(
        filename,
        ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
          compilerOptions: {
            module: ts.ModuleKind.CommonJS,
            target: ts.ScriptTarget.ES2020,
            esModuleInterop: true
          }
        }).outputText
      );
    }
    const mod = { exports: {} };
    vm.runInNewContext(
      compiled.get(filename),
      {
        module: mod,
        exports: mod.exports,
        window,
        document,
        localStorage,
        console
      },
      { filename }
    );
    return mod.exports;
  }

  function runBootstrap(script) {
    vm.runInNewContext(script, { window, document, localStorage, console });
  }

  return {
    load,
    runBootstrap,
    window,
    document,
    localStorage,
    writtenCookies,
    rootAttrs
  };
}

test('resolveTopBannerCookieDomain restricts shared cookie to .fastgpt.cn hosts', () => {
  const { resolveTopBannerCookieDomain } = createRuntime().load('lib/top-banner-dismissal.ts');

  assert.equal(resolveTopBannerCookieDomain('doc.fastgpt.cn'), '.fastgpt.cn');
  assert.equal(resolveTopBannerCookieDomain('fastgpt.cn'), '.fastgpt.cn');
  assert.equal(resolveTopBannerCookieDomain('DOC.FASTGPT.CN.'), '.fastgpt.cn');

  assert.equal(resolveTopBannerCookieDomain('doc.fastgpt.io'), null);
  assert.equal(resolveTopBannerCookieDomain('evilfastgpt.cn'), null);
  assert.equal(resolveTopBannerCookieDomain('localhost'), null);
  assert.equal(resolveTopBannerCookieDomain('127.0.0.1'), null);
});

test('dismissTopBanner writes shared .fastgpt.cn cookie, localStorage fallback, and root attr', () => {
  const env = createRuntime({ hostname: 'doc.fastgpt.cn', protocol: 'https:' });
  const mod = env.load('lib/top-banner-dismissal.ts');

  assert.equal(mod.isTopBannerDismissed(), false);
  let notifications = 0;
  const unsubscribe = mod.subscribeTopBannerDismissal(() => {
    notifications += 1;
  });

  mod.dismissTopBanner();

  assert.equal(mod.isTopBannerDismissed(), true);
  assert.equal(mod.isTopBannerDismissed('next_campaign'), false);
  assert.equal(notifications, 1);
  assert.equal(env.localStorage.getItem(mod.TOP_BANNER_DISMISS_STORAGE_KEY), mod.TOP_BANNER_CAMPAIGN_ID);
  assert.equal(env.rootAttrs.get(mod.TOP_BANNER_DISMISSED_ATTR), 'true');
  assert.equal(
    env.writtenCookies[0],
    'fg_top_banner_dismissed=sealos_desktop_launch; Path=/; Max-Age=31536000; SameSite=Lax; Domain=.fastgpt.cn; Secure'
  );

  unsubscribe();
});

test('dismissTopBanner degrades to host-only cookie on localhost http', () => {
  const env = createRuntime({ hostname: 'localhost', protocol: 'http:' });
  const mod = env.load('lib/top-banner-dismissal.ts');

  mod.dismissTopBanner();

  assert.equal(
    env.writtenCookies[0],
    'fg_top_banner_dismissed=sealos_desktop_launch; Path=/; Max-Age=31536000; SameSite=Lax'
  );
});

test('bootstrap script marks html before paint from cookie or localStorage and ignores old campaign IDs', () => {
  const cookieEnv = createRuntime({
    initialCookie: 'foo=bar; fg_top_banner_dismissed=sealos_desktop_launch'
  });
  const cookieMod = cookieEnv.load('lib/top-banner-dismissal.ts');
  cookieEnv.runBootstrap(cookieMod.topBannerBootstrapScript);
  assert.equal(cookieEnv.rootAttrs.get(cookieMod.TOP_BANNER_DISMISSED_ATTR), 'true');

  const storageEnv = createRuntime({
    initialStorage: { fg_top_banner_dismissed: 'sealos_desktop_launch' }
  });
  const storageMod = storageEnv.load('lib/top-banner-dismissal.ts');
  storageEnv.runBootstrap(storageMod.topBannerBootstrapScript);
  assert.equal(storageEnv.rootAttrs.get(storageMod.TOP_BANNER_DISMISSED_ATTR), 'true');

  const oldCampaignEnv = createRuntime({
    initialCookie: 'fg_top_banner_dismissed=old_campaign',
    initialStorage: { fg_top_banner_dismissed: 'old_campaign' }
  });
  const oldMod = oldCampaignEnv.load('lib/top-banner-dismissal.ts');
  oldCampaignEnv.runBootstrap(oldMod.topBannerBootstrapScript);
  assert.equal(oldCampaignEnv.rootAttrs.get(oldMod.TOP_BANNER_DISMISSED_ATTR), undefined);
  assert.equal(oldMod.isTopBannerDismissed(), false);
});

test('blocked cookie and localStorage still allow closing in-memory without throwing', () => {
  const env = createRuntime();
  env.localStorage.getItem = () => {
    throw new Error('blocked');
  };
  env.localStorage.setItem = () => {
    throw new Error('blocked');
  };
  Object.defineProperty(env.document, 'cookie', {
    get() {
      throw new Error('blocked');
    },
    set() {
      throw new Error('blocked');
    }
  });

  const mod = env.load('lib/top-banner-dismissal.ts');
  assert.equal(mod.isTopBannerDismissed(), false);
  assert.doesNotThrow(() => mod.dismissTopBanner());
  assert.equal(mod.isTopBannerDismissed(), true);
  assert.doesNotThrow(() => env.runBootstrap(mod.topBannerBootstrapScript));
});
