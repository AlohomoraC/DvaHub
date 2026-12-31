import {
  sanitizeVoiceBrief,
  type ReplyModalityContext,
  type ResolvedReplyModality,
} from '@dva/protocol';

/**
 * Architecture Section 5.2: Intelligent Reply Modality Resolver
 * Priority 1: Explicit utterance override (`force_voice` / `force_text`)
 * Priority 2: Real-time inquiry modality mirroring (audio -> speak, text -> text_only)
 * Priority 3: Async background task completion (default text_only + Listen button,
 *             unless `requestedVoiceCallback` or `handsFreeActive` is true)
 * Mandatory rule: Every `speak` reply ALWAYS includes a 1-2 line concise text fallback.
 */
export class ReplyModalityResolver {
  resolve(ctx: ReplyModalityContext): ResolvedReplyModality {
    if (ctx.explicitOverride === 'force_voice') {
      return {
        outputModality: 'speak',
        includeTwoLineTextFallback: true,
        includeListenButton: false,
      };
    }

    if (ctx.explicitOverride === 'force_text') {
      return {
        outputModality: 'text_only',
        includeTwoLineTextFallback: false,
        includeListenButton: true,
      };
    }

    if (!ctx.isAsyncCompletion) {
      if (ctx.inputModality === 'audio') {
        return {
          outputModality: 'speak',
          includeTwoLineTextFallback: true,
          includeListenButton: false,
        };
      }
      return {
        outputModality: 'text_only',
        includeTwoLineTextFallback: false,
        includeListenButton: true,
      };
    }

    // Async completion notification
    if (ctx.requestedVoiceCallback || ctx.handsFreeActive) {
      return {
        outputModality: 'speak',
        includeTwoLineTextFallback: true,
        includeListenButton: false,
      };
    }

    return {
      outputModality: 'text_only',
      includeTwoLineTextFallback: false,
      includeListenButton: true,
    };
  }

  buildTwoLineFallback(title: string, summaryOrBrief: string): string {
    const cleanTitle = title.replace(/\s+/g, ' ').trim().slice(0, 48);
    const cleanBrief = sanitizeVoiceBrief(summaryOrBrief, 80);
    return `【${cleanTitle}】\n${cleanBrief}`;
  }
}
