/**
 * Core MCP tools: send_message, send_file, edit_message, add_reaction,
 * pin_message, unpin_message, send_poll, send_video_note, send_web_app,
 * send_sticker.
 *
 * All outbound tools resolve destinations via the local destination map
 * (see destinations.ts). Agents reference destinations by name; the map
 * translates name → routing tuple. Permission enforcement happens on
 * the host side in delivery.ts via the agent_destinations table.
 */
import fs from 'fs';
import path from 'path';

import { getCurrentInReplyTo } from '../current-batch.js';
import { findByName, getAllDestinations } from '../destinations.js';
import { getMessageIdBySeq, getRoutingBySeq, writeMessageOut } from '../db/messages-out.js';
import { getSessionRouting } from '../db/session-routing.js';
import { registerTools } from './server.js';
import type { McpToolDefinition } from './types.js';

function log(msg: string): void {
  console.error(`[mcp-tools] ${msg}`);
}

function generateId(): string {
  return `msg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function ok(text: string) {
  return { content: [{ type: 'text' as const, text }] };
}

function err(text: string) {
  return { content: [{ type: 'text' as const, text: `Error: ${text}` }], isError: true };
}

function destinationList(): string {
  const all = getAllDestinations();
  if (all.length === 0) return '(none)';
  return all.map((d) => d.name).join(', ');
}

/**
 * Resolve a destination name to routing fields.
 *
 * If `to` is omitted, use the session's default reply routing (channel +
 * thread the conversation is in) — the agent replies in place.
 *
 * If `to` is specified, look up the named destination. If it resolves to
 * the same channel the session is bound to, the session's thread_id is
 * preserved so replies land in the correct thread. Otherwise thread_id
 * is null (a cross-destination send starts a new conversation).
 */
function resolveRouting(
  to: string | undefined,
): { channel_type: string; platform_id: string; thread_id: string | null; resolvedName: string } | { error: string } {
  if (!to) {
    // Default: reply to whatever thread/channel this session is bound to.
    const session = getSessionRouting();
    if (session.channel_type && session.platform_id) {
      return {
        channel_type: session.channel_type,
        platform_id: session.platform_id,
        thread_id: session.thread_id,
        resolvedName: '(current conversation)',
      };
    }
    // No session routing (e.g., agent-shared or internal-only agent) —
    // fall back to the legacy single-destination shortcut.
    const all = getAllDestinations();
    if (all.length === 0) return { error: 'No destinations configured.' };
    if (all.length > 1) {
      return {
        error: `You have multiple destinations — specify "to". Options: ${all.map((d) => d.name).join(', ')}`,
      };
    }
    to = all[0].name;
  }
  const dest = findByName(to);
  if (!dest) return { error: `Unknown destination "${to}". Known: ${destinationList()}` };
  if (dest.type === 'channel') {
    // If the destination is the same channel the session is bound to,
    // preserve the thread_id so replies land in the correct thread.
    const session = getSessionRouting();
    const threadId =
      session.channel_type === dest.channelType && session.platform_id === dest.platformId ? session.thread_id : null;
    return {
      channel_type: dest.channelType!,
      platform_id: dest.platformId!,
      thread_id: threadId,
      resolvedName: to,
    };
  }
  return { channel_type: 'agent', platform_id: dest.agentGroupId!, thread_id: null, resolvedName: to };
}

export const sendMessage: McpToolDefinition = {
  tool: {
    name: 'send_message',
    description: 'Send a message to a named destination. If you have only one destination, you can omit `to`.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        to: {
          type: 'string',
          description: 'Destination name (e.g., "family", "worker-1"). Optional if you have only one destination.',
        },
        text: { type: 'string', description: 'Message content' },
      },
      required: ['text'],
    },
  },
  async handler(args) {
    const text = args.text as string;
    if (!text) return err('text is required');

    const routing = resolveRouting(args.to as string | undefined);
    if ('error' in routing) return err(routing.error);

    const id = generateId();
    const seq = writeMessageOut({
      id,
      in_reply_to: getCurrentInReplyTo(),
      kind: 'chat',
      platform_id: routing.platform_id,
      channel_type: routing.channel_type,
      thread_id: routing.thread_id,
      content: JSON.stringify({ text }),
    });

    log(`send_message: #${seq} → ${routing.resolvedName}`);
    return ok(`Message sent to ${routing.resolvedName} (id: ${seq})`);
  },
};

