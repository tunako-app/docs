import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import type { QueryResult, QueryResultRow } from 'pg';

/** Anything that runs a query: the pool (`Db`) or the client of a transaction. */
export interface Queryable {
  query<R extends QueryResultRow = QueryResultRow>(text: string, params?: unknown[]): Promise<QueryResult<R>>;
}

export const newId = (): string => randomUUID();

// ---- request validation: a few plain checks, no schema library ----

export function bad(message: string): never {
  throw new BadRequestException(message);
}

export type Body = Record<string, unknown>;

export function asBody(value: unknown): Body {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return bad('a JSON object is expected');
  return value as Body;
}

export function str(b: Body, key: string, required = false): string | undefined {
  const v = b[key];
  if (v === undefined || v === null) return required ? bad(`${key} is required`) : undefined;
  if (typeof v !== 'string' || (required && v.trim() === '')) return bad(`${key} must be a non-empty string`);
  return v.trim();
}

export function oneOf<T extends string>(
  b: Body,
  key: string,
  allowed: readonly T[],
  required = false,
): T | undefined {
  const v = b[key];
  if (v === undefined || v === null) return required ? bad(`${key} is required`) : undefined;
  if (typeof v !== 'string' || !allowed.includes(v as T))
    return bad(`${key} must be one of ${allowed.join(', ')}`);
  return v as T;
}

export function bool(b: Body, key: string): boolean | undefined {
  const v = b[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'boolean') return bad(`${key} must be true or false`);
  return v;
}

export function num(b: Body, key: string, required = false): number | undefined {
  const v = b[key];
  if (v === undefined || v === null) return required ? bad(`${key} is required`) : undefined;
  if (typeof v !== 'number' || !Number.isFinite(v)) return bad(`${key} must be a number`);
  return v;
}

export function strings(b: Body, key: string): string[] | undefined {
  const v = b[key];
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string'))
    return bad(`${key} must be a list of strings`);
  return v as string[];
}

/** True when the key is present in the body, even as null (a PATCH clears a field with null). */
export const has = (b: Body, key: string): boolean => key in b;

// ---- shared small helpers of this app ----

export function forbidden(message: string = 'not allowed'): never {
  throw new ForbiddenException(message);
}

export function missing(message: string = 'not found'): never {
  throw new NotFoundException(message);
}

export function conflict(message: string): never {
  throw new ConflictException(message);
}

/** A page cursor is the offset, in text: opaque to the client, trivial to decode. */
export const cursorOf = (offset: number): string => Buffer.from(String(offset)).toString('base64url');
export const offsetOf = (cursor?: string): number => {
  const n = Number(cursor ? Buffer.from(cursor, 'base64url').toString() : 0);
  return Number.isInteger(n) && n >= 0 ? n : 0;
};

export const EMAIL = /^[^\s@<>()"]+@[^\s@<>()"]+\.[^\s@<>()"]+$/;
export const isEmail = (s: unknown): s is string => typeof s === 'string' && EMAIL.test(s);

export const MB = 1024 * 1024;
