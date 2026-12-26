import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

const responseLimit = 512 * 1024;

/** Fetch a public RSS or Atom feed with bounded redirects and response size. */
export async function readFeed(source) {
  const { url, text } = await fetchPublicText(source);
  const entries = [...text.matchAll(/<(?:item|entry)\b[\s\S]*?<\/(?:item|entry)>/gi)].slice(0, 12).map(([xml]) => ({
    title: xmlText(xml.match(/<title(?:\s[^>]*)?>([\s\S]*?)<\/title>/i)?.[1] ?? "Untitled"),
    url: safeLink(xml, url),
    published: xmlText(xml.match(/<(?:pubDate|published|updated)(?:\s[^>]*)?>([\s\S]*?)<\/(?:pubDate|published|updated)>/i)?.[1] ?? ""),
  }));
  return { source: url.origin, entries };
}

/** Read a public iCalendar feed and return bounded event summaries. */
export async function readCalendar(source) {
  const { url, text } = await fetchPublicText(source);
  const unfolded = text.replace(/\r?\n[ \t]/g, "");
  const events = [...unfolded.matchAll(/BEGIN:VEVENT\r?\n([\s\S]*?)\r?\nEND:VEVENT/gi)].slice(0, 20).map(([, block]) => {
    const summary = block.match(/^SUMMARY(?:;[^:]*)?:(.*)$/im)?.[1] ?? "Calendar event";
    const start = block.match(/^DTSTART(?:;[^:]*)?:(.*)$/im)?.[1] ?? "";
    const end = block.match(/^DTEND(?:;[^:]*)?:(.*)$/im)?.[1] ?? "";
    return { summary: unescapeCalendar(summary).slice(0, 200), start: calendarDate(start), end: calendarDate(end) };
  });
  return { source: url.origin, events };
}

/** Reject non-public targets before making a server-side request. */
export async function validatePublicUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error("source URL is invalid"); }
  if (url.protocol !== "https:" || url.username || url.password || url.port && url.port !== "443") throw new Error("source must be a public HTTPS URL");
  const hostname = url.hostname.toLowerCase().replace(/\.$/, "");
  if (!hostname || hostname === "localhost" || hostname.endsWith(".localhost") || hostname.endsWith(".local") || isIP(hostname)) throw new Error("private and local sources are blocked");
  let addresses;
  try { addresses = await lookup(hostname, { all: true, verbatim: true }); } catch { throw new Error("source hostname could not be resolved"); }
  if (!addresses.length || addresses.some(({ address }) => isPrivateAddress(address))) throw new Error("private and local sources are blocked");
  return url;
}

async function fetchPublicText(source) {
  let url = await validatePublicUrl(source);
  for (let redirects = 0; redirects <= 3; redirects++) {
    const response = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(5000), headers: { accept: "application/rss+xml, application/atom+xml, text/calendar, application/xml, text/xml, text/plain;q=0.8" } });
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");
      if (!location || redirects === 3) throw new Error("source redirected too many times");
      url = await validatePublicUrl(new URL(location, url).toString());
      continue;
    }
    if (!response.ok) throw new Error("source is unavailable");
    const length = Number(response.headers.get("content-length"));
    if (Number.isFinite(length) && length > responseLimit) throw new Error("source response is too large");
    const reader = response.body?.getReader();
    if (!reader) return { url, text: "" };
    const chunks = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > responseLimit) { await reader.cancel(); throw new Error("source response is too large"); }
      chunks.push(value);
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    return { url, text: new TextDecoder().decode(bytes) };
  }
  throw new Error("source redirected too many times");
}

function isPrivateAddress(address) {
  if (address.includes(":")) {
    const value = address.toLowerCase();
    return value === "::" || value === "::1" || value.startsWith("fc") || value.startsWith("fd") || value.startsWith("fe8") || value.startsWith("fe9") || value.startsWith("fea") || value.startsWith("feb") || value.startsWith("ff") || value.startsWith("::ffff:") || value.startsWith("2001:db8:") || value.startsWith("2002:");
  }
  const parts = address.split(".").map(Number);
  const [first, second] = parts;
  return first === 0 || first === 10 || first === 127 || first >= 224 || (first === 169 && second === 254) || (first === 172 && second >= 16 && second <= 31) || (first === 192 && [0, 168].includes(second)) || (first === 198 && [18, 19, 51].includes(second)) || (first === 203 && second === 0) || (first === 100 && second >= 64 && second <= 127);
}

function xmlText(value) {
  return String(value).replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").replace(/<[^>]*>/g, " ").replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, entity) => {
    const named = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
    if (entity[0] !== "#") return named[entity.toLowerCase()] ?? "";
    const number = entity[1].toLowerCase() === "x" ? parseInt(entity.slice(2), 16) : Number(entity.slice(1));
    return Number.isFinite(number) && number <= 0x10ffff ? String.fromCodePoint(number) : "";
  }).replace(/\s+/g, " ").trim().slice(0, 200);
}

function safeLink(xml, base) {
  const raw = xml.match(/<link(?:\s[^>]*href=["']([^"']+)["'][^>]*)\s*\/?\s*>/i)?.[1]
    ?? xml.match(/<link(?:\s[^>]*)?>([\s\S]*?)<\/link>/i)?.[1];
  if (!raw) return base.toString();
  try { const url = new URL(xmlText(raw), base); return url.protocol === "https:" ? url.toString() : base.toString(); } catch { return base.toString(); }
}

function unescapeCalendar(value) {
  return String(value).replace(/\\n/gi, " ").replace(/\\,/g, ",").replace(/\\;/g, ";").replace(/\\\\/g, "\\").trim();
}

function calendarDate(value) {
  const match = String(value).match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})Z?)?$/);
  if (!match) return "Date unavailable";
  const [, year, month, day, hour, minute, second] = match;
  if (!hour) return `${year}-${month}-${day}`;
  return new Date(Date.UTC(Number(year), Number(month) - 1, Number(day), Number(hour), Number(minute), Number(second))).toISOString();
}