export const sendFile: McpToolDefinition = {
  tool: {
    name: 'send_file',
    description: 'Send a file to a named destination. If you have only one destination, you can omit `to`.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        to: { type: 'string', description: 'Destination name. Optional if you have only one destination.' },
        path: { type: 'string', description: 'File path (relative to /workspace/agent/ or absolute)' },
        text: { type: 'string', description: 'Optional accompanying message' },
        filename: { type: 'string', description: 'Display name (default: basename of path)' },
      },
      required: ['path'],
    },
  },
  async handler(args) {
    const filePath = args.path as string;
    if (!filePath) return err('path is required');

    const routing = resolveRouting(args.to as string | undefined);
    if ('error' in routing) return err(routing.error);

    const resolvedPath = path.isAbsolute(filePath) ? filePath : path.resolve('/workspace/agent', filePath);
    if (!fs.existsSync(resolvedPath)) return err(`File not found: ${filePath}`);

    const id = generateId();
    const filename = (args.filename as string) || path.basename(resolvedPath);

    const outboxDir = path.join('/workspace/outbox', id);
    fs.mkdirSync(outboxDir, { recursive: true });
    fs.copyFileSync(resolvedPath, path.join(outboxDir, filename));

    writeMessageOut({
      id,
      in_reply_to: getCurrentInReplyTo(),
      kind: 'chat',
      platform_id: routing.platform_id,
      channel_type: routing.channel_type,
      thread_id: routing.thread_id,
      content: JSON.stringify({ text: (args.text as string) || '', files: [filename] }),
    });

    log(`send_file: ${id} → ${routing.resolvedName} (${filename})`);
    return ok(`File sent to ${routing.resolvedName} (id: ${id}, filename: ${filename})`);
  },
};

export const editMessage: McpToolDefinition = {
  tool: {
    name: 'edit_message',
    description: 'Edit a previously sent message. Targets the same destination the original message was sent to.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        messageId: { type: 'integer', description: 'Message ID (the numeric id shown in messages)' },
        text: { type: 'string', description: 'New message content' },
      },
      required: ['messageId', 'text'],
    },
  },
  async handler(args) {
    const seq = Number(args.messageId);
    const text = args.text as string;
    if (!seq || !text) return err('messageId and text are required');

    const platformId = getMessageIdBySeq(seq);
    if (!platformId) return err(`Message #${seq} not found`);

    const routing = getRoutingBySeq(seq);
    if (!routing || !routing.channel_type || !routing.platform_id) {
      return err(`Cannot determine destination for message #${seq}`);
    }

    const id = generateId();
    writeMessageOut({
      id,
      kind: 'chat',
      platform_id: routing.platform_id,
      channel_type: routing.channel_type,
      thread_id: routing.thread_id,
      content: JSON.stringify({ operation: 'edit', messageId: platformId, text }),
    });

    log(`edit_message: #${seq} → ${platformId}`);
    return ok(`Message edit queued for #${seq}`);
  },
};

