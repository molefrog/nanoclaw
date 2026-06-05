/**
 * Telegram channel adapter (v2) — uses Chat SDK bridge, with a pairing
 * interceptor wrapped around onInbound to verify chat ownership before
 * registration. See telegram-pairing.ts for the why.
 */
import { createTelegramAdapter } from '@chat-adapter/telegram';

import { readEnvFile } from '../env.js';
import { log } from '../log.js';
import { createMessagingGroup, getMessagingGroupByPlatform, updateMessagingGroup } from '../db/messaging-groups.js';
import { grantRole, hasAnyOwner } from '../modules/permissions/db/user-roles.js';
import { upsertUser } from '../modules/permissions/db/users.js';
import { createChatSdkBridge, type ReplyContext } from './chat-sdk-bridge.js';
import { sanitizeTelegramLegacyMarkdown } from './telegram-markdown-sanitize.js';
import { registerChannelAdapter } from './channel-registry.js';
import type { ChannelAdapter, ChannelSetup, InboundMessage, OutboundMessage } from './adapter.js';
import { tryConsume } from './telegram-pairing.js';

/**
 * Retry a one-shot operation that can fail on transient network errors at
 * cold-start (DNS hiccups, brief upstream outages). Exponential backoff capped
 * at 5 attempts — if the network is truly down we surface it instead of
 * hanging the service indefinitely.
 */
async function withRetry<T>(fn: () => Promise<T>, label: string, maxAttempts = 5): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (attempt === maxAttempts) break;
      const delay = Math.min(16000, 1000 * 2 ** (attempt - 1));
      log.warn('Telegram setup failed, retrying', { label, attempt, delayMs: delay, err });
      await new Promise((r) => setTimeout(r, delay));
    }
  }
  throw lastErr;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function extractReplyContext(raw: Record<string, any>): ReplyContext | null {
  if (!raw.reply_to_message) return null;
  const reply = raw.reply_to_message;
  return {
    text: reply.text || reply.caption || '',
    sender: reply.from?.first_name || reply.from?.username || 'Unknown',
  };
}

/** Look up the bot username via Telegram getMe. Cached after first call. */
async function fetchBotUsername(token: string): Promise<string | null> {
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/getMe`);
    const json = (await res.json()) as { ok: boolean; result?: { username?: string } };
    return json.ok ? (json.result?.username ?? null) : null;
  } catch (err) {
    log.warn('Telegram getMe failed', { err });
    return null;
  }
}

function isGroupPlatformId(platformId: string): boolean {
  // platformId is "telegram:<chatId>". Negative chat IDs are groups/channels.
  const id = platformId.split(':').pop() ?? '';
  return id.startsWith('-');
}

interface InboundFields {
  text: string;
  authorUserId: string | null;
}

function readInboundFields(message: InboundMessage): InboundFields {
  if (message.kind !== 'chat-sdk' || !message.content || typeof message.content !== 'object') {
    return { text: '', authorUserId: null };
  }
  const c = message.content as { text?: string; author?: { userId?: string } };
  return { text: c.text ?? '', authorUserId: c.author?.userId ?? null };
}

/**
 * Build an onInbound interceptor that consumes pairing codes before they
 * reach the router. On match: records the chat + its paired user, promotes
 * the user to owner if the instance has no owner yet, and short-circuits.
 * On miss: forwards to the host.
 */
/**
 * Send a one-shot confirmation back to the paired chat. Best-effort — failures
 * are logged but never propagated, so a Telegram outage can't undo a successful
 * pairing or trigger the interceptor's fail-open path.
 */
async function sendPairingConfirmation(token: string, platformId: string): Promise<void> {
  const chatId = platformId.split(':').slice(1).join(':');
  if (!chatId) return;
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text: 'Pairing success! Head back to the NanoClaw installer to finish setup.',
      }),
    });
    if (!res.ok) {
      log.warn('Telegram pairing confirmation non-OK', { status: res.status });
    }
  } catch (err) {
    log.warn('Telegram pairing confirmation failed', { err });
  }
}

function createPairingInterceptor(
  botUsernamePromise: Promise<string | null>,
  hostOnInbound: ChannelSetup['onInbound'],
  token: string,
): ChannelSetup['onInbound'] {
  return async (platformId, threadId, message) => {
    try {
      const botUsername = await botUsernamePromise;
      if (!botUsername) {
        hostOnInbound(platformId, threadId, message);
        return;
      }
      const { text, authorUserId } = readInboundFields(message);
      if (!text) {
        hostOnInbound(platformId, threadId, message);
        return;
      }
      const consumed = await tryConsume({
        text,
        botUsername,
        platformId,
        isGroup: isGroupPlatformId(platformId),
        adminUserId: authorUserId,
      });
      if (!consumed) {
        hostOnInbound(platformId, threadId, message);
        return;
      }
      // Pairing matched — record the chat and short-circuit so the
      // code-bearing message never reaches an agent. Privilege is now a
      // property of the paired user, not the chat: upsert the user, and if
      // this instance has no owner yet, promote them to owner.
      const existing = getMessagingGroupByPlatform('telegram', platformId);
      if (existing) {
        updateMessagingGroup(existing.id, {
          is_group: consumed.consumed!.isGroup ? 1 : 0,
        });
      } else {
        createMessagingGroup({
          id: `mg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          channel_type: 'telegram',
          platform_id: platformId,
          name: consumed.consumed!.name,
          is_group: consumed.consumed!.isGroup ? 1 : 0,
          unknown_sender_policy: 'strict',
          created_at: new Date().toISOString(),
        });
      }

      const pairedUserId = `telegram:${consumed.consumed!.adminUserId}`;
      upsertUser({
        id: pairedUserId,
        kind: 'telegram',
        display_name: null,
        created_at: new Date().toISOString(),
      });

      let promotedToOwner = false;
      if (!hasAnyOwner()) {
        grantRole({
          user_id: pairedUserId,
          role: 'owner',
          agent_group_id: null,
          granted_by: null,
          granted_at: new Date().toISOString(),
        });
        promotedToOwner = true;
      }

      log.info('Telegram pairing accepted — chat registered', {
        platformId,
        pairedUser: pairedUserId,
        promotedToOwner,
        intent: consumed.intent,
      });

      await sendPairingConfirmation(token, platformId);
    } catch (err) {
      log.error('Telegram pairing interceptor error', { err });
      // Fail open: pass through so a pairing bug doesn't break normal traffic.
      hostOnInbound(platformId, threadId, message);
    }
  };
}

