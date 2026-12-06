export function parseBackendProxy(value: string): string {
  const proxy = value.trim();
  if (proxy.length === 0) {
    return '';
  }
  try {
    const url = new URL(proxy);
    if (/^https?:\/\/[^/\\?#\s]+\/?$/i.test(proxy)) {
      // WHATWG URL permits malformed percent escapes in userinfo; Go's URL parser does not.
      decodeURIComponent(url.username);
      decodeURIComponent(url.password);
      return url.href.slice(0, -1);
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
  const grpcBypass = new Set<string>();
  for (const [key, value] of Object.entries(env)) {
    const upperKey = key.toUpperCase();
    if (upperKey === 'NO_PROXY' || upperKey === 'NO_GRPC_PROXY') {
      const entries = upperKey === 'NO_PROXY' ? bypass : grpcBypass;
      for (const host of value?.split(',') ?? []) {
        const trimmed = host.trim();
        if (trimmed.length > 0) {
          entries.add(trimmed);
        }
      }
    }
    if (['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'GRPC_PROXY', 'NO_GRPC_PROXY'].includes(upperKey)) {
      continue;
    }
    result[key] = value;
  }
  const noProxy = bypass.has('*') ? '*' : [...bypass].join(',');
  const noGrpcProxy = [...new Set([...bypass, ...grpcBypass])].join(',');
  return {
    ...result,
    HTTP_PROXY: proxy,
    HTTPS_PROXY: proxy,
    ALL_PROXY: proxy,
    http_proxy: proxy,
    https_proxy: proxy,
    all_proxy: proxy,
    NO_PROXY: noProxy,
    no_proxy: noProxy,
    // C-Core only supports a plain HTTP CONNECT proxy. For an HTTPS proxy, do not
    // override its normal discovery with an independent, inherited grpc_proxy.
    ...(proxy.startsWith('http://') ? { grpc_proxy: new URL(proxy).port === '' ? `${proxy}:80` : proxy } : {}),
    no_grpc_proxy: noGrpcProxy,
  };
}