export const addReaction: McpToolDefinition = {
  tool: {
    name: 'add_reaction',
    description: 'Add an emoji reaction to a message.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        messageId: { type: 'integer', description: 'Message ID (the numeric id shown in messages)' },
        emoji: { type: 'string', description: 'Emoji name (e.g., thumbs_up, heart, check)' },
      },
      required: ['messageId', 'emoji'],
    },
  },
  async handler(args) {
    const seq = Number(args.messageId);
    const emoji = args.emoji as string;
    if (!seq || !emoji) return err('messageId and emoji are required');

    const platformId = getMessageIdBySeq(seq);
    if (!platformId) return err(`Message #${seq} not found`);

    const routing = getRoutingBySeq(seq);
    if (!routing || !routing.channel_type || !routing.platform_id) {
      return err(`Cannot determine destination for message #${seq}`);
    }

    const id = generateId();
    writeMessageOut({
      id,
      kind: 'chat',
      platform_id: routing.platform_id,
      channel_type: routing.channel_type,
      thread_id: routing.thread_id,
      content: JSON.stringify({ operation: 'reaction', messageId: platformId, emoji }),
    });

    log(`add_reaction: #${seq} → ${emoji} on ${platformId}`);
    return ok(`Reaction queued for #${seq}`);
  },
};

export const pinMessage: McpToolDefinition = {
  tool: {
    name: 'pin_message',
    description: 'Pin a previously sent message in the Telegram chat.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        messageId: { type: 'integer', description: 'Message ID (the numeric id shown in messages)' },
      },
      required: ['messageId'],
    },
  },
  async handler(args) {
    const seq = Number(args.messageId);
    if (!seq) return err('messageId is required');

    const platformId = getMessageIdBySeq(seq);
    if (!platformId) return err(`Message #${seq} not found`);

    const routing = getRoutingBySeq(seq);
    if (!routing || !routing.channel_type || !routing.platform_id) {
      return err(`Cannot determine destination for message #${seq}`);
    }

    const id = generateId();
    writeMessageOut({
      id,
      kind: 'chat',
      platform_id: routing.platform_id,
      channel_type: routing.channel_type,
      thread_id: routing.thread_id,
      content: JSON.stringify({ operation: 'pin', messageId: platformId }),
    });

    log(`pin_message: #${seq} → ${platformId}`);
    return ok(`Pin queued for #${seq}`);
  },
};

export const unpinMessage: McpToolDefinition = {
  tool: {
    name: 'unpin_message',
    description: 'Unpin a message in the Telegram chat. Omit messageId to unpin all pinned messages.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        messageId: {
          type: 'integer',
          description: 'Message ID to unpin (omit to unpin all pinned messages)',
        },
        to: { type: 'string', description: 'Destination name (optional if one destination)' },
      },
    },
  },
  async handler(args) {
    const id = generateId();

    if (args.messageId) {
      const seq = Number(args.messageId);
      const platformId = getMessageIdBySeq(seq);
      if (!platformId) return err(`Message #${seq} not found`);

      const routing = getRoutingBySeq(seq);
      if (!routing || !routing.channel_type || !routing.platform_id) {
        return err(`Cannot determine destination for message #${seq}`);
      }

      writeMessageOut({
        id,
        kind: 'chat',
        platform_id: routing.platform_id,
        channel_type: routing.channel_type,
        thread_id: routing.thread_id,
        content: JSON.stringify({ operation: 'unpin', messageId: platformId }),
      });

      log(`unpin_message: #${seq} → ${platformId}`);
      return ok(`Unpin queued for #${seq}`);
    } else {
      const routing = resolveRouting(args.to as string | undefined);
      if ('error' in routing) return err(routing.error);

      writeMessageOut({
        id,
        kind: 'chat',
        platform_id: routing.platform_id,
        channel_type: routing.channel_type,
        thread_id: routing.thread_id,
        content: JSON.stringify({ operation: 'unpin' }),
      });

      log(`unpin_message: → ${routing.resolvedName}`);
      return ok(`Unpin all queued for ${routing.resolvedName}`);
    }
  },
};

