import { invoke } from "@tauri-apps/api/core";
import type { ApiRequest, Collection } from "./httpText";
export * from "./httpText";

/** Mirrors `opspilot_core_http::Timing`. */
export interface Timing {
  dns_ms: number | null;
  connect_ms: number;
  tls_ms: number | null;
  wait_ms: number;
  download_ms: number;
  total_ms: number;
}

/** Mirrors `opspilot_core_http::Response`, without its body. */
export interface HttpResponse {
  status: number;
  reason: string;
  version: string;
  headers: [string, string][];
  wire_size: number;
  encoding: string | null;
  truncated: boolean;
  decode_error: string | null;
  timing: Timing;
  redirects: { status: number; url: string }[];
  url: string;
  remote: string;
  tls: string | null;
}

/** What was sent, secrets redacted (`api::SentView`). */
export interface SentView {
  method: string;
  url: string;
  headers: [string, string][];
  body_size: number;
  via: string;
}

export interface Sent {
  id: number;
  response: HttpResponse;
  sent: SentView;
  body_size: number;
}

export interface BodyView {
  kind: "json" | "text" | "hex";
  text: string;
  cut: boolean;
  total: number;
}

export const apiCollections = () => invoke<Collection[]>("api_collections");
export const apiCollectionSave = (collection: Collection) => invoke<Collection[]>("api_collection_save", { collection });
export const apiCollectionDelete = (id: string) => invoke<Collection[]>("api_collection_delete", { id });

let nextJob = 1;
/** A job id the caller can cancel with before the send resolves. */
export const newJob = () => nextJob++;

export const apiSend = (job: number, request: ApiRequest, variables: Record<string, string>) =>
  invoke<Sent>("api_send", { job, spec: { request, variables } });
export const apiCancel = (job: number) => invoke<void>("api_cancel", { job });
export const apiBody = (id: number, pretty: boolean) => invoke<BodyView>("api_body", { id, pretty });
export const apiSaveBody = (id: number) => invoke<string>("api_save_body", { id });
