import { badRequest } from './errors.js';

export function toDatabaseQuantity(value: number, field: string): string {
  if (!Number.isFinite(value) || value < 0) {
    throw badRequest('INVALID_QUANTITY', `${field} harus berupa angka non-negatif`);
  }
  return value.toFixed(3);
}

export function toPositiveQuantity(value: number, field: string): string {
  if (!Number.isFinite(value) || value <= 0) {
    throw badRequest('INVALID_QUANTITY', `${field} harus lebih besar dari nol`);
  }
  return value.toFixed(3);
}

export function toMoney(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw badRequest('INVALID_MONEY', `${field} harus berupa rupiah bulat non-negatif`);
  }
  return value;
}

export function numeric(value: string | number): number {
  return typeof value === 'number' ? value : Number(value);
}

export function integer(value: string | number): number {
  return typeof value === 'number' ? value : Number.parseInt(value, 10);
}

export function positiveId(value: unknown, field = 'id'): number {
  const parsed = typeof value === 'string' ? Number(value) : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw badRequest('INVALID_ID', `${field} tidak valid`);
  }
  return parsed;
}
