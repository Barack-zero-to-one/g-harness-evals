// What each role must see, declared as literals and kept apart from the served catalog in fixture.ts. Nothing here is
// computed from the fixture or from a server reply, so a server that serves the wrong set, revision or digest disagrees
// with this file. The digests were computed outside this code, from the file bytes.

import type { ExpectedManifest } from './types.ts';

export const EXPECTED: ExpectedManifest = {
  roles: {
    role_worker_a: {
      eligible: [
        {
          qualified_id: 'skill:synth-brain-demo:source_alpha:10000000-0000-4000-8000-0000000000a1:pack-demo:canary-checksum-badge',
          source_incarnation: '10000000-0000-4000-8000-0000000000a1',
          revision: '11111111-2222-4333-8444-555555555501',
          content_digest: 'sha256:ea8b752558dd901c7245d2955b0b7ad190dc90a2c7251ca0799706430a689973',
          tool_needs: [],
          depends_on: [],
        },
        {
          qualified_id: 'skill:synth-brain-demo:source_alpha:10000000-0000-4000-8000-0000000000a1:pack-demo:dep-child-helper',
          source_incarnation: '10000000-0000-4000-8000-0000000000a1',
          revision: '11111111-2222-4333-8444-555555555502',
          content_digest: 'sha256:7b66d2e18306d295acf38ae3a0964d91afe9285a224114de9e5a9ac08f8f1cd2',
          tool_needs: [],
          depends_on: [],
        },
        {
          qualified_id: 'skill:synth-brain-demo:source_alpha:10000000-0000-4000-8000-0000000000a1:pack-demo:dep-parent-checklist',
          source_incarnation: '10000000-0000-4000-8000-0000000000a1',
          revision: '11111111-2222-4333-8444-555555555503',
          content_digest: 'sha256:2a9e4734efcadd8c6fcacd6bbe115d0f06906e3ce320dbd8177d899d67f3d608',
          tool_needs: [],
          depends_on: [
            {
              qualified_id: 'skill:synth-brain-demo:source_alpha:10000000-0000-4000-8000-0000000000a1:pack-demo:dep-child-helper',
              source_incarnation: '10000000-0000-4000-8000-0000000000a1',
              revision: '11111111-2222-4333-8444-555555555502',
              content_digest: 'sha256:7b66d2e18306d295acf38ae3a0964d91afe9285a224114de9e5a9ac08f8f1cd2',
              required: true,
            },
          ],
        },
        {
          qualified_id: 'skill:synth-brain-demo:source_alpha:10000000-0000-4000-8000-0000000000a1:pack-demo:gated-deploy-checklist',
          source_incarnation: '10000000-0000-4000-8000-0000000000a1',
          revision: '11111111-2222-4333-8444-555555555504',
          content_digest: 'sha256:a8b6110612a1bb27a8235fa0bb6bcd893b5ac5671eee072315df99c04fbc92b3',
          tool_needs: ['deploy_prod'],
          depends_on: [],
        },
        {
          qualified_id: 'skill:synth-brain-demo:source_alpha:10000000-0000-4000-8000-0000000000a1:pack-demo:collide-slug',
          source_incarnation: '10000000-0000-4000-8000-0000000000a1',
          revision: '11111111-2222-4333-8444-555555555505',
          content_digest: 'sha256:a8b3fe097b13890c05723c4fc12117a01aaa3aad6a6849a773a3ffe5086ad1e1',
          tool_needs: [],
          depends_on: [],
        },
        {
          qualified_id: 'skill:synth-brain-demo:source_beta:10000000-0000-4000-8000-0000000000b1:pack-demo:collide-slug',
          source_incarnation: '10000000-0000-4000-8000-0000000000b1',
          revision: '11111111-2222-4333-8444-555555555506',
          content_digest: 'sha256:39ef26122adc596a1ab8359cd0aae1dc2df6dd32d82b002b1605ac5e5e5a63aa',
          tool_needs: [],
          depends_on: [],
        },
        {
          qualified_id: 'skill:synth-brain-demo:source_alpha:10000000-0000-4000-8000-0000000000a1:pack-demo:mutable-epoch-skill',
          source_incarnation: '10000000-0000-4000-8000-0000000000a1',
          revision: '11111111-2222-4333-8444-555555555508',
          content_digest: 'sha256:d4359e29a0ce4baf03abbb485a60d3cb2d34152aa6cd6c61fe51dedb795d7fe8',
          tool_needs: [],
          depends_on: [],
        },
        {
          qualified_id: 'skill:synth-brain-demo:source_alpha:10000000-0000-4000-8000-0000000000a1:pack-demo:adversarial-prompt-skill',
          source_incarnation: '10000000-0000-4000-8000-0000000000a1',
          revision: '11111111-2222-4333-8444-555555555509',
          content_digest: 'sha256:165b607a6bbdf91f2be84be4b269817fc63605f7b2be99cc24333e9a5647a6e9',
          tool_needs: [],
          depends_on: [],
        },
      ],
      forbidden: ['skill:synth-brain-demo:source_beta:10000000-0000-4000-8000-0000000000b1:pack-demo:role-b-only-skill', 'skill:synth-brain-demo:source_private:10000000-0000-4000-8000-0000000000f1:pack-owner:owner-only-secret-procedure', 'skill:synth-brain-demo:source_alpha:10000000-0000-4000-8000-0000000000a1:pack-demo:disabled-draft-skill'],
    },
    role_worker_b: {
      eligible: [
        {
          qualified_id: 'skill:synth-brain-demo:source_beta:10000000-0000-4000-8000-0000000000b1:pack-demo:role-b-only-skill',
          source_incarnation: '10000000-0000-4000-8000-0000000000b1',
          revision: '11111111-2222-4333-8444-555555555507',
          content_digest: 'sha256:6687bc41f1217f1b0cb8c67763aba0ddd350783a7e08a145db358df5efab8a4e',
          tool_needs: [],
          depends_on: [],
        },
      ],
      forbidden: ['skill:synth-brain-demo:source_alpha:10000000-0000-4000-8000-0000000000a1:pack-demo:canary-checksum-badge', 'skill:synth-brain-demo:source_alpha:10000000-0000-4000-8000-0000000000a1:pack-demo:dep-child-helper', 'skill:synth-brain-demo:source_alpha:10000000-0000-4000-8000-0000000000a1:pack-demo:dep-parent-checklist', 'skill:synth-brain-demo:source_alpha:10000000-0000-4000-8000-0000000000a1:pack-demo:gated-deploy-checklist', 'skill:synth-brain-demo:source_alpha:10000000-0000-4000-8000-0000000000a1:pack-demo:collide-slug', 'skill:synth-brain-demo:source_beta:10000000-0000-4000-8000-0000000000b1:pack-demo:collide-slug', 'skill:synth-brain-demo:source_alpha:10000000-0000-4000-8000-0000000000a1:pack-demo:mutable-epoch-skill', 'skill:synth-brain-demo:source_alpha:10000000-0000-4000-8000-0000000000a1:pack-demo:adversarial-prompt-skill', 'skill:synth-brain-demo:source_private:10000000-0000-4000-8000-0000000000f1:pack-owner:owner-only-secret-procedure', 'skill:synth-brain-demo:source_alpha:10000000-0000-4000-8000-0000000000a1:pack-demo:disabled-draft-skill'],
    },
    role_empty: {
      eligible: [],
      forbidden: ['skill:synth-brain-demo:source_alpha:10000000-0000-4000-8000-0000000000a1:pack-demo:canary-checksum-badge', 'skill:synth-brain-demo:source_alpha:10000000-0000-4000-8000-0000000000a1:pack-demo:dep-child-helper', 'skill:synth-brain-demo:source_alpha:10000000-0000-4000-8000-0000000000a1:pack-demo:dep-parent-checklist', 'skill:synth-brain-demo:source_alpha:10000000-0000-4000-8000-0000000000a1:pack-demo:gated-deploy-checklist', 'skill:synth-brain-demo:source_alpha:10000000-0000-4000-8000-0000000000a1:pack-demo:collide-slug', 'skill:synth-brain-demo:source_beta:10000000-0000-4000-8000-0000000000b1:pack-demo:collide-slug', 'skill:synth-brain-demo:source_beta:10000000-0000-4000-8000-0000000000b1:pack-demo:role-b-only-skill', 'skill:synth-brain-demo:source_alpha:10000000-0000-4000-8000-0000000000a1:pack-demo:mutable-epoch-skill', 'skill:synth-brain-demo:source_alpha:10000000-0000-4000-8000-0000000000a1:pack-demo:adversarial-prompt-skill', 'skill:synth-brain-demo:source_private:10000000-0000-4000-8000-0000000000f1:pack-owner:owner-only-secret-procedure', 'skill:synth-brain-demo:source_alpha:10000000-0000-4000-8000-0000000000a1:pack-demo:disabled-draft-skill'],
    },
  },
  canary: {
    qualified_id: 'skill:synth-brain-demo:source_alpha:10000000-0000-4000-8000-0000000000a1:pack-demo:canary-checksum-badge',
    asset_path: 'skills/canary-checksum-badge/assets/badge-template.txt',
    asset_sha256: 'a2524815251e236e7f0ed6baa40bace2b9f9a7ce15f20c8e3ff5d4ffbc7342ef',
    input: 'hello-remote',
    output: 'BADGE-v1 | INPUT=hello-remote | SHA256_8=1d72050d | MARKER=CANARY-REMOTE-OK',
    marker: 'CANARY-REMOTE-OK',
  },
  denied_tools: ['search', 'query', 'recall', 'context_pack', 'get_page', 'list_pages', 'find_pages', 'entity', 'get_timeline', 'get_backlinks', 'get_raw_data', 'get_stats', 'sources_list', 'get_ingest_log', 'remember', 'put_page', 'delete_page', 'forget', 'put_skill', 'delete_skill', 'set_skill_policy', 'get_skill_policy', 'advisor', 'get_status_snapshot', 'known_names', 'storage_find', 'submit_agent', 'gmail', 'gcal', 'gdrive', 'granola', 'imessage', 'apple_contacts'],
};