export const sendPoll: McpToolDefinition = {
  tool: {
    name: 'send_poll',
    description: 'Send a poll to a Telegram chat.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        to: { type: 'string', description: 'Destination name (optional if one destination)' },
        question: { type: 'string', description: 'Poll question' },
        options: {
          type: 'array',
          items: { type: 'string' },
          description: 'Poll options (2–10 items)',
        },
        isAnonymous: { type: 'boolean', description: 'Whether the poll is anonymous (default: true)' },
        allowsMultipleAnswers: {
          type: 'boolean',
          description: 'Whether multiple answers are allowed (default: false)',
        },
        type: {
          type: 'string',
          enum: ['regular', 'quiz'],
          description: 'Poll type (default: regular)',
        },
      },
      required: ['question', 'options'],
    },
  },
  async handler(args) {
    const question = args.question as string;
    const options = args.options as string[];
    if (!question) return err('question is required');
    if (!Array.isArray(options) || options.length < 2) return err('options must have at least 2 items');

    const routing = resolveRouting(args.to as string | undefined);
    if ('error' in routing) return err(routing.error);

    const id = generateId();
    writeMessageOut({
      id,
      in_reply_to: getCurrentInReplyTo(),
      kind: 'chat',
      platform_id: routing.platform_id,
      channel_type: routing.channel_type,
      thread_id: routing.thread_id,
      content: JSON.stringify({
        operation: 'poll',
        question,
        options,
        isAnonymous: args.isAnonymous ?? true,
        allowsMultipleAnswers: args.allowsMultipleAnswers ?? false,
        type: args.type ?? 'regular',
      }),
    });

    log(`send_poll: ${id} → ${routing.resolvedName}`);
    return ok(`Poll queued for ${routing.resolvedName} (id: ${id})`);
  },
};

export const sendVideoNote: McpToolDefinition = {
  tool: {
    name: 'send_video_note',
    description: 'Send a video note (circle video / кружочек) to a Telegram chat.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        to: { type: 'string', description: 'Destination name (optional if one destination)' },
        path: { type: 'string', description: 'File path of the video note (relative to /workspace/agent/ or absolute)' },
        duration: { type: 'integer', description: 'Video duration in seconds (optional)' },
        length: { type: 'integer', description: 'Video diameter in pixels — width must equal height (optional)' },
      },
      required: ['path'],
    },
  },
  async handler(args) {
    const filePath = args.path as string;
    if (!filePath) return err('path is required');

    const routing = resolveRouting(args.to as string | undefined);
    if ('error' in routing) return err(routing.error);

    const resolvedPath = path.isAbsolute(filePath) ? filePath : path.resolve('/workspace/agent', filePath);
    if (!fs.existsSync(resolvedPath)) return err(`File not found: ${filePath}`);

    const id = generateId();
    const filename = path.basename(resolvedPath);

    const outboxDir = path.join('/workspace/outbox', id);
    fs.mkdirSync(outboxDir, { recursive: true });
    fs.copyFileSync(resolvedPath, path.join(outboxDir, filename));

    const contentObj: Record<string, unknown> = {
      operation: 'video_note',
      filename,
      files: [filename],
    };
    if (args.duration !== undefined) contentObj.duration = Number(args.duration);
    if (args.length !== undefined) contentObj.length = Number(args.length);

    writeMessageOut({
      id,
      in_reply_to: getCurrentInReplyTo(),
      kind: 'chat',
      platform_id: routing.platform_id,
      channel_type: routing.channel_type,
      thread_id: routing.thread_id,
      content: JSON.stringify(contentObj),
    });

    log(`send_video_note: ${id} → ${routing.resolvedName} (${filename})`);
    return ok(`Video note queued for ${routing.resolvedName} (id: ${id})`);
  },
};

