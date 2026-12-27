import { InlineKeyboard } from 'grammy';
import { QUEUE_LIST } from '../../shared/constants/queue-callbacks.js';

/** Under the map, for apps that can't show widgets. */
export const createQueueMapKeyboard = (): InlineKeyboard => new InlineKeyboard().text('Use the list', QUEUE_LIST);
