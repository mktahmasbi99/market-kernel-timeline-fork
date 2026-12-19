import { z } from 'zod';

export const attachmentSchema = z.object({
  role: z.enum(['cover', 'item', 'gallery']),
  itemId: z.string().optional(),
  dataBase64: z.string().min(1).max(8_000_000).optional().describe('Standard Base64 image data. Supply this or sourceUrl.'),
  sourceUrl: z.string().min(1).max(8192).optional().describe('Direct public HTTPS image URL. Requires credit.url.'),
  caption: z.string().max(1000).optional(),
  credit: z.object({ author: z.string().optional(), source: z.string().optional(), license: z.string().optional(), url: z.string().url().optional() }).optional(),
}).refine((a) => (a.dataBase64 !== undefined) !== (a.sourceUrl !== undefined), 'Supply exactly one image source.')
  .refine((a) => !a.sourceUrl || !!a.credit?.url, 'URL imports require credit.url.')
  .refine((a) => a.role === 'cover' ? a.itemId === undefined : !!a.itemId, 'Invalid attachment target.');
