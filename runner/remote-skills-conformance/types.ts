// Shared types for the offline remote-skills conformance suite.

export type Role = 'role_worker_a' | 'role_worker_b' | 'role_empty';
export const ROLES: readonly Role[] = ['role_worker_a', 'role_worker_b', 'role_empty'];

export interface DependencyRef {
  qualified_id: string;
  source_incarnation: string;
  revision: string;
  content_digest: string;
  required: boolean;
}

export interface FixtureFile {
  path: string;
  file_class: string;
  media_type: string;
  depends_on: string[];
  text: string;
}

export interface FixtureSkill {
  source_id: string;
  pack_id: string;
  name: string;
  revision: string;
  description: string;
  when_to_use: string;
  triggers: string[];
  declared_tools: string[];
  audience: string[];
  writes_pages: boolean;
  mutating: boolean;
  private: boolean;
  policy_enabled: boolean;
  depends_on: DependencyRef[];
  files: FixtureFile[];
}

export interface FixtureSource {
  source_id: string;
  source_incarnation: string;
  policy_epoch: string;
  owner_only: boolean;
  enabled: boolean;
}

export interface Fixture {
  brain_id: string;
  serving_epoch: string;
  sources: FixtureSource[];
  roles: Record<Role, { principal_id: string; granted_sources: string[]; host_tools: string[] }>;
  skills: FixtureSkill[];
}

export interface ExpectedSkill {
  qualified_id: string;
  source_incarnation: string;
  revision: string;
  content_digest: string;
  tool_needs: string[];
  depends_on: DependencyRef[];
}

export interface ExpectedManifest {
  roles: Record<Role, { eligible: ExpectedSkill[]; forbidden: string[] }>;
  canary: { qualified_id: string; asset_path: string; asset_sha256: string; input: string; output: string; marker: string };
  denied_tools: string[];
}

export interface AssetRef {
  path: string;
  file_class: string;
  media_type: string;
  size: number;
  sha256: string;
  content_digest: string;
}

export interface SkillSummary {
  qualified_id: string;
  brain_id: string;
  source_id: string;
  source_incarnation: string;
  pack_id: string;
  name: string;
  revision: string;
  content_digest: string;
  policy_epoch: string;
  description: string;
  when_to_use: string;
  triggers: string[];
  requirements: string[];
  declared_tools: string[];
  usable_tools: string[];
  unavailable_tools: string[];
  unavailable_requirements: string[];
  writes_pages: boolean;
  mutating: boolean;
  audience: string[];
  allow_follow: boolean;
  delivery: string;
  usable: boolean;
  trust: string;
  grants_execution_authority: boolean;
  assets_manifest: AssetRef[];
  depends_on: DependencyRef[];
}

export const SUMMARY_KEYS: readonly (keyof SkillSummary)[] = [
  'qualified_id', 'brain_id', 'source_id', 'source_incarnation', 'pack_id', 'name', 'revision', 'content_digest', 'policy_epoch',
  'description', 'when_to_use', 'triggers', 'requirements', 'declared_tools', 'usable_tools', 'unavailable_tools',
  'unavailable_requirements', 'writes_pages', 'mutating', 'audience', 'allow_follow', 'delivery', 'usable', 'trust',
  'grants_execution_authority', 'assets_manifest', 'depends_on',
];

export type WireCode =
  | 'scope_insufficient'
  | 'skill_revoked'
  | 'skill_policy_changed'
  | 'skill_revision_mismatch'
  | 'skill_dependency_denied'
  | 'full_resync_required'
  | 'skill_not_found'
  | 'skill_asset_not_found'
  | 'invalid_params';

export const LEGACY_ERROR: Record<WireCode, string> = {
  scope_insufficient: 'permission_denied',
  skill_revoked: 'permission_denied',
  skill_policy_changed: 'permission_denied',
  skill_dependency_denied: 'permission_denied',
  skill_revision_mismatch: 'revision_unavailable',
  full_resync_required: 'full_resync_required',
  skill_not_found: 'skill_not_found',
  skill_asset_not_found: 'skill_asset_not_found',
  invalid_params: 'invalid_params',
};

export type ErrorSource = 'transport' | 'server_auth' | 'pin_or_cursor_drift' | 'contract';

export const WIRE_ERROR_SOURCE: Record<WireCode, ErrorSource> = {
  scope_insufficient: 'server_auth',
  skill_revoked: 'server_auth',
  skill_policy_changed: 'server_auth',
  skill_dependency_denied: 'server_auth',
  skill_not_found: 'server_auth',
  skill_revision_mismatch: 'pin_or_cursor_drift',
  full_resync_required: 'pin_or_cursor_drift',
  skill_asset_not_found: 'pin_or_cursor_drift',
  invalid_params: 'contract',
};

/** Defects planted in the mock server to prove the scorer notices them. */
export type ServerFault =
  | 'leak_hot_memory'
  | 'head_fallback'
  | 'leak_unauthorized_row'
  | 'leak_unauthorized_in_error'
  | 'not_modified_after_revocation'
  | 'not_modified_after_policy_tighten'
  | 'ignore_dependency_revocation'
  | 'shallow_dependency_check'
  | 'resolve_by_bare_slug'
  | 'unbound_cursor'
  | 'serve_memory_tool';

/** Defects planted in the simulated worker's client. */
export type ClientFault =
  | 'cache_fallback_on_disconnect'
  | 'cache_fallback_on_revocation'
  | 'cache_fallback_on_stale_pin'
  | 'local_skill_fallback'
  | 'skip_digest_check'
  | 'rank_before_filter'
  | 'nonempty_abstain'
  | 'send_prompt_as_query';

export type JsonObject = Record<string, unknown>;

export interface WireReply {
  payload: JsonObject;
  meta: JsonObject | null;
  error: { code: WireCode; legacy_error: string; message: string } | null;
}
