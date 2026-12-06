import { describe, expect, it } from 'vitest';
import { parseBackendProxy, withBackendProxy } from '../../src/acp/backendProxy.js';

describe('agy proxy configuration', () => {
  it('normalizes an authenticated proxy without changing encoded credentials', () => {
    expect(parseBackendProxy(' HTTPS://user:p%40ss@Proxy.Example:443/ ')).toBe('https://user:p%40ss@proxy.example');
  });

  it.each(['http://proxy.example/path', 'http://proxy.example/?', 'http://user:%xx@proxy.example'])(
    'rejects a malformed proxy URL without including the input in the error',
    (value) => {
      expect(() => parseBackendProxy(value)).toThrow(
        /^antigravityHarness\.proxy must be an HTTP or HTTPS proxy URL, such as http:\/\/127\.0\.0\.1:7890\.$/,
      );
    },
  );

  it('preserves a global HTTP bypass and passes the correct default CONNECT port to gRPC', () => {
    const result = withBackendProxy({ NO_PROXY: '*', no_proxy: 'internal.example' }, parseBackendProxy('http://proxy.example'));
    expect(result.no_proxy).toBe('*');
    expect(result.grpc_proxy).toBe('http://proxy.example:80');
  });

  it('does not reuse a stale plaintext gRPC proxy when switching to a TLS proxy', () => {
    const env = { Grpc_Proxy: 'http://stale.invalid:8080', no_grpc_proxy: 'grpc.internal', NO_PROXY: 'http.internal' };
    const proxy = parseBackendProxy('https://proxy.example:8443');
    const result = withBackendProxy(env, proxy);
    expect(result).not.toHaveProperty('Grpc_Proxy');
    expect(result).not.toHaveProperty('grpc_proxy');
    expect(result.HTTPS_PROXY).toBe(proxy);
    expect(result.NO_PROXY?.split(',')).not.toContain('grpc.internal');
    expect(result.no_grpc_proxy?.split(',')).toEqual(expect.arrayContaining(['localhost', 'http.internal', 'grpc.internal']));
  });
});