registerChannelAdapter('telegram', {
  factory: () => {
    const env = readEnvFile(['TELEGRAM_BOT_TOKEN']);
    if (!env.TELEGRAM_BOT_TOKEN) return null;
    const token = env.TELEGRAM_BOT_TOKEN;

    const telegramAdapter = createTelegramAdapter({
      botToken: token,
      mode: 'polling',
      longPolling: {
        // Opt in to reaction events (excluded from Telegram's default allowed_updates).
        allowedUpdates: [
          'message',
          'edited_message',
          'channel_post',
          'edited_channel_post',
          'callback_query',
          'message_reaction',
          'message_reaction_count',
        ],
      },
    });

    // Captured in setup() so the onReaction callback can call through to the
    // pairing-intercepted inbound handler without creating a circular reference.
    let interceptedOnInbound: ChannelSetup['onInbound'] | null = null;

    const bridge = createChatSdkBridge({
      adapter: telegramAdapter,
      concurrency: 'concurrent',
      extractReplyContext,
      supportsThreads: false,
      transformOutboundText: sanitizeTelegramLegacyMarkdown,
      maxTextLength: 4000,
      onReaction: async (event) => {
        if (!interceptedOnInbound) return;
        const channelId = telegramAdapter.channelIdFromThreadId(event.threadId);
        const inboundMsg: InboundMessage = {
          id: `rxn-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          kind: 'chat',
          content: {
            kind: 'reaction',
            messageId: event.messageId,
            emoji: event.rawEmoji,
            added: event.added,
            sender: event.user?.fullName ?? event.user?.userName ?? null,
            senderId: event.user?.userId ?? null,
          },
          timestamp: new Date().toISOString(),
          isMention: false,
        };
        await interceptedOnInbound(channelId, event.threadId, inboundMsg);
      },
      // Surface incoming stickers (the Chat SDK drops them) so the agent can mirror
      // via send_sticker({ fileId }). raw.sticker is the Telegram Sticker object.
      enrichInbound: (serialized, raw) => {
        const sticker = raw.sticker as { file_id?: string; emoji?: string; set_name?: string } | undefined;
        if (sticker?.file_id) {
          const parts = ['[sticker'];
          if (sticker.emoji) parts.push(sticker.emoji);
          parts.push(`file_id=${sticker.file_id}`);
          if (sticker.set_name) parts.push(`set=${sticker.set_name}`);
          const marker = `${parts.join(' ')}]`;
          const prev = typeof serialized.text === 'string' ? serialized.text : '';
          serialized.text = prev ? `${prev}\n${marker}` : marker;
        }
      },
    });

    const botUsernamePromise = fetchBotUsername(token);

    /** Extract Telegram chat_id from a platform_id like "telegram:-12345". */
    function chatIdFromPlatformId(platformId: string): string {
      return platformId.split(':').slice(1).join(':');
    }

    const wrapped: ChannelAdapter = {
      ...bridge,

      resolveChannelName: async (platformId: string) => {
        const chatId = chatIdFromPlatformId(platformId);
        if (!chatId) return null;
        try {
          const res = await fetch(`https://api.telegram.org/bot${token}/getChat`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ chat_id: chatId }),
          });
          const data = (await res.json()) as { ok?: boolean; result?: { title?: string } };
          return data.ok ? (data.result?.title ?? null) : null;
        } catch {
          return null;
        }
      },

      async setup(hostConfig: ChannelSetup) {
        interceptedOnInbound = createPairingInterceptor(botUsernamePromise, hostConfig.onInbound, token);

        // Wrap onInbound to detect incoming video notes (кружочки), download them
        // from the Bot API, and attach them as base64 video data before routing.
        const withVideoNote: ChannelSetup['onInbound'] = async (channelId, threadId, message) => {
          if (message.kind === 'chat-sdk' && message.content && typeof message.content === 'object') {
            const content = message.content as Record<string, unknown>;
            const videoNote = content.video_note as
              | { file_id?: string; duration?: number; length?: number }
              | undefined;
            if (videoNote?.file_id) {
              const existing = Array.isArray(content.attachments) ? content.attachments : [];
              if (existing.length === 0) {
                try {
                  const fileRes = await fetch(
                    `https://api.telegram.org/bot${token}/getFile?file_id=${encodeURIComponent(videoNote.file_id)}`,
                  );
                  const fileData = (await fileRes.json()) as { ok: boolean; result?: { file_path?: string } };
                  if (fileData.ok && fileData.result?.file_path) {
                    const fileUrl = `https://api.telegram.org/file/bot${token}/${fileData.result.file_path}`;
                    const downloadRes = await fetch(fileUrl);
                    const buffer = Buffer.from(await downloadRes.arrayBuffer());
                    content.attachments = [
                      {
                        type: 'video',
                        name: 'video_note.mp4',
                        mimeType: 'video/mp4',
                        data: buffer.toString('base64'),
                        duration: videoNote.duration,
                        length: videoNote.length,
                        isVideoNote: true,
                      },
                    ];
                  }
                } catch (err) {
                  log.warn('Failed to download incoming video note', { err });
                }
              }
            }
          }

          await interceptedOnInbound!(channelId, threadId, message);
        };

        const intercepted: ChannelSetup = {
          ...hostConfig,
          onInbound: withVideoNote,
        };
        return withRetry(() => bridge.setup(intercepted), 'bridge.setup');
      },

      async deliver(
        platformId: string,
        threadId: string | null,
        message: OutboundMessage,
      ): Promise<string | undefined> {
        const content = message.content as Record<string, unknown>;
        const chatId = chatIdFromPlatformId(platformId);

        // Pin a message
        if (content.operation === 'pin' && content.messageId) {
          try {
            const res = await fetch(`https://api.telegram.org/bot${token}/pinChatMessage`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ chat_id: chatId, message_id: Number(content.messageId) }),
            });
            const data = (await res.json()) as { ok: boolean };
            if (!data.ok) log.warn('Telegram pinChatMessage failed', { chatId, messageId: content.messageId });
          } catch (err) {
            log.error('Telegram pinChatMessage error', { err });
          }
          return;
        }

        // Unpin a message (or all messages)
        if (content.operation === 'unpin') {
          try {
            if (content.messageId) {
              const res = await fetch(`https://api.telegram.org/bot${token}/unpinChatMessage`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ chat_id: chatId, message_id: Number(content.messageId) }),
              });
              const data = (await res.json()) as { ok: boolean };
              if (!data.ok) log.warn('Telegram unpinChatMessage failed', { chatId });
            } else {
              const res = await fetch(`https://api.telegram.org/bot${token}/unpinAllChatMessages`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ chat_id: chatId }),
              });
              const data = (await res.json()) as { ok: boolean };
              if (!data.ok) log.warn('Telegram unpinAllChatMessages failed', { chatId });
            }
          } catch (err) {
            log.error('Telegram unpin error', { err });
          }
          return;
        }

        // Send a poll
        if (content.operation === 'poll' && content.question && Array.isArray(content.options)) {
          try {
            const res = await fetch(`https://api.telegram.org/bot${token}/sendPoll`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                chat_id: chatId,
                question: content.question,
                options: (content.options as string[]).map((text) => ({ text })),
                is_anonymous: content.isAnonymous ?? true,
                allows_multiple_answers: content.allowsMultipleAnswers ?? false,
                type: content.type ?? 'regular',
              }),
            });
            const data = (await res.json()) as { ok: boolean; result?: { message_id?: number } };
            if (!data.ok) log.warn('Telegram sendPoll failed', { chatId });
            return data.ok && data.result?.message_id ? String(data.result.message_id) : undefined;
          } catch (err) {
            log.error('Telegram sendPoll error', { err });
            return;
          }
        }

        // Send a video note (кружочек)
        if (content.operation === 'video_note') {
          const file = message.files?.[0];
          if (!file) {
            log.warn('send_video_note: missing file attachment');
            return;
          }
          try {
            const formData = new FormData();
            formData.append('chat_id', chatId);
            formData.append('video_note', new Blob([file.data], { type: 'video/mp4' }), file.filename);
            if (content.duration !== undefined) formData.append('duration', String(content.duration));
            if (content.length !== undefined) formData.append('length', String(content.length));

            const res = await fetch(`https://api.telegram.org/bot${token}/sendVideoNote`, {
              method: 'POST',
              body: formData,
            });
            const data = (await res.json()) as { ok: boolean; result?: { message_id?: number } };
            if (!data.ok) log.warn('Telegram sendVideoNote failed', { chatId });
            return data.ok && data.result?.message_id ? String(data.result.message_id) : undefined;
          } catch (err) {
            log.error('Telegram sendVideoNote error', { err });
            return;
          }
        }

        // Send a voice message (OGG/OPUS) as a native Telegram voice note
        if (content.operation === 'voice') {
          const file = message.files?.[0];
          if (!file) {
            log.warn('send_voice_message: missing file attachment');
            return;
          }
          try {
            const formData = new FormData();
            formData.append('chat_id', chatId);
            formData.append('voice', new Blob([file.data], { type: 'audio/ogg' }), file.filename);
            if (content.duration !== undefined) formData.append('duration', String(content.duration));
            if (content.caption !== undefined) formData.append('caption', String(content.caption));

            const res = await fetch(`https://api.telegram.org/bot${token}/sendVoice`, {
              method: 'POST',
              body: formData,
            });
            const data = (await res.json()) as { ok: boolean; result?: { message_id?: number } };
            if (!data.ok) log.warn('Telegram sendVoice failed', { chatId });
            return data.ok && data.result?.message_id ? String(data.result.message_id) : undefined;
          } catch (err) {
            log.error('Telegram sendVoice error', { err });
            return;
          }
        }

        // Send a Web App / Mini App button
        if (content.operation === 'web_app' && content.url) {
          try {
            const buttonText = (content.buttonText as string) || 'Open App';
            const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({
                chat_id: chatId,
                text: (content.text as string) || buttonText,
                reply_markup: {
                  inline_keyboard: [[{ text: buttonText, web_app: { url: content.url } }]],
                },
              }),
            });
            const data = (await res.json()) as { ok: boolean; result?: { message_id?: number } };
            if (!data.ok) log.warn('Telegram sendMessage (web_app) failed', { chatId });
            return data.ok && data.result?.message_id ? String(data.result.message_id) : undefined;
          } catch (err) {
            log.error('Telegram web_app send error', { err });
            return;
          }
        }

        // Send a sticker
        if (content.operation === 'sticker' && content.fileId) {
          try {
            const res = await fetch(`https://api.telegram.org/bot${token}/sendSticker`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ chat_id: chatId, sticker: content.fileId }),
            });
            const data = (await res.json()) as { ok: boolean; result?: { message_id?: number } };
            if (!data.ok) log.warn('Telegram sendSticker failed', { chatId });
            return data.ok && data.result?.message_id ? String(data.result.message_id) : undefined;
          } catch (err) {
            log.error('Telegram sendSticker error', { err });
            return;
          }
        }

        // Fall through to bridge for all other message types (text, files, cards, etc.)
        return bridge.deliver(platformId, threadId, message);
      },
    };
    return wrapped;
  },
});
