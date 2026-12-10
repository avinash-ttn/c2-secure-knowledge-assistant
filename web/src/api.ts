export interface Citation {
  doc_id: string;
  title: string;
  version: string;
  section_id: string;
  section: string;
}

export interface AskResponse {
  status: 'answered' | 'unknown' | 'smalltalk';
  answer: string;
  citations: Citation[];
  trace: string[];
}

export interface Source {
  doc_id: string;
  title: string;
  team: string;
  version: string;
  date: string | null;
  sections: number;
}

export interface AuditEntry {
  id: number;
  ts: string;
  channel: string;
  team: string | null;
  key_id: number | null;
  tool: string;
  query: string | null;
  outcome: string;
  result_count: number | null;
  status_code: number | null;
  latency_ms: number | null;
}

export class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

async function request<T>(path: string, init: RequestInit & { apiKey?: string; adminToken?: string } = {}): Promise<T> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (init.apiKey) headers['x-api-key'] = init.apiKey;
  if (init.adminToken) headers['x-admin-token'] = init.adminToken;
  const res = await fetch(`/api${path}`, { ...init, headers });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new HttpError(res.status, body.message ?? res.statusText);
  return body as T;
}

export const api = {
  ask: (apiKey: string, question: string) =>
    request<AskResponse>('/ask', { method: 'POST', apiKey, body: JSON.stringify({ question }) }),
  sources: (apiKey: string) => request<{ team: string; sources: Source[] }>('/sources', { apiKey }),
  audit: (adminToken: string) => request<{ entries: AuditEntry[] }>('/audit?limit=50', { adminToken }),
  health: () => request<{ status: string; llm: string; chunkSet: string; reranker: string }>('/health'),
};
