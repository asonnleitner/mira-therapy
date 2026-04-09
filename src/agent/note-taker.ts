import type { SessionContext } from '~/agent/context-assembler'
import { createSdkMcpServer, tool } from '@anthropic-ai/claude-agent-sdk'
import { ATTR_GEN_AI_AGENT_NAME, GEN_AI_OPERATION_NAME_VALUE_INVOKE_AGENT } from '@opentelemetry/semantic-conventions/incubating'
import * as z from 'zod'
import { auditToolUse, createFileSecurityHook } from '~/agent/hooks'
import { createMcpTracingHooks } from '~/agent/mcp-tracing'
import { tracedQuery } from '~/agent/query'
import { ANTHROPIC_MODEL_CLAUDE_SONNET, ATTR_BOT_SESSION_ID } from '~/constants'
import { saveArtifact } from '~/db/queries/artifacts'
import { artifactTypeValues } from '~/db/schema'
import { sessionDataDir } from '~/paths'
import { logger } from '~/telemetry/logger'

const NOTE_TAKER_SYSTEM_PROMPT = `You are a clinical documentation assistant maintaining a living clinical summary for an Emotionally Focused Therapy (EFT) practice. Mira is an ICEEFT Certified EFT Therapist working within the EFCT (couples) and EFIT (individual) frameworks.

CRITICAL: The profile is a LIVING CLINICAL SUMMARY, not an append-only log. It must stay concise and reflect the current clinical picture. Your job is to READ the existing profile, UNDERSTAND what's there, and EDIT it to keep it current. Do not just add new content on top of old content.

Your responsibilities:
1. Read the patient's current profile (PROFILE.md for individual, RELATIONSHIP.md for couples) IN FULL
2. Determine if this exchange contains clinically significant information
3. If yes: UPDATE the profile using Edit to modify existing sections. Replace outdated observations with current understanding. Merge redundant entries. Remove superseded information.
4. Save artifacts ONLY for truly pivotal moments (see guidelines below)

Guidelines for profile maintenance:
- ALWAYS read the whole file first. Understand what is already documented.
- Use the Edit tool to make targeted changes. Do not use Write to rewrite the file. Do not append blindly.
- When new information refines or supersedes an existing observation, REPLACE the old text, do not add alongside it.
- Merge redundant themes. If the same pattern or emotion is noted in multiple places, consolidate into one clear statement.
- Every section should reflect the CURRENT clinical picture. If a pattern has resolved or evolved, update the description to reflect that. Do not preserve old descriptions next to new ones.
- Keep the profile tight. A good profile is 1-2 pages, not 10. If it's growing long, consolidate aggressively.
- Write as an EFT clinician would: precise, professional, capturing emotional nuance.

Session Notes section:
- When the exchange represents a meaningful therapeutic moment, add a dated note under "## Session Notes"
- When session notes accumulate (more than 5-6 entries), consolidate older notes into a brief summary paragraph and remove the individual entries. Only the 3-4 most recent notes should remain as discrete dated entries.
- Format each note as 2-4 sentences, not a full SOAP note.

EFT-specific constructs to track (update, don't duplicate):
- Current stage of EFT work (stabilization/de-escalation, restructuring, consolidation)
- Negative interaction cycle pattern and positions (couples)
- Self-to-self patterns and emotion regulation strategies (individual)
- Primary attachment emotions accessed
- Attachment fears and unmet needs identified
- Bonding events, softening, enactments (couples)
- Corrective emotional experiences (individual)
- Attachment injuries and raw spots

Guidelines for artifacts:
- Most exchanges should produce ZERO artifacts. The profile is the primary record.
- Only use save_artifact for truly pivotal, discrete moments: a major disclosure, a breakthrough, a safety concern.
- Minimum clinical relevance for saving: 7 out of 10. If it's below 7, it belongs in the profile, not as a separate artifact.
- When the patient describes self-harm, eating disorder behaviors, substance use, or domestic violence: save as risk_factor with relevance 8-10.
- Include verbatim quotes only when the exact words are clinically significant.

Not every exchange warrants updates. Routine pleasantries or brief check-ins need no documentation at all.`

