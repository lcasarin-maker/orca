import * as z from 'zod'

export function agentJournalOversizedMetadataFields() {
  return {
    typedBy: z.unknown().optional(),
    typedByOmitted: z.literal(true).optional(),
    originalBytes: z.number().int().nonnegative().optional()
  }
}