export const sendVoiceMessage: McpToolDefinition = {
  tool: {
    name: 'send_voice_message',
    description:
      'Send a native Telegram voice message (round voice note with waveform). The file must be OGG/OPUS — convert first with ffmpeg if needed, e.g. `ffmpeg -i in.mp3 -c:a libopus -b:a 48k out.ogg`.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        to: { type: 'string', description: 'Destination name (optional if one destination)' },
        path: { type: 'string', description: 'File path of the OGG/OPUS audio (relative to /workspace/agent/ or absolute)' },
        duration: { type: 'integer', description: 'Audio duration in seconds (optional)' },
        caption: { type: 'string', description: 'Caption text (optional)' },
      },
      required: ['path'],
    },
  },
  async handler(args) {
    const filePath = args.path as string;
    if (!filePath) return err('path is required');

    const routing = resolveRouting(args.to as string | undefined);
    if ('error' in routing) return err(routing.error);

    const resolvedPath = path.isAbsolute(filePath) ? filePath : path.resolve('/workspace/agent', filePath);
    if (!fs.existsSync(resolvedPath)) return err(`File not found: ${filePath}`);

    const id = generateId();
    const filename = path.basename(resolvedPath);

    const outboxDir = path.join('/workspace/outbox', id);
    fs.mkdirSync(outboxDir, { recursive: true });
    fs.copyFileSync(resolvedPath, path.join(outboxDir, filename));

    const contentObj: Record<string, unknown> = {
      operation: 'voice',
      filename,
      files: [filename],
    };
    if (args.duration !== undefined) contentObj.duration = Number(args.duration);
    if (args.caption !== undefined) contentObj.caption = String(args.caption);

    writeMessageOut({
      id,
      in_reply_to: getCurrentInReplyTo(),
      kind: 'chat',
      platform_id: routing.platform_id,
      channel_type: routing.channel_type,
      thread_id: routing.thread_id,
      content: JSON.stringify(contentObj),
    });

    log(`send_voice_message: ${id} → ${routing.resolvedName} (${filename})`);
    return ok(`Voice message queued for ${routing.resolvedName} (id: ${id})`);
  },
};

export const sendWebApp: McpToolDefinition = {
  tool: {
    name: 'send_web_app',
    description: 'Send a message with a Telegram Mini App (Web App) button.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        to: { type: 'string', description: 'Destination name (optional if one destination)' },
        text: { type: 'string', description: 'Message text to display above the button' },
        url: { type: 'string', description: 'URL of the Mini App to open' },
        buttonText: { type: 'string', description: 'Button label (default: "Open App")' },
      },
      required: ['text', 'url'],
    },
  },
  async handler(args) {
    const text = args.text as string;
    const url = args.url as string;
    if (!text) return err('text is required');
    if (!url) return err('url is required');

    const routing = resolveRouting(args.to as string | undefined);
    if ('error' in routing) return err(routing.error);

    const id = generateId();
    writeMessageOut({
      id,
      in_reply_to: getCurrentInReplyTo(),
      kind: 'chat',
      platform_id: routing.platform_id,
      channel_type: routing.channel_type,
      thread_id: routing.thread_id,
      content: JSON.stringify({
        operation: 'web_app',
        text,
        url,
        buttonText: (args.buttonText as string) || 'Open App',
      }),
    });

    log(`send_web_app: ${id} → ${routing.resolvedName}`);
    return ok(`Web App message queued for ${routing.resolvedName} (id: ${id})`);
  },
};

export const sendSticker: McpToolDefinition = {
  tool: {
    name: 'send_sticker',
    description: 'Send a sticker to a Telegram chat by its file ID.',
    inputSchema: {
      type: 'object' as const,
      properties: {
        to: { type: 'string', description: 'Destination name (optional if one destination)' },
        fileId: { type: 'string', description: 'Telegram sticker file ID' },
      },
      required: ['fileId'],
    },
  },
  async handler(args) {
    const fileId = args.fileId as string;
    if (!fileId) return err('fileId is required');

    const routing = resolveRouting(args.to as string | undefined);
    if ('error' in routing) return err(routing.error);

    const id = generateId();
    writeMessageOut({
      id,
      in_reply_to: getCurrentInReplyTo(),
      kind: 'chat',
      platform_id: routing.platform_id,
      channel_type: routing.channel_type,
      thread_id: routing.thread_id,
      content: JSON.stringify({ operation: 'sticker', fileId }),
    });

    log(`send_sticker: ${id} → ${routing.resolvedName}`);
    return ok(`Sticker queued for ${routing.resolvedName} (id: ${id})`);
  },
};

registerTools([sendMessage, sendFile, editMessage, addReaction, pinMessage, unpinMessage, sendPoll, sendVideoNote, sendWebApp, sendSticker, sendVoiceMessage]);
