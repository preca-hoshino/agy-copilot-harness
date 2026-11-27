export function parseBackendProxy(value: string): string {
  const proxy = value.trim();
  if (proxy.length === 0) {
    return '';
  }
  try {
    const url = new URL(proxy);
    if (/^https?:\/\//i.test(proxy) && url.pathname === '/' && url.search === '' && url.hash === '') {
      return proxy;
    }
  } catch {
    // Do not include the input URL in errors; it may contain credentials.
  }
  throw new Error('antigravityHarness.proxy must be an HTTP or HTTPS proxy URL, such as http://127.0.0.1:7890.');
}

export function withBackendProxy(env: NodeJS.ProcessEnv, proxy: string): NodeJS.ProcessEnv {
  if (proxy.length === 0) {
    return env;
  }

  const result: NodeJS.ProcessEnv = {};
  const bypass = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
  for (const [key, value] of Object.entries(env)) {
    const upperKey = key.toUpperCase();
    if (upperKey === 'NO_PROXY') {
      for (const host of value?.split(',') ?? []) {
        if (host.trim().length > 0) {
          bypass.add(host.trim());
        }
      }
    }
    if (upperKey !== 'HTTP_PROXY' && upperKey !== 'HTTPS_PROXY' && upperKey !== 'NO_PROXY') {
      result[key] = value;
    }
  }
  const noProxy = [...bypass].join(',');
  return {
    ...result,
    HTTP_PROXY: proxy,
    HTTPS_PROXY: proxy,
    http_proxy: proxy,
    https_proxy: proxy,
    NO_PROXY: noProxy,
    no_proxy: noProxy,
  };
}
