export type SpanKind = 'internal' | 'server' | 'client' | 'producer' | 'consumer' | 'unspecified';

export type SpanStatus = 'unset' | 'ok' | 'error';

export interface ProjectRow {
  id: string;
  slug: string;
  name: string;
  created_at: number;
}

export interface ProjectKeyRow {
  id: string;
  project_id: string;
  key_prefix: string;
  key_hash: string;
  created_at: number;
  last_used_at: number | null;
  revoked_at: number | null;
}

export interface TraceRow {
  project_id: string;
  trace_id: string;
  service_name: string;
  root_name: string;
  http_method: string | null;
  http_route: string | null;
  status_code: number | null;
  environment: string | null;
  start_time_ms: number;
  duration_ms: number;
  span_count: number;
  error_count: number;
  received_at: number;
}

export interface SpanRow {
  project_id: string;
  trace_id: string;
  span_id: string;
  parent_span_id: string | null;
  service_name: string;
  /** Resource `service.version`, when the app exports it. */
  service_version: string | null;
  name: string;
  kind: SpanKind;
  start_time_ms: number;
  duration_ms: number;
  self_time_ms: number;
  status: SpanStatus;
  status_message: string | null;
  attributes_json: string | null;
}