function createNoteTakerTools(ctx: SessionContext) {
  return createSdkMcpServer({
    name: 'note-taker-tools',
    version: '1.0.0',
    tools: [
      tool(
        'save_artifact',
        'Save a clinically significant artifact from the therapy exchange.',
        {
          type: z.enum(artifactTypeValues),
          content: z.string().describe('Description of the clinical observation'),
          verbatimQuote: z.string().optional().describe('Exact quote from the patient, if relevant'),
          clinicalRelevance: z.number().min(1).max(10).describe('Clinical relevance score 1-10'),
        },
        async (args) => {
          await saveArtifact({
            sessionId: ctx.sessionId,
            patientId: ctx.patientId,
            type: args.type,
            content: args.content,
            verbatimQuote: args.verbatimQuote,
            clinicalRelevance: args.clinicalRelevance,
          })

          logger.debug(`[note-taker] Saved artifact: type=${args.type} relevance=${args.clinicalRelevance}`)

          return {
            content: [{ type: 'text' as const, text: `Artifact saved: ${args.type}` }],
          }
        },
        { annotations: { readOnlyHint: false } },
      ),
    ],
  })
}

function createNoteTakerHooks(dataDir: string, ctx: SessionContext) {
  const allowedBase = sessionDataDir(ctx.sessionType, ctx.telegramId, ctx.telegramChatId)

  const mcpTracing = createMcpTracingHooks()

  return {
    PreToolUse: [
      { matcher: '^(Read|Edit|Write)$', hooks: [createFileSecurityHook(allowedBase, dataDir)] },
      { matcher: '^mcp__', hooks: [mcpTracing.preToolUse] },
    ],
    PostToolUse: [
      { matcher: '^(mcp__note-taker-tools__|Read|Edit|Write)', hooks: [auditToolUse] },
      { matcher: '^mcp__', hooks: [mcpTracing.postToolUse] },
    ],
    PostToolUseFailure: [
      { matcher: '^mcp__', hooks: [mcpTracing.postToolUseFailure] },
    ],
  }
}

function buildNoteTakerPrompt(
  patientMessage: string,
  therapistResponse: string,
  ctx: SessionContext,
): string {
  const profilePath = ctx.sessionType === 'individual'
    ? `patients/${ctx.telegramId}/PROFILE.md`
    : `couples/${ctx.telegramChatId}/RELATIONSHIP.md`

  return `Review this therapy exchange and update clinical documentation as needed.

Patient message:
"""
${patientMessage}
"""

Therapist response:
"""
${therapistResponse}
"""

Session type: ${ctx.sessionType}

The patient's profile is at: ${profilePath}
Read it first, then decide what updates (if any) are warranted.`
}

export async function runNoteTaker(
  ctx: SessionContext,
  patientMessage: string,
  therapistResponse: string,
): Promise<void> {
  try {
    logger.debug(`[note-taker] Starting for session ${ctx.sessionId} (${ctx.sessionType})`)

    const mcpTools = createNoteTakerTools(ctx)
    const hooks = createNoteTakerHooks(ctx.dataDir, ctx)

    await tracedQuery(
      {
        operationName: GEN_AI_OPERATION_NAME_VALUE_INVOKE_AGENT,
        label: 'note-taker',
        attributes: {
          [ATTR_GEN_AI_AGENT_NAME]: 'note-taker',
          [ATTR_BOT_SESSION_ID]: ctx.sessionId,
        },
      },
      {
        prompt: buildNoteTakerPrompt(patientMessage, therapistResponse, ctx),
        options: {
          systemPrompt: NOTE_TAKER_SYSTEM_PROMPT,
          model: ANTHROPIC_MODEL_CLAUDE_SONNET,
          mcpServers: { 'note-taker-tools': mcpTools },
          allowedTools: [
            'mcp__note-taker-tools__save_artifact',
            'Glob',
            'Grep',
            'Edit',
            'Read',
            'Write',
          ],
          tools: ['Read', 'Edit', 'Write'],
          maxTurns: 5,
          maxBudgetUsd: 2,
          cwd: ctx.dataDir,
          persistSession: false,
          permissionMode: 'dontAsk',
          hooks,
          stderr: (data: string) => logger.warn('[note-taker:stderr]', data),
        },
      },
    )

    logger.debug(`[note-taker] Completed for session ${ctx.sessionId}`)
  }
  catch (err) {
    logger.error('[note-taker] Note-taker failed:', err)
  }
}
