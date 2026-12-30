/** Dates and times as people read them, in the user's language and time zone. */
import { language, t, tn } from "../core/i18n.ts";

export type Clock = "24h" | "12h";

const pad = (value: number): string => String(value).padStart(2, "0");

export function clockTime(milliseconds: number, clock: Clock, seconds = false): string {
  const date = new Date(milliseconds);
  const end = `:${pad(date.getMinutes())}${seconds ? `:${pad(date.getSeconds())}` : ""}`;
  if (clock === "24h") return `${pad(date.getHours())}${end}`;
  return `${date.getHours() % 12 || 12}${end} ${date.getHours() < 12 ? "AM" : "PM"}`;
}

const isoDate = (date: Date): string =>
  `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;

/** The number of the day in the user's time zone. */
const dayNumber = (milliseconds: number): number => {
  const date = new Date(milliseconds);
  return Math.floor(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86_400_000);
};

export const sameDay = (one: number, other: number): boolean => dayNumber(one) === dayNumber(other);

export function dayLabel(milliseconds: number, now: number): string {
  const days = dayNumber(now) - dayNumber(milliseconds);
  if (days === 0) return t("Today");
  if (days === 1) return t("Yesterday");
  return isoDate(new Date(milliseconds));
}

function relative(seconds: number): string {
  const past = seconds < 0;
  const distance = Math.abs(seconds);
  const count = (size: number): number => Math.floor(distance / size);
  if (distance >= 31_536_000) {
    const years = count(31_536_000);
    return past
      ? tn("{n} year ago", "{n} years ago", years)
      : tn("in {n} year", "in {n} years", years);
  }
  if (distance >= 2_592_000) {
    const months = count(2_592_000);
    return past
      ? tn("{n} month ago", "{n} months ago", months)
      : tn("in {n} month", "in {n} months", months);
  }
  if (distance >= 86_400) {
    const days = count(86_400);
    return past ? tn("{n} day ago", "{n} days ago", days) : tn("in {n} day", "in {n} days", days);
  }
  if (distance >= 3600) {
    const hours = count(3600);
    return past
      ? tn("{n} hour ago", "{n} hours ago", hours)
      : tn("in {n} hour", "in {n} hours", hours);
  }
  if (distance >= 60) {
    const minutes = count(60);
    return past
      ? tn("{n} minute ago", "{n} minutes ago", minutes)
      : tn("in {n} minute", "in {n} minutes", minutes);
  }
  const whole = count(1);
  return past
    ? tn("{n} second ago", "{n} seconds ago", whole)
    : tn("in {n} second", "in {n} seconds", whole);
}

/** When something with this id was made; ids carry their time, counted from 2015. */
export const timeOf = (id: string | null): number =>
  Number(BigInt(id ?? 0) >> 22n) + 1_420_070_400_000;

/** Such as `Today 16:30`. */
export const dayAndTime = (milliseconds: number, now: number, clock: Clock): string =>
  `${dayLabel(milliseconds, now)} ${clockTime(milliseconds, clock)}`;

/** Discord's `<t:…:style>`; null for a time no calendar has. */
export function timestamp(
  seconds: number,
  style: string,
  clock: Clock,
  now: number,
): string | null {
  const milliseconds = seconds * 1000;
  const date = new Date(milliseconds);
  if (Number.isNaN(date.getTime())) return null;
  const long = (dateStyle: "long" | "full"): string =>
    new Intl.DateTimeFormat(language(), { dateStyle }).format(date);
  switch (style) {
    case "R":
      return relative(seconds - now / 1000);
    case "t":
      return clockTime(milliseconds, clock);
    case "T":
      return clockTime(milliseconds, clock, true);
    case "d":
      return isoDate(date);
    case "D":
      return long("long");
    case "F":
      return `${long("full")} ${clockTime(milliseconds, clock)}`;
    default:
      return `${long("long")} ${clockTime(milliseconds, clock)}`;
  }
}
