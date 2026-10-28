import { errors } from './errors.ts';

export function bodyObject(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw errors.badRequest('请求体必须是 JSON 对象');
  }
  return body as Record<string, unknown>;
}

export function requiredString(
  source: Record<string, unknown>,
  field: string,
  options: { min?: number; max?: number; pattern?: RegExp; label?: string } = {},
): string {
  const raw = source[field];
  const label = options.label ?? field;
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw errors.badRequest(`${label} 不能为空`);
  }
  const value = raw.trim();
  if (options.min !== undefined && value.length < options.min) {
    throw errors.badRequest(`${label} 长度不能小于 ${options.min}`);
  }
  if (options.max !== undefined && value.length > options.max) {
    throw errors.badRequest(`${label} 长度不能超过 ${options.max}`);
  }
  if (options.pattern && !options.pattern.test(value)) {
    throw errors.badRequest(`${label} 格式不正确`);
  }
  return value;
}

export function optionalString(
  source: Record<string, unknown>,
  field: string,
  options: { max?: number; allowEmpty?: boolean; label?: string } = {},
): string | null | undefined {
  const raw = source[field];
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (typeof raw !== 'string') throw errors.badRequest(`${options.label ?? field} 必须是字符串`);
  const value = raw.trim();
  if (value === '' && !options.allowEmpty) return null;
  if (options.max !== undefined && value.length > options.max) {
    throw errors.badRequest(`${options.label ?? field} 长度不能超过 ${options.max}`);
  }
  return value;
}

export function optionalInt(
  source: Record<string, unknown>,
  field: string,
  options: { min?: number; max?: number; label?: string } = {},
): number | null | undefined {
  const raw = source[field];
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  const value = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isInteger(value)) throw errors.badRequest(`${options.label ?? field} 必须是整数`);
  if (options.min !== undefined && value < options.min) {
    throw errors.badRequest(`${options.label ?? field} 不能小于 ${options.min}`);
  }
  if (options.max !== undefined && value > options.max) {
    throw errors.badRequest(`${options.label ?? field} 不能大于 ${options.max}`);
  }
  return value;
}

export function optionalBool(
  source: Record<string, unknown>,
  field: string,
  label?: string,
): boolean | undefined {
  const raw = source[field];
  if (raw === undefined) return undefined;
  if (typeof raw !== 'boolean') throw errors.badRequest(`${label ?? field} 必须是布尔值`);
  return raw;
}

export function optionalStringList(
  source: Record<string, unknown>,
  field: string,
  options: { maxItems?: number; maxLength?: number; label?: string } = {},
): string[] | undefined {
  const raw = source[field];
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw errors.badRequest(`${options.label ?? field} 必须是字符串数组`);
  const values = raw.map((item) => {
    if (typeof item !== 'string') throw errors.badRequest(`${options.label ?? field} 必须是字符串数组`);
    return item.trim();
  });
  const filtered = values.filter((item) => item !== '');
  if (options.maxItems !== undefined && filtered.length > options.maxItems) {
    throw errors.badRequest(`${options.label ?? field} 数量不能超过 ${options.maxItems}`);
  }
  if (options.maxLength !== undefined) {
    for (const item of filtered) {
      if (item.length > options.maxLength) {
        throw errors.badRequest(`${options.label ?? field} 单项长度不能超过 ${options.maxLength}`);
      }
    }
  }
  return filtered;
}

export function idParam(raw: string | undefined): number {
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) throw errors.badRequest('ID 不合法');
  return value;
}

export function oneOf<T extends string>(
  source: Record<string, unknown>,
  field: string,
  allowed: readonly T[],
  label?: string,
): T | undefined {
  const raw = source[field];
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || !(allowed as readonly string[]).includes(raw)) {
    throw errors.badRequest(`${label ?? field} 必须是 ${allowed.join(' / ')} 之一`);
  }
  return raw as T;
}
