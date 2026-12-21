/**
 * Parser for server block lists in Mastodon's domain-block CSV format, as published by IFTAS and others:
 *
 *   #domain,#severity,#reject_media,#reject_reports,#public_comment,#obfuscate
 *   "example.social","suspend","TRUE","TRUE","reason","FALSE"
 *
 * Headers may be quoted or not, with or without the leading "#", and columns may come in any order; only
 * the domain column is required. Rows with a hostname that isn't a plain public DNS name (an obfuscated
 * "ex*mple.social", an IP address, a reserved test name such as "dni.invalid" that lists use as a canary)
 * are skipped and counted, never matched loosely.
 */
import { sanitizeDomain } from "../delivery/DomainReputationStore.js";

export interface ParsedBlockRow {
  domain: string;
  /** The list's own severity: "suspend", "silence" or "noop" (Mastodon's values); unknown values read as suspend. */
  severity: "suspend" | "silence" | "noop";
  rejectMedia: boolean;
  publicComment?: string;
}

export interface ParsedBlockList {
  rows: ParsedBlockRow[];
  skipped: number;
}

/** TLDs and names that never federate: lists put them in as canaries or examples. */
const RESERVED_SUFFIXES = [".invalid", ".example", ".test", ".localhost", ".local", ".onion"];
const RESERVED_NAMES = new Set(["example.com", "example.net", "example.org"]);

export const MAX_BLOCK_LIST_ROWS = 50_000;

/** Splits CSV text into records (RFC 4180: quoted fields, doubled quotes, newlines inside quotes). */
export function parseCsvRecords(text: string, maxRecords = MAX_BLOCK_LIST_ROWS + 1): string[][] {
  const records: string[][] = [];
  let record: string[] = [];
  let field = "";
  let quoted = false;
  let fieldStarted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          quoted = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"' && !fieldStarted) {
      quoted = true;
      fieldStarted = true;
    } else if (ch === ",") {
      record.push(field);
      field = "";
      fieldStarted = false;
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      record.push(field);
      if (record.length > 1 || record[0] !== "") records.push(record);
      if (records.length >= maxRecords) return records;
      record = [];
      field = "";
      fieldStarted = false;
    } else {
      field += ch;
      fieldStarted = true;
    }
  }
  if (fieldStarted || field !== "" || record.length > 0) {
    record.push(field);
    if (record.length > 1 || record[0] !== "") records.push(record);
  }
  return records;
}

function normalizeHeader(value: string): string {
  return value.trim().toLowerCase().replace(/^#/, "");
}

function truthy(value: string | undefined): boolean {
  return typeof value === "string" && /^(true|1|yes)$/i.test(value.trim());
}

/** A plain public hostname from a list cell, or null (wildcards "*.x" are read as "x"). */
export function blockListHostname(raw: string): string | null {
  let value = raw.trim().toLowerCase();
  if (value.startsWith("*.")) value = value.slice(2);
  if (value.endsWith(".")) value = value.slice(0, -1);
  if (!value || value.includes("*")) return null;
  const domain = sanitizeDomain(value);
  if (!domain || domain !== value) return null;
  if (RESERVED_NAMES.has(domain) || RESERVED_SUFFIXES.some((suffix) => domain.endsWith(suffix))) return null;
  return domain;
}

/**
 * Parses a Mastodon-format block list. Throws when the text has no domain column or more rows than the cap,
 * so a broken download is never taken for an empty list.
 */
export function parseMastodonBlockList(text: string): ParsedBlockList {
  const records = parseCsvRecords(text);
  if (records.length === 0) throw new Error("Block list is empty");
  if (records.length > MAX_BLOCK_LIST_ROWS) throw new Error(`Block list has more than ${MAX_BLOCK_LIST_ROWS} rows`);
  const header = records[0]!.map(normalizeHeader);
  const domainIndex = header.indexOf("domain");
  if (domainIndex === -1) throw new Error("Block list has no domain column");
  const severityIndex = header.indexOf("severity");
  const rejectMediaIndex = header.indexOf("reject_media");
  const commentIndex = header.indexOf("public_comment");

  const byDomain = new Map<string, ParsedBlockRow>();
  let skipped = 0;
  for (const record of records.slice(1)) {
    const domain = blockListHostname(record[domainIndex] ?? "");
    if (!domain) {
      skipped++;
      continue;
    }
    const rawSeverity = severityIndex >= 0 ? (record[severityIndex] ?? "").trim().toLowerCase() : "";
    const severity: ParsedBlockRow["severity"] =
      rawSeverity === "silence" || rawSeverity === "limit" ? "silence" : rawSeverity === "noop" ? "noop" : "suspend";
    const row: ParsedBlockRow = {
      domain,
      severity,
      rejectMedia: rejectMediaIndex >= 0 ? truthy(record[rejectMediaIndex]) : false,
    };
    const comment = commentIndex >= 0 ? (record[commentIndex] ?? "").trim() : "";
    if (comment) row.publicComment = comment.slice(0, 500);
    const existing = byDomain.get(domain);
    if (!existing || (existing.severity !== "suspend" && severity === "suspend")) byDomain.set(domain, row);
  }
  return { rows: [...byDomain.values()], skipped };
}
