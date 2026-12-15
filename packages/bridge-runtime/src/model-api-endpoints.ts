/** Observational projection only. Never use this as a request or binding URL. */
export function publicModelApiOrigin(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  try {
    const url = new URL(value.trim());
    return (url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password
      ? url.origin : undefined;
  } catch { return undefined; }
}

const API_RESOURCE_SUFFIX = /\/(?:chat\/completions|models|responses)$/u;

function parseModelApiUrl(baseUrl: string): URL {
  let url: URL;
  try { url = new URL(baseUrl.trim()); }
  catch { throw new Error('模型服务地址必须是不含凭据的 HTTP(S) 地址'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || baseUrl.includes('#')) {
    throw new Error('模型服务地址必须是不含凭据及片段的 HTTP(S) 地址');
  }
  return url;
}

/** One endpoint contract for compatible inference, discovery and probes. */
export function resolveModelApiEndpoint(baseUrl: string, resource: 'chat/completions' | 'models' | 'responses'): string {
  const url = parseModelApiUrl(baseUrl);
  let pathname = url.pathname.replace(/\/+$/u, '');
  const explicitResource = API_RESOURCE_SUFFIX.test(pathname);
  pathname = pathname.replace(API_RESOURCE_SUFFIX, '');
  // Explicit endpoints and versioned gateway prefixes are already API roots.
  // Bare service/gateway roots use the compatible /v1 convention.
  if (!explicitResource && !/\/v\d+(?:beta\d*)?$/u.test(pathname)) pathname += '/v1';
  url.pathname = `${pathname}/${resource}`;
  return url.toString();
}

/** Only an explicit resource selects Responses. Never probe or replay to negotiate. */
export function resolveModelApiInferenceTarget(baseUrl: string): { protocol: 'chat_completions' | 'responses'; endpoint: string } {
  const responses = /\/responses\/*$/u.test(parseModelApiUrl(baseUrl).pathname);
  return { protocol: responses ? 'responses' : 'chat_completions',
    endpoint: resolveModelApiEndpoint(baseUrl, responses ? 'responses' : 'chat/completions') };
}

/** Codex OSS appends its own resources. Pass an API root with no URL credentials. */
export function resolveCodexOssBaseUrl(baseUrl: string): string {
  let url: URL;
  try { url = new URL(baseUrl.trim()); }
  catch { throw new Error('未完成：Codex OSS 需要有效的 HTTP(S) 服务地址。'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || /[?#]/u.test(baseUrl)) {
    throw new Error('未完成：Codex OSS 地址不能含凭据、查询参数或片段。');
  }
  const pathname = url.pathname.replace(/\/+$/u, '');
  const apiRoot = pathname.replace(/\/(?:responses|models|chat\/completions)$/u, '');
  url.pathname = apiRoot !== pathname || /\/v\d+(?:beta\d*)?$/u.test(apiRoot) ? apiRoot : `${apiRoot}/v1`;
  return url.toString().replace(/\/$/u, '');
}
