import { setHours, setMinutes, setSeconds, setMilliseconds } from 'date-fns';
import { toZonedTime, fromZonedTime } from 'date-fns-tz';
import { BotSettings } from '../database/models/bot-settings.model.js';

const TIMEZONE = 'Europe/Kyiv';

export interface SleepWindow {
  startHour: number;
  endHour: number;
}

/**
 * Read sleep window from DB. Returns null if disabled or not configured.
 * Callers treat null as "no window active" and skip skipSleepWindow entirely.
 */
export async function getSleepWindow(): Promise<SleepWindow | null> {
  const settings = await BotSettings.find({
    key: { $in: ['sleep_enabled', 'sleep_start', 'sleep_end'] },
  });

  const map = new Map(settings.map((s) => [s.key, s.value]));

  if (map.get('sleep_enabled') !== 'true') return null;

  const startHour = parseInt(map.get('sleep_start') ?? '1', 10);
  const endHour = parseInt(map.get('sleep_end') ?? '9', 10);

  if (isNaN(startHour) || isNaN(endHour)) return null;

  return { startHour, endHour };
}

/** Whole hours of one day, the end after the start: skipSleepWindow can't cross midnight. */
export const isValidSleepWindow = ({ startHour, endHour }: SleepWindow): boolean =>
  [startHour, endHour].every((hour) => Number.isInteger(hour) && hour >= 0 && hour <= 23) && endHour > startHour;

/** Null turns sleep off and keeps the stored hours. */
export async function saveSleepSettings(sleepWindow: SleepWindow | null): Promise<void> {
  if (sleepWindow && !isValidSleepWindow(sleepWindow)) {
    throw new Error(`Invalid sleep window ${sleepWindow.startHour}-${sleepWindow.endHour}`);
  }

  const settings = {
    sleep_enabled: String(sleepWindow !== null),
    ...(sleepWindow && { sleep_start: String(sleepWindow.startHour), sleep_end: String(sleepWindow.endHour) }),
  };

  await Promise.all(
    Object.entries(settings).map(([key, value]) =>
      BotSettings.findOneAndUpdate({ key }, { key, value, updatedAt: new Date() }, { upsert: true })
    )
  );
}

const formatHour = (hour: number): string => `${String(hour).padStart(2, '0')}:00`;

export const sleepStatusText = (sleepWindow: SleepWindow | null): string =>
  sleepWindow
    ? `Sleep hours: ${formatHour(sleepWindow.startHour)} – ${formatHour(sleepWindow.endHour)} ✅\nPosts scheduled during this window will be pushed to after ${formatHour(sleepWindow.endHour)}.`
    : 'Sleep hours: disabled';

/**
 * If slot falls inside (startHour, endHour) in Kyiv timezone, advance it to
 * endHour:00:01 of the same day. Otherwise return slot unchanged.
 * Pure function — no DB access.
 * Note: midnight-crossing windows (startHour > endHour) are not supported and will not skip correctly.
 */
export function skipSleepWindow(slot: Date, sleepWindow: SleepWindow): Date {
  const kyivDate = toZonedTime(slot, TIMEZONE);
  const totalMinutes = kyivDate.getHours() * 60 + kyivDate.getMinutes();
  const startMinutes = sleepWindow.startHour * 60;
  const endMinutes = sleepWindow.endHour * 60;

  if (totalMinutes > startMinutes && totalMinutes < endMinutes) {
    const wakeSlot = setMilliseconds(
      setSeconds(setMinutes(setHours(kyivDate, sleepWindow.endHour), 0), 1),
      0
    );
    return fromZonedTime(wakeSlot, TIMEZONE);
  }

  return slot;
}
