import type {
  InputRichBlock,
  Message,
  MessageEntity,
  ReplyParameters,
  RichText,
  TextQuote,
} from 'grammy/types';

// shortcut: Bot API 10.4 rich-quote fields grammy 1.46 doesn't type yet; drop once grammy has them.
export type RichTextQuote = TextQuote & { rich_texts?: RichText[] };
export type RichQuoteReplyParameters = ReplyParameters & { quote_rich_texts?: RichText[] };

/** A highlighted fragment of the replied-to message (Telegram's quote-reply). */
export interface ReplyQuote {
  text: string;
  position: number;
  entities?: MessageEntity[];
  /** Set when the quote was taken from a rich message (Bot API 10.4); `text` may then be empty. */
  richTexts?: RichText[];
}

export interface ForwardInfo {
  messageId: number;
  chatId: number;
  fromUserId?: number;
  fromUsername?: string;
  fromChannelId?: number;
  fromChannelUsername?: string;
  fromChannelTitle?: string;
  messageLink?: string;
  mediaGroupMessageIds?: number[]; // For forwarding entire albums
  replyChainMessageIds?: number[]; // For reply chains
  // For cross-chat reply posting. origin: the channel post the replied-to message is a copy of
  // (in a discussion group, say), when that's another message.
  replyParameters?: {
    chatId: number;
    messageId: number;
    quote?: ReplyQuote;
    origin?: { chatId: number; messageId: number };
  };
  // Quote of an in-chat message (the parent post's text the bot sent on 💬 Add reply)
  replyQuote?: ReplyQuote;
}

export interface MediaGroupItem {
  type: 'photo' | 'video' | 'document' | 'audio';
  fileId: string;
  hasSpoiler?: boolean;
}

export interface TextContent {
  type: 'text';
  text: string;
  linkPreviewOptions?: { is_disabled?: boolean };
}

export interface PhotoContent {
  type: 'photo';
  fileId: string;
  text?: string;
  hasSpoiler?: boolean;
}

export interface VideoContent {
  type: 'video';
  fileId: string;
  text?: string;
  hasSpoiler?: boolean;
}

export interface DocumentContent {
  type: 'document';
  fileId: string;
  text?: string;
}

export interface AnimationContent {
  type: 'animation';
  fileId: string;
  text?: string;
  hasSpoiler?: boolean;
}

export interface VoiceContent {
  type: 'voice';
  fileId: string;
  text?: string;
}

export interface AudioContent {
  type: 'audio';
  fileId: string;
  text?: string;
}

// Telegram has no caption on these, so `text` is carried (the transform pipeline sets it
// uniformly) but dropped on send — attribution can't be attached to them.
export interface VideoNoteContent {
  type: 'video_note';
  fileId: string;
  text?: string;
}

export interface StickerContent {
  type: 'sticker';
  fileId: string;
  text?: string;
}

export interface DiceContent {
  type: 'dice';
  emoji: string;
  text?: string;
}

export interface ContactContent {
  type: 'contact';
  phoneNumber: string;
  firstName: string;
  lastName?: string;
  vcard?: string;
  text?: string;
}

export interface LocationContent {
  type: 'location';
  latitude: number;
  longitude: number;
  text?: string;
}

export interface VenueContent {
  type: 'venue';
  latitude: number;
  longitude: number;
  title: string;
  address: string;
  text?: string;
}

export interface MediaGroupContent {
  type: 'media_group';
  mediaGroup: MediaGroupItem[];
  text?: string;
}

// A rich message (headings, lists, tables, media in the text). `blocks` is the source post,
// ready to send; `text` is what the transform adds around it: custom text, then attribution.
// Its text handling has nothing to act on: the source's own text lives in `blocks`.
export interface RichContent {
  type: 'rich';
  blocks: InputRichBlock[];
  text?: string;
}

export interface PollContent {
  type: 'poll';
  text?: string;
}

// `attribution` is the from/via line the transform appended: the tail of `text`, kept apart
// so a send can place it on its own (see core/sending/rich.ts).
export type MessageContent = (
  | TextContent
  | PhotoContent
  | VideoContent
  | DocumentContent
  | AnimationContent
  | VoiceContent
  | AudioContent
  | VideoNoteContent
  | StickerContent
  | DiceContent
  | ContactContent
  | LocationContent
  | VenueContent
  | MediaGroupContent
  | PollContent
  | RichContent
) & { attribution?: string };

export type TransformAction = 'transform' | 'forward';

export type TextHandling = 'keep' | 'remove' | 'quote';

export interface PostSelections {
  selectedChannel?: string;
  selectedAction?: TransformAction;
  textHandling?: TextHandling;
  selectedUserId?: number | null;
  customText?: string;
  // Place the caption above the media rather than below it.
  textAbove?: boolean;
  // Spoiler state per album position (index 0 for a single medium). Undefined means the
  // source message's own flags stand; see core/sending/spoilers.ts.
  spoilers?: boolean[];
  // Whether the preview's per-item spoiler keyboard is open.
  spoilerMenu?: boolean;
  waitingForCustomText?: boolean;
  mediaGroupMessages?: Message[];
  replyChainMessages?: Message[];
}
